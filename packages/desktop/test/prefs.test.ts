// The app's own settings: kept in a file, defaults when it is missing or wrong; the theme the window draws.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller, type Command } from "../src/controller.ts";
import { readPrefs, writePrefs, type Prefs } from "../src/prefs.ts";

test("prefs: written and read back; missing or bad means the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-prefs-"));
  try {
    const f = join(dir, "state", "desktop.json");
    expect(readPrefs(f)).toEqual({ theme: "system", showInternal: false });
    writePrefs(f, { theme: "light", showInternal: true });
    expect(readPrefs(f)).toEqual({ theme: "light", showInternal: true });
    writeFileSync(f, '{"theme":"neon","showInternal":"yes"}');
    expect(readPrefs(f)).toEqual({ theme: "system", showInternal: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the theme: the setting, or the desktop's scheme for system; saved when changed", async () => {
  let saved: Prefs = { theme: "system", showInternal: false };
  const sent: Command[] = [];
  const c = new Controller({
    locate: async () => ({ error: "no daemon" }), needsSetup: () => false, setup: async () => {}, startDaemon: async () => { throw new Error("no"); },
    setupInfo: () => ({ dir: "/x", agents: [] }), atLogin: { get: async () => false, set: async () => {} }, avatarDir: "/nowhere",
    send: (x) => sent.push(x), prefs: { get: () => saved, set: (p) => { saved = p; } },
  });
  await c.start();
  expect([c.view().theme, c.view().themeSetting]).toEqual(["dark", "system"]); // scheme unknown
  c.setSystemScheme("light");
  expect(c.view().theme).toBe("light");
  await c.handle({ t: "theme", value: "dark" });
  expect([c.view().theme, c.view().themeSetting, saved.theme]).toEqual(["dark", "dark", "dark"]);
  await c.handle({ t: "showInternal", on: true });
  expect([c.view().showInternal, saved.showInternal]).toEqual([true, true]);
  // Before a daemon too (the page asking to start it).
  expect(c.view().view).toBe("unavailable");
  await Bun.sleep(0);
  const last = sent.at(-1);
  expect(last?.t === "state" && last.state.theme).toBe("dark");
  c.stop();
});
