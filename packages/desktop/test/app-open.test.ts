// The tray's note to the window about which app to show (app-open.ts).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appOpenFile, askOpenApp, takeOpenApp } from "../src/app-open.ts";

const dir = mkdtempSync(join(tmpdir(), "uq-app-open-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the note is read once, only while fresh, and only if it names an app", () => {
  expect(takeOpenApp(dir)).toBeUndefined();
  askOpenApp(join(dir, "state"), { app: "living-room", link: "k2" }, 1000);
  expect(takeOpenApp(join(dir, "state"), 1500)).toEqual({ app: "living-room", link: "k2" });
  expect(takeOpenApp(join(dir, "state"), 1500)).toBeUndefined();
  // Left by a window that never came: not opened minutes later.
  askOpenApp(dir, { app: "bills", link: "" }, 1000);
  expect(takeOpenApp(dir, 1000 + 60_000)).toBeUndefined();
  expect(existsSync(appOpenFile(dir))).toBe(false);
  for (const bad of ["not json", JSON.stringify({ app: "../x", link: "", at: 1000 }), JSON.stringify({ app: 7, at: 1000 }), JSON.stringify({ app: "ok" })]) {
    writeFileSync(appOpenFile(dir), bad);
    expect(takeOpenApp(dir, 1000)).toBeUndefined();
  }
});
