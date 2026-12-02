// Console languages (docs §17 M7). Gettext style: the English text is the key, so a missing translation shows
// English, never an id. `{name}` placeholders are filled from `vars`. The browser's language picks the default;
// a choice made in the header is kept in this browser.
import { signal } from "@preact/signals";
import zhTW from "./i18n/zh-TW.ts";
import zhCN from "./i18n/zh-CN.ts";
import ja from "./i18n/ja.ts";

export const LANGS = { en: "English", "zh-TW": "繁體中文", "zh-CN": "简体中文", ja: "日本語" } as const;
export type Lang = keyof typeof LANGS;
const DICTS: Record<Lang, Record<string, string>> = { en: {}, "zh-TW": zhTW, "zh-CN": zhCN, ja };

/** Best match for a list of BCP 47 tags (navigator.languages). */
export function detectLang(tags: readonly string[]): Lang {
  for (const raw of tags) {
    const t = raw.toLowerCase();
    if (t.startsWith("zh")) return /hant|tw|hk|mo/.test(t) ? "zh-TW" : "zh-CN";
    if (t.startsWith("ja")) return "ja";
    if (t.startsWith("en")) return "en";
  }
  return "en";
}

const KEY = "uq.lang";
const stored = (): Lang | undefined => { try { const v = localStorage.getItem(KEY); return v && v in LANGS ? v as Lang : undefined; } catch { return undefined; } };
const browser = (): readonly string[] => (typeof navigator !== "undefined" ? (navigator.languages?.length ? navigator.languages : [navigator.language ?? "en"]) : ["en"]);

export const lang = signal<Lang>(stored() ?? detectLang(browser()));
/** null = follow the browser again. */
export function setLang(l: Lang | null) {
  try { l ? localStorage.setItem(KEY, l) : localStorage.removeItem(KEY); } catch { /* private mode */ }
  lang.value = l ?? detectLang(browser());
  applyLang();
}
export function applyLang() { if (typeof document !== "undefined") document.documentElement.lang = lang.value; }
export const langChosen = () => stored() !== undefined;

/** Translate. Reading `lang.value` makes the calling component re-render when the language changes. */
export function t(text: string, vars?: Record<string, string | number>): string {
  const s = DICTS[lang.value][text] ?? text;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}

/** Marks text for translation where it is defined (tables of labels); t() translates it where it is shown. */
export const N = (text: string) => text;

/** Locale for dates and numbers. */
export const locale = () => lang.value;
