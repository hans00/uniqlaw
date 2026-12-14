import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliCommand, projectDirOf } from "../src/launch.ts";

const tmp = mkdtempSync(join(tmpdir(), "uq-desktop-launch-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("project: --project, else a UniQlaw project in cwd, else the default node project", () => {
  const proj = join(tmp, "p");
  mkdirSync(join(proj, ".uniqlaw"), { recursive: true });
  writeFileSync(join(proj, ".uniqlaw", "settings.json"), "{}");
  const env = { XDG_DATA_HOME: "/d" };
  expect(projectDirOf(["bun", "main", "--project", "x"], "/w", env)).toBe("/w/x");
  expect(projectDirOf(["bun", "main"], proj, env)).toBe(proj);
  expect(projectDirOf(["bun", "main"], tmp, env)).toBe("/d/uniqlaw/node");
});

test("the uniqlaw command: env, next to the binary, the checkout's sources, PATH", () => {
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const none = () => null;
  expect(cliCommand({ UNIQLAW_CLI: "/x/uniqlaw" }, "/b/desk", none, "/nowhere")).toEqual(["/x/uniqlaw"]);
  writeFileSync(join(bin, "uniqlaw"), "");
  expect(cliCommand({}, join(bin, "uniqlaw-desktop"), none, "/nowhere")).toEqual([join(bin, "uniqlaw")]);
  expect(cliCommand({}, "/b/bun", none, import.meta.dir.replace(/test$/, "src"))).toEqual(["/b/bun", join(import.meta.dir, "..", "..", "cli", "src", "main.ts")]);
  expect(cliCommand({}, "/b/bun", () => "/usr/bin/uniqlaw", "/nowhere")).toEqual(["/usr/bin/uniqlaw"]);
  expect(cliCommand({}, "/b/bun", none, "/nowhere")).toBeUndefined();
});

test("the window runs on XWayland when there is one (GNOME draws no title bar for it on Wayland), unless asked not to", async () => {
  const { windowEnv } = await import("../src/resident.ts");
  const both = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", HOME: "/h" };
  expect(windowEnv(both)).toEqual({ DISPLAY: ":0", HOME: "/h" });
  expect(windowEnv({ ...both, UNIQLAW_DESKTOP_WAYLAND: "1" })).toEqual({ ...both, UNIQLAW_DESKTOP_WAYLAND: "1" });
  // Wayland only (no XWayland): it stays there.
  expect(windowEnv({ WAYLAND_DISPLAY: "wayland-0" })).toEqual({ WAYLAND_DISPLAY: "wayland-0" });
  expect(windowEnv({ DISPLAY: ":0" })).toEqual({ DISPLAY: ":0" });
});
