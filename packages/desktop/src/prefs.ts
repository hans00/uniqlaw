// The desktop app's own settings (the window's look, language, font, column widths, whether the chat shows internal
// messages), in a small JSON file in the node's state dir. Unreadable or missing: the defaults; a bad value: its
// default.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDirOf } from "@uniqlaw/daemon";
import { isLang, type LangSetting } from "./i18n.ts";
import type { ThemeSetting } from "./view.ts";

export interface Prefs {
  theme: ThemeSetting;
  showInternal: boolean;
  lang: LangSetting;
  /** Font family; "" = the system's UI font. */
  font: string;
  fontSize: number;
  sideWidth: number;
  infoWidth: number;
}

export const FONT_SIZES = [13, 14, 16, 18];
export const SIDE_WIDTH = { min: 220, max: 480 };
export const INFO_WIDTH = { min: 260, max: 480 };

export const DEFAULT_PREFS: Prefs = { theme: "system", showInternal: false, lang: "system", font: "", fontSize: 14, sideWidth: 300, infoWidth: 300 };

export const prefsFileOf = (projectDir: string) => join(stateDirOf(projectDir), "desktop.json");

/** A width in its range; not a number: the default. */
export const clampWidth = (v: unknown, r: { min: number; max: number }, def: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(r.max, Math.max(r.min, v))) : def;

/** Every field checked: what a file (or the window) says, made valid. */
export function normalizePrefs(p: Partial<Record<keyof Prefs, unknown>>): Prefs {
  const d = DEFAULT_PREFS;
  return {
    theme: p.theme === "light" || p.theme === "dark" ? p.theme : "system",
    showInternal: p.showInternal === true,
    lang: isLang(p.lang) ? p.lang : "system",
    font: typeof p.font === "string" ? p.font.slice(0, 200) : "",
    fontSize: FONT_SIZES.includes(p.fontSize as number) ? p.fontSize as number : d.fontSize,
    sideWidth: clampWidth(p.sideWidth, SIDE_WIDTH, d.sideWidth),
    infoWidth: clampWidth(p.infoWidth, INFO_WIDTH, d.infoWidth),
  };
}

export function readPrefs(file: string): Prefs {
  try { return normalizePrefs(JSON.parse(readFileSync(file, "utf8")) as Partial<Prefs>); } catch { return { ...DEFAULT_PREFS }; }
}

export function writePrefs(file: string, p: Prefs) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(p, null, 2)}\n`);
}
