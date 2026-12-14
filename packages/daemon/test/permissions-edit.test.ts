// The console's permissions editor: validate with the daemon's own schema, write atomically, keep the previous file.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPermissions, readPermissionsDoc, writePermissionsDoc } from "../src/permissions-file.ts";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uq-perm-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("with no file the defaults are shown; a write creates it and keeps the old one in history", () => {
  const d = tmp();
  const first = readPermissionsDoc(d);
  expect(first.exists).toBe(false);
  expect(first.raw.level).toBe("moderate");
  const etag = writePermissionsDoc(d, { level: "strict", rules: [{ rule: "Bash(bash scripts/run.sh)", action: "allow" }] });
  const doc = readPermissionsDoc(d);
  expect(doc.exists).toBe(true); expect(doc.etag).toBe(etag); expect(doc.raw.level).toBe("strict");
  writePermissionsDoc(d, { level: "locked" });
  expect(readdirSync(join(d, ".uniqlaw", ".history")).filter((f) => f.startsWith("permissions-"))).toHaveLength(1);
});

test("checkPermissions reports schema errors one per line and unknown profiles as warnings", () => {
  expect(checkPermissions({ level: "wild" }, []).errors.join("\n")).toMatch(/level/);
  expect(checkPermissions({ rules: [{ rule: "Nope(x)", action: "allow" }] }, []).errors.join("\n")).toMatch(/Nope/);
  expect(checkPermissions({ mode: "allow" }, []).errors.join("\n")).toMatch(/mode/);
  const ok = checkPermissions({ rules: [{ rule: "Bash(ls)", action: "allow", scope: { profiles: ["ghost"] } }] }, ["main"]);
  expect(ok.errors).toEqual([]); expect(ok.warnings.join()).toMatch(/ghost/);
});
