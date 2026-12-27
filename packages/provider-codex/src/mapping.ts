// Pure translation helpers: UniQlaw policy/credentials → codex settings,
// codex items/errors → AgentEvent fields.
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import {
  decide, expandHome, groupAllowed, nativeAutonomy, resolveSecret, ruleRequest, type CompiledPathRule, type Credential, type ParsedRule,
  type PermissionPolicy, type RuleRequest, type ToolPolicy,
} from "@uniqlaw/core";
import type { AskForApproval } from "./protocol/v2/AskForApproval";
import type { SandboxMode } from "./protocol/v2/SandboxMode";
import type { SandboxPolicy } from "./protocol/v2/SandboxPolicy";
import type { TurnError } from "./protocol/v2/TurnError";

export interface CodexPolicy {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
  sandboxPolicy: SandboxPolicy;
  /** With a tool policy or path rules: a permissions profile (thread config `permissions.<id>`, selected by
   *  `permissions` and named as the config's `default_permissions`) takes the place of sandbox/sandboxPolicy (codex
   *  refuses both together). */
  profile?: { id: string; config: Record<string, unknown> };
}

/** Approval policies a profile may name (`options.approvalPolicy`); the level picks one of them otherwise. */
export const APPROVAL_POLICIES = ["untrusted", "on-request", "never"] as const;
export type CodexApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

/**
 * The approval policy (docs §10.5 "Levels and native modes"):
 *  - the rules allow everything (`allowsAll`: the last whole `*` rule is `allow`) → "never": codex runs everything in
 *    the sandbox without asking; the PreToolUse hook holds the deny rules and refuses what a `default` rule leaves to
 *    approval (nobody is asked);
 *  - else the session's autonomy is "auto" (moderate / unrestricted, no `default` table rule, no remote caller; with
 *    or without a judge) → "on-request": what the sandbox allows runs without asking, and codex asks only to go beyond it (codex's
 *    own "Auto" preset with workspace-write);
 *  - else "untrusted": codex asks before any command it doesn't consider safe.
 * What codex asks about, the core gate answers from the rule table (an allow rule runs it, else the judge, then the
 * operator). The hook (codexHookDecision) applies the table to every call before that, asked or not.
 * `o.approvalPolicy` (profile.options.approvalPolicy) is taken as is, except for a remote caller's session (inbound
 * A2A): there it is not used, and the policy comes from the rules and the level as above.
 * The sandbox comes from the security level. Caveat (codex 0.174, checked): a command the gate approves runs outside it,
 * whether the operator approved it or an allow rule did, unless the permissions profile has path-rule deny entries;
 * an approved apply_patch likewise writes where the profile is read-only. Under "never" nothing is approved, so nothing
 * leaves the sandbox.
 */
export function policyFor(p: PermissionPolicy, cwd: string, toolPolicy?: ToolPolicy, pathRules?: CompiledPathRule[],
  o: { approvalPolicy?: CodexApprovalPolicy; remote?: boolean } = {}): CodexPolicy {
  const approvalPolicy: AskForApproval = (o.remote ? undefined : o.approvalPolicy)
    ?? (allowsAll(p.rules) ? "never" : nativeAutonomy(p, { remote: o.remote }) === "auto" ? "on-request" : "untrusted");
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
 * process-level `--disable` flags (checked on 0.174). Any policy: no computer/browser-use tools; unless `mcp`, no
 * plugin or app tools (MCP servers other than UniQlaw's) and the user's own MCP servers are turned off by name
 * (mcpServerOverrides).
 * Codex has no read-only file tool: files.read is view_image, the shell needs bash ("untrusted" asks before every
 * command, so without bash the core gate would deny them all anyway; only commands the user's rules allow ran).
 */
export function policyFeatures(tp: ToolPolicy): Record<string, unknown> {
  const f: Record<string, unknown> = { tool_suggest: false, computer_use: false, browser_use: false, browser_use_external: false, in_app_browser: false };
  // Plugins and apps are MCP servers too: on only when the rules leave the user's own MCP servers on.
  if (!tp.mcp) Object.assign(f, { plugins: false, apps: false });
  if (!groupAllowed(tp, "bash")) f.shell_tool = false;
  if (!groupAllowed(tp, "files.read")) f.view_image = false;
  // multi_agent: the multi_agent_v1 tools; disable_native_tools: the collaboration.* tools of code-mode models.
  if (!groupAllowed(tp, "agents")) Object.assign(f, { multi_agent: false, multi_agent_v2: { disable_native_tools: true } });
  // A tool policy listing the allowed groups: tools no group names are off too.
  if (tp.mode === "allow") Object.assign(f, { image_generation: false, goals: false, sleep_tool: false });
  return f;
}

/** Thread config that turns off the user's own MCP servers (names from config/read), all but UniQlaw's. */
export function mcpServerOverrides(names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.filter((n) => n !== "uniqlaw").map((n) => [n, { enabled: false }]));
}

/** Per-thread config overrides that every session gets. `hooks`: the thread's `hooks` table (the PreToolUse hook
 *  and its trust state, codexHooks). */
export function threadConfig(mcp: { url: string } | undefined, permissions: Pick<PermissionPolicy, "rules" | "dirScope">, o: { toolPolicy?: ToolPolicy; policy?: CodexPolicy; userMcpServers?: string[]; cwd?: string; hooks?: Record<string, unknown> } = {}): Record<string, unknown> {
  // Never let codex carry context across UniQlaw sessions or message other threads natively.
  // A thread's `features` table replaces the process-level flags (DISABLED_FEATURES) for that thread
  // (0.174), so it repeats them. The collaboration.* tools (list_agents/send_message/…) stay unless a
  // tool policy denies agents, and only see the thread's own subagent tree (isolation.e2e.test.ts).
  const cfg: Record<string, unknown> = {
    features: { memories: false, agent_message_board: false, wake_on_agent_messages: false, send_message_to_user_async: false,
      ...(o.toolPolicy ? policyFeatures(o.toolPolicy) : {}) },
  };
  const servers: Record<string, unknown> = o.toolPolicy && !o.toolPolicy.mcp ? mcpServerOverrides(o.userMcpServers ?? []) : {};
  if (mcp) servers.uniqlaw = { url: mcp.url, default_tools_approval_mode: "approve" };
  if (Object.keys(servers).length) cfg.mcp_servers = servers;
  // `tools.web_search = false` no longer removes the tool (0.174); `web_search = "disabled"` does. web_search runs on
  // the model's side, so no hook sees it: a rule that denies it turns it off.
  const ws = decide(permissions.rules, { tool: "WebSearch" }, { cwd: o.cwd ?? process.cwd() }).action;
  if (ws === "deny" || (o.toolPolicy && !groupAllowed(o.toolPolicy, "web"))) cfg.web_search = "disabled";
  // `default_permissions` with the profile: thread/start's `permissions` selects it for the thread only, and codex
  // loads this config again without that selection (mcpServerStatus/list does), where profiles with no default are an
  // error ("config defines `[permissions]` profiles but does not set `default_permissions`", 0.179 / 0.180) unless the
  // user's own config happens to name one. Set here it also wins over one from the user's config or `-c`.
  if (o.policy?.profile) Object.assign(cfg, { permissions: { [o.policy.profile.id]: o.policy.profile.config }, default_permissions: o.policy.profile.id });
  if (o.hooks) cfg.hooks = o.hooks;
  return cfg;
}

// ── The PreToolUse hook (permission rules, docs §10.5) ───────────────────────
// Checked on codex 0.174 (live-rules.e2e.test.ts): a `hooks.PreToolUse` table in the thread config runs a command
// before every tool call codex executes, in subagents too: the shell (`tool_name` "Bash", nested code-mode calls
// included), apply_patch, view_image, MCP tools (`mcp__<server>__<tool>`), spawn_agent and the rest. Hooks from the
// config are "untrusted" (skipped) until `hooks.state."<key>".trusted_hash` names their current hash, which only
// codex computes (hooks/list): the provider learns it from a probe thread. Only `deny` is a decision a PreToolUse hook
// can give (codex's own allow / ask decisions are "unsupported"); a crash, bad output or timeout fails open (exit 2 = deny).

/** What the hook needs (written to the file its command names). */
export interface CodexHookPolicy {
  rules: ParsedRule[];
  cwd: string;
  dirScope?: string[];
  /** The thread's approval policy: under "never" nobody is asked, so what the rules leave to approval is refused. */
  approvalPolicy?: "never" | "untrusted";
}

/** Do the rules allow every request no narrower rule decides (the last `*` rule without a specifier is `allow`)? */
export function allowsAll(rules: ParsedRule[]): boolean {
  return decide(rules, { tool: undefined }, { cwd: "/" }).action === "allow";
}

/** Files an apply_patch names (`*** Add File:` / `Update File:` / `Delete File:` / `Move to:`). */
export function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1]!.trim());
}

/** Turn plumbing, never decided; `exec` is the code-mode runner, whose `tools.*` calls reach the hook one by one. */
const CODEX_INTERNAL_TOOLS = new Set(["update_plan", "wait_agent", "close_agent", "list_agents", "exec"]);

/** A codex tool call (PreToolUse payload) → the request the rules decide; undefined = nothing to decide. */
export function codexRequest(tool: string, input: Record<string, unknown>): RuleRequest | undefined {
  if (CODEX_INTERNAL_TOOLS.has(tool)) return undefined;
  switch (tool) {
    case "Bash": return { tool: "Bash", commands: typeof input.command === "string" ? [input.command] : [] };
    // Typing into a running command: what it runs can't be read (empty = reading its output).
    case "write_stdin": return typeof input.chars === "string" && input.chars ? { tool: "Bash" } : undefined;
    case "apply_patch": return { tool: "Edit", paths: patchPaths(typeof input.command === "string" ? input.command : String(input.input ?? "")) };
    case "view_image": return { tool: "Read", paths: typeof input.path === "string" ? [input.path] : [] };
    case "spawn_agent": case "send_input": case "resume_agent": return { tool: "Agent" };
    case "list_mcp_resources": case "list_mcp_resource_templates": case "read_mcp_resource":
      return { tool: "Mcp", name: `${typeof input.server === "string" ? input.server : ""}/${tool}` };
    default: return ruleRequest(tool, input);
  }
}

/** The hook's answer for one tool call: a reason to deny it, or undefined (no decision: the sandbox, codex's own
 *  approval flow and the core gate go on as usual). */
export function codexHookDecision(h: CodexHookPolicy, tool: string, input: Record<string, unknown>): string | undefined {
  const req = codexRequest(tool, input);
  if (!req) return undefined;
  const d = decide(h.rules, req, { cwd: h.cwd, ...(h.dirScope ? { dirScope: h.dirScope } : {}), dialect: "unknown" });
  const why = d.rule ? ` (${d.rule.source})` : "";
  if (d.action === "deny") return `Blocked by this conversation's permission rules${why}.`;
  if (d.action === "default" && h.approvalPolicy === "never") {
    return `Blocked: this needs approval${why}, which can't be asked for here. Tell the user what you wanted to do.`;
  }
  return undefined;
}

/** The thread's `hooks` table: the PreToolUse hook, trusted when its hash is known. */
export function codexHooks(command: string, trust?: { key: string; hash: string }): Record<string, unknown> {
  const hooks: Record<string, unknown> = { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 30 }] }] };
  if (trust) hooks.state = { [trust.key]: { trusted_hash: trust.hash, enabled: true } };
  return hooks;
}

/** Features always disabled, at process level and again in every thread's config. */
export const DISABLED_FEATURES = ["memories", "agent_message_board", "wake_on_agent_messages", "send_message_to_user_async"];

/**
 * The `default_permissions` a `-c` / `--config` override in `extraArgs` sets, if any. Every thread gets its sandbox from
 * the security level (thread/start `sandbox`, or a permissions profile that the thread config makes the default), so
 * such an override decides nothing there (checked on 0.180): it is reported at startup as one to remove.
 */
export function extraDefaultPermissions(extraArgs: string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i]!;
    const kv = a === "-c" || a === "--config" ? extraArgs[++i] : /^--config=/.test(a) ? a.slice(9) : /^-c./.test(a) ? a.slice(2) : undefined;
    const m = kv?.match(/^\s*default_permissions\s*=\s*(.*)$/s);
    if (m) found = m[1]!.trim().replace(/^(["'])(.*)\1$/s, "$2");
  }
  return found;
}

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
