// The app's own settings: kept in a file, defaults when it is missing or wrong; the theme the window draws.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller, type Command } from "../src/controller.ts";
import { DEFAULT_PREFS, readPrefs, writePrefs, type Prefs } from "../src/prefs.ts";

test("prefs: written and read back; missing or bad means the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-prefs-"));
  try {
    const f = join(dir, "state", "desktop.json");
    expect(readPrefs(f)).toEqual({ theme: "system", showInternal: false, lang: "system", font: "", fontSize: 14, sideWidth: 300, infoWidth: 300 });
    const mine: Prefs = { theme: "light", showInternal: true, lang: "ja", font: "Noto Sans", fontSize: 16, sideWidth: 260, infoWidth: 400 };
    writePrefs(f, mine);
    expect(readPrefs(f)).toEqual(mine);
    writeFileSync(f, '{"theme":"neon","showInternal":"yes","lang":"fr","font":3,"fontSize":15,"sideWidth":9999,"infoWidth":"wide"}');
    expect(readPrefs(f)).toEqual({ ...DEFAULT_PREFS, sideWidth: 480 });
    // An older file: the new settings at their defaults.
    writeFileSync(f, '{"theme":"dark","showInternal":true}');
    expect(readPrefs(f)).toEqual({ ...DEFAULT_PREFS, theme: "dark", showInternal: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the theme: the setting, or the desktop's scheme for system; saved when changed", async () => {
  let saved: Prefs = { ...DEFAULT_PREFS };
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

const controller = (saved: { p: Prefs }, o: Partial<ConstructorParameters<typeof Controller>[0]> = {}) => new Controller({
  locate: async () => ({ error: "no daemon" }), needsSetup: () => false, setup: async () => {}, startDaemon: async () => { throw new Error("no"); },
  setupInfo: () => ({ dir: "/x", agents: [] }), atLogin: { get: async () => false, set: async () => {} }, avatarDir: "/nowhere",
  send: () => {}, prefs: { get: () => saved.p, set: (p) => { saved.p = p; } }, ...o,
});

test("language, font and column widths: kept, checked, and in every page's state", async () => {
  const saved = { p: { ...DEFAULT_PREFS } };
  const asked: string[] = [];
  const c = controller(saved, { systemLang: "zh-TW", systemFont: { lang: "zh-TW", family: "Noto Sans CJK TC" },
    fonts: { system: async (l) => { asked.push(l); return l === "ja" ? "Noto Sans CJK JP" : undefined; }, list: async () => ["Cantarell", "Noto Sans CJK TC"] } });
  await c.start();
  await Bun.sleep(0);
  let v = c.view();
  expect([v.lang, v.langSetting, v.fontFamily, v.fontSetting, v.fontSize, v.sideWidth, v.infoWidth]).toEqual(["zh-TW", "system", "Noto Sans CJK TC", "", 14, 300, 300]);
  expect(v.fonts).toEqual(["Cantarell", "Noto Sans CJK TC"]);
  // Another language: its own system font, found then.
  await c.handle({ t: "lang", value: "ja" });
  await Bun.sleep(0);
  v = c.view();
  expect([v.lang, v.langSetting, v.fontFamily, saved.p.lang]).toEqual(["ja", "ja", "Noto Sans CJK JP", "ja"]);
  // None found for a language: the last one stays (with an emoji SLINT_FONT_PATH, never an empty family).
  await c.handle({ t: "lang", value: "en" });
  await Bun.sleep(0);
  expect([c.view().lang, c.view().fontFamily, asked]).toEqual(["en", "Noto Sans CJK JP", ["ja", "en"]]);
  await c.handle({ t: "lang", value: "klingon" });
  expect([c.view().lang, saved.p.lang]).toEqual(["zh-TW", "system"]);
  // A family picked in Settings, and back to the system's.
  await c.handle({ t: "font", family: "Inter" });
  expect([c.view().fontFamily, c.view().fontSetting, c.view().fonts.at(-1), saved.p.font]).toEqual(["Inter", "Inter", "Inter", "Inter"]);
  await c.handle({ t: "font", family: "" });
  expect(c.view().fontFamily).toBe("Noto Sans CJK TC");
  await c.handle({ t: "fontSize", size: 18 });
  await c.handle({ t: "fontSize", size: 99 });
  expect([c.view().fontSize, saved.p.fontSize]).toEqual([18, 18]);
  await c.handle({ t: "layout", side: 100, info: 9000 });
  expect([c.view().sideWidth, c.view().infoWidth, saved.p.sideWidth, saved.p.infoWidth]).toEqual([220, 480, 220, 480]);
  // The unavailable page translated too.
  expect(c.view().view).toBe("unavailable");
  c.stop();
});

test("setup texts in the app's language", async () => {
  const saved = { p: { ...DEFAULT_PREFS, lang: "zh-TW" as const } };
  const c = controller(saved, { needsSetup: () => true, setupInfo: () => ({ dir: "/x", agents: [] }) });
  await c.start();
  expect(c.view().setupAgents).toBe("找不到 claude 或 codex。裝好其中一個後，再重新啟動 UniQlaw。");
  c.stop();
});
