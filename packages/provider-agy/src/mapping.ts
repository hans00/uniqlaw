// Pure mapping helpers for the agy adapter (unit-tested).
import {
  decide, fileClaims, groupAllowed, projectRulesForToolCall, type NativeProjectRules, type ProjectRulesSpec, pathArgs, ruleRequest, type Decision, type ParsedRule, type PermissionPolicy, type ProviderCapabilities,
  type RuleAction, type RuleRequest, type SessionPathRules, type ToolGroup, type ToolPolicy,
} from "@uniqlaw/core";
import type { ResolvedCredential } from "@uniqlaw/credentials";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AGY_NATIVE_PROJECT_RULES: NativeProjectRules = { files: ["AGENTS.md", "GEMINI.md"], skills: [".agents/skills"], scope: "repo" };

export const AGY_CAPABILITIES: ProviderCapabilities = {
  // agy reads, in each directory from where it starts up to the repository root, AGENTS.md and GEMINI.md, both (an agy
  // 1.5.30 run quoted both and not CLAUDE.md), and the skills of .agents/skills (antigravity.google docs: rules,
  // skills). The PreToolUse hook gives the rest of a project's rules (projectRulesHookDecision; docs §8.6.1).
  nativeProjectRules: AGY_NATIVE_PROJECT_RULES,
  projectRulesHook: true,
  streaming: "token",
  interrupt: true,          // SIGINT + respawn with --conversation (slower than other providers)
  steer: false,             // a second stdin line is queued as its own turn
  resume: "native",         // --conversation <id>
  denyEndsTurn: false,      // headless auto-denies; the turn continues
  modelSwitch: "spawn",     // respawn with --model + --conversation
  permissionCallback: false,// no control channel on stdin: the PreToolUse hook decides (hookDecision)
  mcp: "per-process",       // workspace .agents/mcp_config.json (+ stdio shim, identity via env)
  nativeTools: false,
  toolResultImages: false, // not checked
  attachments: [],
  slashCommands: true,
  toolPolicy: true,         // --settings deny rules + the PreToolUse hook (permissionArgs, hookDecision)
  pathRules: "tools",       // read_file / write_file deny rules + the hook (pathRuleArgs, hookDecision)
  liveRules: true,          // the hook runs for every tool call (subagents too) and applies the whole rule table
};

/** Name of the MCP server the shim registers under (matches gateway prompts). */
export const MCP_SERVER_NAME = "uniqlaw";

export interface PermissionArgs {
  /** `--settings` JSON (permissions.allow / deny). */
  settings: { permissions: { allow: string[]; deny?: string[] } };
  /** Extra CLI flags (e.g. --mode plan). */
  flags: string[];
}

// ── Native rules ─────────────────────────────────────────────────────────────
// Checked on agy 1.5.25 / 1.5.30 with headless runs: deny rules beat allow rules (`mcp(*)` deny also blocks an
// `mcp(uniqlaw/*)` allow), beat a hook's `auto_approve`, and hold under --dangerously-skip-permissions and in
// subagents; file rules match a file or directory (relative to a workspace root, or absolute) but not `dir/**`.

/** Rule kinds each group stands for (agy 1.5.25: read_url / execute_url are the URL kinds). */
const GROUP_RULES: Partial<Record<ToolGroup, string[]>> = {
  bash: ["command(*)"], "files.write": ["write_file(*)"], "files.read": ["read_file(*)"], web: ["read_url(*)"],
};

/**
 * Session permissions → agy flags and `--settings` rules. The rule table itself is applied by the PreToolUse hook
 * (hookDecision); natively only what holds without it: deny rules for the tool groups the rules turn off entirely
 * (SessionSpec.toolPolicy) and for the compiled paths (pathRuleArgs), so a hook that fails (agy fails open) still
 * leaves those. The mode (docs §10.5 "Levels and native modes"): `locked` → plan mode; the other levels name none, which
 * headless is agy's `auto` where its terminal sandbox works and its default mode elsewhere (agy can't ask anybody, so
 * the hook settles every call either way). `mode` (profile.options.mode) is taken as is, except for a
 * remote caller's session (inbound A2A, `o.remote`), where the level names it as above. Never
 * --dangerously-skip-permissions, even under an `allow *` rule: it turns the terminal sandbox off; an allow rule is
 * the hook answering `auto_approve` instead.
 */
export const AGY_MODES = ["plan", "accept-edits", "auto"] as const;
export function permissionArgs(p: PermissionPolicy, toolPolicy?: ToolPolicy, pathRules?: SessionPathRules, mode?: string, o: { remote?: boolean } = {}): PermissionArgs {
  if (mode !== undefined && !(AGY_MODES as readonly string[]).includes(mode)) throw new Error(`options.mode "${mode}" is not one of ${AGY_MODES.join(", ")}`);
  const allow = [`mcp(${MCP_SERVER_NAME}/*)`]; // bus tools always reachable
  const deny = new Set<string>();
  if (toolPolicy) {
    for (const [g, rules] of Object.entries(GROUP_RULES) as [ToolGroup, string[]][]) if (!groupAllowed(toolPolicy, g)) for (const r of rules) deny.add(r);
    // execute_url = acting on a page (browser): needs web and bash, like the browser tools.
    if (!groupAllowed(toolPolicy, "web") || !groupAllowed(toolPolicy, "bash")) deny.add("execute_url(*)");
  }
  for (const r of pathRuleArgs(pathRules)) deny.add(r);
  const flags = mode && !o.remote ? ["--mode", mode] : p.level === "locked" ? ["--mode", "plan"] : [];
  return { settings: { permissions: { allow, ...(deny.size ? { deny: [...deny] } : {}) } }, flags };
}

/** Compiled path rules → agy deny rules: `none` → read_file + write_file, `read` → write_file. Checked on agy 1.5.30:
 *  an absolute file or directory path in these rules holds for read_file / write_file / edit_file on it (and under
 *  it), and the terminal sandbox, when a command runs in it, applies them as well. */
export function pathRuleArgs(r: SessionPathRules | undefined): string[] {
  const deny: string[] = [];
  for (const c of r?.compiled ?? []) {
    if (c.access === "none") deny.push(`read_file(${c.path})`);
    deny.push(`write_file(${c.path})`);
  }
  return deny;
}

// ── The PreToolUse hook ──────────────────────────────────────────────────────
// A workspace `.agents/hooks.json` hook (loaded from the --add-dir workspace, also in subagents) runs before agy's
// own permission check for every tool call. Decisions (agy 1.5.30, headless): `deny` → a tool error, the turn goes
// on; `auto_approve` → runs without asking (still under the --settings deny rules and in the terminal sandbox), and
// agy remembers it for similar calls of the conversation; `allow` → agy's normal checks (what would need a prompt is
// auto-denied and ends the turn); `force_ask` → auto-denied and ends the turn. No operator or judge can be reached
// from the hook, so what the table leaves to `default` is answered `allow` (reads) or `deny` with a note.

/** agy built-in tools that core's ruleRequest doesn't name (agy 1.5.25 init `tools` + model-facing names). */
const AGY_AGENT_TOOLS = new Set(["invoke_subagent", "define_subagent", "manage_subagents", "run_workflow", "swarm", "send_message", "generate_image", "browser_subagent"]);
const AGY_UNIQLAW_TOOLS: Record<string, string> = { schedule: "cron", ask_question: "chat", manage_task: "worker" };
const AGY_BROWSER_TOOLS = new Set(["open_browser_url", "read_browser_page", "list_browser_pages", "execute_browser_javascript", "capture_browser_screenshot",
  "capture_browser_console_logs", "click_browser_pixel"]);
/** Reading a running command's output: no command of its own, so only whole-tool Bash rules apply. */
const AGY_TERMINAL_READS = new Set(["command_status", "read_terminal"]);
/** Turn plumbing, never decided (no side effects). */
const AGY_INTERNAL_TOOLS = new Set(["finish", "wait", "wait_5_seconds", "update_steps", "list_permissions", "ask_permission", "ask_custom_permission"]);
/** Tools that reach an MCP server named in their `ServerName` argument. */
const AGY_MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"]);

/** What the PreToolUse hook needs (written next to hooks.json). */
export interface AgyHookPolicy {
  /** profile.permissions.rules: the level's preset, then the table rules (last match wins). */
  rules: ParsedRule[];
  cwd: string;
  dirScope?: string[];
  /** Refuse `run_command` with `BypassSandbox: true`: the table has its own Read / Edit rules that the terminal
   *  sandbox holds for commands (from the compiled --settings deny rules), and an unsandboxed command would get
   *  around them. */
  sandboxOnly?: boolean;
  /** Project rules (docs §8.6.1): given through the hook (projectRulesHookDecision); claims of this conversation. */
  projectRules?: ProjectRulesSpec & { claimsDir: string };
}

export type AgyHookDecision = { decision: "auto_approve" | "allow" | "deny"; reason?: string };

/** The requests one agy tool call amounts to, in UniQlaw's terms (a browser tool: a fetch that also runs code). */
export function agyRequests(name: string, args: Record<string, unknown>): RuleRequest[] {
  if (AGY_MCP_TOOLS.has(name)) {
    const server = typeof args.ServerName === "string" ? args.ServerName : "";
    const tool = typeof args.ToolName === "string" ? args.ToolName : name;
    return [ruleRequest(`mcp__${server}__${tool}`, args)];
  }
  if (AGY_AGENT_TOOLS.has(name)) return [{ tool: "Agent" }];
  if (AGY_UNIQLAW_TOOLS[name]) return [{ tool: "UniQlaw", name, group: AGY_UNIQLAW_TOOLS[name] }];
  if (AGY_BROWSER_TOOLS.has(name) || name.startsWith("browser_")) {
    const url = [args.Url, args.url, args.URL].find((u): u is string => typeof u === "string");
    return [{ tool: "WebFetch", ...(url ? { url } : {}) }, { tool: "Bash" }];
  }
  return [ruleRequest(name, args)];
}

const STRICT: Record<RuleAction, number> = { allow: 0, default: 1, deny: 2 };

/** PreToolUse decision for one agy tool call (`toolCall` of the hook payload). */
export function hookDecision(h: AgyHookPolicy, call: { name?: string; args?: Record<string, unknown> }): AgyHookDecision {
  const name = String(call.name ?? "");
  const args = call.args ?? {};
  if (AGY_INTERNAL_TOOLS.has(name)) return { decision: "allow" };
  if (name === "run_command" && args.BypassSandbox === true && h.sandboxOnly) {
    return { decision: "deny", reason: "Blocked by this conversation's permission rules: commands must run in the terminal sandbox here (BypassSandbox is not allowed). Run it again without BypassSandbox." };
  }
  const ctx = { cwd: h.cwd, ...(h.dirScope ? { dirScope: h.dirScope } : {}), dialect: "unknown" as const };
  const reqs = agyRequests(name, args);
  // Paths a tool names besides its own kind of request (run_command's Cwd, a search root): a closed path refuses it.
  const paths = pathArgs(args);
  if (paths.length && !reqs.some((r) => r.tool === "Read" || r.tool === "Edit")) reqs.push({ tool: "Read", paths });
  // The strictest of them decides.
  let d: Decision = { action: "allow" };
  for (const r of reqs) {
    const x = r.tool === "Bash" && (!r.commands || AGY_TERMINAL_READS.has(name)) ? wholeTool(h.rules, "Bash") : decide(h.rules, r, ctx);
    if (STRICT[x.action] > STRICT[d.action]) d = x;
  }
  const why = d.rule ? ` (${d.rule.source})` : "";
  switch (d.action) {
    case "deny": return { decision: "deny", reason: `Blocked by this conversation's permission rules${why}.` };
    case "allow": return { decision: "auto_approve" };
  }
  // `default` or no match, and no operator or judge can be asked from here. Reads, web search, reading a running
  // command's output and UniQlaw's own tools keep agy's normal checks (it doesn't ask about those); the rest is refused
  // softly here rather than left to agy, which would auto-deny it and end the turn, or let it through on an earlier auto_approve of a
  // similar command (agy remembers approvals for the conversation).
  if (AGY_TERMINAL_READS.has(name) || reqs.every((r) => r.tool === "Read" || r.tool === "WebSearch" || r.tool === "UniQlaw")) return { decision: "allow" };
  return { decision: "deny", reason: `Blocked: no permission rule allows this, and it needs the operator's approval, which agy can't ask for here. Tell the user what you wanted to do.` };
}

// ── Project rules through the hook ───────────────────────────────────────────
// agy's hooks can't add text next to a tool result (PostToolUse only replaces the output; SessionStart /
// PreInvocation / PostInvocation inject steps, not tied to a tool call), and it can't be steered (a second stdin line
// is its own turn). So the first call that enters a project is answered `deny` with the project's rules as the
// reason, and the agent runs it again: a denied call is a tool error and the turn goes on (agy 1.5.30, above; a `-p`
// run started above a project read a file in it this way and quoted the project's rule). Only
// a call the permission rules let through, never agy's turn plumbing.

/** agy keeps the whole reason; leave it at a size the model reads whole. */
export const AGY_RULES_MAX_CHARS = 12_000;
const RULES_RETRY = "UniQlaw held this call back once so that you read the project's rules above before working there. Nothing is wrong with the call: run it again now, following those rules.";

/** The hook's decision with the project rules: `d` (from hookDecision), or a one-time `deny` carrying the rules of a
 *  project the call enters for the first time in this conversation. */
export function projectRulesHookDecision(h: AgyHookPolicy, call: { name?: string; args?: Record<string, unknown> }, d: AgyHookDecision, home?: string): AgyHookDecision {
  const name = String(call.name ?? "");
  if (!h.projectRules || d.decision === "deny" || AGY_INTERNAL_TOOLS.has(name)) return d;
  const ctx = { cwd: h.cwd, ...(h.dirScope ? { dirScope: h.dirScope } : {}), dialect: "unknown" as const };
  const text = projectRulesForToolCall(name, call.args ?? {}, h.cwd, {
    bounds: h.projectRules.bounds, maxBytes: h.projectRules.maxBytes, cwd: h.cwd, native: AGY_NATIVE_PROJECT_RULES,
    maxChars: AGY_RULES_MAX_CHARS - RULES_RETRY.length - 2,
    canRead: (p) => decide(h.rules, ruleRequest("Read", { file_path: p }), ctx).action !== "deny",
    ...(home ? { home } : {}),
  }, fileClaims(h.projectRules.claimsDir));
  return text ? { decision: "deny", reason: `${text}\n\n${RULES_RETRY}` } : d;
}

/** The decision of the rules for every request of a tool, by its spec-less rules only (a browser tool: its code). */
function wholeTool(rules: ParsedRule[], tool: RuleRequest["tool"]): Decision {
  let d: Decision = { action: "default" };
  for (const r of rules) if ((r.tool === tool || r.tool === "*") && !r.spec) d = { action: r.action, rule: r };
  return d;
}

/** The hook's policy for a session: its rules, and whether commands must stay in the sandbox. */
export function hookPolicy(p: PermissionPolicy, cwd: string, pathRules?: SessionPathRules): AgyHookPolicy {
  const own = p.rules.some((r) => !r.preset && (r.tool === "Read" || r.tool === "Edit") && r.spec && r.action === "deny");
  return { rules: p.rules, cwd: resolve(cwd), ...(p.dirScope?.length ? { dirScope: p.dirScope } : {}),
    ...(own || pathRules?.compiled.length ? { sandboxOnly: true } : {}) };
}

/** Credential → agy env. `provider-login` → isolated HOME (config + conversations only:
 *  the account token lives in the user keyring, so HOME does NOT isolate the login — M3 finding). */
export function credentialEnv(c: ResolvedCredential | undefined, defaultHome?: string, realHome: string = homedir()): { env: Record<string, string>; warnings: string[] } {
  const warnings: string[] = [];
  if (!c) return { env: defaultHome ? { HOME: defaultHome } : {}, warnings };
  const home: Record<string, string> = defaultHome ? { HOME: defaultHome } : {};
  switch (c.kind) {
    case "gemini-api-key":
      // agy: AUTH_MODE_GEMINI_API_KEY via GEMINI_API_KEY. GOOGLE_API_KEY would win ("Both GOOGLE_API_KEY
      // and GEMINI_API_KEY are set. Using GOOGLE_API_KEY.") and AGY_ADC_AUTH would switch to ADC sign-in,
      // so neither may be present — the spawn env is built from scratch, never inherited.
      return { env: { GEMINI_API_KEY: c.key, ...home }, warnings };
    case "gcp": {
      // agy ADC sign-in ("Agent Platform"): AGY_ADC_AUTH set; project + location from GOOGLE_CLOUD_PROJECT /
      // GOOGLE_CLOUD_LOCATION (or settings.json gcp.project / gcp.location); credentials from
      // GOOGLE_APPLICATION_CREDENTIALS or the gcloud default ADC file. See CONTRACT-NOTES.md for the quotes.
      if (c.impersonate) throw new Error("agy does not document service-account impersonation for ADC sign-in; create an impersonated ADC file (gcloud auth application-default login --impersonate-service-account=…) and set gcp.serviceAccountFile");
      // We override HOME for isolation, which would hide ~/.config/gcloud/application_default_credentials.json;
      // point at the user's default ADC file explicitly (path only — never read here).
      const adc = c.serviceAccountFile ?? join(realHome, ".config", "gcloud", "application_default_credentials.json");
      return { env: { AGY_ADC_AUTH: "1", GOOGLE_CLOUD_PROJECT: c.project, GOOGLE_CLOUD_LOCATION: c.location, GOOGLE_APPLICATION_CREDENTIALS: adc, ...home }, warnings };
    }
    case "provider-login":
      if (c.home) return { env: { HOME: c.home }, warnings: ["agy keeps its login in the user keyring: a separate HOME isolates config/history, not the account"] };
      return { env: home, warnings };
    default:
      throw new Error(`agy does not support credential kind "${c.kind}" (use gemini-api-key, gcp or provider-login)`);
  }
}

/** stderr `AGY_ERROR: {...}` → typed turn_end.error code. */
export function errorCodeFromStderr(line: string): string | undefined {
  const i = line.indexOf("AGY_ERROR:");
  if (i < 0) return undefined;
  let info: Record<string, unknown> = {};
  try { info = JSON.parse(line.slice(i + "AGY_ERROR:".length).trim()); } catch { return "crash"; }
  const blob = JSON.stringify(info).toLowerCase();
  if (/unauthenticated|permission_denied.*auth|sign.?in|login/.test(blob)) return "auth";
  if (/resource_exhausted|429|quota|rate/.test(blob)) {
    return info.retryable === false || /daily|spend cap|prepaid|exhausted daily/.test(blob) ? "usage_limit" : "rate_limit";
  }
  return typeof info.message === "string" ? info.message : "crash";
}

export interface DeniedAction { action: string; display_name?: string }

export function deniedNote(denied: DeniedAction[]): string {
  const list = denied.map((d) => d.display_name ? `${d.display_name} (${d.action})` : d.action).join(", ");
  return `⚠️ Blocked by the permission policy (agy cannot ask for approval in headless mode): ${list}. To allow it, add an "allow" rule for it to .uniqlaw/permissions.json.`;
}
