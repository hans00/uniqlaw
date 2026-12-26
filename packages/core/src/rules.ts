// Permission rules (docs §10.5): one ordered table of `Tool(specifier)` rules with an action, the same on every
// provider. Of the rules that apply to a session, the last one matching a request decides: allow or deny. `default`
// or no match: what the agent would ask about goes to the judge (when one is set), then the operator.
import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { TOOL_GROUPS, nativeToolGroups, splitDriverTool, type ToolGroup, type ToolPolicy } from "./channel-policy.ts";
import { analyzeShell, shellQuote, type ShellDialect } from "./shell.ts";
import { normalizePath, pathMatches } from "./path-rules.ts";

export type RuleAction = "allow" | "deny" | "default";
/** `a2a-trusted`: an inbound A2A conversation of a caller the operator vouches for; scopes naming `a2a` match it too. */
export type ScopeKind = "chat" | "a2a" | "a2a-trusted" | "cron" | "worker";
export interface RuleScope { channels?: string[]; kinds?: ScopeKind[]; profiles?: string[] }

/** A rule as written in permissions.json. */
export interface PermissionRule { rule: string; action: RuleAction; scope?: RuleScope; strict?: boolean }

/** UniQlaw's tool names (docs §10.5): every provider's tools map onto these. */
export const RULE_TOOLS = ["Read", "Edit", "Bash", "WebFetch", "WebSearch", "Agent", "Mcp", "UniQlaw", "*"] as const;
export type RuleTool = (typeof RULE_TOOLS)[number];

export interface ParsedRule {
  tool: RuleTool; spec?: string; action: RuleAction; strict: boolean; source: string;
  /** From the level's preset (not the table): providers enforce the level their own way, so it never needs a capability. */
  preset?: boolean;
}

/** A request in UniQlaw's terms: the tool, and what its specifiers are matched against. */
export interface RuleRequest {
  tool: RuleTool | undefined;
  /** Read / Edit: the paths it names. */
  paths?: string[];
  /** Bash: the commands it runs (raw; split into simple commands here). */
  commands?: string[];
  /** WebFetch: the URL. */
  url?: string;
  /** Mcp: `server/tool`; UniQlaw: the tool name. */
  name?: string;
  /** UniQlaw: the tool's group. */
  group?: string;
}

const CANON = new Map(RULE_TOOLS.map((t) => [t.toLowerCase(), t]));

/** `Tool` or `Tool(specifier)` → parsed; throws on a tool UniQlaw doesn't know. `//abs` (Claude Code's absolute path) is
 *  read as `/abs`. */
export function parseRule(r: Pick<PermissionRule, "rule" | "action" | "strict">): ParsedRule {
  const m = /^\s*([^()\s]+)\s*(?:\((.*)\))?\s*$/.exec(r.rule);
  const tool = m && CANON.get(m[1]!.toLowerCase());
  if (!m || !tool) throw new Error(`rule "${r.rule}": expected Tool or Tool(specifier) with Tool one of ${RULE_TOOLS.join(", ")}`);
  let spec: string | undefined = m[2]?.trim();
  if (spec === "" || spec === "*" || spec === "**") spec = undefined;
  if (spec && (tool === "Read" || tool === "Edit") && spec.startsWith("//")) spec = spec.slice(1);
  if (spec && (tool === "WebSearch" || tool === "Agent" || tool === "*")) throw new Error(`rule "${r.rule}": ${tool} takes no specifier`);
  if (spec && tool === "WebFetch" && !spec.startsWith("domain:")) throw new Error(`rule "${r.rule}": WebFetch takes domain:<host>`);
  return { tool, ...(spec ? { spec } : {}), action: r.action, strict: !!r.strict, source: `${r.action} ${r.rule}` };
}

/** Does a session-key prefix match (as bindings.channels: the whole key, or a prefix ending at ":")? */
function keyMatches(prefix: string, key: string): boolean {
  if (prefix.endsWith(":")) return key.startsWith(prefix);
  return key === prefix || key.startsWith(`${prefix}:`);
}

export function scopeMatches(sc: RuleScope | undefined, s: { channelKey: string; kind: ScopeKind; profile: string }): boolean {
  if (!sc) return true;
  if (sc.kinds?.length && !sc.kinds.includes(s.kind) && !(s.kind === "a2a-trusted" && sc.kinds.includes("a2a"))) return false;
  if (sc.profiles?.length && !sc.profiles.includes(s.profile)) return false;
  if (sc.channels?.length && !sc.channels.some((p) => keyMatches(p, s.channelKey))) return false;
  return true;
}

// ── requests ──────────────────────────────────────────────────────────────

const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const strs = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Path-like arguments of a tool call (path, file_path, filePath, dir, directory, cwd, uri, notebook_path, …). */
export function pathArgs(input: unknown): string[] {
  const out: string[] = [];
  const o = obj(input);
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) {
    if (/path|file|dir|directory|^cwd$|uri/i.test(k) && !/pattern|glob|content|text/i.test(k)) out.push(...strs(v).filter(Boolean));
  }
  const meta = obj(o.metadata);
  if (typeof meta?.filepath === "string") out.push(meta.filepath);
  return out;
}

/** Shell command lines of a tool call (command, codex argv, CommandLine, cmd, …). */
export function commandArgs(input: unknown): string[] {
  const o = obj(input);
  if (!o) return typeof input === "string" ? [input] : [];
  const out: string[] = [];
  if (typeof o.command === "string") out.push(o.command);
  else if (Array.isArray(o.command)) out.push(strs(o.command).map(shellQuote).join(" ")); // codex argv
  out.push(...strs(o.patterns)); // opencode
  if (typeof o.CommandLine === "string") out.push(o.CommandLine);
  if (typeof o.cmd === "string") out.push(o.cmd);
  const meta = obj(o.metadata);
  if (typeof meta?.command === "string") out.push(meta.command);
  return out.filter((c) => c.trim());
}

function urlArg(input: unknown): string | undefined {
  const o = obj(input);
  for (const k of ["url", "Url", "URL", "uri"]) if (typeof o?.[k] === "string") return o[k] as string;
  return undefined;
}

const MCP_GROUP = new Map<string, ToolGroup>();
for (const [g, d] of Object.entries(TOOL_GROUPS) as [ToolGroup, (typeof TOOL_GROUPS)[ToolGroup]][]) for (const t of d.mcp) MCP_GROUP.set(t, g);
const UNIQLAW_GROUPS = new Set<ToolGroup>(["chat", "memory", "cron", "apps", "worker", "xsession", "notify", "config"]);

/** A provider's tool call → a request in UniQlaw's terms. `tool` undefined = a tool UniQlaw can't name (an
 *  extension's): only `*` rules match it. MCP tools in Claude Code's naming (`mcp__<server>__<tool>`). */
export function ruleRequest(tool: string, input: unknown): RuleRequest {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    // A GUI driver's tool, served by UniQlaw's gateway as `<driver>__<tool>` (docs §18.5): an MCP server of its own here.
    const driver = mcp[1] === "uniqlaw" ? splitDriverTool(mcp[2]!) : undefined;
    if (driver) return { tool: "Mcp", name: `${driver.driver}/${driver.tool}` };
    if (mcp[1] === "uniqlaw") {
      const g = MCP_GROUP.get(mcp[2]!);
      return { tool: g === "agents" ? "Agent" : "UniQlaw", name: mcp[2]!, ...(g ? { group: g } : {}) };
    }
    return { tool: "Mcp", name: `${mcp[1]}/${mcp[2]}` };
  }
  const groups = nativeToolGroups(tool);
  const t = tool.toLowerCase();
  if (groups.includes("bash")) return { tool: "Bash", commands: commandArgs(input) };
  if (groups.includes("files.write")) return { tool: "Edit", paths: [...pathArgs(input), ...strs(obj(input)?.patterns)] }; // opencode edit: patterns
  if (groups.includes("files.read")) return { tool: "Read", paths: pathArgs(input) };
  if (groups.includes("web")) {
    if (t.includes("search")) return { tool: "WebSearch" };
    const url = urlArg(input);
    return { tool: "WebFetch", ...(url ? { url } : {}) };
  }
  if (groups.includes("agents")) return { tool: "Agent" };
  const g = groups.find((x) => UNIQLAW_GROUPS.has(x));
  if (g) return { tool: "UniQlaw", name: tool, group: g };
  return { tool: undefined };
}

// ── matching ──────────────────────────────────────────────────────────────

/** The simple commands of a shell command line (`a && b | c` → a, b, c; wrappers, `sh -c` and substitutions
 *  unwrapped by analyzeShell). `sure` false: what runs can't be fully told (a command word from a variable, text the
 *  parser can't read): the commands found still match deny rules, but nothing is allowed by a narrower rule. */
function simpleCommands(c: string, dialect: ShellDialect): { cmds: string[]; sure: boolean } {
  const a = analyzeShell(c, dialect);
  const words = [...a.commands, ...a.remote.flatMap((r) => r.commands)].map((w) => w.join(" ").trim()).filter(Boolean);
  const sure = a.parsed && !a.unresolvable;
  // What the analyzer couldn't read: a plain split on separators too (fail closed for deny rules).
  const fallback = sure ? [] : c.split(/\|\||&&|[;&|\n]/).map((x) => x.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").replace(/^\S*\/(\S+)/, "$1").replace(/\s+/g, " ")).filter(Boolean);
  const cmds = [...new Set([...words, ...fallback])];
  return { cmds: cmds.length ? cmds : [c.replace(/\s+/g, " ").trim()], sure };
}

/** `git push *` / `git push:*` / `git push` against one simple command. */
function commandMatches(spec: string, cmd: string): boolean {
  const s = spec.replace(/\s+/g, " ").trim();
  if (s.endsWith(":*")) { const p = s.slice(0, -2).trim(); return cmd === p || cmd.startsWith(`${p} `); }
  if (s.endsWith(" *")) { const p = s.slice(0, -2).trim(); return cmd === p || cmd.startsWith(`${p} `); }
  // `*` is any text here, `/` included (a command line isn't a path).
  if (s.includes("*")) return new RegExp(`^${s.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(cmd);
  return cmd === s;
}

function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname.toLowerCase(); } catch { return undefined; }
}

function domainMatches(spec: string, host: string): boolean {
  const d = spec.slice("domain:".length).toLowerCase();
  if (d.startsWith("*.")) return host === d.slice(2) || host.endsWith(d.slice(1));
  return host === d;
}

export interface RuleContext {
  cwd: string;
  /** Extra directories `:workspace` stands for (dirScope), besides cwd. */
  dirScope?: string[];
  dialect?: ShellDialect;
}

/** `:workspace` (and `:workspace/…`) → one pattern per workspace dir. */
export function pathPatterns(spec: string, ctx: RuleContext): string[] {
  if (spec === ":workspace" || spec.startsWith(":workspace/")) {
    const rest = spec.slice(":workspace".length);
    return [ctx.cwd, ...(ctx.dirScope ?? []).map((d) => resolve(ctx.cwd, expandHome(d)))].map((d) => d + rest);
  }
  return [spec];
}

const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** One facet of a request (a path, a simple command, a host, a name): does the rule's specifier cover it? */
function specMatches(r: ParsedRule, facet: string, ctx: RuleContext): boolean {
  const spec = r.spec!;
  switch (r.tool) {
    case "Read": case "Edit": return pathPatterns(spec, ctx).some((p) => pathMatches(p, facet, ctx.cwd));
    case "Bash": return commandMatches(spec, facet);
    case "WebFetch": return domainMatches(spec, facet);
    case "Mcp": { const [srv, tool] = facet.split("/", 2); const [ss, st] = spec.split("/", 2);
      return new Bun.Glob(ss!).match(srv!) && (st === undefined || new Bun.Glob(st).match(tool ?? "")); }
    case "UniQlaw": { const [group, name] = facet.split("\0", 2); return spec === name || spec === group; }
    default: return false;
  }
}

/** The facets of a request that specifiers are matched against. `facets` undefined: none can be read (a Read without
 *  a path, raw dialog text). `sure` false: the facets found may not be all of it (a shell line the parser can't
 *  fully read). */
function facetsOf(req: RuleRequest, ctx: RuleContext): { facets?: string[]; sure: boolean } {
  switch (req.tool) {
    case "Read": case "Edit": return req.paths?.length ? { facets: req.paths.map((p) => normalizePath(p, ctx.cwd)), sure: true } : { sure: false };
    case "Bash": {
      if (!req.commands?.length) return { sure: false };
      const out: string[] = [];
      let sure = true;
      for (const c of req.commands) { const s = simpleCommands(c, ctx.dialect ?? "unknown"); out.push(...s.cmds); sure &&= s.sure; }
      return { facets: out, sure };
    }
    case "WebFetch": { const h = req.url && hostOf(req.url); return h ? { facets: [h], sure: true } : { sure: false }; }
    case "Mcp": return req.name ? { facets: [req.name], sure: true } : { sure: false };
    case "UniQlaw": return req.name ? { facets: [`${req.group ?? ""}\0${req.name}`], sure: true } : { sure: false };
    default: return { sure: false };
  }
}

const STRICTNESS: Record<RuleAction, number> = { allow: 0, default: 1, deny: 2 };

export interface Decision { action: RuleAction; rule?: ParsedRule }

/**
 * The decision of a rule list for one request: the last matching rule, per facet (each path, each simple command),
 * the strictest of the facets. A rule without a specifier matches every request of its tool. UniQlaw tools match by
 * name or by group. When the request can't be fully read (no path or command, a shell line the parser can't read),
 * a narrower rule after the deciding one may have applied: a deny with exceptions after it, or an allow with a
 * narrower deny after it, becomes `default` (left to the judge and the operator).
 */
export function decide(rules: ParsedRule[], req: RuleRequest, ctx: RuleContext): Decision {
  const applies = (r: ParsedRule) => r.tool === "*" || r.tool === req.tool;
  const { facets, sure } = facetsOf(req, ctx);
  let out: Decision | undefined;
  for (const f of facets ?? []) {
    let d: Decision = { action: "default" };
    for (const r of rules) {
      if (!applies(r)) continue;
      if (!r.spec || specMatches(r, f, ctx)) d = { action: r.action, rule: r };
    }
    if (!out || STRICTNESS[d.action] > STRICTNESS[out.action]) out = d;
  }
  if (sure && out) return out;
  // Unsure: the whole-tool decision (or what the facets found), unless a narrower rule after it could change it.
  let whole: Decision = { action: "default" };
  for (const r of rules) if (applies(r) && !r.spec) whole = { action: r.action, rule: r };
  const d = out && STRICTNESS[out.action] >= STRICTNESS[whole.action] ? out : whole;
  if (d.action === "deny" && d !== whole) return d; // a deny the facets found holds
  const after = rules.slice(whole.rule ? rules.indexOf(whole.rule) + 1 : 0).filter((r) => applies(r) && r.spec);
  if (d.action === "deny" && after.some((r) => r.action !== "deny")) return { action: "default", ...(d.rule ? { rule: d.rule } : {}) };
  const narrower = after.find((r) => r.action === "deny");
  if (d.action === "allow" && narrower) return { action: "default", rule: narrower };
  return d;
}

/** Is a tool off for every request (its last whole-tool rule denies it and no later rule makes an exception)? With
 *  `spec`: for the requests that specifier names (a UniQlaw group), other specifiers ignored. */
export function toolOff(rules: ParsedRule[], tool: RuleTool, spec?: string): boolean {
  let off = false;
  for (const r of rules) {
    if (r.tool !== tool && r.tool !== "*") continue;
    if (!r.spec) off = r.action === "deny";
    else if (spec !== undefined) { if (r.spec === spec) off = r.action === "deny"; }
    else if (r.action !== "deny") off = false;
  }
  return off;
}

/** The tool policy (groups that are off for every request) the rules amount to, for providers that remove tools
 *  natively and the MCP gateway; undefined when no group is off. A whole `deny *` makes it an allow list (tools no
 *  group names, an extension's, are off too). `mcp`: MCP servers other than UniQlaw's stay on. */
export function toolPolicyOf(rules: ParsedRule[]): ToolPolicy | undefined {
  const off = (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter((g) => groupOff(rules, g));
  let all = false;
  for (const r of rules) if (r.tool === "*" && !r.spec) all = r.action === "deny";
  const mcp = !toolOff(rules, "Mcp");
  if (all) return { mode: "allow", groups: (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter((g) => !off.includes(g)), mcp };
  if (!off.length && mcp) return undefined;
  return { mode: "deny", groups: off, mcp };
}

function groupOff(rules: ParsedRule[], g: ToolGroup): boolean {
  switch (g) {
    case "files.read": return toolOff(rules, "Read");
    case "files.write": return toolOff(rules, "Edit");
    case "bash": return toolOff(rules, "Bash");
    case "web": return toolOff(rules, "WebFetch") && toolOff(rules, "WebSearch");
    case "agents": return toolOff(rules, "Agent");
    default: return toolOff(rules, "UniQlaw", g);
  }
}

/** Absolute form of a path specifier (for compiling): relative to cwd, `~` expanded. Not for `:workspace`. */
export function specPath(spec: string, cwd: string): string {
  const p = expandHome(spec);
  return isAbsolute(p) ? p : resolve(cwd, p);
}

/** Parse a list of rules (tests, providers' own fixed rules). */
export function parseRules(list: Pick<PermissionRule, "rule" | "action" | "strict">[]): ParsedRule[] {
  return list.map(parseRule);
}
