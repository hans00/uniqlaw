// Path rules (docs §20.7): one format for every provider. `settings.pathRules` is an ordered list; of the rules
// that apply to a session (scope), the last one matching a path wins. Nothing by default.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type PathAccess = "none" | "read" | "write";
export type PathRuleKind = "chat" | "a2a" | "cron" | "worker";

export interface PathRule {
  path: string;
  access: PathAccess;
  scope?: { channels?: string[]; kinds?: PathRuleKind[]; profiles?: string[] };
  strict?: boolean;
}

/** A compiled entry: a concrete absolute path (real path) that gets `access`, and everything under it when `dir`. */
export interface CompiledPathRule { path: string; dir: boolean; access: "none" | "read" }

/** What a session gets (SessionSpec.pathRules): the rules that apply to it, in order, their compiled deny-only list,
 *  and whether any of them is strict. */
export interface SessionPathRules { rules: PathRule[]; compiled: CompiledPathRule[]; strict: boolean }

const RANK: Record<PathAccess, number> = { none: 0, read: 1, write: 2 };
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const fold = (x: string) => CASE_INSENSITIVE_FS ? x.toLowerCase() : x;

/** Does a session-key prefix match (as bindings.channels: the whole key, or a prefix ending at ":")? */
function keyMatches(prefix: string, key: string): boolean {
  if (prefix.endsWith(":")) return key.startsWith(prefix);
  return key === prefix || key.startsWith(`${prefix}:`);
}

/** Rules of `all` that apply to this session, in order. */
export function rulesFor(all: PathRule[] | undefined, s: { channelKey: string; kind: PathRuleKind; profile: string }): PathRule[] {
  return (all ?? []).filter((r) => {
    const sc = r.scope;
    if (!sc) return true;
    if (sc.kinds?.length && !sc.kinds.includes(s.kind)) return false;
    if (sc.profiles?.length && !sc.profiles.includes(s.profile)) return false;
    if (sc.channels?.length && !sc.channels.some((p) => keyMatches(p, s.channelKey))) return false;
    return true;
  });
}

/** The real path of `p` through symlinks, for a path that may not exist yet (nearest existing ancestor resolved). */
function realPathish(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) return p;
    tail.unshift(basename(head));
    head = up;
  }
  try { return join(realpathSync(head), ...tail); } catch { return p; }
}

/** A path as a tool was given it → the absolute real path it reads: a leading `@` (pi's file mention) dropped,
 *  `file://` and `~` expanded, relative to cwd, symlinks followed. */
export function normalizePath(path: string, cwd: string): string {
  let p = path.trim().replace(/^@/, "");
  if (p.startsWith("file://")) { try { p = decodeURIComponent(new URL(p).pathname); } catch {} }
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = join(homedir(), p.slice(1));
  return realPathish(resolve(cwd, p));
}

const hasGlob = (s: string) => /[*?[]/.test(s);

/** A rule's path → the absolute part before any glob, and the glob (absolute) when it has one. */
function ruleBase(rule: PathRule, cwd: string): { base: string; glob?: string } {
  // "dir/**" and "dir/" are the directory and everything under it, as a plain "dir" is.
  const raw = rule.path.replace(/(\/\*\*)+$/, "").replace(/\/+$/, "") || "/";
  const segs = raw.split("/");
  const i = segs.findIndex(hasGlob);
  if (i < 0) return { base: normalizePath(raw, cwd) };
  const fixed = segs.slice(0, i).join("/") || (raw.startsWith("/") ? "/" : ".");
  const base = normalizePath(fixed, cwd);
  return { base, glob: join(base, ...segs.slice(i)) };
}

const under = (p: string, base: string) => {
  const rel = relative(fold(base), fold(p));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

function ruleMatches(rule: PathRule, abs: string, cwd: string): boolean {
  const { base, glob } = ruleBase(rule, cwd);
  if (!glob) return under(abs, base);
  if (!under(abs, base)) return false;
  // A glob matches the path or one of its ancestors (a path covers what is under it).
  const g = new Bun.Glob(fold(glob));
  for (let p = abs; under(p, base); p = dirname(p)) {
    if (g.match(fold(p))) return true;
    if (p === base || dirname(p) === p) break;
  }
  return false;
}

/** Access to an absolute or cwd-relative path under these rules: the last matching rule, else "write". */
export function pathAccess(rules: PathRule[], path: string, cwd: string): PathAccess {
  const abs = normalizePath(path, cwd);
  let access: PathAccess = "write";
  for (const r of rules) if (ruleMatches(r, abs, cwd)) access = r.access;
  return access;
}

/** Rules → concrete deny-only entries for providers that take only deny rules. A restricted path with a more
 *  permissive rule somewhere under it is expanded into its children (as they exist now). Glob rules are expanded to
 *  the paths they match now. */
export function compilePathRules(rules: PathRule[], cwd: string, maxEntries = 2000): CompiledPathRule[] {
  const out: CompiledPathRule[] = [];
  const seen = new Set<string>();
  const bases = rules.map((r) => ruleBase(r, cwd));
  const roots = new Set<string>();
  for (const [i, r] of rules.entries()) {
    if (r.access === "write") continue;
    const b = bases[i]!;
    if (!b.glob) { roots.add(b.base); continue; }
    if (!existsSync(b.base)) continue;
    const g = new Bun.Glob(relative(b.base, b.glob));
    for (const m of g.scanSync({ cwd: b.base, onlyFiles: false, dot: true })) { roots.add(join(b.base, m)); if (roots.size > maxEntries) break; }
  }
  const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  // A more permissive rule whose base lies strictly under p (an exception there).
  const exceptionUnder = (p: string, acc: PathAccess) => rules.some((r, i) => RANK[r.access] > RANK[acc] && bases[i]!.base !== p && under(bases[i]!.base, p));
  const visit = (p: string, depth: number) => {
    if (seen.has(p) || out.length >= maxEntries) return;
    seen.add(p);
    const acc = pathAccess(rules, p, cwd);
    const dir = isDir(p);
    if (acc !== "write" && !(dir && exceptionUnder(p, acc))) { out.push({ path: p, dir, access: acc }); return; }
    if (!dir || depth > 8) return;
    let names: string[] = [];
    try { names = readdirSync(p); } catch { return; }
    for (const n of names) visit(join(p, n), depth + 1);
  };
  for (const r of [...roots].sort()) visit(r, 0);
  return out;
}

/** Resolve and compile the rules of one session. undefined when none apply. */
export function sessionPathRules(all: PathRule[] | undefined, s: { channelKey: string; kind: PathRuleKind; profile: string }, cwd: string): SessionPathRules | undefined {
  const rules = rulesFor(all, s);
  if (!rules.length) return undefined;
  return { rules, compiled: compilePathRules(rules, cwd), strict: rules.some((r) => r.strict) };
}

/** Path-like arguments of a tool call (path, file_path, filePath, dir, directory, cwd, uri, notebook_path, …). */
export function pathArgs(input: unknown): string[] {
  const out: string[] = [];
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (typeof v === "string" && v && /path|file|dir|directory|^cwd$|uri/i.test(k) && !/pattern|glob|content|text/i.test(k)) out.push(v);
  }
  return out;
}

/** Why the session's path rules refuse this call, else undefined. `writes`: the tool changes what it names. */
export function pathRulesBlock(r: SessionPathRules | undefined, input: unknown, cwd: string, writes: boolean): string | undefined {
  if (!r) return undefined;
  for (const p of pathArgs(input)) {
    const acc = pathAccess(r.rules, p, cwd);
    if (acc === "none") return `${p} is not accessible here (settings.pathRules)`;
    if (writes && acc === "read") return `${p} is read-only here (settings.pathRules)`;
  }
  return undefined;
}

/** Is an absolute path inside a compiled `none` entry? (for filtering search results) */
export function compiledHides(compiled: CompiledPathRule[], abs: string): boolean {
  const p = realPathish(abs);
  return compiled.some((c) => c.access === "none" && (fold(c.path) === fold(p) || (c.dir && fold(p).startsWith(fold(c.path) + sep))));
}
