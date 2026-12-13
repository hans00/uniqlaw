// settings.pathRules (docs §20.7): scope, last match wins, path normalisation, compilation to deny-only entries.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compilePathRules, parseSettings, pathAccess, pathArgs, pathRulesBlock, rulesFor, sessionPathRules, type PathRule } from "../src/index.ts";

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

const RECOMMENDED: PathRule[] = [
  { path: ".uniqlaw/**", access: "none", scope: { kinds: ["a2a"] }, strict: true },
  { path: ".uniqlaw/**", access: "none", scope: { kinds: ["chat", "cron", "worker"] } },
  { path: ".uniqlaw/settings.json", access: "write", scope: { kinds: ["chat", "cron", "worker"] } },
  { path: ".uniqlaw/jobs/**", access: "write", scope: { kinds: ["chat", "cron", "worker"] } },
  { path: ".uniqlaw/logs/**", access: "read", scope: { kinds: ["chat"] } },
];

test("none by default; the settings schema takes the recommended set", () => {
  expect(parseSettings({}).pathRules).toEqual([]);
  expect(parseSettings({ pathRules: RECOMMENDED }).pathRules).toHaveLength(5);
  expect(() => parseSettings({ pathRules: [{ path: "x", access: "hidden" }] })).toThrow();
});

test("scope: kinds, channel-key prefixes, profiles; all given fields must match", () => {
  const rules: PathRule[] = [
    { path: "a", access: "none" },
    { path: "b", access: "none", scope: { channels: ["a2a:anonymous"] } },
    { path: "c", access: "none", scope: { channels: ["slack:"], kinds: ["chat"] } },
    { path: "d", access: "none", scope: { profiles: ["main"] } },
  ];
  const paths = (channelKey: string, kind: "chat" | "a2a" | "cron" | "worker", profile = "x") => rulesFor(rules, { channelKey, kind, profile }).map((r) => r.path);
  expect(paths("a2a:anonymous:c1", "a2a")).toEqual(["a", "b"]);
  expect(paths("a2a:key.ab:c1", "a2a")).toEqual(["a"]);
  expect(paths("slack:C1", "chat")).toEqual(["a", "c"]);
  expect(paths("slack:C1", "cron")).toEqual(["a"]);
  expect(paths("telegram:1", "chat", "main")).toEqual(["a", "d"]);
});

test("last match wins; a path covers what is under it; globs; outside paths untouched", () => {
  const d = project();
  const chat = rulesFor(RECOMMENDED, { channelKey: "telegram:1", kind: "chat", profile: "main" });
  expect(pathAccess(chat, ".uniqlaw/gateway.json", d)).toBe("none");
  expect(pathAccess(chat, ".uniqlaw", d)).toBe("none");
  expect(pathAccess(chat, ".uniqlaw/settings.json", d)).toBe("write");
  expect(pathAccess(chat, ".uniqlaw/jobs/new.md", d)).toBe("write");
  expect(pathAccess(chat, ".uniqlaw/logs/x.log", d)).toBe("read");
  expect(pathAccess(chat, "notes.txt", d)).toBe("write");
  const a2a = rulesFor(RECOMMENDED, { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" });
  expect(pathAccess(a2a, ".uniqlaw/settings.json", d)).toBe("none");
  expect(pathAccess([{ path: "**/*.pem", access: "none" }], "certs/k.pem", d)).toBe("none");
  expect(pathAccess([{ path: "**/*.pem", access: "none" }], "certs/k.txt", d)).toBe("write");
});

test("paths as the tools read them: @ mention, ~, file://, symlinks, absolute", () => {
  const d = project();
  symlinkSync(join(d, ".uniqlaw"), join(d, "innocent"));
  const r: PathRule[] = [{ path: ".uniqlaw/**", access: "none" }];
  for (const p of ["@.uniqlaw/state.db", "innocent/state.db", `${d}/.uniqlaw/x`, `file://${d}/.uniqlaw/x`]) expect(pathAccess(r, p, d)).toBe("none");
  expect(pathAccess([{ path: "~/zz-proj/.uniqlaw", access: "none" }], "~/zz-proj/.uniqlaw/settings.json", join(homedir(), "zz-proj"))).toBe("none");
});

test("compiled to deny-only entries: a restricted directory with exceptions is expanded into its children", () => {
  const d = project();
  const chat = rulesFor(RECOMMENDED, { channelKey: "telegram:1", kind: "chat", profile: "main" });
  const c = compilePathRules(chat, d).map((e) => `${e.path.slice(d.length + 1)}${e.dir ? "/" : ""}:${e.access}`).sort();
  expect(c).toEqual([".uniqlaw/gateway.json:none", ".uniqlaw/logs/:read", ".uniqlaw/state.db:none"]);
  const a2a = sessionPathRules(RECOMMENDED, { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" }, d)!;
  expect(a2a.strict).toBe(true);
  expect(a2a.compiled.map((e) => [e.path.slice(d.length + 1), e.dir, e.access])).toEqual([[".uniqlaw", true, "none"]]);
  expect(sessionPathRules([], { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" }, d)).toBeUndefined();
  // A glob rule: the matches that exist now.
  writeFileSync(join(d, "k.pem"), "x");
  expect(compilePathRules([{ path: "*.pem", access: "none" }], d).map((e) => e.path)).toEqual([join(d, "k.pem")]);
});

test("the core gate's check: path arguments of a tool call; writes need write access", () => {
  const d = project();
  const s = sessionPathRules(RECOMMENDED, { channelKey: "telegram:1", kind: "chat", profile: "main" }, d);
  expect(pathArgs({ file_path: "a", pattern: "x", filePath: "b", notebook_path: "c", content: "d" })).toEqual(["a", "b", "c"]);
  expect(pathRulesBlock(s, { file_path: ".uniqlaw/gateway.json" }, d, false)).toContain("not accessible");
  expect(pathRulesBlock(s, { file_path: ".uniqlaw/logs/x.log" }, d, false)).toBeUndefined();
  expect(pathRulesBlock(s, { file_path: ".uniqlaw/logs/x.log" }, d, true)).toContain("read-only");
  expect(pathRulesBlock(s, { file_path: ".uniqlaw/settings.json" }, d, true)).toBeUndefined();
  expect(pathRulesBlock(undefined, { file_path: ".uniqlaw/gateway.json" }, d, true)).toBeUndefined();
});
