// Pure mappings: PermissionPolicy → opencode permission ruleset, model strings,
// error codes, isolated config/env.
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { groupAllowed, type PermissionPolicy, type SessionPathRules, type SessionSpec, type ToolGroup, type ToolPolicy } from "@uniqlaw/core";
import { envFor, type ResolvedCredential } from "@uniqlaw/credentials";

export interface PermissionRule { permission: string; pattern: string; action: "allow" | "ask" | "deny" }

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

/** Rules are evaluated last-match-wins by opencode, so specific allow/deny go after the level defaults, and a
 *  channel's tool policy (SessionSpec.toolPolicy) after those: what it doesn't grant is denied whatever the level. */
export function permissionRules(p: PermissionPolicy, mcpServerName = "uniqlaw", policy?: ToolPolicy, pathRules?: SessionPathRules & { cwd?: string }): PermissionRule[] {
  const r = (permission: string, action: PermissionRule["action"], pattern = "*"): PermissionRule => ({ permission, pattern, action });
  const rules: PermissionRule[] = [];
  const granted = (Object.keys(OPENCODE_GROUP_PERMISSIONS) as ToolGroup[]).filter((g) => groupAllowed(policy, g));
  // Allow mode: nothing but the granted groups' tools (no other MCP server, no plugin tool); the granted ones start
  // allowed, as opencode's own defaults are, and the level rules below can still make them ask.
  const allowModeBase = () => {
    rules.push(r("*", "deny"));
    for (const g of granted) for (const id of OPENCODE_GROUP_PERMISSIONS[g]!) rules.push(r(id, "allow"));
  };
  if (policy?.mode === "allow") allowModeBase();
  const allowAll = p.level === "unrestricted" && p.approval.mode === "auto-allow";
  switch (p.level) {
    case "locked":
      rules.push(r("bash", "deny"), r("edit", "deny"), r("webfetch", "deny"), r("websearch", "deny"), r("task", "deny"));
      break;
    case "strict":
      rules.push(r("bash", "deny"), r("webfetch", "deny"), r("websearch", "deny"), r("edit", "ask"));
      break;
    case "moderate":
      rules.push(r("bash", "ask"), r("edit", "ask"), r("webfetch", "ask"), r("websearch", "ask"));
      break;
    case "unrestricted":
      rules.push(...(allowAll ? [r("*", "allow")] : [r("bash", "ask"), r("edit", "ask"), r("webfetch", "ask")]));
      break;
  }
  // An unrestricted auto-allow profile allowed "*" just above: restate allow mode's "nothing else" right after it,
  // before the profile's own allow/deny lists, so its denyTools still win.
  if (policy?.mode === "allow" && allowAll) allowModeBase();
  if (p.level !== "unrestricted" || !allowAll) {
    // Leaving the project dir needs approval (or is denied when locked).
    rules.push(r("external_directory", p.level === "locked" ? "deny" : "ask"));
  }
  // The profile's allowTools can't reopen what the channel policy closes: under a policy only ids of granted groups
  // (and, in deny mode, ids no group names) are re-allowed.
  const policyPermits = (id: string) => {
    if (!policy) return true;
    const g = (Object.entries(OPENCODE_GROUP_PERMISSIONS) as [ToolGroup, string[]][]).find(([, ids]) => ids.includes(id))?.[0];
    return g ? granted.includes(g) : policy.mode === "deny";
  };
  for (const t of p.allowTools) { const id = toOpencodePermission(t); if (policyPermits(id)) rules.push(r(id, "allow")); }
  for (const t of p.denyTools) rules.push(r(toOpencodePermission(t), "deny"));
  if (policy) {
    for (const [g, ids] of Object.entries(OPENCODE_GROUP_PERMISSIONS) as [ToolGroup, string[]][]) {
      if (!granted.includes(g)) for (const id of ids) rules.push(r(id, "deny"));
    }
    // Other MCP servers' tools (`<server>_<tool>`, the user's own servers) are cut by any policy; the uniqlaw rule
    // at the end lets UniQlaw's back in. Built-in ids with "_" are re-stated after it.
    if (policy.mode === "deny") {
      rules.push(r("*_*", "deny"));
      const ext = rules.findLast((x) => x.permission === "external_directory");
      if (ext) rules.push(ext);
    }
  }
  // settings.pathRules (docs §20.7), compiled: deny patterns for the tools that name a path.
  for (const pat of pathPatterns(pathRules)) {
    for (const id of pat.access === "none" ? ["read", "list", "edit"] : ["edit"]) rules.push(r(id, "deny", pat.pattern));
  }
  // UniQlaw bus tools never need approval (they are the agent's own control plane).
  rules.push(r(`${mcpServerName}_*`, "allow"));
  return rules;
}

/** The git worktree root opencode matches path patterns against (the nearest .git above cwd), else "/". */
function worktreeOf(cwd: string): string {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return "/";
  }
}

/** Compiled path rules → opencode patterns: the path relative to the worktree (as opencode matches it; "*" spans
 *  "/"), plus "/*" for a directory's contents. */
export function pathPatterns(r: (SessionPathRules & { cwd?: string }) | undefined): { pattern: string; access: "none" | "read" }[] {
  if (!r?.compiled.length) return [];
  const out: { pattern: string; access: "none" | "read" }[] = [];
  const wt = worktreeOf(r.cwd ?? "/");
  for (const c of r.compiled) {
    const rel = relative(wt, c.path).split(sep).join("/");
    const base = rel && !rel.startsWith("..") ? rel : c.path;
    for (const p of c.dir ? [base, `${base}/*`] : [base]) out.push({ pattern: p, access: c.access });
  }
  return out;
}

/** The path-rules plugin (path-rules-plugin.ts) as a file URL for the config's `plugin` list. */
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
    // For the path-rules plugin (path-rules-plugin.ts): the full rules, so files created after start are covered too.
    ...(spec.pathRules ? { UNIQLAW_PATH_RULES: JSON.stringify({ cwd: spec.cwd, rules: spec.pathRules.rules }) } : {}),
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

export function configContent(spec: SessionSpec, model?: string): object {
  const cfg: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    permission: permissionConfig(permissionRules(spec.profile.permissions, "uniqlaw", spec.toolPolicy, spec.pathRules && { ...spec.pathRules, cwd: spec.cwd })),
  };
  if (spec.pathRules) cfg.plugin = [pathRulesPluginUrl()];
  if (model) cfg.model = model;
  if (spec.mcp) cfg.mcp = { uniqlaw: { type: "remote", url: spec.mcp.url, enabled: true, oauth: false } };
  return cfg;
}
