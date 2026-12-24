// Languages, as in the web console: the English text is the key. The phone's language decides.
import zhTW from "./i18n/zh-TW.ts";
import zhCN from "./i18n/zh-CN.ts";
import ja from "./i18n/ja.ts";
import consoleTW from "../../../packages/console/src/app/i18n/zh-TW.ts";
import consoleCN from "../../../packages/console/src/app/i18n/zh-CN.ts";
import consoleJA from "../../../packages/console/src/app/i18n/ja.ts";

export type Lang = "en" | "zh-TW" | "zh-CN" | "ja";
export const DICTS: Record<Lang, Record<string, string>> = { en: {}, "zh-TW": { ...consoleTW, ...zhTW }, "zh-CN": { ...consoleCN, ...zhCN }, ja: { ...consoleJA, ...ja } };

export function pickLang(tag: string): Lang {
  const l = tag.toLowerCase();
  if (l.startsWith("zh")) return /hant|tw|hk|mo/.test(l) ? "zh-TW" : "zh-CN";
  return l.startsWith("ja") ? "ja" : "en";
}
export const locale = (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return "en"; } })();
export const lang = pickLang(locale);

export function t(text: string, vars?: Record<string, string | number>): string {
  const s = DICTS[lang][text] ?? text;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}
