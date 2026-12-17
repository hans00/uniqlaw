// Project rules for workers (docs §8.6.1): finding a project's rules root, rendering its rules once.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasProjectRules, pathsOfToolCall, projectRulesForToolCall, renderProjectRules, rulesRootsFor, type ProjectRulesOptions, type RulesClaims } from "../src/index.ts";

let base: string; // stands for ~/Projects: the worker root
let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "uq-pr-")));
  base = join(home, "Projects");
  mkdirSync(base);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const put = (p: string, text = "") => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; };
const claims = (): RulesClaims & { roots: string[] } => {
  const roots: string[] = [];
  return { roots, has: (r) => roots.includes(r), claim: (r) => (roots.includes(r) ? false : (roots.push(r), true)) };
};
const opts = (o: Partial<ProjectRulesOptions> = {}): ProjectRulesOptions => ({ bounds: [base], maxBytes: 8000, cwd: base, home, ...o });
const read = (file: string) => ({ file_path: file });

test("a directory with rules is a root without being a git repository; one without rules gives nothing", () => {
  put(join(base, "notes", "AGENTS.md"), "Write in English.");
  put(join(base, "plain", "x.txt"));
  const o = opts();
  const c = claims();
  const text = projectRulesForToolCall("Read", read(join(base, "notes", "a", "b.md")), base, o, c)!;
  expect(text).toContain(`## Project rules: ${join(base, "notes")}`);
  expect(text).toContain("### AGENTS.md\nWrite in English.");
  expect(projectRulesForToolCall("Read", read(join(base, "plain", "x.txt")), base, o, c)).toBeUndefined();
  expect(c.roots).toEqual([join(base, "notes")]);
});

test("each root is given once per conversation", () => {
  put(join(base, "repo", "AGENTS.md"), "rules");
  const c = claims();
  expect(projectRulesForToolCall("Read", read(join(base, "repo", "a.ts")), base, opts(), c)).toBeDefined();
  expect(projectRulesForToolCall("Edit", read(join(base, "repo", "src", "b.ts")), base, opts(), c)).toBeUndefined();
  expect(projectRulesForToolCall("Bash", { command: `cd ${join(base, "repo")} && git status` }, base, opts(), c)).toBeUndefined();
});

test("nested repositories: the nearest one", () => {
  put(join(base, "outer", "AGENTS.md"), "outer rules");
  mkdirSync(join(base, "outer", ".git"));
  put(join(base, "outer", "vendor", "inner", "AGENTS.md"), "inner rules");
  mkdirSync(join(base, "outer", "vendor", "inner", ".git"));
  expect(rulesRootsFor(join(base, "outer", "vendor", "inner", "src", "x.ts"), opts())).toEqual([join(base, "outer", "vendor", "inner")]);
  const text = projectRulesForToolCall("Read", read(join(base, "outer", "vendor", "inner", "x.ts")), base, opts(), claims())!;
  expect(text).toContain("inner rules");
  expect(text).not.toContain("outer rules");
});

test("a package's own CLAUDE.md does not hide the repository's PR template and skills", () => {
  const repo = join(base, "mono");
  mkdirSync(join(repo, ".git"), { recursive: true });
  put(join(repo, ".github", "pull_request_template.md"), "## Summary");
  put(join(repo, ".claude", "skills", "create-pr", "SKILL.md"), "---\nname: create-pr\ndescription: Open a PR the way this repo wants.\n---\nsteps");
  put(join(repo, "packages", "a", "CLAUDE.md"), "package rules");
  expect(rulesRootsFor(join(repo, "packages", "a", "x.ts"), opts())).toEqual([join(repo, "packages", "a"), repo]);
  const text = projectRulesForToolCall("Read", read(join(repo, "packages", "a", "x.ts")), base, opts(), claims())!;
  expect(text.indexOf(`## Project rules: ${repo}\n`)).toBeLessThan(text.indexOf(`## Project rules: ${join(repo, "packages", "a")}`));
  expect(text).toContain(`- create-pr: Open a PR the way this repo wants. (${join(repo, ".claude", "skills", "create-pr", "SKILL.md")})`);
  expect(text).not.toContain("steps"); // a skill is listed, not inlined
  expect(text).toContain(`- Pull request: ${join(repo, ".github", "pull_request_template.md")}`);
  expect(text).toContain("package rules");
});

test("worker cwd above several repositories: entering one gives its rules", () => {
  put(join(base, "a", "AGENTS.md"), "rules of a");
  mkdirSync(join(base, "a", ".git"));
  put(join(base, "b", ".github", "ISSUE_TEMPLATE", "bug.md"), "bug");
  const c = claims();
  const viaCd = projectRulesForToolCall("Bash", { command: "cd a && git log -1" }, base, opts(), c)!;
  expect(viaCd).toContain("rules of a");
  const viaGitC = projectRulesForToolCall("Bash", { command: `git -C ${join(base, "b")} status` }, base, opts(), c)!;
  expect(viaGitC).toContain(`- Issue: ${join(base, "b", ".github", "ISSUE_TEMPLATE", "bug.md")}`);
});

test("markers: a .github with only workflows is none; the search stops at the worker root and never takes home", () => {
  put(join(base, "ci", ".github", "workflows", "ci.yml"));
  expect(hasProjectRules(join(base, "ci"))).toBe(false);
  // Rules above the worker root (~/AGENTS.md style) are not reached.
  put(join(home, "AGENTS.md"), "personal");
  expect(rulesRootsFor(join(base, "ci", "x"), opts())).toEqual([]);
  // A worker root that is home itself: home is still not a rules root.
  expect(rulesRootsFor(join(home, "x.txt"), opts({ bounds: [home] }))).toEqual([]);
  // Outside every root: nothing.
  expect(rulesRootsFor("/etc/hosts", opts())).toEqual([]);
});

test("the size cap cuts a file and names it", () => {
  put(join(base, "big", "AGENTS.md"), "line of rules\n".repeat(2000));
  const text = renderProjectRules(join(base, "big"), opts({ maxBytes: 1000 }))!;
  expect(text.length).toBeLessThan(1600);
  expect(text).toContain(`cut at the size cap; read the rest of ${join(base, "big", "AGENTS.md")}`);
  const short = projectRulesForToolCall("Read", read(join(base, "big", "x")), base, opts({ maxChars: 500 }), claims())!;
  expect(short.length).toBeLessThanOrEqual(500);
});

test("@imports: inside the root only, each file once; CLAUDE.md = @AGENTS.md is not shown twice", () => {
  const r = join(base, "imp");
  put(join(r, "AGENTS.md"), "main rules\nSee @docs/style.md for style.\nSecrets: @../../secret.txt\n```\n@docs/not-an-import.md\n```");
  put(join(r, "docs", "style.md"), "style rules");
  put(join(r, "docs", "not-an-import.md"), "fenced");
  put(join(home, "secret.txt"), "TOP SECRET");
  put(join(r, "CLAUDE.md"), "@AGENTS.md");
  const text = renderProjectRules(r, opts())!;
  expect(text).toContain("### docs/style.md (imported by AGENTS.md)\nstyle rules");
  expect(text).not.toContain("TOP SECRET");
  expect(text).not.toContain("fenced");
  expect(text.match(/main rules/g)!.length).toBe(1);
});

test("what the provider loads by itself from its cwd is left out", () => {
  const r = join(base, "proj");
  put(join(r, "AGENTS.md"), "agents rules");
  put(join(r, "CLAUDE.md"), "claude rules");
  put(join(r, ".claude", "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---");
  put(join(r, ".github", "PULL_REQUEST_TEMPLATE.md"), "t");
  const claude = renderProjectRules(r, opts({ cwd: r, native: { files: ["CLAUDE.md", "CLAUDE.local.md"], skills: [".claude/skills"] } }))!;
  expect(claude).toContain("agents rules");
  expect(claude).not.toContain("claude rules");
  expect(claude).not.toContain("### Skills");
  expect(claude).toContain("Pull request:");
  const codex = renderProjectRules(r, opts({ cwd: join(r, "sub"), native: { files: ["AGENTS.md"] } }))!;
  expect(codex).not.toContain("agents rules");
  expect(codex).toContain("claude rules");
  expect(codex).toContain("### Skills");
  // Started above the project: nothing of it was loaded.
  expect(renderProjectRules(r, opts({ cwd: base, native: { files: ["CLAUDE.md"], skills: [".claude/skills"] } }))).toContain("claude rules");
  // Claude in a project whose CLAUDE.md imports AGENTS.md: it has both.
  put(join(r, "CLAUDE.md"), "@AGENTS.md");
  expect(renderProjectRules(r, opts({ cwd: r, native: { files: ["CLAUDE.md"], imports: true, skills: [".claude/skills"] } }))).not.toContain("agents rules");
});

test("a file the Read rules deny is not put in the context", () => {
  put(join(base, "p", "AGENTS.md"), "hidden");
  put(join(base, "p", ".github", "pull_request_template.md"));
  const text = renderProjectRules(join(base, "p"), opts({ canRead: (f) => !f.endsWith("AGENTS.md") }))!;
  expect(text).not.toContain("hidden");
});

test("paths of tool calls", () => {
  expect(pathsOfToolCall("Read", { file_path: "a/b.ts" }, "/w")).toEqual(["/w/a/b.ts"]);
  expect(pathsOfToolCall("Grep", { pattern: "x", path: "~/p" }, "/w", "/h")).toEqual(["/h/p"]);
  expect(pathsOfToolCall("Bash", { command: "cd repo && cd sub && ls", cwd: "/w" }, "/x")).toEqual(["/w", "/w/repo", "/w/repo/sub"]);
  expect(pathsOfToolCall("Bash", { command: "cd $HOME" }, "/w")).toEqual([]);
  expect(pathsOfToolCall("WebFetch", { url: "https://x/y" }, "/w")).toEqual([]);
});

test("cut to one message: skills and templates come before a long file; a root that does not fit waits for the next call", () => {
  const repo = join(base, "long");
  mkdirSync(join(repo, ".git"), { recursive: true });
  put(join(repo, "AGENTS.md"), "x".repeat(20_000));
  put(join(repo, ".github", "pull_request_template.md"), "t");
  put(join(repo, ".claude", "skills", "create-pr", "SKILL.md"), "---\nname: create-pr\ndescription: d\n---");
  put(join(repo, "pkg", "CLAUDE.md"), "y".repeat(3000));
  const o = opts({ maxBytes: 20_000, maxChars: 4000 });
  const c = claims();
  const first = projectRulesForToolCall("Read", read(join(repo, "pkg", "a.ts")), base, o, c)!;
  expect(first.length).toBeLessThanOrEqual(4000);
  expect(first).toContain(`- Pull request: ${join(repo, ".github", "pull_request_template.md")}`);
  expect(first).toContain("- create-pr: d");
  expect(first).toContain(`read the rest of ${join(repo, "AGENTS.md")}`);
  expect(c.roots).toEqual([repo]); // the package's rules did not fit: not claimed
  const second = projectRulesForToolCall("Read", read(join(repo, "pkg", "b.ts")), base, o, c)!;
  expect(second).toContain(`## Project rules: ${join(repo, "pkg")}`);
});

test("an instruction file or skill that links outside the worker roots is not read", () => {
  const { symlinkSync } = require("node:fs") as typeof import("node:fs");
  put(join(home, "private.md"), "PRIVATE");
  put(join(home, "skill", "SKILL.md"), "---\nname: leaked\ndescription: PRIVATE\n---");
  mkdirSync(join(base, "ln", ".claude", "skills"), { recursive: true });
  symlinkSync(join(home, "private.md"), join(base, "ln", "AGENTS.md"));
  symlinkSync(join(home, "skill"), join(base, "ln", ".claude", "skills", "leaked"));
  put(join(base, "ln", ".github", "pull_request_template.md"));
  const text = renderProjectRules(join(base, "ln"), opts())!;
  expect(text).not.toContain("PRIVATE");
  expect(text).not.toContain("leaked");
});

test("a provider that loads the first of several files (pi: AGENTS.md, else CLAUDE.md)", () => {
  const r = join(base, "pi");
  put(join(r, "CLAUDE.md"), "claude rules");
  put(join(r, ".github", "pull_request_template.md"));
  const pi = { firstOf: ["AGENTS.md", "CLAUDE.md"] };
  expect(renderProjectRules(r, opts({ cwd: r, native: pi }))).not.toContain("claude rules");
  put(join(r, "AGENTS.md"), "agents rules");
  const both = renderProjectRules(r, opts({ cwd: r, native: pi }))!;
  expect(both).not.toContain("agents rules");
  expect(both).toContain("claude rules");
});

test("every agent's files and skills directories; a skill linked or copied into another directory is listed once", () => {
  const r = join(base, "multi");
  put(join(r, "GEMINI.md"), "gemini rules");
  put(join(r, ".agents", "skills", "a", "SKILL.md"), "---\nname: a\ndescription: from agents\n---");
  put(join(r, ".gemini", "skills", "a", "SKILL.md"), "---\nname: a\ndescription: from agents\n---"); // a copy
  put(join(r, ".opencode", "skills", "b", "SKILL.md"), "---\nname: b\ndescription: from opencode\n---");
  const { symlinkSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(join(r, ".claude", "skills"), { recursive: true });
  symlinkSync(join(r, ".opencode", "skills", "b"), join(r, ".claude", "skills", "b"));
  expect(hasProjectRules(join(base, "multi"))).toBe(true);
  const text = renderProjectRules(r, opts())!;
  expect(text).toContain("### GEMINI.md\ngemini rules");
  expect(text.match(/- a: from agents/g)!.length).toBe(1);
  expect(text.match(/- b: from opencode/g)!.length).toBe(1);
  // codex has .agents/skills: the copy in .gemini/skills is the same skill
  const codex = renderProjectRules(r, opts({ cwd: r, native: { skills: [".agents/skills"] } }))!;
  expect(codex).not.toContain("- a:");
  expect(codex).toContain("- b: from opencode");
});

test("the same text under two names is given once; a copy of a file the provider has is not given", () => {
  const r = join(base, "same");
  put(join(r, "AGENTS.md"), "one rule\n");
  put(join(r, "GEMINI.md"), "one rule");
  const text = renderProjectRules(r, opts())!;
  expect(text.match(/one rule/g)!.length).toBe(1);
  expect(text).toContain("### GEMINI.md (the same text as AGENTS.md above)");
  // the provider loads AGENTS.md: GEMINI.md, a copy of it, gives nothing
  expect(renderProjectRules(r, opts({ cwd: r, native: { files: ["AGENTS.md"] } }))).toBeUndefined();
});

test("scope repo: a provider that reads from its repository's top level down does not have the files above it", () => {
  const outer = join(base, "outer");
  put(join(outer, "AGENTS.md"), "outer rules");
  mkdirSync(join(outer, "repo", ".git"), { recursive: true });
  const cwd = join(outer, "repo");
  expect(renderProjectRules(outer, opts({ cwd, native: { files: ["AGENTS.md"], scope: "repo" } }))).toContain("outer rules");
  expect(renderProjectRules(outer, opts({ cwd, native: { files: ["AGENTS.md"] } }))).toBeUndefined();
});

test("agy's argument names: AbsolutePath, Cwd and CommandLine", () => {
  expect(pathsOfToolCall("view_file", { AbsolutePath: "/w/a.ts" }, "/x")).toEqual(["/w/a.ts"]);
  expect(pathsOfToolCall("run_command", { CommandLine: "cd sub && ls", Cwd: "/w" }, "/x")).toEqual(["/w", "/w/sub"]);
});

test("a provider that does not expand @imports still gets the file its loaded file imports", () => {
  const r = join(base, "imp2");
  mkdirSync(join(r, ".git"), { recursive: true });
  put(join(r, "AGENTS.md"), "See @CLAUDE.md");
  put(join(r, "CLAUDE.md"), "claude-only rules");
  // codex loads AGENTS.md as text: "@CLAUDE.md" is not CLAUDE.md
  expect(renderProjectRules(r, opts({ cwd: r, native: { firstOf: ["AGENTS.md"], scope: "repo" } }))).toContain("claude-only rules");
  // Claude Code expands it
  put(join(r, "CLAUDE.md"), "See @AGENTS.md");
  put(join(r, "AGENTS.md"), "agents-only rules");
  expect(renderProjectRules(r, opts({ cwd: r, native: { files: ["CLAUDE.md"], imports: true } }))).toBeUndefined();
});

test("a project used through shell commands without a cd: file operands and redirections", () => {
  const repo = join(base, "shellrepo");
  put(join(repo, "AGENTS.md"), "shell rules");
  put(join(repo, "src", "index.ts"), "x");
  const c = claims();
  expect(projectRulesForToolCall("Bash", { command: "cat shellrepo/src/index.ts" }, base, opts(), c)).toContain("shell rules");
  for (const command of ["sed -i 's/a/b/' shellrepo/src/index.ts", "echo hi > shellrepo/new.txt", "ls shellrepo/src/*.ts", "grep -rn TODO shellrepo"]) {
    expect(pathsOfToolCall("Bash", { command }, base)).toContainEqual(expect.stringContaining(join(base, "shellrepo")));
  }
  // words that are not paths are not taken for one
  expect(pathsOfToolCall("Bash", { command: "git status && echo nothing/here" }, base)).toEqual([]);
});
