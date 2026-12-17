// The app's languages: which one the desktop asks for, and every dictionary complete.
import { expect, test } from "bun:test";
import { dictionaries, resolveLang, systemLang, tr } from "../src/i18n.ts";
import { menuItems, tooltipText } from "../src/tray.ts";

test("the desktop's language from the locale variables", () => {
  expect(systemLang({})).toBe("en");
  expect(systemLang({ LANG: "zh_TW.UTF-8" })).toBe("zh-TW");
  expect(systemLang({ LANG: "zh_HK.UTF-8" })).toBe("zh-TW");
  expect(systemLang({ LANGUAGE: "zh_Hant:en" })).toBe("zh-TW");
  expect(systemLang({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
  expect(systemLang({ LANG: "zh_SG.UTF-8" })).toBe("zh-CN");
  expect(systemLang({ LANG: "ja_JP.UTF-8" })).toBe("ja");
  expect(systemLang({ LANG: "de_DE.UTF-8" })).toBe("en");
  // LC_ALL first, then LC_MESSAGES; C / POSIX name none.
  expect(systemLang({ LC_ALL: "ja_JP.UTF-8", LANG: "zh_TW.UTF-8" })).toBe("ja");
  expect(systemLang({ LC_MESSAGES: "zh_CN.UTF-8", LANG: "en_US.UTF-8" })).toBe("zh-CN");
  expect(systemLang({ LC_ALL: "C.UTF-8", LANG: "POSIX", LANGUAGE: "ja" })).toBe("ja");
  expect(resolveLang("system", "ja")).toBe("ja");
  expect(resolveLang("zh-CN", "ja")).toBe("zh-CN");
});

test("translations: placeholders filled; a text without one stays English; no dictionary misses a key", () => {
  expect(tr("zh-TW")("{n} workers", { n: 3 })).toBe("3 個 worker");
  expect(tr("ja")("Something new")).toBe("Something new");
  expect(tr("en")("Used {n} tools", { n: 2 })).toBe("Used 2 tools");
  const d = dictionaries();
  const keys = new Set(Object.values(d).flatMap((x) => Object.keys(x)));
  for (const [lang, dict] of Object.entries(d)) {
    expect([lang, [...keys].filter((k) => !(k in dict))]).toEqual([lang, []]);
    // The same placeholders as the English text.
    for (const [k, v] of Object.entries(dict)) expect([k, v.match(/\{\w+\}/g)?.sort()]).toEqual([k, k.match(/\{\w+\}/g)?.sort()]);
  }
});

test("the tray in the app's language", () => {
  const labels = menuItems({ connection: "connected", computer: "desk", approvals: 2, workers: 1, lang: "zh-TW" }).filter((m) => !m.separator).map((m) => m.label);
  expect(labels).toEqual(["desk: 已連線", "2 個待核准", "中斷連線", "全部停止（1 個 worker）", "開啟視窗", "結束"]);
  expect(tooltipText({ connection: "link-down", approvals: 1, workers: 0, lang: "ja" })).toBe("再接続中… · 承認待ち 1 件");
});
