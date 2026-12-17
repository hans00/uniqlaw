// Every word the window (window/ui/app.slint) shows through @tr has a translation in each language it bundles.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "../window");
const unquote = (s: string) => s.replace(/\\(.)/g, "$1");

function trStrings(): Set<string> {
  const src = readFileSync(join(dir, "ui/app.slint"), "utf8");
  return new Set([...src.matchAll(/@tr\("((?:[^"\\]|\\.)*)"/g)].map((m) => unquote(m[1]!)));
}

function catalog(lang: string): Map<string, string> {
  const po = readFileSync(join(dir, "translations", lang, "LC_MESSAGES", "uniqlaw-window.po"), "utf8");
  const out = new Map<string, string>();
  for (const m of po.matchAll(/msgid "((?:[^"\\]|\\.)*)"\nmsgstr "((?:[^"\\]|\\.)*)"/g)) if (m[1]) out.set(unquote(m[1]), unquote(m[2]!));
  return out;
}

describe("window translations", () => {
  const langs = readdirSync(join(dir, "translations"));
  test("the bundled languages", () => expect(langs.sort()).toEqual(["ja", "zh_CN", "zh_TW"]));
  for (const lang of langs) {
    test(`${lang}: every @tr string, with the same placeholders`, () => {
      const cat = catalog(lang);
      for (const s of trStrings()) {
        const t = cat.get(s);
        expect(t ? "" : `missing: ${s}`).toBe("");
        expect((t!.match(/\{\}/g) ?? []).length).toBe((s.match(/\{\}/g) ?? []).length);
      }
    });
  }
});
