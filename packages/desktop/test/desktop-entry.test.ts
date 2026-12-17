// Run from an AppImage: a menu entry and icon for the taskbar, written once (again when the image moved).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopEntryFile, iconFile, installAppImageEntry } from "../src/desktop-entry.ts";

test("an AppImage gets its desktop entry and icon; nothing else does", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-entry-"));
  try {
    const appDir = join(dir, "mnt");
    mkdirSync(appDir);
    writeFileSync(join(appDir, "uniqlaw.svg"), "<svg/>");
    const env = { HOME: join(dir, "home"), XDG_DATA_HOME: join(dir, "data"), APPIMAGE: join(dir, "Apps", "Uni Qlaw.AppImage"), APPDIR: appDir };
    expect(installAppImageEntry({ ...env, APPIMAGE: undefined })).toEqual([]);
    expect(installAppImageEntry(env)).toEqual([join(dir, "data", "applications", "uniqlaw-desktop.desktop"), join(dir, "data", "icons", "hicolor", "scalable", "apps", "uniqlaw.svg")]);
    const entry = readFileSync(desktopEntryFile(env), "utf8");
    expect(entry).toContain(`\nExec="${env.APPIMAGE}" %U\n`);
    for (const l of ["Name=UniQlaw", "Terminal=false", "Type=Application", "Categories=Utility;", "StartupWMClass=uniqlaw-desktop"]) expect(entry).toContain(`\n${l}\n`);
    expect(entry).toContain(`\nIcon=${iconFile(env)}\n`);
    expect(readFileSync(iconFile(env), "utf8")).toBe("<svg/>");
    // Unchanged: nothing written.
    expect(installAppImageEntry(env)).toEqual([]);
    // The image moved: the entry follows; a new icon in the image replaces the old.
    writeFileSync(join(appDir, "uniqlaw.svg"), "<svg id='2'/>");
    expect(installAppImageEntry({ ...env, APPIMAGE: "/opt/u.AppImage" }).length).toBe(2);
    expect(readFileSync(desktopEntryFile(env), "utf8")).toContain("\nExec=/opt/u.AppImage %U\n");
    // An entry an older version wrote (Icon by name) is rewritten.
    writeFileSync(desktopEntryFile(env), readFileSync(desktopEntryFile(env), "utf8").replace(/\nIcon=.*\n/, "\nIcon=uniqlaw\n"));
    expect(installAppImageEntry({ ...env, APPIMAGE: "/opt/u.AppImage" })).toEqual([desktopEntryFile(env)]);
    // No XDG_DATA_HOME: ~/.local/share.
    expect(desktopEntryFile({ HOME: "/h" })).toBe("/h/.local/share/applications/uniqlaw-desktop.desktop");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
