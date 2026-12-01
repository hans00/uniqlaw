// Editing `.uniqlaw/settings.json` from the web console (docs §17 M2): read it with plain-text secrets masked,
// validate an edit (core schema + each enabled plugin's configSchema), and write it atomically (tmp + rename) after
// keeping the previous file under `.uniqlaw/.history/`. SecretRefs ({env}|{file}|{command}) are shown as they are:
// they are references, not secrets.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSettings } from "@uniqlaw/core";

/** Stands in for a masked value. Sending it back unchanged keeps the value on disk. */
export const MASK = "••••••••";
const HISTORY_KEEP = 30;
/** Plugin config keys whose plain-text values are secrets. */
const SECRET_KEY = /(token|secret|password|passwd|apikey|api_key|accesskey|access_key|privatekey|private_key|credential)$|^key$/i;

export type SchemaCheck = (name: string, cfg: Record<string, unknown>) => Promise<string[]>;

export interface SettingsFile {
  path: string;
  raw: Record<string, unknown>;
  etag: string;
  mtime: number;
}

const etagOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

export function readSettingsFile(stateDir: string): SettingsFile {
  const path = join(stateDir, "settings.json");
  const text = readFileSync(path, "utf8");
  return { path, raw: JSON.parse(text) as Record<string, unknown>, etag: etagOf(text), mtime: statSync(path).mtimeMs };
}

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);

/** Paths (dot-joined) of values that are masked: plain-text env values, and plain strings under secret-looking
 *  keys anywhere in plugin configs. */
function secretPaths(raw: Record<string, Json>): string[][] {
  const out: string[][] = [];
  const env = (obj: Json, at: string[]) => { if (isObj(obj)) for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out.push([...at, k]); };
  env(raw.env, ["env"]);
  if (isObj(raw.profiles)) for (const [n, p] of Object.entries(raw.profiles)) if (isObj(p)) env(p.env, ["profiles", n, "env"]);
  const walk = (v: Json, at: string[]) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...at, String(i)]));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && SECRET_KEY.test(k) && x) out.push([...at, k]);
      else walk(x, [...at, k]);
    }
  };
  walk(raw.plugins, ["plugins"]);
  return out;
}

function getAt(v: Json, path: string[]): Json {
  for (const k of path) { if (!isObj(v) && !Array.isArray(v)) return undefined; v = (v as Record<string, Json>)[k]; }
  return v;
}
function setAt(v: Json, path: string[], value: Json) {
  for (const k of path.slice(0, -1)) v = (v as Record<string, Json>)[k];
  (v as Record<string, Json>)[path.at(-1)!] = value;
}

/** A copy with secrets replaced by MASK, and the dot paths that were masked. */
export function maskSettings(raw: Record<string, unknown>): { settings: Record<string, unknown>; masked: string[] } {
  const copy = structuredClone(raw) as Record<string, Json>;
  const paths = secretPaths(copy);
  for (const p of paths) setAt(copy, p, MASK);
  return { settings: copy, masked: paths.map((p) => p.join(".")) };
}

/** Put the real values back where an edit still holds MASK. A MASK with no secret behind it is an error. */
export function unmaskSettings(next: Record<string, unknown>, current: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(next) as Record<string, Json>;
  const walk = (v: Json, at: string[]) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...at, String(i)]));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
    else if (v === MASK) {
      const real = getAt(current, at);
      if (typeof real !== "string" || real === MASK) throw new Error(`${at.join(".")}: masked value has nothing behind it; type the value`);
      setAt(copy, at, real);
    }
  };
  walk(copy, []);
  return copy;
}

/** Problems with an edit (empty = valid): the core schema, then each enabled plugin's own schema. */
export async function validateSettings(raw: unknown, checkPlugin?: SchemaCheck): Promise<string[]> {
  if (!isObj(raw)) return ["settings must be a JSON object"];
  try { parseSettings(raw); } catch (e) {
    return String(e instanceof Error ? e.message : e).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("invalid settings.json"));
  }
  const errors: string[] = [];
  if (checkPlugin && isObj(raw.plugins)) {
    for (const [name, cfg] of Object.entries(raw.plugins)) {
      if (!isObj(cfg) || cfg.enabled === false) continue;
      try { errors.push(...(await checkPlugin(name, cfg)).map((m) => `plugins.${name}: ${m}`)); }
      catch (e) { errors.push(`plugins.${name}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  return errors;
}

/** Top-level keys of `web` whose change could lock this console out (needs an explicit confirm; `theme` can't). */
export function riskyChanges(cur: Record<string, unknown>, next: Record<string, unknown>): string[] {
  const a = isObj(cur.web) ? cur.web : {}, b = isObj(next.web) ? next.web : {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== "theme").filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => `web.${k}`).sort();
}

/** Keep the current file under .history/, then replace it atomically. Returns the new etag. */
export function writeSettingsFile(stateDir: string, raw: Record<string, unknown>): string {
  const path = join(stateDir, "settings.json");
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  if (existsSync(path)) {
    const h = join(stateDir, ".history");
    mkdirSync(h, { recursive: true, mode: 0o700 });
    writeFileSync(join(h, `settings-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), readFileSync(path), { mode: 0o600 });
    const old = readdirSync(h).filter((f) => /^settings-.*\.json$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - HISTORY_KEEP))) rmSync(join(h, f), { force: true });
  }
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return etagOf(text);
}

export function settingsHistory(stateDir: string): { name: string; at: string; size: number }[] {
  const h = join(stateDir, ".history");
  if (!existsSync(h)) return [];
  return readdirSync(h).filter((f) => /^settings-.*\.json$/.test(f)).sort().reverse()
    .map((name) => ({ name, at: name.slice(9, -5).replace(/^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, "$1T$2:$3:$4.$5Z"), size: statSync(join(h, name)).size }));
}

export function readSettingsHistory(stateDir: string, name: string): Record<string, unknown> {
  if (!/^settings-[\w-]+\.json$/.test(name)) throw new Error("bad history name");
  return JSON.parse(readFileSync(join(stateDir, ".history", name), "utf8")) as Record<string, unknown>;
}
