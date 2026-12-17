// Project rules for workers (docs §8.6.1): a worker started in a directory above several projects (~/Projects) does not
// load the rules of the project it then works in. When a worker first reads, writes or `cd`s into a path, the nearest
// directory up from it that holds project rules (an instruction file of any agent: AGENTS.md, CLAUDE.md, GEMINI.md; a
// skills directory of any agent; a PR / issue template under .github) is its rules root, and the worker is given
// those rules once: the instruction files in full (with their @imports, up to a size cap), the skills as a list (name,
// description, SKILL.md path) and the template paths. A project often writes its rules for one agent only, so every
// agent gets every kind; what the provider already loads by itself (ProviderCapabilities.nativeProjectRules) is left
// out, and a file that is a symlink to, or has the same text as, one already given is named, not repeated. Claude
// Code gets the rules from a hook (claude-common project-rules-hook.ts), agy from its PreToolUse hook, other
// providers from core (runtime.ts), steered into the running turn or put in front of the next one.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandArgs, pathArgs } from "./rules.ts";
import { analyzeShell } from "./shell.ts";

/** What a session needs to find and render project rules (SessionSpec.projectRules). */
export interface ProjectRulesSpec {
  /** Directories the search may reach (the worker roots, resolved): a path outside all of them has no rules root,
   *  and the walk up from a path stops at the outermost of them that contains it. */
  bounds: string[];
  /** Bytes of instruction-file text (AGENTS.md, CLAUDE.md, CLAUDE.local.md and their imports) per rules root;
   *  past it a file is cut and its path given instead. */
  maxBytes: number;
}

/** What a provider loads by itself, at its start, from the directories `scope` names
 *  (ProviderCapabilities.nativeProjectRules): left out of what it is given. */
export interface NativeProjectRules {
  /** Instruction file names loaded wherever present, e.g. ["CLAUDE.md", "CLAUDE.local.md"] (Claude Code). */
  files?: string[];
  /** Of these, the first that exists in a directory (Codex: AGENTS.override.md, else AGENTS.md). */
  firstOf?: string[];
  /** It expands `@path` imports in those files (Claude Code): the files they import are in its context too. Without
   *  it an `@CLAUDE.md` in a loaded AGENTS.md is literal text, and CLAUDE.md is still given. */
  imports?: boolean;
  /** Skills directories, relative to a directory (".claude/skills"). */
  skills?: string[];
  /** Skills directories loaded from the cwd only (pi: .pi/skills). */
  cwdSkills?: string[];
  /** Which directories: the cwd and all its ancestors ("ancestors", the default), or the cwd up to its git
   *  repository's top level ("repo"; outside a repository the cwd only). */
  scope?: "ancestors" | "repo";
}

export interface ProjectRulesOptions extends ProjectRulesSpec {
  /** The session's start directory: a rules root that is it or one of its ancestors is what the provider has
   *  loaded already (`native`). */
  cwd: string;
  native?: NativeProjectRules;
  /** A file the session may read (Read rules); a file it may not is not put in the context. Default: any. */
  canRead?: (path: string) => boolean;
  /** The whole context of one tool call at most this many characters (Claude Code keeps 10,000 of a hook's
   *  additionalContext in the context and moves the rest to a file). */
  maxChars?: number;
  /** For tests: the home directory (never a rules root). */
  home?: string;
}

/** Instruction files of every supported agent, in the order they are given. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "GEMINI.md"] as const;
/** Project skills directories of every supported agent (Agent Skills: `<dir>/<name>/SKILL.md`). */
export const SKILL_DIRS = [".claude/skills", ".agents/skills", ".codex/skills", ".gemini/skills", ".opencode/skills", ".pi/skills"] as const;
const MARKER_FILES = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "GEMINI.md"];
const MAX_IMPORT_DEPTH = 4;
const MAX_SKILLS = 100;
const MAX_DESCRIPTION = 300;
const MAX_TEMPLATES = 30;

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };
const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** The path resolved through symlinks as far as it exists (a file about to be written does not yet). */
function realExisting(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    const r = real(cur);
    if (r) return rest.length ? join(r, ...rest.reverse()) : r;
    const up = dirname(cur);
    if (up === cur) return resolve(p);
    rest.push(basename(cur));
    cur = up;
  }
}

/** The PR / issue templates under `<dir>/.github` (GitHub matches their names in any case). */
function githubTemplates(dir: string): { pr: string[]; issue: string[] } {
  const gh = join(dir, ".github");
  const out = { pr: [] as string[], issue: [] as string[] };
  let names: string[];
  try { names = readdirSync(gh); } catch { return out; }
  const listDir = (d: string) => { try { return readdirSync(d).filter((n) => !n.startsWith(".")).sort().map((n) => join(d, n)).filter(isFile); } catch { return []; } };
  for (const n of names.sort()) {
    const p = join(gh, n);
    const l = n.toLowerCase();
    if (l === "pull_request_template.md" && isFile(p)) out.pr.push(p);
    else if (l === "pull_request_template" && isDir(p)) out.pr.push(...listDir(p));
    else if (l === "issue_template" && isDir(p)) out.issue.push(...listDir(p));
    else if (l === "issue_template.md" && isFile(p)) out.issue.push(p);
  }
  return out;
}

/** `dir` holds project rules: an AGENTS.md / CLAUDE.md / GEMINI.md, a skills directory (SKILL_DIRS), or a PR /
 *  issue template under `.github` (a `.github` with only workflows is not one). */
export function hasProjectRules(dir: string): boolean {
  if (MARKER_FILES.some((f) => isFile(join(dir, f)))) return true;
  if (SKILL_DIRS.some((d) => isDir(join(dir, d)))) return true;
  const t = githubTemplates(dir);
  return t.pr.length > 0 || t.issue.length > 0;
}

/** The outermost bound that contains `p` (both resolved), if any. */
function boundOf(p: string, bounds: string[]): string | undefined {
  let best: string | undefined;
  for (const b of bounds) {
    const r = real(b);
    if (r && within(p, r) && (!best || r.length < best.length)) best = r;
  }
  return best;
}

/** The rules roots for a path: the nearest directory up from it (to the outermost bound that contains it, inclusive;
 *  never the home directory) that holds project rules, and, when the enclosing git repository's top level is
 *  further up and holds rules too, that as well (a package's own CLAUDE.md must not hide the repository's PR
 *  template). A nested repository stops the search: its own top level is the nearest `.git`. Nearest first. */
export function rulesRootsFor(path: string, o: Pick<ProjectRulesOptions, "bounds" | "home">): string[] {
  const p = realExisting(path);
  const bound = boundOf(p, o.bounds);
  if (!bound) return [];
  const home = real(o.home ?? homedir());
  let dir = isDir(p) ? p : dirname(p);
  const out: string[] = [];
  let sawGit = false;
  for (;;) {
    if (!within(dir, bound)) break;
    if (dir !== home && !sawGit && hasProjectRules(dir) && (!out.length || existsSync(join(dir, ".git")))) out.push(dir);
    // The repository's top level ends the search, whatever was found below it.
    if (existsSync(join(dir, ".git"))) sawGit = true;
    if (sawGit || dir === bound) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

/** A shell word that names a path: one that exists, or (with a "/") whose directory exists (a file about to be
 *  written); a glob is taken up to its first wildcard segment. Other words (`status`, a pattern) are not paths. */
function shellPath(word: string, base: string, expand: (s: string, base: string) => string): string | undefined {
  if (!word || word.startsWith("-") || word.includes("$") || /^[a-z][a-z0-9+.-]*:\/\//i.test(word) || word.includes("=")) return undefined;
  const segs = word.split("/");
  const g = segs.findIndex((x) => /[*?[]/.test(x));
  const w = g < 0 ? word : segs.slice(0, g).join("/") || (word.startsWith("/") ? "/" : "");
  if (!w) return undefined;
  const abs = expand(w, base);
  if (existsSync(abs)) return abs;
  return w.includes("/") && isDir(dirname(abs)) ? abs : undefined;
}

/** Files and directories a tool call touches, resolved against `cwd`: its path-like arguments (`file_path`, `path`,
 *  `cwd`, agy's `AbsolutePath` / `Cwd`, …; rules.ts pathArgs), and for a shell command the directories it `cd`s /
 *  `pushd`s into, `git -C` names, and the paths its commands and redirections name (`cat repo/x.ts`,
 *  `sed -i … repo/x.ts`, `> repo/out.txt`). */
export function pathsOfToolCall(tool: string, input: unknown, cwd: string, home = homedir()): string[] {
  const o = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const expand = (s: string, base: string) => {
    const t = s === "~" ? home : s.startsWith("~/") ? join(home, s.slice(2)) : s;
    return isAbsolute(t) ? resolve(t) : resolve(base, t);
  };
  const out: string[] = [];
  const at0 = [o.cwd, o.Cwd, o.workdir].find((v): v is string => typeof v === "string" && !!v);
  const base = at0 ? expand(at0, cwd) : cwd;
  for (const v of pathArgs(o)) if (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) out.push(expand(v, cwd));
  const cmds = commandArgs(o);
  if (cmds.length && (/bash|shell|exec|command|powershell/i.test(tool) || "command" in o || "CommandLine" in o)) {
    for (const cmd of cmds) {
      let a: ReturnType<typeof analyzeShell> | undefined;
      try { a = analyzeShell(cmd, "bash"); } catch { a = undefined; }
      let at = base;
      for (const w of a?.commands ?? []) {
        const arg = (i: number) => { const v = w[i]; return v && !v.startsWith("-") && !v.includes("$") ? v : undefined; };
        let dir: string | undefined;
        if (w[0] === "cd" || w[0] === "pushd") dir = arg(1) ?? (w[1] === "--" ? arg(2) : undefined);
        else if (w[0] === "git") { const i = w.indexOf("-C"); if (i > 0 && w[i + 1]) dir = w[i + 1]; }
        // A path given to any command (a worker can read and edit a project without ever `cd`ing into it).
        for (const x of w.slice(1)) { const pth = shellPath(x, at, expand); if (pth) out.push(pth); }
        if (!dir) continue;
        const abs = expand(dir, at);
        out.push(abs);
        if (a!.sequential && w[0] !== "git") at = abs;
      }
      for (const x of [...(a?.redirects ?? []).map((r) => r.target), ...(a?.scriptFiles ?? [])]) { const pth = shellPath(x, at, expand); if (pth) out.push(pth); }
    }
  }
  return [...new Set(out)];
}

// ── rendering ─────────────────────────────────────────────────────────────

interface Budget { left: number }

/** `@path` imports of an instruction file (Claude Code syntax), outside code blocks and code spans. */
function importsOf(text: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const plain = line.replace(/`[^`]*`/g, "");
    for (const m of plain.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[\w.\-/]+)/g)) {
      const t = m[1]!.replace(/[.,;:)]+$/, "");
      if (t && !t.includes("@")) out.push(t);
    }
  }
  return out;
}

function cut(text: string, b: Budget, path: string): string {
  const bytes = Buffer.byteLength(text);
  if (bytes <= b.left) { b.left -= bytes; return text; }
  if (b.left <= 0) return `(not shown: the size cap is used up; read ${path})`;
  let s = Buffer.from(text).subarray(0, b.left).toString("utf8").replace(/�$/, "");
  const nl = s.lastIndexOf("\n");
  if (nl > s.length / 2) s = s.slice(0, nl);
  b.left = 0;
  return `${s}\n… (cut at the size cap; read the rest of ${path})`;
}

/** What one block has given so far: files by real path, texts by content (a copy under another name is named, not
 *  repeated), and what the provider already holds (`loaded`). */
interface Given { seen: Set<string>; texts: Map<string, string>; loaded: Set<string>; loadedTexts: Set<string>; gave: number }
const textKey = (t: string) => Bun.hash(t.replace(/\r\n/g, "\n").trim()).toString(16);

/** One instruction file and the files it imports (inside the root only, depth-limited, each once). */
function renderFile(path: string, root: string, title: string, g: Given, b: Budget, canRead: (p: string) => boolean, depth = 0): string[] {
  const r = real(path);
  if (!r || g.seen.has(r)) return [];
  g.seen.add(r);
  let text: string;
  try { text = readFileSync(r, "utf8"); } catch { return []; }
  const k = textKey(text);
  if (g.loadedTexts.has(k)) return [`### ${title} (the same text is already in your instructions)`];
  const same = g.texts.get(k);
  if (same) return [`### ${title} (the same text as ${same} above)`];
  g.texts.set(k, title.replace(/ \(.*$/, ""));
  g.gave++;
  const out = [`### ${title}`, cut(text.trim(), b, path)];
  if (depth >= MAX_IMPORT_DEPTH) return out;
  for (const imp of importsOf(text)) {
    if (imp.startsWith("~")) continue;
    const target = real(isAbsolute(imp) ? imp : resolve(dirname(r), imp));
    if (!target || !within(target, root) || !isFile(target) || !canRead(target)) continue;
    const rel = relative(root, target);
    if (g.loaded.has(target)) { if (!g.seen.has(target)) { g.seen.add(target); out.push(`### ${rel} (imported by ${title}; already in your instructions)`); } continue; }
    out.push(...renderFile(target, root, `${rel} (imported by ${title})`, g, b, canRead, depth + 1));
  }
  return out;
}

/** Files already in the provider's context: the native instruction files of `root`, with what they import when the
 *  provider expands imports, by real path and by text. */
function nativeLoaded(root: string, names: string[], imports: boolean): { loaded: Set<string>; loadedTexts: Set<string> } {
  const loaded = new Set<string>();
  const loadedTexts = new Set<string>();
  const add = (p: string, depth: number) => {
    const r = real(p);
    if (!r || loaded.has(r) || !isFile(r)) return;
    loaded.add(r);
    let text = "";
    try { text = readFileSync(r, "utf8"); } catch { return; }
    loadedTexts.add(textKey(text));
    if (!imports || depth >= MAX_IMPORT_DEPTH) return;
    for (const imp of importsOf(text)) if (!imp.startsWith("~")) add(isAbsolute(imp) ? imp : resolve(dirname(r), imp), depth + 1);
  };
  for (const f of names) add(join(root, f), 0);
  return { loaded, loadedTexts };
}

/** The git repository top level of `dir` (the nearest `.git` up from it), if any. */
function gitTop(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** `root` is one the provider loaded by itself at its start (in its native scope from `cwd`). */
export function isNativeRoot(root: string, cwd: string, n: NativeProjectRules | undefined): boolean {
  if (!n) return false;
  const c = real(cwd) ?? resolve(cwd);
  if (!within(c, root)) return false;
  return n.scope !== "repo" || within(root, gitTop(c) ?? c);
}

/** The instruction files of a native root the provider loads by itself. */
function nativeNames(root: string, n: NativeProjectRules | undefined): string[] {
  const first = n?.firstOf?.find((f) => isFile(join(root, f)));
  return [...(n?.files ?? []), ...(first ? [first] : [])];
}

function frontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  let key: string | undefined;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) { key = kv[1]!; out[key] = kv[2]!.replace(/^["']|["']$/g, "").replace(/^[>|][-+]?$/, ""); continue; }
    if (key && /^\s+\S/.test(line)) out[key] = `${out[key]} ${line.trim()}`.trim();
  }
  return out;
}

export interface SkillInfo { name: string; description: string; path: string; dir: string }

/** The skills of `root`'s skills directories (SKILL_DIRS, or `dirs`): name, description and SKILL.md path. A skill
 *  that is a symlink to, or has the same SKILL.md text as, one listed before it is listed once. */
export function listSkills(root: string, inside: (p: string) => boolean = () => true, dirs: readonly string[] = SKILL_DIRS): SkillInfo[] {
  const out: SkillInfo[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    const dir = join(root, d);
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { continue; }
    for (const n of names) {
      const p = join(dir, n, "SKILL.md");
      const r = real(p);
      if (!r || !isFile(r) || !inside(r)) continue;
      let text = "";
      try { text = readFileSync(r, "utf8"); } catch { continue; }
      const k = textKey(text);
      if (seen.has(r) || seen.has(k)) continue;
      seen.add(r);
      seen.add(k);
      const fm = frontmatter(text.slice(0, 8192));
      const desc = (fm.description ?? "").replace(/\s+/g, " ").trim();
      out.push({ name: fm.name || n, description: desc.length > MAX_DESCRIPTION ? desc.slice(0, MAX_DESCRIPTION - 1) + "…" : desc, path: p, dir });
    }
  }
  return out;
}

/** The context for one rules root, or undefined when nothing is left once what the provider loads by itself is out.
 *  The skills and templates come first (short, and what a task's own format instructions most often contradict), the
 *  instruction files after them, cut to `maxBytes` and to `maxChars` for the whole block. */
export function renderProjectRules(root: string, o: ProjectRulesOptions): string | undefined {
  // A file that links out of the worker roots is not read (nor an import: renderFile keeps them inside the root).
  const inside = (p: string) => !!boundOf(p, o.bounds);
  const canRead = (p: string) => inside(p) && (o.canRead ?? (() => true))(p);
  // A root the provider loaded at its start: its native files (and their imports) and skills are in its context.
  const nativeRoot = isNativeRoot(root, o.cwd, o.native);
  const atCwd = nativeRoot && root === (real(o.cwd) ?? resolve(o.cwd));
  const nativeFiles = nativeRoot ? nativeNames(root, o.native) : [];
  const g: Given = { seen: new Set(), texts: new Map(), gave: 0, ...nativeLoaded(root, nativeFiles, !!o.native?.imports) };
  const nativeSkillDirs = new Set(nativeRoot ? [...(o.native?.skills ?? []), ...(atCwd ? o.native?.cwdSkills ?? [] : [])] : []);
  // Skills the provider has (by real path and text) are left out even when another directory links to them.
  const have = listSkills(root, () => true, [...nativeSkillDirs]);
  const haveKeys = new Set(have.map((sk) => real(sk.path)!));
  for (const sk of have) { try { haveKeys.add(textKey(readFileSync(sk.path, "utf8"))); } catch {} }
  const skills = listSkills(root, inside, SKILL_DIRS.filter((d) => !nativeSkillDirs.has(d))).filter((sk) => {
    if (!canRead(sk.path) || haveKeys.has(real(sk.path)!)) return false;
    try { return !haveKeys.has(textKey(readFileSync(sk.path, "utf8"))); } catch { return false; }
  });
  const head = [
    `## Project rules: ${root}`,
    `You are now working in \`${root}\`. Its own rules below apply to work there and take precedence over formatting instructions in your task (commit messages, branch names, PR and issue bodies, …). Given once per project by UniQlaw.`,
  ];
  if (skills.length) {
    head.push("", "### Skills", "Before doing what a skill covers, read its SKILL.md and follow it.");
    for (const sk of skills.slice(0, MAX_SKILLS)) head.push(`- ${sk.name}${sk.description ? `: ${sk.description}` : ""} (${sk.path})`);
    if (skills.length > MAX_SKILLS) head.push(`- … and ${skills.length - MAX_SKILLS} more in ${[...new Set(skills.map((sk) => sk.dir))].join(", ")}`);
  }
  const t = githubTemplates(root);
  const pr = t.pr.filter(canRead).slice(0, MAX_TEMPLATES);
  const issue = t.issue.filter(canRead).slice(0, MAX_TEMPLATES);
  if (pr.length || issue.length) {
    head.push("", "### Templates", "Fill in the repository's template when you open a pull request or an issue.");
    for (const p of pr) head.push(`- Pull request: ${p}`);
    for (const p of issue) head.push(`- Issue: ${p}`);
  }
  const headText = head.join("\n");
  // Bytes are at least characters, so a byte budget taken from the characters left is safe.
  const b: Budget = { left: Math.min(o.maxBytes, o.maxChars ? o.maxChars - headText.length - 200 : Infinity) };
  const files: string[] = [];
  for (const f of INSTRUCTION_FILES) {
    const p = join(root, f);
    if (nativeFiles.includes(f) || !isFile(p)) continue;
    const r = real(p);
    if (!r || g.loaded.has(r) || !canRead(r)) continue;
    files.push(...renderFile(p, root, f, g, b, canRead));
  }
  // Only notes that a file is already there: nothing to give.
  const gives = g.gave > 0;
  if (!gives && !skills.length && !pr.length && !issue.length) return undefined;
  const text = gives ? `${headText}\n\n${files.join("\n")}` : headText;
  if (!o.maxChars || text.length <= o.maxChars) return text;
  const note = "\n… (cut: too long for one message; read the files named above)";
  return text.slice(0, Math.max(0, o.maxChars - note.length)) + note;
}

// ── once per root ─────────────────────────────────────────────────────────

/** Remembers which roots a conversation was given. claim(root) is true the first time only. */
export interface RulesClaims { has(root: string): boolean; claim(root: string): boolean }

/** Claims as files created with O_EXCL under `dir` (one per root): safe across processes (Claude Code runs hooks
 *  of parallel tool calls at once). */
export function fileClaims(dir: string): RulesClaims {
  const name = (root: string) => Bun.hash(root).toString(16);
  return {
    has: (root) => existsSync(join(dir, name(root))),
    claim(root) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        closeSync(openSync(join(dir, name(root)), "wx", 0o600));
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
      }
    },
  };
}

/** The context for a tool call made in `cwd`: the rules of every root it (or `cwd`) enters for the first time in this
 *  conversation (undefined: none). */
export function projectRulesForToolCall(tool: string, input: unknown, cwd: string, o: ProjectRulesOptions, claims: RulesClaims): string | undefined {
  const roots: string[] = [];
  // Where the agent is counts too: a worker started in a project gets what its provider does not load (AGENTS.md for
  // Claude) on its first tool call.
  for (const p of [cwd, ...pathsOfToolCall(tool, input, cwd, o.home)]) for (const r of rulesRootsFor(p, o)) if (!roots.includes(r)) roots.push(r);
  const blocks: string[] = [];
  let left = o.maxChars ?? Infinity;
  // Outermost first: the repository's rules, then a package's own. A root is claimed only once its rules are in the
  // context: one that does not fit after another waits for the next tool call (parallel hooks: one claim wins).
  for (const r of roots.sort((a, b) => a.length - b.length)) {
    if (claims.has(r)) continue;
    const text = renderProjectRules(r, o);
    if (text && blocks.length && text.length > left) break;
    if (!claims.claim(r) || !text) continue;
    blocks.push(text);
    left -= text.length + 2;
    if (left < 500) break;
  }
  return blocks.length ? blocks.join("\n\n") : undefined;
}
