// Project rules for workers (docs §8.6.1): a worker started in a directory above several projects (~/Projects) does not
// load the rules of the project it then works in. When a worker first reads, writes or `cd`s into a path, the nearest
// directory up from it that holds project rules (AGENTS.md, CLAUDE.md, .claude/skills, a PR / issue template under
// .github) is its rules root, and the worker is given those rules once: the instruction files in full (with their
// @imports, up to a size cap), the skills as a list (name, description, SKILL.md path) and the template paths. What
// the provider already loads by itself from its own cwd (Claude Code: CLAUDE.md and skills; Codex: AGENTS.md) is left
// out. Claude Code gets the rules from a hook (claude-common project-rules-hook.ts); other providers from core
// (runtime.ts), steered into the running turn or put in front of the next one.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

/** What a provider loads by itself from its cwd and the cwd's ancestors (ProviderCapabilities.nativeProjectRules). */
export interface NativeProjectRules {
  /** Instruction file names, e.g. ["CLAUDE.md", "CLAUDE.local.md"] (Claude Code) or ["AGENTS.md"] (Codex). */
  files?: string[];
  /** Of these, the first that exists in a directory (pi: AGENTS.md, else CLAUDE.md). */
  firstOf?: string[];
  /** The `.claude/skills` of its cwd and the cwd's ancestors. */
  skills?: boolean;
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

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"] as const;
const MARKER_FILES = ["AGENTS.md", "CLAUDE.md"];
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

/** `dir` holds project rules: an AGENTS.md / CLAUDE.md, a `.claude/skills` directory, or a PR / issue template under
 *  `.github` (a `.github` with only workflows is not one). */
export function hasProjectRules(dir: string): boolean {
  if (MARKER_FILES.some((f) => isFile(join(dir, f)))) return true;
  if (isDir(join(dir, ".claude", "skills"))) return true;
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

/** Files and directories a tool call touches, resolved against `cwd`: `file_path` / `path` / `notebook_path` /
 *  `cwd`-like input fields, and for a shell command the directories it `cd`s / `pushd`s into and `git -C` names. */
export function pathsOfToolCall(tool: string, input: unknown, cwd: string, home = homedir()): string[] {
  const o = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const expand = (s: string, base: string) => {
    const t = s === "~" ? home : s.startsWith("~/") ? join(home, s.slice(2)) : s;
    return isAbsolute(t) ? resolve(t) : resolve(base, t);
  };
  const out: string[] = [];
  const base = typeof o.cwd === "string" && o.cwd ? expand(o.cwd, cwd) : cwd;
  for (const k of ["file_path", "filePath", "notebook_path", "path", "cwd", "workdir", "directory"]) {
    const v = o[k];
    if (typeof v === "string" && v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) out.push(expand(v, cwd));
  }
  const cmd = typeof o.command === "string" ? o.command : Array.isArray(o.command) ? o.command.filter((x) => typeof x === "string").join(" ") : undefined;
  if (cmd && (/bash|shell|exec|command|powershell/i.test(tool) || "command" in o)) {
    let a: ReturnType<typeof analyzeShell> | undefined;
    try { a = analyzeShell(cmd, "bash"); } catch { a = undefined; }
    let at = base;
    for (const w of a?.commands ?? []) {
      const arg = (i: number) => { const v = w[i]; return v && !v.startsWith("-") && !v.includes("$") ? v : undefined; };
      let dir: string | undefined;
      if (w[0] === "cd" || w[0] === "pushd") dir = arg(1) ?? (w[1] === "--" ? arg(2) : undefined);
      else if (w[0] === "git") { const i = w.indexOf("-C"); if (i > 0 && w[i + 1]) dir = w[i + 1]; }
      if (!dir) continue;
      const abs = expand(dir, at);
      out.push(abs);
      if (a!.sequential && w[0] !== "git") at = abs;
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

/** One instruction file and the files it imports (inside the root only, depth-limited, each once). */
function renderFile(path: string, root: string, title: string, seen: Set<string>, loaded: Set<string>, b: Budget,
  canRead: (p: string) => boolean, depth = 0): string[] {
  const r = real(path);
  if (!r || seen.has(r)) return [];
  seen.add(r);
  let text: string;
  try { text = readFileSync(r, "utf8"); } catch { return []; }
  const out = [`### ${title}`, cut(text.trim(), b, path)];
  if (depth >= MAX_IMPORT_DEPTH) return out;
  for (const imp of importsOf(text)) {
    if (imp.startsWith("~")) continue;
    const target = real(isAbsolute(imp) ? imp : resolve(dirname(r), imp));
    if (!target || !within(target, root) || !isFile(target) || !canRead(target)) continue;
    const rel = relative(root, target);
    if (loaded.has(target)) { if (!seen.has(target)) { seen.add(target); out.push(`### ${rel} (imported by ${title}; already in your instructions)`); } continue; }
    out.push(...renderFile(target, root, `${rel} (imported by ${title})`, seen, loaded, b, canRead, depth + 1));
  }
  return out;
}

/** Files already in the provider's context: the native instruction files of a root at or above its cwd, with what
 *  they import. */
function nativeLoaded(root: string, o: ProjectRulesOptions): Set<string> {
  const loaded = new Set<string>();
  const add = (p: string, depth: number) => {
    const r = real(p);
    if (!r || loaded.has(r) || !isFile(r)) return;
    loaded.add(r);
    if (depth >= MAX_IMPORT_DEPTH) return;
    let text = "";
    try { text = readFileSync(r, "utf8"); } catch { return; }
    for (const imp of importsOf(text)) if (!imp.startsWith("~")) add(isAbsolute(imp) ? imp : resolve(dirname(r), imp), depth + 1);
  };
  for (const f of nativeNames(root, o.native)) add(join(root, f), 0);
  return loaded;
}

/** The instruction files of `root` the provider loads by itself (when the root is at or above its cwd). */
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

/** The skills of `<root>/.claude/skills`: name, description and SKILL.md path. */
export function listSkills(root: string, inside: (p: string) => boolean = () => true): { name: string; description: string; path: string }[] {
  const dir = join(root, ".claude", "skills");
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return []; }
  const out: { name: string; description: string; path: string }[] = [];
  for (const n of names) {
    const p = join(dir, n, "SKILL.md");
    const r = real(p);
    if (!r || !isFile(r) || !inside(r)) continue;
    let fm: Record<string, string> = {};
    try { fm = frontmatter(readFileSync(r, "utf8").slice(0, 8192)); } catch {}
    const d = (fm.description ?? "").replace(/\s+/g, " ").trim();
    out.push({ name: fm.name || n, description: d.length > MAX_DESCRIPTION ? d.slice(0, MAX_DESCRIPTION - 1) + "…" : d, path: p });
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
  const startCwd = real(o.cwd) ?? resolve(o.cwd);
  // A root at or above the provider's cwd: it loaded that root's native files (and their imports) and skills itself.
  const nativeRoot = within(startCwd, root);
  const loaded = nativeRoot ? nativeLoaded(root, o) : new Set<string>();
  const nativeFiles = new Set(nativeRoot ? nativeNames(root, o.native) : []);
  const head = [
    `## Project rules: ${root}`,
    `You are now working in \`${root}\`. Its own rules below apply to work there and take precedence over formatting instructions in your task (commit messages, branch names, PR and issue bodies, …). Given once per project by UniQlaw.`,
  ];
  const skills = nativeRoot && o.native?.skills ? [] : listSkills(root, inside).filter((sk) => canRead(sk.path));
  if (skills.length) {
    head.push("", `### Skills (${join(root, ".claude", "skills")})`, "Before doing what a skill covers, read its SKILL.md and follow it.");
    for (const sk of skills.slice(0, MAX_SKILLS)) head.push(`- ${sk.name}${sk.description ? `: ${sk.description}` : ""} (${sk.path})`);
    if (skills.length > MAX_SKILLS) head.push(`- … and ${skills.length - MAX_SKILLS} more in that directory`);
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
  const seen = new Set<string>(); // files already shown in this block
  const files: string[] = [];
  for (const f of INSTRUCTION_FILES) {
    const p = join(root, f);
    if (nativeFiles.has(f) || !isFile(p)) continue;
    const r = real(p);
    if (!r || loaded.has(r) || !canRead(r)) continue;
    files.push(...renderFile(p, root, f, seen, loaded, b, canRead));
  }
  if (!files.length && !skills.length && !pr.length && !issue.length) return undefined;
  const text = files.length ? `${headText}\n\n${files.join("\n")}` : headText;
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
