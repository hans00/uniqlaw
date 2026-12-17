import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePermissionsFile, parseSettings } from "@uniqlaw/core";
import { loadSettings } from "@uniqlaw/daemon";
import { runDoctor, formatChecks } from "../src/doctor.ts";
import { lineDiff, maskSecrets } from "../src/doctor-legacy.ts";

const deps = { which: (b: string) => `/usr/bin/${b}`, portFree: () => true };
const doctor = async (fix = false) => formatChecks(await runDoctor(dir, deps, { fix }));

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OLD = {
  profiles: { main: { provider: "claude-tmux", permissions: { level: "strict", approval: { mode: "auto-deny" } } } },
  channels: { defaults: { deny: ["bash"] } },
  plugins: { a2a: { expose: { main: { description: "d" } } } },
};

function project(settings: unknown, permissions?: unknown): string {
  dir = mkdtempSync(join(tmpdir(), "uq-doclegacy-"));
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

test("daemon start on old settings names uniqlaw doctor", () => {
  project(OLD);
  expect(() => loadSettings(dir)).toThrow(/`uniqlaw doctor`.*`uniqlaw doctor --fix`/);
  // An unrelated mistake gets no hint.
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ timezone: 5 }));
  expect(() => loadSettings(dir)).not.toThrow(/doctor/);
});

test("doctor lists the old fields, the notes and what --fix would change, and writes nothing", async () => {
  project(OLD);
  const before = snapshot(dir);
  const text = await doctor();
  expect(snapshot(dir)).toEqual(before);
  expect(existsSync(join(dir, ".uniqlaw", "permissions.json"))).toBe(false);
  expect(existsSync(join(dir, ".uniqlaw", ".history"))).toBe(false);
  expect(text).toMatch(/✗ \[legacy\] settings\.json has fields the daemon refuses .*profiles\.main\.permissions.*`uniqlaw doctor --fix` converts them/);
  expect(text).toMatch(/! \[legacy\] stricter or lost in the conversion: /);
  expect(text).toContain("permissions.json (new file)");
  expect(text).toMatch(/^\s+-\s+"permissions": \{/m);
  expect(text).toContain('"serve": true');
  // The rest is checked against the converted settings instead of stopping at the refusal.
  expect(text).toContain("✓ [settings] the checks below use the converted settings");
  expect(text).toMatch(/\[permissions\]/);
});

test("doctor --fix writes both files (old ones kept in .history); doctor then finds nothing old", async () => {
  project(OLD, { level: "moderate", rules: [{ rule: "Bash(rm *)", action: "deny" }] });
  const oldSettings = readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8");
  const text = await doctor(true);
  expect(text).toMatch(/✓ \[legacy\] converted .*previous versions in/);
  const s = JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8"));
  const p = JSON.parse(readFileSync(join(dir, ".uniqlaw", "permissions.json"), "utf8"));
  expect(() => parseSettings(s)).not.toThrow();
  expect(parsePermissionsFile(p).rules[0]).toEqual({ rule: "Bash(rm *)", action: "deny" });
  expect(() => loadSettings(dir)).not.toThrow();
  const hist = readdirSync(join(dir, ".uniqlaw", ".history"));
  expect(hist.filter((f) => f.startsWith("settings-")).map((f) => readFileSync(join(dir, ".uniqlaw", ".history", f), "utf8"))).toEqual([oldSettings]);
  expect(hist.some((f) => f.startsWith("permissions-"))).toBe(true);
  const again = await doctor(true);
  expect(again).not.toContain("[legacy]");
  expect(again).toContain("settings.json is valid");
});

test("doctor --fix refuses to write when the result would still be invalid", async () => {
  project({ ...OLD, timezone: 5 });
  const before = snapshot(dir);
  const text = await doctor(true);
  expect(snapshot(dir)).toEqual(before);
  expect(text).toMatch(/✗ \[legacy\] still refused after the conversion, fix by hand: settings\.json: /);
});

test("doctor never prints a secret near a converted field", async () => {
  project({
    env: { API_KEY: "env-secret-1" },
    web: { token: { command: "printf web-secret-2" } },
    profiles: { main: { provider: "claude-tmux", env: { REF: { env: "SOME_VAR" }, API_KEY: "profile-secret-3" }, permissions: { level: "strict" } } },
    plugins: { telegram: { enabled: false, token: "123:bot-secret-4", allowedUserIds: [1] } },
  });
  const text = await doctor();
  expect(text).toMatch(/^\s+-\s+"permissions": \{/m); // the diff is there, with the secrets next to it masked
  expect(text).toContain('"API_KEY": "<hidden>"');
  expect(text).toContain('"env": "SOME_VAR"'); // a reference names where the secret is, not the secret
  for (const secret of ["env-secret-1", "web-secret-2", "profile-secret-3", "bot-secret-4"]) expect(text).not.toContain(secret);
  // --fix still writes the real values.
  await doctor(true);
  expect(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8")).toContain("profile-secret-3");
});

test("doctor --fix writes nothing when a plugin's own config would still be refused", async () => {
  project({ ...OLD, plugins: { a2a: { expose: { main: { description: "d" } }, port: "not-a-port" } } });
  const before = snapshot(dir);
  const text = await doctor(true);
  expect(snapshot(dir)).toEqual(before);
  expect(text).toMatch(/✗ \[legacy\] still refused after the conversion, fix by hand: settings\.json: plugins\.a2a: port: /);
});

test("maskSecrets: addresses keep scheme and host; user:password, query and webhook paths are masked", () => {
  const m = maskSecrets({
    alertWebhook: "https://hooks.slack.com/services/T0/B0/webhook-secret-1",
    sentryDsn: "https://dsn-secret-2@o1.ingest.sentry.io/42",
    baseUrl: "https://api.example.com/v1?x=url-secret-3",
    mirror: "https://user:pass-secret-4@git.example.com/repo.git",
    feed: "https://feeds.example.com/a.rss?token=tok-secret-5&lang=en&sig=sig-secret-6&key=key-secret-7",
    note: "see https://docs.example.com/page?lang=en",
    cmd: "curl -s 'https://u:p-secret-8@x.example.com/hook?ok=1'",
    callbackUrl: "not-a-url-secret-9",
    model: "claude-opus",
  }) as Record<string, string>;
  expect(m).toEqual({
    alertWebhook: "https://hooks.slack.com/<hidden>",
    sentryDsn: "https://<hidden>@o1.ingest.sentry.io/42",
    baseUrl: "https://api.example.com/v1?<hidden>",
    mirror: "https://<hidden>@git.example.com/repo.git",
    feed: "https://feeds.example.com/a.rss?token=<hidden>&lang=en&sig=<hidden>&key=<hidden>",
    note: "see https://docs.example.com/page?lang=en",
    cmd: "curl -s 'https://<hidden>@x.example.com/hook?ok=1'",
    callbackUrl: "<hidden>",
    model: "claude-opus",
  });
});

test("lineDiff marks removed and added lines with context", () => {
  expect(lineDiff("a\nb\nc", "a\nB\nc")).toBe(" a\n-b\n+B\n c");
  expect(lineDiff("x", "x")).toBe("");
});
