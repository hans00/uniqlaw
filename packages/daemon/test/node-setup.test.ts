import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSettings } from "@uniqlaw/core";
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
