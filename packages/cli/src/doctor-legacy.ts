// Settings from before docs §10.5 / §20 in `uniqlaw doctor`: plain doctor reports them (the old fields, what the
// conversion would change, the notes where it is stricter or loses something) and writes nothing; `doctor --fix`
// converts them into settings.json + permissions.json, the previous files kept in .uniqlaw/.history/.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertLegacySettings, legacySettingsFields, parsePermissionsFile, parseSettings, permissionsPath } from "@uniqlaw/core";
import { pluginConfigProblems, stateDirOf, writePermissionsDoc, writeSettingsFile } from "@uniqlaw/daemon";

/** A unified-style line diff (LCS), with `context` unchanged lines around each change. */
export function lineDiff(a: string, b: string, context = 3): string {
  const x = a.split("\n"), y = b.split("\n");
  const n = x.length, m = y.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const ops: { t: " " | "-" | "+"; l: string }[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { ops.push({ t: " ", l: x[i]! }); i++; j++; }
    else if (j < m && (i >= n || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) ops.push({ t: "+", l: y[j++]! });
    else ops.push({ t: "-", l: x[i++]! });
  }
  const keep = new Set<number>();
  ops.forEach((o, k) => { if (o.t !== " ") for (let d = -context; d <= context; d++) keep.add(k + d); });
  const out: string[] = [];
  let last = -1;
  ops.forEach((o, k) => {
    if (!keep.has(k)) return;
    if (last >= 0 && k !== last + 1) out.push("@@ … @@");
    out.push(`${o.t}${o.l}`);
    last = k;
  });
  return out.join("\n");
}

export interface LegacyPlan {
  /** The old fields found (dotted paths). */
  fields: string[];
  notes: string[];
  /** What the daemon would still refuse after the conversion. */
  problems: string[];
  settings: Record<string, unknown>;
  permissions: Record<string, unknown>;
  /** Diffs of both files against the current ones (re-indented, so only real changes show). */
  preview: string;
}

const SECRET_KEY = /token|secret|passw|passphrase|api.?key|private.?key|^key$|_key$|credential|^auth(orization)?$|cookie|bearer/i;
/** Under these keys every value can be a secret (env maps, credentials, HTTP headers). */
const SECRET_MAP = /^(env|credentials|headers)$/;
/** Keys whose value is an address that may carry a secret: its user:password and query are masked, the host kept. */
const URL_KEY = /webhook|dsn|url/i;
/** Webhook addresses often carry their secret in the path (Slack, Discord): only scheme and host stay. */
const WEBHOOK_KEY = /webhook/i;
/** Query parameters that carry a secret, in an address under any key. */
const SECRET_PARAM = /token|key|sig|secret|passw|auth|credential|session|^code$/i;
export const MASK = "<hidden>";

const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s"'<>]+)/gi;

/** An address with its secrets masked: user:password always; under a URL_KEY the whole query (and for a webhook
 *  the path), elsewhere the query parameters named like secrets. The scheme and host stay readable. */
function maskUrl(scheme: string, rest: string, key: string): string {
  const m = /^(?:([^@/?#]*)@)?([^/?#]*)([^?#]*)(?:\?([^#]*))?(#.*)?$/.exec(rest);
  if (!m) return `${scheme}${MASK}`;
  const [, user, host, path, query, frag] = m;
  const urlKey = URL_KEY.test(key);
  let out = `${scheme}${user !== undefined ? `${MASK}@` : ""}${host}`;
  out += urlKey && WEBHOOK_KEY.test(key) && path && path !== "/" ? `/${MASK}` : path;
  if (query !== undefined) {
    out += urlKey ? `?${MASK}` : `?${query.split("&").map((kv) => {
      const i = kv.indexOf("=");
      return i > 0 && SECRET_PARAM.test(decodeURIComponentSafe(kv.slice(0, i))) ? `${kv.slice(0, i)}=${MASK}` : kv;
    }).join("&")}`;
  }
  return out + (frag && urlKey ? `#${MASK}` : frag ?? "");
}
function decodeURIComponentSafe(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }

/** A string with the secrets in the addresses it contains masked. Under a URL_KEY a value that is no address at all is
 *  masked whole. */
function maskString(v: string, key: string): string {
  if (URL_KEY.test(key) && v !== "" && !/\b[a-z][a-z0-9+.-]*:\/\//i.test(v)) return MASK;
  return v.replace(URL_IN_TEXT, (_, scheme: string, rest: string) => maskUrl(scheme, rest, key));
}

/** A copy with every value that may be a secret masked, for printing (doctor never prints secrets): values under
 *  secret-looking keys whole, addresses partly (maskString). Only {"env": …} / {"file": …} references stay readable:
 *  they name where a secret is, not the secret. */
export function maskSecrets(v: unknown, secret = false, key = ""): unknown {
  if (Array.isArray(v)) return v.map((x) => maskSecrets(x, secret, key));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && (keys[0] === "env" || keys[0] === "file") && typeof o[keys[0]!] === "string") return o;
    return Object.fromEntries(keys.map((k) => [k, maskSecrets(o[k], secret || SECRET_KEY.test(k) || SECRET_MAP.test(k), k)]));
  }
  if (secret && (typeof v === "string" || typeof v === "number")) return MASK;
  return typeof v === "string" ? maskString(v, key) : v;
}

/** Read-only: the conversion `doctor --fix` would do, or null when settings.json has no old fields (or is missing /
 *  not JSON: the settings check reports that). */
export async function planLegacySettings(projectDir: string): Promise<LegacyPlan | null> {
  const sPath = join(stateDirOf(projectDir), "settings.json");
  const pPath = permissionsPath(projectDir);
  if (!existsSync(sPath)) return null;
  const sText = readFileSync(sPath, "utf8");
  let raw: unknown;
  try { raw = JSON.parse(sText); } catch { return null; }
  const fields = legacySettingsFields(raw);
  if (!fields.length) return null;
  const pText = existsSync(pPath) ? readFileSync(pPath, "utf8") : undefined;
  const c = convertLegacySettings(raw, pText === undefined ? undefined : JSON.parse(pText));
  const problems: string[] = [];
  try {
    // The plugins' own config too (the daemon checks it at start, after the settings), e.g. plugins.a2a.
    problems.push(...(await pluginConfigProblems(parseSettings(c.settings), projectDir)).map((p) => `settings.json: ${p}`));
  } catch (e) { problems.push(`settings.json: ${(e as Error).message}`); }
  try { parsePermissionsFile(c.permissions); } catch (e) { problems.push((e as Error).message); }
  // Both sides masked alike, so the diff shows what changes and never a secret value.
  const fmt = (v: unknown) => JSON.stringify(maskSecrets(v), null, 2);
  const sNew = fmt(c.settings), pNew = fmt(c.permissions);
  const preview = [`--- ${sPath}\n+++ ${sPath} (after --fix)\n${lineDiff(fmt(raw), sNew)}`,
    pText === undefined ? `+++ ${pPath} (new file)\n${pNew.split("\n").map((l) => `+${l}`).join("\n")}`
      : `--- ${pPath}\n+++ ${pPath} (after --fix)\n${lineDiff(fmt(JSON.parse(pText)), pNew)}`].join("\n\n");
  return { fields, notes: c.notes, problems, settings: c.settings as Record<string, unknown>, permissions: c.permissions as Record<string, unknown>, preview };
}

/** Writes the conversion (permissions first: settings without them would open what the old fields restricted). The
 *  previous files go to .uniqlaw/.history/. Refuses when the result would still be invalid. */
export function applyLegacySettings(projectDir: string, plan: LegacyPlan): string {
  if (plan.problems.length) throw new Error(`not converted: the result would still be refused:\n${plan.problems.join("\n")}`);
  const stateDir = stateDirOf(projectDir);
  writePermissionsDoc(projectDir, plan.permissions);
  writeSettingsFile(stateDir, plan.settings);
  return `converted ${plan.fields.join(", ")}: wrote ${permissionsPath(projectDir)} and ${join(stateDir, "settings.json")} `
    + `(previous versions in ${join(stateDir, ".history")}); restart the daemon to use them`;
}
