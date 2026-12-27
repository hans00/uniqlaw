import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS_FILE, parseSettings } from "@uniqlaw/core";
import { readPermissionLevel, writePermissionLevel } from "../src/permissions-file.ts";
import { defaultNodeProject, detectNodeAgents, nodeSettings, parseRoots, writeNodeProject } from "../src/node-setup.ts";

const home = mkdtempSync(join(tmpdir(), "uq-node-setup-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("default node project: XDG_DATA_HOME, else ~/.local/share", () => {
  expect(defaultNodeProject({ XDG_DATA_HOME: "/x/data" }, "/h")).toBe("/x/data/uniqlaw/node");
  expect(defaultNodeProject({ XDG_DATA_HOME: "relative" , HOME: "/home/u" }, "/h")).toBe("/home/u/.local/share/uniqlaw/node");
  expect(defaultNodeProject({}, "/h")).toBe("/h/.local/share/uniqlaw/node");
});

test("agents found on PATH become profiles; none found: all of them", () => {
  expect(detectNodeAgents((b) => (b === "codex" ? "/usr/bin/codex" : null))).toEqual(["codex"]);
  const one = nodeSettings({ roots: ["~"], agents: ["codex"] }, home);
  expect(one.profiles).toEqual({ codex: { provider: "codex" } });
  expect(one.bindings).toEqual({ default: "codex" });
  const none = nodeSettings({ roots: ["~"], agents: [] }, home);
  expect(Object.keys(none.profiles as object)).toEqual(["claude", "codex"]);
  expect(parseSettings(none).workers.roots).toEqual(["~"]);
});

test("folders: parsed from the field, must exist and be full paths", () => {
  expect(parseRoots(" ~ , ~/src\n/opt/x,~ ")).toEqual(["~", "~/src", "/opt/x"]);
  mkdirSync(join(home, "src"));
  expect(nodeSettings({ roots: ["~/src"], agents: ["claude"] }, home).workers).toEqual({ roots: ["~/src"] });
  expect(() => nodeSettings({ roots: ["~/nope"], agents: [] }, home)).toThrow("no folder");
  expect(() => nodeSettings({ roots: ["src"], agents: [] }, home)).toThrow("not a full path");
  expect(() => nodeSettings({ roots: [], agents: [] }, home)).toThrow("at least one");
});

test("writes settings once, never over existing ones", () => {
  const dir = join(home, "node");
  const p = writeNodeProject(dir, { roots: ["~"], agents: ["claude"] }, home);
  expect(JSON.parse(readFileSync(p, "utf8")).workers.roots).toEqual(["~"]);
  expect(() => writeNodeProject(dir, { roots: ["~"], agents: [] }, home)).toThrow("already exists");
});

test("the level picked at setup is this computer's own permissions.json; none picked, no file (the default level)", () => {
  const a = join(home, "node-a");
  writeNodeProject(a, { roots: ["~"], agents: ["claude"] }, home);
  expect(existsSync(join(a, ".uniqlaw", "permissions.json"))).toBe(false);
  expect(readPermissionLevel(a)).toBe("moderate");

  const b = join(home, "node-b");
  writeNodeProject(b, { roots: ["~"], agents: ["codex"], level: "strict" }, home);
  expect(readPermissionLevel(b)).toBe("strict");
  // Written whole, with the rules a daemon without a file has (inbound A2A stays closed).
  expect(JSON.parse(readFileSync(join(b, ".uniqlaw", "permissions.json"), "utf8"))).toEqual({ ...DEFAULT_PERMISSIONS_FILE, level: "strict" });

  // A permissions file that is already there (a project set up by hand, then opened by the app) keeps the rest.
  const c = join(home, "node-c");
  mkdirSync(join(c, ".uniqlaw"), { recursive: true });
  writeFileSync(join(c, ".uniqlaw", "permissions.json"), JSON.stringify({ level: "locked", rules: [{ rule: "Bash(git status)", action: "allow" }] }));
  writeNodeProject(c, { roots: ["~"], agents: [], level: "unrestricted" }, home);
  expect(JSON.parse(readFileSync(join(c, ".uniqlaw", "permissions.json"), "utf8"))).toEqual({ level: "unrestricted", rules: [{ rule: "Bash(git status)", action: "allow" }] });

  // Not a level: nothing is written at all.
  const d = join(home, "node-d");
  expect(() => writeNodeProject(d, { roots: ["~"], agents: [], level: "yolo" as never }, home)).toThrow("not a permission level");
  expect(existsSync(join(d, ".uniqlaw"))).toBe(false);
  expect(() => writePermissionLevel(b, "yolo" as never)).toThrow("not a permission level");
});
