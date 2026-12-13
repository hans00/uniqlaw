// The path side of permission rules (docs §10.5): `Read(path)` / `Edit(path)` rules decided live for one path, and
// compiled to a deny-only list of concrete paths for providers whose native rules or sandbox take only that.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decide, pathPatterns, type ParsedRule, type RuleContext } from "./rules.ts";

export type PathAccess = "none" | "read" | "write";

/** A compiled entry: a concrete absolute path (real path) that gets `access`, and everything under it when `dir`. */
export interface CompiledPathRule { path: string; dir: boolean; access: "none" | "read" }

/** What a session gets (SessionSpec.pathRules): its Read / Edit rules (and `*` rules) in order with what `:workspace`
 *  stands for, the compiled deny-only list, and whether any path rule is strict. */
export interface SessionPathRules { rules: ParsedRule[]; dirScope?: string[]; compiled: CompiledPathRule[]; strict: boolean }

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const fold = (x: string) => CASE_INSENSITIVE_FS ? x.toLowerCase() : x;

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

/** A path pattern → the absolute part before any glob, and the glob (absolute) when it has one. */
function patternBase(pattern: string, cwd: string): { base: string; glob?: string } {
  // "dir/**" and "dir/" are the directory and everything under it, as a plain "dir" is.
  const raw = pattern.replace(/(\/\*\*)+$/, "").replace(/\/+$/, "") || "/";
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

/** Does a path pattern (relative to cwd, absolute or `~/…`; `*` / `**`) cover an absolute real path? A pattern covers
 *  what is under what it names. */
export function pathMatches(pattern: string, abs: string, cwd: string): boolean {
  const { base, glob } = patternBase(pattern, cwd);
  if (!glob) return under(abs, base);
  if (!under(abs, base)) return false;
  const g = new Bun.Glob(fold(glob));
  for (let p = abs; under(p, base); p = dirname(p)) {
    if (g.match(fold(p))) return true;
    if (p === base || dirname(p) === p) break;
  }
  return false;
}

const ctxOf = (r: SessionPathRules, cwd: string): RuleContext => ({ cwd, ...(r.dirScope ? { dirScope: r.dirScope } : {}) });

/** Access to a path under the session's rules: `none` when Read is denied, `read` when only Edit is, else `write`.
 *  (`ask` is left to the approval flow: it isn't a closed path.) */
export function pathAccess(r: SessionPathRules, path: string, cwd: string): PathAccess {
  const ctx = ctxOf(r, cwd);
  if (decide(r.rules, { tool: "Read", paths: [path] }, ctx).action === "deny") return "none";
  if (decide(r.rules, { tool: "Edit", paths: [path] }, ctx).action === "deny") return "read";
  return "write";
}

const pathRule = (x: ParsedRule) => (x.tool === "Read" || x.tool === "Edit") && !!x.spec;

/** The session's path rules, or undefined when no Read / Edit rule could close a path. */
export function sessionPathRules(rules: ParsedRule[], cwd: string, dirScope?: string[]): SessionPathRules | undefined {
  const mine = rules.filter((x) => x.tool === "Read" || x.tool === "Edit" || x.tool === "*");
  if (!mine.some((x) => pathRule(x) && x.action === "deny")) return undefined;
  const r: SessionPathRules = { rules: mine, ...(dirScope?.length ? { dirScope } : {}), compiled: [], strict: mine.some((x) => pathRule(x) && x.strict) };
  r.compiled = compilePathRules(r, cwd);
  return r;
}

/** Rules → concrete deny-only entries. A closed path with a more permissive rule under it is expanded into its
 *  children (as they exist now); globs are expanded to the paths they match now. Rules without a path (`deny Edit`)
 *  and closed paths that contain the session's cwd with exceptions under them (the moderate preset's `Edit(**)`) are
 *  not compiled: the tool policy and the live checks hold those. */
export function compilePathRules(r: SessionPathRules, cwd: string, maxEntries = 2000): CompiledPathRule[] {
  const out: CompiledPathRule[] = [];
  const seen = new Set<string>();
  const ctx = ctxOf(r, cwd);
  const specs = r.rules.filter(pathRule).map((x) => ({ x, bases: pathPatterns(x.spec!, ctx).map((p) => patternBase(p, cwd)) }));
  const roots = new Set<string>();
  for (const { x, bases } of specs) {
    if (x.action !== "deny") continue;
    for (const b of bases) {
      if (!b.glob) { roots.add(b.base); continue; }
      if (!existsSync(b.base)) continue;
      const g = new Bun.Glob(relative(b.base, b.glob));
      for (const m of g.scanSync({ cwd: b.base, onlyFiles: false, dot: true })) { roots.add(join(b.base, m)); if (roots.size > maxEntries) break; }
    }
  }
  const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  // A rule that isn't a deny whose base lies strictly under p (an exception there).
  const exceptionUnder = (p: string) => specs.some(({ x, bases }) => x.action !== "deny" && bases.some((b) => b.base !== p && under(b.base, p)));
  const realCwd = normalizePath(cwd, cwd);
  const visit = (p: string, depth: number) => {
    if (seen.has(p) || out.length >= maxEntries) return;
    seen.add(p);
    const acc = pathAccess(r, p, cwd);
    const dir = isDir(p);
    const expand = dir && exceptionUnder(p);
    if (acc !== "write" && !expand) { out.push({ path: p, dir, access: acc }); return; }
    // The session's own directory or one above it with exceptions under it: too wide to list, left to the live checks.
    if (expand && under(realCwd, p) && p !== realCwd) return;
    if (!dir || depth > 8) return;
    let names: string[] = [];
    try { names = readdirSync(p); } catch { return; }
    for (const n of names) visit(join(p, n), depth + 1);
  };
  for (const root of [...roots].sort()) visit(root, 0);
  return out;
}

/** Why the session's path rules refuse a call naming these paths, else undefined. `writes`: the tool changes them. */
export function pathRulesBlock(r: SessionPathRules | undefined, paths: string[], cwd: string, writes: boolean): string | undefined {
  if (!r) return undefined;
  for (const p of paths) {
    const acc = pathAccess(r, p, cwd);
    if (acc === "none") return `${p} is not accessible here (permission rules)`;
    if (writes && acc === "read") return `${p} is read-only here (permission rules)`;
  }
  return undefined;
}

/** Is an absolute path inside a compiled `none` entry? (for filtering search results) */
export function compiledHides(compiled: CompiledPathRule[], abs: string): boolean {
  const p = realPathish(abs);
  return compiled.some((c) => c.access === "none" && (fold(c.path) === fold(p) || (c.dir && fold(p).startsWith(fold(c.path) + sep))));
}
