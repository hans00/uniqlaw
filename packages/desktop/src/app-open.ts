// The tray's pinned apps (docs/design/apps.md §5.3): choosing one opens the window at that app. The tray is in the
// resident app and the window is another process; a signal raises a window that is open but carries no words, so
// which app is meant is left as a note in the project's state folder, which the window reads once.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface AppToOpen { app: string; /** The main agent it is of (a link's id; "" is the first). */ link: string }
/** A note older than this was for a window that never came. */
const FRESH_MS = 20_000;

export const appOpenFile = (stateDir: string) => join(stateDir, "desktop-open-app.json");

export function askOpenApp(stateDir: string, a: AppToOpen, now = Date.now()) {
  const file = appOpenFile(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...a, at: now }), { mode: 0o600 });
}

/** The app the tray asked for, if it just did; the note is gone afterwards. */
export function takeOpenApp(stateDir: string, now = Date.now()): AppToOpen | undefined {
  const file = appOpenFile(stateDir);
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch { return undefined; }
  rmSync(file, { force: true });
  try {
    const j = JSON.parse(raw) as { app?: unknown; link?: unknown; at?: unknown };
    if (typeof j.app !== "string" || !/^[\w.-]{1,64}$/.test(j.app) || typeof j.at !== "number" || now - j.at > FRESH_MS || now < j.at - FRESH_MS) return undefined;
    return { app: j.app, link: typeof j.link === "string" ? j.link.slice(0, 64) : "" };
  } catch { return undefined; }
}
