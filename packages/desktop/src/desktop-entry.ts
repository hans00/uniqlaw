// Run from an AppImage, the app has no menu entry or icon installed (a .deb installs both), so a Wayland taskbar
// can't match the window (app_id `uniqlaw-desktop`) to an icon. The app writes them for the current user:
// `$XDG_DATA_HOME/applications/uniqlaw-desktop.desktop` and the icon in the hicolor theme, from the image's own copy
// (package-appimage.sh puts it at the AppDir root). The entry is rewritten when it differs (the image moved, an
// older version wrote it). Its Icon is the file's path, not a theme name: a running GNOME Shell keeps the icon
// theme it read at login, so an icon installed later wasn't found by name and the taskbar showed a generic one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execArg } from "./autostart.ts";

type Env = Record<string, string | undefined>;

const dataHome = (env: Env) => (env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : join(env.HOME || homedir(), ".local", "share"));
export const desktopEntryFile = (env: Env = process.env) => join(dataHome(env), "applications", "uniqlaw-desktop.desktop");
export const iconFile = (env: Env = process.env) => join(dataHome(env), "icons", "hicolor", "scalable", "apps", "uniqlaw.svg");

const execLine = (appImage: string) => `Exec=${execArg(appImage)} %U`;

export function appImageEntry(appImage: string, icon: string): string {
  return `[Desktop Entry]
Type=Application
Name=UniQlaw
Comment=Lets your main UniQlaw agent work on this computer
${execLine(appImage)}
Icon=${icon}
Terminal=false
Categories=Utility;
StartupWMClass=uniqlaw-desktop
`;
}

/** Writes what is missing or stale; nothing outside an AppImage. Returns the files written. */
export function installAppImageEntry(env: Env = process.env, execPath = process.execPath): string[] {
  const appImage = env.APPIMAGE;
  if (!appImage) return [];
  const written: string[] = [];
  const entry = desktopEntryFile(env);
  const old = existsSync(entry) ? readFileSync(entry, "utf8") : undefined;
  const want = appImageEntry(appImage, iconFile(env));
  if (old !== want) {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, want);
    written.push(entry);
  }
  // The AppDir (mounted image): $APPDIR, else two levels above usr/bin/uniqlaw-desktop.
  const src = join(env.APPDIR || join(dirname(execPath), "..", ".."), "uniqlaw.svg");
  const icon = iconFile(env);
  if (existsSync(src)) {
    const svg = readFileSync(src);
    if (!existsSync(icon) || !readFileSync(icon).equals(svg)) {
      mkdirSync(dirname(icon), { recursive: true });
      writeFileSync(icon, svg);
      written.push(icon);
    }
  }
  return written;
}
