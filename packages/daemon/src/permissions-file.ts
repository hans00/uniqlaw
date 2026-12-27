// Editing `.uniqlaw/permissions.json` from the web console (docs §10.5): read it (or the defaults a daemon uses with
// no file), validate an edit with the same schema the daemon loads it with, and write it atomically after keeping
// the previous file under `.uniqlaw/.history/`. The running daemon reads the file once, so a save applies on reload.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS_FILE, LEVEL_PRESETS, parsePermissionsFile, permissionsPath, permissionsWarnings, type SecurityLevel } from "@uniqlaw/core";

const HISTORY_KEEP = 30;
const etagOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

export interface PermissionsDoc { path: string; exists: boolean; raw: Record<string, unknown>; etag: string; mtime: number | null }

/** The file as it is on disk; with none, the defaults the daemon would use (`exists` false, etag of the empty file). */
export function readPermissionsDoc(projectDir: string): PermissionsDoc {
  const path = permissionsPath(projectDir);
  if (!existsSync(path)) return { path, exists: false, raw: structuredClone(DEFAULT_PERMISSIONS_FILE) as Record<string, unknown>, etag: etagOf(""), mtime: null };
  const text = readFileSync(path, "utf8");
  return { path, exists: true, raw: JSON.parse(text) as Record<string, unknown>, etag: etagOf(text), mtime: statSync(path).mtimeMs };
}

/** Problems an edit has: schema errors (one per line) and warnings (a scope naming a profile that doesn't exist). */
export function checkPermissions(raw: unknown, profiles: string[]): { errors: string[]; warnings: string[] } {
  try { return { errors: [], warnings: permissionsWarnings(parsePermissionsFile(raw), profiles) }; }
  catch (e) { return { errors: (e instanceof Error ? e.message : String(e)).split("\n").map((l) => l.replace(/^invalid permissions\.json:?\s*/, "").trim()).filter(Boolean), warnings: [] }; }
}

export function writePermissionsDoc(projectDir: string, raw: Record<string, unknown>): string {
  const path = permissionsPath(projectDir);
  const dir = join(projectDir, ".uniqlaw");
  mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  if (existsSync(path)) {
    const h = join(dir, ".history");
    mkdirSync(h, { recursive: true, mode: 0o700 });
    writeFileSync(join(h, `permissions-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), readFileSync(path), { mode: 0o600 });
    const old = readdirSync(h).filter((f) => /^permissions-.*\.json$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - HISTORY_KEEP))) rmSync(join(h, f), { force: true });
  }
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return etagOf(text);
}

/** The levels, least to most the agents may do by themselves (docs §10.5). */
export const PERMISSION_LEVELS = ["locked", "strict", "moderate", "unrestricted"] as const satisfies readonly SecurityLevel[];
export const isPermissionLevel = (v: unknown): v is SecurityLevel => typeof v === "string" && Object.hasOwn(LEVEL_PRESETS, v);

/** The level the file says (with none: the default's). Throws when the file can't be read or isn't valid. */
export function readPermissionLevel(projectDir: string): SecurityLevel {
  return parsePermissionsFile(readPermissionsDoc(projectDir).raw).level;
}

/** Sets the file's top-level `level` and leaves the rest of it (rules, judge, overrides) as it is; with no file yet,
 *  the defaults are written with it. The running daemon keeps the level it started with until it reloads. */
export function writePermissionLevel(projectDir: string, level: SecurityLevel): void {
  if (!isPermissionLevel(level)) throw new Error(`"${String(level)}" is not a permission level (${PERMISSION_LEVELS.join(", ")})`);
  const raw = { ...readPermissionsDoc(projectDir).raw, level };
  parsePermissionsFile(raw);
  writePermissionsDoc(projectDir, raw);
}
