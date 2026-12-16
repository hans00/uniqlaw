// `uniqlaw config migrate [--dry-run]`: settings from before docs §10.5 / §20 → settings.json + permissions.json.
// --dry-run prints both converted files and their diffs and writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertLegacySettings, legacySettingsFields, parsePermissionsFile, parseSettings, permissionsPath } from "@uniqlaw/core";
import { stateDirOf, writePermissionsDoc, writeSettingsFile } from "@uniqlaw/daemon";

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

export function configMigrate(projectDir: string, dryRun: boolean, log: (s: string) => void = console.log): void {
  const stateDir = stateDirOf(projectDir);
  const sPath = join(stateDir, "settings.json");
  const pPath = permissionsPath(projectDir);
  if (!existsSync(sPath)) throw new Error(`no settings at ${sPath}`);
  const sText = readFileSync(sPath, "utf8");
  const pText = existsSync(pPath) ? readFileSync(pPath, "utf8") : undefined;
  const raw = JSON.parse(sText) as unknown;
  const fields = legacySettingsFields(raw);
  if (!fields.length) { log("nothing to convert: settings.json has no fields from before docs §10.5 / §20"); return; }
  const c = convertLegacySettings(raw, pText === undefined ? undefined : JSON.parse(pText));
  const sNew = `${JSON.stringify(c.settings, null, 2)}\n`;
  const pNew = `${JSON.stringify(c.permissions, null, 2)}\n`;
  // What the daemon would still refuse after the conversion (other fields), and whether permissions.json is valid.
  const problems: string[] = [];
  try { parseSettings(c.settings); } catch (e) { problems.push(`settings.json: ${(e as Error).message}`); }
  try { parsePermissionsFile(c.permissions); } catch (e) { problems.push((e as Error).message); }

  log(`Converting: ${fields.join(", ")}\n`);
  if (dryRun) {
    log(`=== ${sPath} (converted) ===\n${sNew}`);
    log(`=== ${pPath} (converted${pText === undefined ? ", new file" : ""}) ===\n${pNew}`);
    // Diffs against the current files laid out the same way (2-space JSON), so only real changes show.
    const fmt = (t: string) => JSON.stringify(JSON.parse(t), null, 2);
    log(`=== diff ${sPath} (current file re-indented) ===\n${lineDiff(fmt(sText), sNew.trimEnd())}\n`);
    log(`=== diff ${pPath} ===\n${pText === undefined ? "(new file)" : lineDiff(fmt(pText), pNew.trimEnd())}\n`);
  }
  if (c.notes.length) log(`Notes:\n${c.notes.map((n) => `  - ${n}`).join("\n")}\n`);
  if (problems.length) log(`Still invalid after the conversion (fix by hand):\n${problems.map((p) => `  ${p.replace(/\n/g, "\n  ")}`).join("\n")}\n`);
  if (dryRun) { log("dry run: nothing written"); return; }
  if (problems.length) throw new Error("not written: the converted files would still be refused (see above)");
  // Permissions first: settings without them would open everything the old fields restricted.
  writePermissionsDoc(projectDir, c.permissions);
  writeSettingsFile(stateDir, c.settings);
  log(`wrote ${pPath} and ${sPath} (previous versions in ${join(stateDir, ".history")}); restart the daemon to use them`);
}
