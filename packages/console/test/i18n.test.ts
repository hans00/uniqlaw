// Every text the console marks with t("…") or N("…") has a translation in each language, with the same placeholders.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zhTW from "../src/app/i18n/zh-TW.ts";
import zhCN from "../src/app/i18n/zh-CN.ts";
import ja from "../src/app/i18n/ja.ts";
import { detectLang } from "../src/app/i18n.ts";

const APP = join(import.meta.dir, "../src/app");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "i18n" ? [] : files(p);
    return /\.tsx?$/.test(f) ? [p] : [];
  });
}
function keys(): Set<string> {
  const out = new Set<string>();
  for (const f of files(APP)) {
    for (const m of readFileSync(f, "utf8").matchAll(/\b[tN]\(\s*"((?:[^"\\]|\\.)*)"/g)) out.add(JSON.parse(`"${m[1]}"`));
  }
  return out;
}
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

describe("console translations", () => {
  const used = keys();
  for (const [name, dict] of [["zh-TW", zhTW], ["zh-CN", zhCN], ["ja", ja]] as const) {
    test(`${name} covers every text`, () => {
      expect([...used].filter((k) => !(k in dict))).toEqual([]);
    });
    test(`${name} has no stale texts`, () => {
      expect(Object.keys(dict).filter((k) => !used.has(k))).toEqual([]);
    });
    test(`${name} keeps the placeholders`, () => {
      expect(Object.entries(dict).filter(([k, v]) => holes(k) !== holes(v)).map(([k]) => k)).toEqual([]);
    });
  }
});

describe("detectLang", () => {
  test("picks the first supported browser language", () => {
    expect(detectLang(["zh-TW", "en"])).toBe("zh-TW");
    expect(detectLang(["zh-Hant-HK"])).toBe("zh-TW");
    expect(detectLang(["zh-CN"])).toBe("zh-CN");
    expect(detectLang(["zh"])).toBe("zh-CN");
    expect(detectLang(["fr-FR", "ja-JP"])).toBe("ja");
    expect(detectLang(["en-GB"])).toBe("en");
    expect(detectLang(["de"])).toBe("en");
  });
});
