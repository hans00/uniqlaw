// Pure mapping helpers for the agy adapter (unit-tested).
import { groupAllowed, pathAccess, pathArgs, type PathRule, type PermissionPolicy, type ProviderCapabilities, type SessionPathRules, type ToolGroup, type ToolPolicy } from "@uniqlaw/core";
import type { ResolvedCredential } from "@uniqlaw/credentials";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AGY_CAPABILITIES: ProviderCapabilities = {
  streaming: "token",
  interrupt: true,          // SIGINT + respawn with --conversation (slower than other providers)
  steer: false,             // a second stdin line is queued as its own turn
  resume: "native",         // --conversation <id>
  denyEndsTurn: false,      // headless auto-denies; the turn continues
  modelSwitch: "spawn",     // respawn with --model + --conversation
  permissionCallback: false,// no control channel on stdin; pre-allow via --settings
  mcp: "per-process",       // workspace .agents/mcp_config.json (+ stdio shim, identity via env)
  nativeTools: false,
  attachments: [],
  slashCommands: true,
  toolPolicy: true,         // --settings deny rules + a PreToolUse hook (toolPolicyArgs)
  pathRules: "tools",       // read_file / write_file deny rules + the PreToolUse hook (pathRuleArgs, hookDecision)
};

/** Name of the MCP server the shim registers under (matches gateway prompts). */
export const MCP_SERVER_NAME = "uniqlaw";

/** Claude-style tool names → agy permission rules. Raw agy rules (`command(...)`, `read_file(...)`,
 *  `write_file(...)`, `url(...)`, `mcp(...)`) pass through unchanged. agy matches commands only
 *  exactly or with `command(*)` — prefix globs like `command(git *)` do not match (M0). */
export function toAgyRule(tool: string): string | undefined {
  const t = tool.trim();
  if (/^(command|read_file|write_file|url|mcp|custom)\(.*\)$/.test(t)) return t;
  const m = t.match(/^(\w+)(?:\((.*)\))?$/);
  if (!m) return undefined;
  const [, name, arg] = m;
  switch (name!.toLowerCase()) {
    case "bash": case "shell": case "command": return `command(${arg ?? "*"})`;
    case "read": case "glob": case "grep": return `read_file(${arg ?? "*"})`;
    case "write": case "edit": case "multiedit": return `write_file(${arg ?? "*"})`;
    case "webfetch": return `url(${arg ?? "*"})`;
    default: return undefined;
  }
}

export interface PermissionArgs {
  /** `--settings` JSON (permissions.allow / deny). */
  settings: { permissions: { allow: string[]; deny?: string[] } };
  /** Extra CLI flags (e.g. --dangerously-skip-permissions, --mode plan). */
  flags: string[];
  /** Tools the policy wanted that have no agy equivalent (reported, not enforced). */
  unmapped: string[];
}

/** PermissionPolicy → agy flags. agy cannot ask an operator in headless mode, so
 *  "ask-operator" degrades to: pre-allowed list + everything else auto-denied (reported). */
export function permissionArgs(p: PermissionPolicy): PermissionArgs {
  const allow = new Set<string>([`mcp(${MCP_SERVER_NAME}/*)`]); // bus tools always reachable
  const unmapped: string[] = [];
  for (const t of p.allowTools) { const r = toAgyRule(t); if (r) allow.add(r); else unmapped.push(t); }
  const deny: string[] = [];
  for (const t of p.denyTools) { const r = toAgyRule(t); if (r) deny.push(r); else unmapped.push(t); }
  const flags: string[] = [];
  if (p.approval.mode === "auto-allow") flags.push("--dangerously-skip-permissions");
  if (p.level === "locked") flags.push("--mode", "plan");
  if (p.level === "strict") deny.push("command(*)", "url(*)");
  return { settings: { permissions: { allow: [...allow], ...(deny.length ? { deny } : {}) } }, flags, unmapped };
}

// ── Tool policy (SessionSpec.toolPolicy) ─────────────────────────────────────
// Checked on agy 1.5.25 with headless runs: deny rules beat allow rules (`mcp(*)` deny also blocks an
// `mcp(uniqlaw/*)` allow) and hold under --dangerously-skip-permissions and in subagents; file rules match a
// directory (`dir/` relative to a workspace root, or an absolute dir) but not `dir/**`; `search_web`,
// subagents and other tools have no rule kind, so a workspace `.agents/hooks.json` PreToolUse hook (also
// verified, its "allow" keeps the rules) denies them by name. An action without a rule that would need a
// prompt is auto-denied and ends the headless turn, so the hook denies foreign MCP servers softly first.

/** agy built-in tools by group (init `tools` of agy 1.5.25). A tool is allowed only if all its groups are:
 *  browser tools drive a real browser and run page JS (web + bash). Unlisted tools: off in allow mode. */
export const AGY_TOOL_GROUPS: Record<string, ToolGroup[]> = {
  ...Object.fromEntries(["read_file", "view_file", "list_dir", "find_by_name", "grep_search", "codebase_search", "view_code_item", "search_files", "read_many_files"].map((t) => [t, ["files.read"]])),
  ...Object.fromEntries(["write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit"].map((t) => [t, ["files.write"]])),
  ...Object.fromEntries(["run_command", "command_status", "send_command_input", "read_terminal", "notebook_execution", "manage_task"].map((t) => [t, ["bash"]])),
  ...Object.fromEntries(["search_web", "read_url_content"].map((t) => [t, ["web"]])),
  ...Object.fromEntries(["open_browser_url", "read_browser_page", "list_browser_pages", "execute_browser_javascript", "capture_browser_screenshot",
    "capture_browser_console_logs", "click_browser_pixel"].map((t) => [t, ["web", "bash"]])),
  browser_subagent: ["web", "bash", "agents"],
  ...Object.fromEntries(["invoke_subagent", "define_subagent", "manage_subagents", "run_workflow", "swarm", "send_message", "generate_image"].map((t) => [t, ["agents"]])),
  schedule: ["cron"],
  ask_question: ["chat"],
};

/** Turn plumbing, never denied (no side effects; permission asks are auto-denied headless anyway). */
const AGY_INTERNAL_TOOLS = new Set(["finish", "wait", "wait_5_seconds", "update_steps", "list_permissions", "ask_permission", "ask_custom_permission"]);
/** Tools that reach an MCP server named in their `ServerName` argument. */
const AGY_MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"]);

/** What the PreToolUse hook needs (written next to hooks.json): the tool policy and/or the session's path rules
 *  (settings.pathRules that apply to it, in order). */
export interface AgyHookPolicy { policy?: ToolPolicy; pathRules?: PathRule[]; cwd: string }

/** Tools that change the files their path arguments name (model-facing names of agy 1.5.30 + init names). */
const AGY_WRITE_TOOLS = new Set(Object.entries(AGY_TOOL_GROUPS).filter(([, g]) => g.includes("files.write")).map(([t]) => t));

/** PreToolUse decision for one agy tool call (`toolCall` of the hook payload). */
export function hookDecision(h: AgyHookPolicy, call: { name?: string; args?: Record<string, unknown> }): { decision: "allow" | "deny"; reason?: string } {
  const name = String(call.name ?? "");
  const args = call.args ?? {};
  if (AGY_INTERNAL_TOOLS.has(name)) return { decision: "allow" };
  // settings.pathRules (docs §20.7): the rules themselves, so exceptions and files created later hold too.
  if (h.pathRules?.length) {
    const writes = AGY_WRITE_TOOLS.has(name);
    for (const p of pathArgs(args)) {
      const acc = pathAccess(h.pathRules, p, h.cwd);
      if (acc === "none") return { decision: "deny", reason: `Blocked by settings.pathRules: ${p} is not accessible here.` };
      if (writes && acc === "read") return { decision: "deny", reason: `Blocked by settings.pathRules: ${p} is read-only here.` };
    }
  }
  return h.policy ? policyDecision(h.policy, name, args) : { decision: "allow" };
}

function policyDecision(policy: ToolPolicy, name: string, args: Record<string, unknown>): { decision: "allow" | "deny"; reason?: string } {
  const deny = (why: string) => ({ decision: "deny" as const, reason: `Blocked by this conversation's tool policy: ${why}.` });
  if (name.startsWith("browser_") && !AGY_TOOL_GROUPS[name]) return policyDecision(policy, "open_browser_url", args);
  if (AGY_MCP_TOOLS.has(name)) {
    const server = args.ServerName;
    return server === MCP_SERVER_NAME ? { decision: "allow" } : deny(`MCP server ${typeof server === "string" ? `"${server}"` : "(none)"} is off (only ${MCP_SERVER_NAME})`);
  }
  const groups = AGY_TOOL_GROUPS[name];
  if (!groups) return policy.mode === "deny" ? { decision: "allow" } : deny(`${name} is not in a granted tool group`);
  const off = groups.filter((g) => !groupAllowed(policy, g));
  if (off.length) return deny(`${name} needs ${off.join(", ")}`);
  return { decision: "allow" };
}

/** Rule kinds each group stands for (agy 1.5.25: read_url / execute_url are the URL kinds). */
const GROUP_RULES: Partial<Record<ToolGroup, string[]>> = {
  bash: ["command(*)"], "files.write": ["write_file(*)"], "files.read": ["read_file(*)"], web: ["read_url(*)"],
};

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

/** Add the session's path rules to profile- or policy-derived args (deny rules beat allow rules in agy). */
export function withPathRules<T extends PermissionArgs>(args: T, r: SessionPathRules | undefined): T {
  const extra = pathRuleArgs(r);
  if (!extra.length) return args;
  const deny = [...new Set([...(args.settings.permissions.deny ?? []), ...extra])];
  return { ...args, settings: { ...args.settings, permissions: { ...args.settings.permissions, deny } } };
}

/** Narrow profile-derived args to a tool policy: deny rules for every denied group, no MCP
 *  server but UniQlaw's, and no --dangerously-skip-permissions (it would approve MCP servers we cannot list for a
 *  deny rule); an auto-allow profile gets allow rules for the granted groups instead. */
export function toolPolicyArgs(base: PermissionArgs, policy: ToolPolicy, cwd: string): PermissionArgs & { hook: AgyHookPolicy } {
  const skip = base.flags.includes("--dangerously-skip-permissions");
  const flags = base.flags.filter((f) => f !== "--dangerously-skip-permissions");
  const isForeignMcp = (r: string) => /^mcp\(/.test(r) && !r.startsWith(`mcp(${MCP_SERVER_NAME}/`);
  const allow = new Set(base.settings.permissions.allow.filter((r) => !isForeignMcp(r)));
  const deny = new Set(base.settings.permissions.deny ?? []);
  for (const [g, rules] of Object.entries(GROUP_RULES) as [ToolGroup, string[]][]) {
    for (const r of rules) (groupAllowed(policy, g) ? (skip ? allow : undefined) : deny)?.add(r);
  }
  // execute_url = acting on a page (browser): needs web and bash, like the browser tools.
  (groupAllowed(policy, "web") && groupAllowed(policy, "bash") ? (skip ? allow : undefined) : deny)?.add("execute_url(*)");
  const abs = resolve(cwd);
  for (const r of deny) allow.delete(r);
  return { settings: { permissions: { allow: [...allow], deny: [...deny] } }, flags, unmapped: base.unmapped, hook: { policy, cwd: abs } };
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
  return `⚠️ Blocked by the permission policy (agy cannot ask for approval in headless mode): ${list}. Add a matching rule to the profile's permissions.allowTools to allow it.`;
}
