// The instance's permission level as one setting (POST /api/permissions/level, docs §10.5): the desktop app of a
// computer changes it there. Saving writes permissions.json and reloads the daemon by itself; sessions opened after
// that run in the native mode of the new level (a fake provider under the real one's name says which).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIX = join(import.meta.dir, "fixtures");
const dir = mkdtempSync(join(tmpdir(), "uq-level-"));
const xdg = mkdtempSync(join(tmpdir(), "uq-level-xdg-"));
mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
const modeFake = { module: join(FIX, "mode-provider.ts") };
writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
  profiles: { claude: { provider: "claude-tmux" }, codex: { provider: "codex" } }, bindings: { default: "claude" },
  plugins: { "claude-tmux": modeFake, codex: modeFake }, web: { port: 0 }, workers: { roots: [dir] } }));
// A file with more than a level: the rest of it is kept. A judge is set: the level still picks the native modes
// (docs §10.5), the judge only reviews what those modes ask about.
const JUDGE = { provider: "typesafe-compatible", options: { baseUrl: "http://127.0.0.1:9" } };
const permissionsFile = join(dir, ".uniqlaw", "permissions.json");
writeFileSync(permissionsFile, JSON.stringify({ level: "moderate", timeoutSec: 77, judge: JUDGE, rules: [{ rule: "Bash(rm -rf *)", action: "deny" }] }));
const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), dir], { env: { ...process.env, XDG_STATE_HOME: xdg }, stderr: "pipe", stdout: "ignore" });
let stderr = "";
void (async () => { for await (const c of child.stderr) stderr += new TextDecoder().decode(c); })();
afterAll(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); rmSync(xdg, { recursive: true, force: true }); });

const runtime = () => JSON.parse(readFileSync(join(dir, ".uniqlaw", "runtime.json"), "utf8")) as { pid: number; webPort: number; startedAt: number };
const waitFor = async <T>(c: () => T | Promise<T>, ms = 10_000): Promise<NonNullable<T>> => {
  const e = Date.now() + ms;
  for (;;) {
    let v: T | undefined;
    try { v = await c(); } catch { /* not yet */ }
    if (v) return v;
    if (Date.now() > e) throw new Error(`timeout; stderr=${stderr.slice(-800)}`);
    await Bun.sleep(50);
  }
};
const api = async (path: string, body?: unknown): Promise<Record<string, unknown>> => {
  const r = await fetch(`http://127.0.0.1:${runtime().webPort}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json() as Record<string, unknown>) };
};
/** Starts a worker and returns what it answered: the native mode its session was opened in. */
async function modeOf(name: string, profile: string): Promise<string> {
  expect((await api("/api/workers", { name, profile, cwd: dir, task: "mode?" })).ok).toBe(true);
  return waitFor(async () => {
    const t = await api(`/api/sessions/${encodeURIComponent(`worker:${name}`)}/transcript`) as { entries?: { text: string }[] };
    return t.entries?.map((e) => e.text).find((x) => x.startsWith(`${profile}: `));
  });
}

test("the level is read and changed as one setting; a change reloads the daemon and new sessions run in its mode", async () => {
  await waitFor(() => runtime().pid === child.pid);
  expect(await api("/api/permissions/level")).toMatchObject({ ok: true, level: "moderate", running: "moderate", levels: ["locked", "strict", "moderate", "unrestricted"] });
  expect([await modeOf("a1", "claude"), await modeOf("a2", "codex")]).toEqual(["claude: auto", "codex: on-request in workspace-write"]);

  // Not a level, or the level it has: nothing is written and nothing reloads.
  expect(await api("/api/permissions/level", { level: "yolo" })).toMatchObject({ status: 400, ok: false });
  expect(await api("/api/permissions/level", { level: "moderate" })).toMatchObject({ ok: true, level: "moderate", reload: "unneeded" });
  expect(readdirSync(join(dir, ".uniqlaw")).includes(".history")).toBe(false);

  const first = runtime();
  expect(await api("/api/permissions/level", { level: "strict" })).toMatchObject({ ok: true, level: "strict", running: "moderate", reload: "requested" });
  // The rest of the file is as it was; the file before is kept.
  expect(JSON.parse(readFileSync(permissionsFile, "utf8"))).toEqual({ level: "strict", timeoutSec: 77, judge: JUDGE, rules: [{ rule: "Bash(rm -rf *)", action: "deny" }] });
  expect(readdirSync(join(dir, ".uniqlaw", ".history")).length).toBe(1);
  await waitFor(() => runtime().startedAt > first.startedAt);
  expect(runtime().pid).toBe(child.pid);
  expect(await waitFor(async () => { const s = await api("/api/permissions/level"); return s.running === "strict" && s; })).toMatchObject({ level: "strict", running: "strict" });
  expect([await modeOf("b1", "claude"), await modeOf("b2", "codex")]).toEqual(["claude: default", "codex: untrusted in workspace-write"]);
}, 60_000);
