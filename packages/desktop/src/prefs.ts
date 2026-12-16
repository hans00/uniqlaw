// The desktop app's own settings (the window's look, whether the chat shows internal messages), in a small JSON
// file in the node's state dir. Unreadable or missing: the defaults.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ThemeSetting } from "./view.ts";

export interface Prefs { theme: ThemeSetting; showInternal: boolean }

export const DEFAULT_PREFS: Prefs = { theme: "system", showInternal: false };

export function readPrefs(file: string): Prefs {
  try {
    const p = JSON.parse(readFileSync(file, "utf8")) as Partial<Prefs>;
    return {
      theme: p.theme === "light" || p.theme === "dark" ? p.theme : "system",
      showInternal: p.showInternal === true,
    };
  } catch { return { ...DEFAULT_PREFS }; }
}

export function writePrefs(file: string, p: Prefs) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(p, null, 2)}\n`);
}
