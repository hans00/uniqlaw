// Pure mappings: permission rules (docs §10.5) → opencode permission ruleset, model strings, error codes, isolated
// config/env.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  TOOL_GROUPS, pathPatterns, specPath, type ParsedRule, type PermissionPolicy, type RuleTool, type SessionSpec, type ToolGroup, type ToolPolicy,
} from "@uniqlaw/core";
import { envFor, type ResolvedCredential } from "@uniqlaw/credentials";
import { nativeAction, worktreeOf, worktreeRelative, type PermissionRule, type PluginInput } from "./native-rules.ts";

export { nativeAction, wildcardMatch, worktreeOf, worktreeRelative, type PermissionRule, type PluginInput } from "./native-rules.ts";


/** UniQlaw/Claude-style tool names → opencode permission ids. */
const TOOL_ALIASES: Record<string, string> = {
  bash: "bash", shell: "bash", edit: "edit", write: "edit", multiedit: "edit", notebookedit: "edit",
  webfetch: "webfetch", websearch: "websearch", read: "read", glob: "glob", grep: "grep", list: "list", ls: "list",
  task: "task", todowrite: "todowrite",
};
export const toOpencodePermission = (tool: string) => TOOL_ALIASES[tool.toLowerCase().replace(/[^a-z]/g, "")] ?? tool.toLowerCase();

/** opencode permission ids per UniQlaw tool group (the ids its built-in tools ask under). */
export const OPENCODE_GROUP_PERMISSIONS: Partial<Record<ToolGroup, string[]>> = {
  web: ["webfetch", "websearch", "codesearch"],
  "files.read": ["read", "glob", "grep", "list", "lsp"],
  "files.write": ["edit"],
  bash: ["bash"],
  agents: ["task", "skill"],
  chat: ["todowrite", "todoread", "question"],
};

/** opencode permission ids per rule tool (docs §10.5). Read path rules bind `read` / `list` (they ask with the
 *  path); grep / glob ask with their search pattern, so only whole-tool Read rules reach them (the plugin checks
 *  their search root and filters their results). */
const RULE_IDS: Partial<Record<RuleTool, string[]>> = {
  Read: ["read", "glob", "grep", "list", "lsp"],
  Edit: ["edit"],
  Bash: ["bash"],
  WebFetch: ["webfetch"],
  WebSearch: ["websearch", "codesearch"],
  Agent: ["task", "skill"],
};
const PATH_IDS: Partial<Record<RuleTool, string[]>> = { Read: ["read", "list"], Edit: ["edit"] };

/** opencode tools `default` / no match never makes ask (they don't change anything; what a subagent does is asked about on its
 *  own), as pi's read-only tools and Claude Code's reads. */
export const OPENCODE_QUIET_IDS = ["read", "glob", "grep", "list", "lsp", "todowrite", "todoread", "question", "task", "skill"];
/** opencode's own permission ids with "_" that a `*_*` (other MCP servers' tools) rule also matches. */
const BUILTIN_UNDERSCORE_IDS = ["external_directory", "doom_loop"];

/** A Read / Edit specifier → opencode patterns: relative to the worktree (as opencode asks), `**` as `*` (which spans
 *  "/" there), and the path's contents too (a pattern covers what is under it). */
export function pathSpecPatterns(spec: string, cwd: string, worktree: string, dirScope?: string[]): string[] {
  const out = new Set<string>();
  for (const p of pathPatterns(spec, { cwd, ...(dirScope ? { dirScope } : {}) })) {
    const raw = p.replace(/(\/\*\*)+$/, "").replace(/\/+$/, "") || "/";
    const rel = worktreeRelative(worktree, specPath(raw, cwd)).replace(/\*\*/g, "*");
    const base = rel === "" ? "*" : rel;
    out.add(base);
    if (base !== "*") out.add(`${base}/*`);
  }
  return [...out];
}

/** A Bash specifier as an opencode command pattern (`git push:*` → `git push *`). */
const commandPattern = (spec: string) => spec.replace(/\s+/g, " ").trim().replace(/:\*$/, " *");
/** opencode's MCP tool ids: `<server>_<tool>`, each part with what isn't [A-Za-z0-9_-] as "_". */
const mcpId = (s: string) => s.replace(/[^A-Za-z0-9_*-]/g, "_");

export interface PermissionRulesOptions {
  /** UniQlaw's MCP server name in opencode's config (its tools are `<name>_<tool>`). */
  mcpServerName?: string;
  /** SessionSpec.toolPolicy (derived from the same rules): `mcp` false cuts the user's own MCP servers. */
  toolPolicy?: ToolPolicy;
  /** The session's cwd, for path rules (patterns are relative to its worktree). */
  cwd?: string;
}

/**
 * The session's rules in opencode's form (docs §10.5). opencode evaluates its rules last-match-wins, as UniQlaw does,
 * so the table translates in order: everything asked first (except tools that never change anything), then each rule
 * where opencode can name what it covers (whole tools, paths, commands, MCP servers and tools); `default` is asked.
 * What opencode asks about goes to core's gate, which applies the whole table again (then the judge, the operator);
 * the plugin (path-rules-plugin.ts) refuses denied calls before they run. So that a narrower `default` or deny is
 * never skipped: a tool with command or domain rules (which opencode can't match the way UniQlaw does: wrappers,
 * unreadable lines) is never allowed natively, it asks and core decides.
 */
export function permissionRules(p: PermissionPolicy, o: PermissionRulesOptions = {}): PermissionRule[] {
  const mcpServerName = o.mcpServerName ?? "uniqlaw";
  const cwd = o.cwd ?? process.cwd();
  const worktree = worktreeOf(cwd);
  const r = (permission: string, action: PermissionRule["action"], pattern = "*"): PermissionRule => ({ permission, pattern, action });
  const base = (id: string): PermissionRule["action"] => OPENCODE_QUIET_IDS.includes(id) ? "allow" : "ask";
  // Command / domain rules: opencode matches its own split of the command (no wrappers unwrapped) and the raw URL.
  const noNativeAllow = new Set<string>();
  for (const x of p.rules) {
    if (x.spec && x.tool === "Bash") noNativeAllow.add("bash");
    if (x.spec && x.tool === "WebFetch") noNativeAllow.add("webfetch");
  }
  /** A rule on every tool: `allow` leaves the tools in noNativeAllow asking. */
  const star = (action: PermissionRule["action"]): PermissionRule[] =>
    [r("*", action), ...(action === "allow" ? [...noNativeAllow].map((id) => r(id, "ask")) : [])];
  const askBlock = (): PermissionRule[] => [r("*", "ask"), ...OPENCODE_QUIET_IDS.map((id) => r(id, "allow"))];
  const rules: PermissionRule[] = [...askBlock()];
  const push = (id: string, action: PermissionRule["action"] | "default", pattern = "*") => {
    let a = action === "default" ? base(id) : action;
    if (a === "allow" && noNativeAllow.has(id)) a = "ask";
    rules.push(r(id, a, pattern));
  };
  // The user's MCP servers' tools (`<server>_<tool>`): opencode's own ids with "_" are restated after a rule on them.
  const mcpAll = (action: PermissionRule["action"] | "default") => {
    const keep = BUILTIN_UNDERSCORE_IDS.map((id) => r(id, nativeAction(rules, id, "*")));
    rules.push(r("*_*", action === "default" ? base("*_*") : action), ...keep);
  };
  const uniqlaw: PermissionRule[] = [];
  for (const x of p.rules) translate(x);
  function translate(x: ParsedRule) {
    if (x.tool === "*") {
      if (x.action === "default") rules.push(...askBlock());
      else rules.push(...star(x.action));
      return;
    }
    if (x.tool === "UniQlaw") {
      // UniQlaw's own tools: `default` never makes them ask (the gateway holds their deny rules too).
      const a = x.action === "default" ? "allow" : x.action;
      const g = x.spec && (TOOL_GROUPS as Record<string, { mcp: string[] }>)[x.spec];
      const names = !x.spec ? ["*"] : g ? g.mcp : [x.spec];
      for (const n of names) uniqlaw.push(r(`${mcpServerName}_${n}`, a));
      return;
    }
    if (x.tool === "Mcp") {
      if (!x.spec) return mcpAll(x.action);
      const [srv, tool] = x.spec.split("/", 2);
      push(`${mcpId(srv!)}_${tool === undefined ? "*" : mcpId(tool)}`, x.action);
      return;
    }
    if (!x.spec) { for (const id of RULE_IDS[x.tool] ?? []) push(id, x.action); return; }
    if (x.tool === "Read" || x.tool === "Edit") {
      const pats = pathSpecPatterns(x.spec, cwd, worktree, p.dirScope);
      for (const id of PATH_IDS[x.tool]!) for (const pat of pats) push(id, x.action, pat);
      return;
    }
    if (x.tool === "Bash") { push("bash", x.action, commandPattern(x.spec)); return; }
    if (x.tool === "WebFetch") {
      const host = x.spec.slice("domain:".length).toLowerCase();
      for (const pat of [`*://${host}`, `*://${host}/*`, `*://${host}:*`]) push("webfetch", x.action, pat);
    }
  }
  // Safety net: the tool policy core derived from the same rules (the user's MCP servers off unless it keeps them).
  if (o.toolPolicy && !o.toolPolicy.mcp) mcpAll("deny");
  // UniQlaw's tools: the gateway lists only what the rules let through; they are never asked about.
  rules.push(r(`${mcpServerName}_*`, "allow"), ...uniqlaw);
  return rules;
}

/** The rules plugin (path-rules-plugin.ts) as a file URL for the config's `plugin` list. */
export const pathRulesPluginUrl = () => pathToFileURL(resolve(import.meta.dir, "path-rules-plugin.ts")).href;

export function parseModel(model: string | undefined, fallbackProvider = "opencode"): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const i = model.indexOf("/");
  return i > 0 ? { providerID: model.slice(0, i), modelID: model.slice(i + 1) } : { providerID: fallbackProvider, modelID: model };
}

/** opencode error object → turn_end.error code (typed when recognisable). */
export function errorCode(err: unknown): string {
  const e = (err ?? {}) as { name?: string; data?: { message?: string; statusCode?: number; isRetryable?: boolean } };
  const msg = `${e.name ?? ""} ${e.data?.message ?? ""} ${typeof err === "string" ? err : ""}`;
  if (e.data?.statusCode === 429 || /rate.?limit|too many requests|429/i.test(msg)) return "rate_limit";
  if (/quota|usage limit|insufficient.?(credit|balance|funds)|billing/i.test(msg)) return "usage_limit";
  if (e.name === "ProviderAuthError" || e.data?.statusCode === 401 || /unauthori[sz]ed|invalid api key|auth/i.test(msg)) return "auth";
  return (e.data?.message ?? e.name ?? JSON.stringify(err ?? "error")).slice(0, 300);
}

export interface IsolationOptions {
  stateDir: string;
  /** Load the user's ~/.config/opencode (MCP servers, agents, plugins, …). Default true (false with an alternate-account home). */
  userConfig: boolean;
  /** Use the user's ~/.local/share/opencode (provider logins, session history). Default true (false with an alternate-account home). */
  userData: boolean;
}

/** Stable per-credential home so sessions persist across serve restarts (resume). */
export function homeFor(stateDir: string, cred: ResolvedCredential | undefined): string {
  if (cred?.kind === "provider-login" && cred.home) return cred.home;
  const key = cred ? createHash("sha256").update(JSON.stringify({ kind: cred.kind, ...("baseUrl" in cred ? { b: cred.baseUrl } : {}) })).digest("hex").slice(0, 10) : "default";
  return join(stateDir, "opencode", key);
}

/** env for one `opencode serve` (never the daemon's full env). */
export function serveEnv(spec: SessionSpec, cred: ResolvedCredential | undefined, iso: IsolationOptions, configContent: object): Record<string, string> {
  const base: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "USER", "TMPDIR", "TERM", "XDG_CACHE_HOME"]) if (process.env[k]) base[k] = process.env[k]!;
  const home = homeFor(iso.stateDir, cred);
  const env: Record<string, string> = {
    ...base, ...spec.env, ...(cred ? envFor(cred) : {}),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configContent),
    // For the rules plugin (path-rules-plugin.ts): the whole table, decided live before every tool call.
    UNIQLAW_RULES: JSON.stringify(pluginInput(spec)),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  if (!iso.userData) {
    // Sessions + auth live here (stable per credential → resume across serve restarts).
    env.XDG_DATA_HOME = join(home, "data");
    env.XDG_STATE_HOME = join(home, "state");
  }
  if (!iso.userConfig) env.XDG_CONFIG_HOME = join(home, "config");
  return env;
}

const globRe = (g: string) => new RegExp(`^${g.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
/** Does rule b match everything rule a matches (a permission glob over a's id, a pattern glob over a's pattern)? */
const covers = (b: PermissionRule, a: PermissionRule) => globRe(b.permission).test(a.permission) && globRe(b.pattern).test(a.pattern);

/** Rules → opencode's config form ({ id: action } or { id: { pattern: action } }). opencode keeps the config's key
 *  order and matches last-wins across all keys, but a key appears once, so a list that comes back to an id after a
 *  wildcard key (e.g. external_directory after "*_*") can't be written as is. Rules a later rule fully covers are
 *  dropped first (they never decide anything); then each id goes where its last rule was, its patterns in the order
 *  of their last rules. That is the same rule set as long as wildcard-permission rules use the "*" pattern, which
 *  permissionRules keeps to: a surviving rule a wildcard key matches then comes before that key. */
export function permissionConfig(rules: PermissionRule[]): Record<string, string | Record<string, string>> {
  const live = rules.filter((a, i) => !rules.slice(i + 1).some((b) => covers(b, a)));
  const out = new Map<string, Map<string, string>>();
  for (const r of live) {
    const m = out.get(r.permission) ?? new Map<string, string>();
    out.delete(r.permission);
    out.set(r.permission, m);
    m.delete(r.pattern);
    m.set(r.pattern, r.action);
  }
  return Object.fromEntries([...out].map(([k, v]) => [k, v.size === 1 && v.has("*") ? v.get("*")! : Object.fromEntries(v)]));
}

export function pluginInput(spec: SessionSpec): PluginInput {
  const p = spec.profile.permissions;
  return { cwd: spec.cwd, ...(p.dirScope ? { dirScope: p.dirScope } : {}), rules: p.rules };
}

/** The session's opencode rules, the same in the config (OPENCODE_CONFIG_CONTENT: subagents too) and on the session
 *  (POST / PATCH /session: evaluated after the config's, so the user's own config can't reopen anything). */
export function sessionPermissionRules(spec: SessionSpec): PermissionRule[] {
  return permissionRules(spec.profile.permissions, { mcpServerName: "uniqlaw", cwd: spec.cwd, ...(spec.toolPolicy ? { toolPolicy: spec.toolPolicy } : {}) });
}

export function configContent(spec: SessionSpec, model?: string): object {
  const cfg: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    permission: permissionConfig(sessionPermissionRules(spec)),
    // The rules plugin checks every tool call live (docs §10.5).
    plugin: [pathRulesPluginUrl()],
  };
  if (model) cfg.model = model;
  if (spec.mcp) cfg.mcp = { uniqlaw: { type: "remote", url: spec.mcp.url, enabled: true, oauth: false } };
  return cfg;
}
