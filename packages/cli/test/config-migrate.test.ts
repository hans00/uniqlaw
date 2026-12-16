import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePermissionsFile, parseSettings } from "@uniqlaw/core";
import { loadSettings } from "@uniqlaw/daemon";
import { configMigrate, lineDiff } from "../src/config-migrate.ts";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OLD = {
  profiles: { main: { provider: "claude-tmux", permissions: { level: "strict", approval: { mode: "auto-deny" } } } },
  channels: { defaults: { deny: ["bash"] } },
  plugins: { a2a: { expose: { main: { description: "d" } } } },
};

function project(settings: unknown, permissions?: unknown): string {
  dir = mkdtempSync(join(tmpdir(), "uq-cfgmig-"));
  mkdirSync(join(dir, ".uniqlaw"));
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
  if (permissions) writeFileSync(join(dir, ".uniqlaw", "permissions.json"), JSON.stringify(permissions));
  return dir;
}
/** Every file under the project with its bytes and mtime. */
function snapshot(d: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string) => {
    for (const f of readdirSync(p)) {
      const q = join(p, f), st = statSync(q);
      if (st.isDirectory()) walk(q); else out[q] = `${st.mtimeMs}:${readFileSync(q, "utf8")}`;
    }
  };
  walk(d);
  return out;
}

test("daemon start on old settings names the command", () => {
  project(OLD);
  expect(() => loadSettings(dir)).toThrow(/uniqlaw config migrate --dry-run/);
  // An unrelated mistake gets no hint.
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ timezone: 5 }));
  expect(() => loadSettings(dir)).not.toThrow(/config migrate/);
});

test("--dry-run prints both files and their diffs, and writes nothing", () => {
  project(OLD);
  const before = snapshot(dir);
  const out: string[] = [];
  configMigrate(dir, true, (s) => out.push(s));
  const text = out.join("\n");
  expect(snapshot(dir)).toEqual(before);
  expect(existsSync(join(dir, ".uniqlaw", "permissions.json"))).toBe(false);
  expect(existsSync(join(dir, ".uniqlaw", ".history"))).toBe(false);
  expect(text).toContain("settings.json (converted)");
  expect(text).toContain("permissions.json (converted, new file)");
  expect(text).toMatch(/^-\s+"permissions": \{/m);
  expect(text).toContain('"serve": true');
  expect(text).toContain("dry run: nothing written");
});

test("a real run writes both files (old ones kept in .history); a second run has nothing to do", () => {
  project(OLD, { level: "moderate", rules: [{ rule: "Bash(rm *)", action: "deny" }] });
  const oldSettings = readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8");
  configMigrate(dir, false, () => {});
  const s = JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8"));
  const p = JSON.parse(readFileSync(join(dir, ".uniqlaw", "permissions.json"), "utf8"));
  expect(() => parseSettings(s)).not.toThrow();
  expect(parsePermissionsFile(p).rules[0]).toEqual({ rule: "Bash(rm *)", action: "deny" });
  expect(() => loadSettings(dir)).not.toThrow();
  const hist = readdirSync(join(dir, ".uniqlaw", ".history"));
  expect(hist.filter((f) => f.startsWith("settings-")).map((f) => readFileSync(join(dir, ".uniqlaw", ".history", f), "utf8"))).toEqual([oldSettings]);
  expect(hist.some((f) => f.startsWith("permissions-"))).toBe(true);
  const out: string[] = [];
  configMigrate(dir, false, (x) => out.push(x));
  expect(out.join("\n")).toContain("nothing to convert");
});

test("lineDiff marks removed and added lines with context", () => {
  expect(lineDiff("a\nb\nc", "a\nB\nc")).toBe(" a\n-b\n+B\n c");
  expect(lineDiff("x", "x")).toBe("");
});
