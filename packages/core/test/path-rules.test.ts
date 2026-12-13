// The path side of permission rules (docs §10.5): Read / Edit rules decided for one path, path normalisation, and
// compilation to deny-only entries for providers whose native rules or sandbox take only that.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compilePathRules, decide, parseRules, pathAccess, pathArgs, pathRulesBlock, presetRules, resolvePermissions, parsePermissionsFile, sessionPathRules,
  type PermissionRule, type SessionPathRules } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function project() {
  const d = mkdtempSync(join(tmpdir(), "uq-paths-"));
  dirs.push(d);
  mkdirSync(join(d, ".uniqlaw", "jobs"), { recursive: true });
  mkdirSync(join(d, ".uniqlaw", "logs"));
  for (const f of ["settings.json", "gateway.json", "state.db", "jobs/a.md", "logs/x.log"]) writeFileSync(join(d, ".uniqlaw", f), "x");
  writeFileSync(join(d, "notes.txt"), "x");
  return d;
}

// The set docs §10.5 suggests for a chat: .uniqlaw closed, settings and jobs editable, logs readable.
const RECOMMENDED: PermissionRule[] = [
  { rule: "Read(.uniqlaw/**)", action: "deny" },
  { rule: "Read(.uniqlaw/settings.json)", action: "default" },
  { rule: "Edit(.uniqlaw/settings.json)", action: "default" },
  { rule: "Read(.uniqlaw/jobs/**)", action: "default" },
  { rule: "Edit(.uniqlaw/jobs/**)", action: "default" },
  { rule: "Read(.uniqlaw/logs/**)", action: "default" },
  { rule: "Edit(.uniqlaw/logs/**)", action: "deny" },
];
const session = (rules: PermissionRule[], d: string) => sessionPathRules(parseRules(rules), d)!;

test("no path rules: nothing to compile; a whole-tool deny is the tool policy's, not a path rule", () => {
  const d = project();
  expect(sessionPathRules([], d)).toBeUndefined();
  expect(sessionPathRules(parseRules([{ rule: "Edit", action: "deny" }]), d)).toBeUndefined();
  expect(sessionPathRules(parseRules([{ rule: "Read(x)", action: "allow" }]), d)).toBeUndefined();
  expect(session([{ rule: "Read(x)", action: "deny", strict: true }], d).strict).toBe(true);
});

test("last match wins; a path covers what is under it; globs; outside paths untouched", () => {
  const d = project();
  const s = session(RECOMMENDED, d);
  expect(pathAccess(s, ".uniqlaw/gateway.json", d)).toBe("none");
  expect(pathAccess(s, ".uniqlaw", d)).toBe("none");
  expect(pathAccess(s, ".uniqlaw/settings.json", d)).toBe("write");
  expect(pathAccess(s, ".uniqlaw/jobs/new.md", d)).toBe("write");
  expect(pathAccess(s, ".uniqlaw/logs/x.log", d)).toBe("read");
  expect(pathAccess(s, "notes.txt", d)).toBe("write");
  const pem = session([{ rule: "Read(**/*.pem)", action: "deny" }], d);
  expect(pathAccess(pem, "certs/k.pem", d)).toBe("none");
  expect(pathAccess(pem, "certs/k.txt", d)).toBe("write");
  // A Read deny closes the path for Edit too (nothing can be written that can't be read).
  expect(pathAccess(session([{ rule: "Read(secret)", action: "deny" }], d), "secret/a", d)).toBe("none");
});

test("paths as the tools read them: @ mention, ~, file://, symlinks, absolute, //abs", () => {
  const d = project();
  symlinkSync(join(d, ".uniqlaw"), join(d, "innocent"));
  const r = session([{ rule: "Read(.uniqlaw/**)", action: "deny" }], d);
  for (const p of ["@.uniqlaw/state.db", "innocent/state.db", `${d}/.uniqlaw/x`, `file://${d}/.uniqlaw/x`]) expect(pathAccess(r, p, d)).toBe("none");
  const home = join(homedir(), "zz-proj");
  expect(pathAccess(session([{ rule: "Read(~/zz-proj/.uniqlaw)", action: "deny" }], home), "~/zz-proj/.uniqlaw/settings.json", home)).toBe("none");
  expect(pathAccess(session([{ rule: `Read(/${d}/.uniqlaw)`, action: "deny" }], "/"), `${d}/.uniqlaw/x`, "/")).toBe("none");
});

test(":workspace is cwd plus dirScope: the moderate preset lets Edit there and nowhere else", () => {
  const d = project();
  const other = mkdtempSync(join(tmpdir(), "uq-paths-extra-"));
  dirs.push(other);
  const ctx = { cwd: d, dirScope: [other] };
  const edit = (p: string) => decide(presetRules("moderate"), { tool: "Edit", paths: [p] }, ctx).action;
  expect(edit("notes.txt")).toBe("default");
  expect(edit(join(other, "a"))).toBe("default");
  expect(edit("/etc/hosts")).toBe("deny");
  // `Edit(**)` is the whole tool: no path rule to compile (the level is held natively, and by the gate).
  expect(sessionPathRules(presetRules("moderate"), d, [other])).toBeUndefined();
  // A path rule under a closed tree with an exception that contains cwd: too wide to list, left to the live checks.
  expect(session([{ rule: `Edit(${tmpdir()}/**)`, action: "deny" }, { rule: "Edit(:workspace/**)", action: "default" }], d).compiled).toEqual([]);
});

test("compiled to deny-only entries: a restricted directory with exceptions is expanded into its children", () => {
  const d = project();
  const c = session(RECOMMENDED, d).compiled.map((e) => `${e.path.slice(d.length + 1)}${e.dir ? "/" : ""}:${e.access}`).sort();
  expect(c).toEqual([".uniqlaw/gateway.json:none", ".uniqlaw/logs/:read", ".uniqlaw/state.db:none"]);
  const closed = session([{ rule: "Read(.uniqlaw/**)", action: "deny" }], d);
  expect(closed.compiled.map((e) => [e.path.slice(d.length + 1), e.dir, e.access])).toEqual([[".uniqlaw", true, "none"]]);
  // A glob rule: the matches that exist now.
  writeFileSync(join(d, "k.pem"), "x");
  expect(compilePathRules(session([{ rule: "Read(*.pem)", action: "deny" }], d), d).map((e) => e.path)).toEqual([join(d, "k.pem")]);
});

test("scoped rules from permissions.json: only the session's rules reach its path rules", () => {
  const d = project();
  const f = parsePermissionsFile({ level: "unrestricted", rules: [
    { rule: "Read(.uniqlaw/**)", action: "deny", scope: { kinds: ["a2a"] }, strict: true },
    { rule: "Edit(.uniqlaw/**)", action: "deny", scope: { channels: ["slack:"] } },
  ] });
  const of = (channelKey: string, kind: "chat" | "a2a") => sessionPathRules(resolvePermissions(f, { channelKey, kind, profile: "main" }).rules, d);
  expect(of("a2a:alice:c", "a2a")!.strict).toBe(true);
  expect(pathAccess(of("slack:C1", "chat")!, ".uniqlaw/x", d)).toBe("read");
  expect(of("tg:1", "chat")).toBeUndefined();
});

test("the core gate's check: path arguments of a tool call; writes need write access", () => {
  const d = project();
  const s: SessionPathRules = session(RECOMMENDED, d);
  expect(pathArgs({ file_path: "a", pattern: "x", filePath: "b", notebook_path: "c", content: "d" })).toEqual(["a", "b", "c"]);
  expect(pathRulesBlock(s, [".uniqlaw/gateway.json"], d, false)).toContain("not accessible");
  expect(pathRulesBlock(s, [".uniqlaw/logs/x.log"], d, false)).toBeUndefined();
  expect(pathRulesBlock(s, [".uniqlaw/logs/x.log"], d, true)).toContain("read-only");
  expect(pathRulesBlock(s, [".uniqlaw/settings.json"], d, true)).toBeUndefined();
  expect(pathRulesBlock(undefined, [".uniqlaw/gateway.json"], d, true)).toBeUndefined();
});
