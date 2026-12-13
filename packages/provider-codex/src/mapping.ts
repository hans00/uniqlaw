// Pure translation helpers: UniQlaw policy/credentials → codex settings,
// codex items/errors → AgentEvent fields.
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { expandHome, groupAllowed, resolveSecret, type CompiledPathRule, type Credential, type PermissionPolicy, type ToolPolicy } from "@uniqlaw/core";
import type { AskForApproval } from "./protocol/v2/AskForApproval";
import type { SandboxMode } from "./protocol/v2/SandboxMode";
import type { SandboxPolicy } from "./protocol/v2/SandboxPolicy";
import type { TurnError } from "./protocol/v2/TurnError";

export interface CodexPolicy {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
  sandboxPolicy: SandboxPolicy;
  /** With a tool policy or path rules: a permissions profile (thread config `permissions.<id>`, selected by
   *  `permissions`) takes the place of sandbox/sandboxPolicy (codex refuses both together). */
  profile?: { id: string; config: Record<string, unknown> };
}

/**
 * ask-operator / auto-deny → "untrusted": codex asks before any command it doesn't consider
 * safe, and core answers (operator buttons, or auto-deny). auto-allow → "never".
 * The sandbox comes from the security level; approving a command never escalates it.
 */
export function policyFor(p: PermissionPolicy, cwd: string, toolPolicy?: ToolPolicy, pathRules?: CompiledPathRule[]): CodexPolicy {
  const approvalPolicy: AskForApproval = p.approval.mode === "auto-allow" ? "never" : "untrusted";
  const roots = [cwd, ...(p.dirScope ?? [])];
  // Path rules need the profile too: without a tool policy it is the one equivalent to the level's legacy sandbox.
  const profile = toolPolicy || pathRules?.length
    ? { id: PROFILE_ID, config: withPathRules(toolPolicy ? profileFor(p, toolPolicy) : levelProfile(p), pathRules ?? [], roots) }
    : undefined;
  switch (p.level) {
    case "locked":
      return { approvalPolicy, sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, profile };
    case "strict":
      return { approvalPolicy, sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", writableRoots: roots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, profile };
    case "unrestricted":
      return { approvalPolicy, sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, profile };
    default:
      return { approvalPolicy, sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", writableRoots: roots, networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, profile };
  }
}

const PROFILE_ID = "uniqlaw";

/**
 * The permissions profile of a session with a tool policy (checked on codex 0.174, tool-policy.e2e.test.ts).
 * Unlike the legacy sandbox modes it also binds commands that the user's execpolicy rules allow (with a legacy
 * sandbox those run outside it) and apply_patch / view_image.
 * Writable only with files.write (and not locked); without bash only the project is readable (":minimal": a shell
 * would not even start there, and there is none).
 */
export function profileFor(p: PermissionPolicy, toolPolicy: ToolPolicy): Record<string, unknown> {
  const write = groupAllowed(toolPolicy, "files.write") && p.level !== "locked";
  const access = write ? "write" : "read";
  const fs: Record<string, unknown> = groupAllowed(toolPolicy, "bash")
    ? { ":root": write && p.level === "unrestricted" ? "write" : "read" }
    : { ":minimal": "read" };
  fs[":project_roots"] = { ".": access };
  for (const d of p.dirScope ?? []) fs[d] = access;
  if (write) Object.assign(fs, { ":tmpdir": "write", ":slash_tmp": "write" });
  return { filesystem: fs, network: { enabled: p.level === "moderate" || p.level === "unrestricted" } };
}

/** The permissions profile equivalent to the legacy sandbox of the level (sessions with path rules but no tool policy):
 *  locked = read-only; strict / moderate = workspace-write on cwd + dirScope + temp dirs; unrestricted = everything. */
export function levelProfile(p: PermissionPolicy): Record<string, unknown> {
  const network = { enabled: p.level === "moderate" || p.level === "unrestricted" };
  if (p.level === "locked") return { filesystem: { ":root": "read" }, network };
  if (p.level === "unrestricted") return { filesystem: { ":root": "write" }, network };
  const fs: Record<string, unknown> = { ":root": "read", ":project_roots": { ".": "write" } };
  for (const d of p.dirScope ?? []) fs[d] = "write";
  Object.assign(fs, { ":tmpdir": "write", ":slash_tmp": "write" });
  return { filesystem: fs, network };
}

/**
 * Compiled path rules (docs §20.7) → profile filesystem entries, held by the OS sandbox for every tool and the shell
 * (checked on codex 0.174, path-rules.e2e.test.ts): `none` → "deny", `read` → "read". Directory and file entries both
 * work, and so do paths that don't exist yet (codex masks them, so they can't be created). Only ever narrowing: a
 * `read` entry is added only where the profile already lets the path be read (everything under `:root`; else only
 * the project roots and dirScope, `roots`), so it never opens a path the profile keeps closed.
 *
 * `:root: "write"` (unrestricted) can't carry entries: with any, codex sandboxes `/` as a writable root and bwrap fails
 * to mask `/.git` & co. ("Can't mkdir /.git"), so no thread starts. Such a profile becomes `:root: "read"` with
 * write on what the user can write in the usual places: the project roots, dirScope, the home dir and temp dirs.
 */
export function withPathRules(profile: Record<string, unknown>, rules: CompiledPathRule[], roots: string[], home = homedir()): Record<string, unknown> {
  if (!rules.length) return profile;
  let fs: Record<string, unknown> = { ...(profile.filesystem as Record<string, unknown>) };
  if (fs[":root"] === "write") {
    fs = { ...fs, ":root": "read", ":project_roots": { ".": "write" } };
    for (const d of [...roots.slice(1), ...(writable(home) ? [home] : [])]) fs[d] = "write";
    Object.assign(fs, { ":tmpdir": "write", ":slash_tmp": "write" });
  }
  const readable = (path: string) => ":root" in fs || roots.some((r) => { const rel = relative(r, path); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); });
  for (const r of rules) {
    if (r.access === "none") fs[r.path] = "deny";
    else if (fs[r.path] !== "deny" && readable(r.path)) fs[r.path] = "read";
  }
  return { ...profile, filesystem: fs };
}

function writable(dir: string): boolean {
  try { accessSync(dir, constants.W_OK); return true; } catch { return false; }
}

/**
 * Feature flags for a tool policy. They go in the thread config: a thread's `features` table replaces the
 * process-level `--disable` flags (checked on 0.174). Any policy: no plugin, app or computer/browser-use tools
 * (MCP servers other than UniQlaw's); the user's own MCP servers are turned off by name (mcpServerOverrides).
 * Codex has no read-only file tool: files.read is view_image, the shell needs bash ("untrusted" asks before every
 * command, so without bash the core gate would deny them all anyway; only commands the user's rules allow ran).
 */
export function policyFeatures(tp: ToolPolicy): Record<string, unknown> {
  const f: Record<string, unknown> = { plugins: false, apps: false, tool_suggest: false, computer_use: false, browser_use: false, browser_use_external: false, in_app_browser: false };
  if (!groupAllowed(tp, "bash")) f.shell_tool = false;
  if (!groupAllowed(tp, "files.read")) f.view_image = false;
  // multi_agent: the multi_agent_v1 tools; disable_native_tools: the collaboration.* tools of code-mode models.
  if (!groupAllowed(tp, "agents")) Object.assign(f, { multi_agent: false, multi_agent_v2: { disable_native_tools: true } });
  // Allow mode: tools no group names are off too.
  if (tp.mode === "allow") Object.assign(f, { image_generation: false, goals: false, sleep_tool: false });
  return f;
}

/** Thread config that turns off the user's own MCP servers (names from config/read), all but UniQlaw's. */
export function mcpServerOverrides(names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.filter((n) => n !== "uniqlaw").map((n) => [n, { enabled: false }]));
}

/** Per-thread config overrides that every session gets. */
export function threadConfig(mcp: { url: string } | undefined, level: PermissionPolicy["level"], o: { toolPolicy?: ToolPolicy; policy?: CodexPolicy; userMcpServers?: string[] } = {}): Record<string, unknown> {
  // Never let codex carry context across UniQlaw sessions or message other threads natively.
  // A thread's `features` table replaces the process-level flags (DISABLED_FEATURES) for that thread
  // (0.174), so it repeats them. The collaboration.* tools (list_agents/send_message/…) stay unless a
  // tool policy denies agents, and only see the thread's own subagent tree (isolation.e2e.test.ts).
  const cfg: Record<string, unknown> = {
    features: { memories: false, agent_message_board: false, wake_on_agent_messages: false, send_message_to_user_async: false,
      ...(o.toolPolicy ? policyFeatures(o.toolPolicy) : {}) },
  };
  const servers: Record<string, unknown> = o.toolPolicy ? mcpServerOverrides(o.userMcpServers ?? []) : {};
  if (mcp) servers.uniqlaw = { url: mcp.url, default_tools_approval_mode: "approve" };
  if (Object.keys(servers).length) cfg.mcp_servers = servers;
  // `tools.web_search = false` no longer removes the tool (0.174); `web_search = "disabled"` does.
  if (level === "locked" || level === "strict" || (o.toolPolicy && !groupAllowed(o.toolPolicy, "web"))) cfg.web_search = "disabled";
  if (o.policy?.profile) cfg.permissions = { [o.policy.profile.id]: o.policy.profile.config };
  return cfg;
}

/** Features always disabled, at process level and again in every thread's config. */
export const DISABLED_FEATURES = ["memories", "agent_message_board", "wake_on_agent_messages", "send_message_to_user_async"];

/** `--disable` args for the app-server process. */
export function processArgs(): string[] {
  return DISABLED_FEATURES.flatMap((f) => ["--disable", f]);
}

export interface CredentialSetup {
  env: Record<string, string>;
  /** `-c key=value` overrides for the app-server process. */
  configArgs: string[];
  modelProvider?: string;
}

const toml = (s: string) => JSON.stringify(s); // JSON string literal is a valid TOML basic string

export async function credentialSetup(cred: Credential | undefined, opts: { wireApi?: string } = {}): Promise<CredentialSetup> {
  if (!cred) return { env: {}, configArgs: [] };
  const wire = opts.wireApi ?? "responses";
  const provider = (name: string, baseUrl: string, envKey: string, extra = "") =>
    `model_providers.uniqlaw={name=${toml(name)},base_url=${toml(baseUrl)},env_key=${toml(envKey)},wire_api=${toml(wire)}${extra}}`;
  switch (cred.kind) {
    case "openai-api-key":
      // A dedicated model provider keeps the key out of CODEX_HOME/auth.json and never
      // disturbs the user's ChatGPT login.
      return {
        env: { UNIQLAW_OPENAI_API_KEY: await resolveSecret(cred.key) },
        configArgs: ["-c", provider("OpenAI (UniQlaw)", cred.baseUrl ?? "https://api.openai.com/v1", "UNIQLAW_OPENAI_API_KEY")],
        modelProvider: "uniqlaw",
      };
    case "openai-compatible":
      return {
        env: cred.key ? { UNIQLAW_OPENAI_API_KEY: await resolveSecret(cred.key) } : {},
        configArgs: ["-c", cred.key
          ? provider("OpenAI-compatible (UniQlaw)", cred.baseUrl, "UNIQLAW_OPENAI_API_KEY")
          : `model_providers.uniqlaw={name="OpenAI-compatible (UniQlaw)",base_url=${toml(cred.baseUrl)},wire_api=${toml(wire)}}`],
        modelProvider: "uniqlaw",
      };
    case "azure": {
      if (cred.auth.type !== "api-key") throw new Error("codex: Azure Entra ID auth is not supported by codex model providers; use an api-key credential");
      const base = `${cred.endpoint.replace(/\/+$/, "")}/openai`;
      return {
        env: { UNIQLAW_AZURE_OPENAI_API_KEY: await resolveSecret(cred.auth.key) },
        configArgs: ["-c", provider("Azure OpenAI (UniQlaw)", base, "UNIQLAW_AZURE_OPENAI_API_KEY", `,query_params={"api-version"=${toml(cred.apiVersion ?? "2025-04-01-preview")}}`)],
        modelProvider: "uniqlaw",
      };
    }
    case "provider-login":
      return { env: cred.home ? { CODEX_HOME: expandHome(cred.home) } : {}, configArgs: [] };
    default:
      throw new Error(`codex: credential kind "${cred.kind}" is not supported (use openai-api-key, openai-compatible, azure or provider-login)`);
  }
}

const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall", "imageGeneration"]);

/** Tool-like thread items → tool_start name/input (names chosen to match core's tool display). */
export function toolFromItem(item: any): { name: string; input: unknown } | undefined {
  if (!item || !TOOL_ITEMS.has(item.type)) return undefined;
  switch (item.type) {
    case "commandExecution": return { name: "Bash", input: { command: item.command, cwd: item.cwd } };
    case "fileChange": {
      const first = Array.isArray(item.changes) ? item.changes[0] : undefined;
      return { name: "Edit", input: { file_path: first?.path, changes: Array.isArray(item.changes) ? item.changes.length : undefined } };
    }
    case "mcpToolCall": return { name: `mcp__${item.server}__${item.tool}`, input: item.arguments };
    case "dynamicToolCall": return { name: item.tool ?? "tool", input: item.arguments };
    case "webSearch": return { name: "WebSearch", input: { query: item.query } };
    case "collabAgentToolCall": return { name: "Agent", input: { description: item.prompt ?? item.description } };
    default: return { name: item.type, input: {} };
  }
}

export function toolOk(item: any): boolean {
  const s = String(item?.status ?? "completed");
  return !["failed", "declined", "error"].includes(s) && !(item?.type === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0);
}

/** codex TurnError → turn_end.error (typed codes per core contract). */
export function errorCode(err: TurnError | null | undefined): string | undefined {
  if (!err) return undefined;
  const info = err.codexErrorInfo;
  if (info === "rateLimitExceeded" || info === "serverOverloaded") return "rate_limit";
  if (info === "usageLimitExceeded" || info === "sessionBudgetExceeded") return "usage_limit";
  if (info === "unauthorized") return "auth";
  return err.message || (typeof info === "string" ? info : "error");
}
