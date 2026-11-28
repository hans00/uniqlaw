// settings env / profiles.<name>.env reach a claude-tmux pane on reload: a reattached pane keeps the environment it
// was started with, so a changed env makes it stale and it is respawned (--resume) with the new one.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, silentLogger, type AgentSession, type SessionSpec } from "@uniqlaw/core";
import { ClaudeTmuxProvider } from "../src/provider.ts";
import type { Tmux } from "../src/tmux.ts";

const READY = ["", "─".repeat(60), "❯ ", "─".repeat(60), "  ? for shortcuts", ""].join("\n");

class FakeTmux {
  spawned: Record<string, string>[] = [];
  alive = false;
  socket = "fake";
  async newSession(_n: string, o: { env: Record<string, string> }) { this.spawned.push(o.env); this.alive = true; }
  async hasSession() { return this.alive; }
  async paneDead() { return false; }
  async killSession() { this.alive = false; }
  async capture() { return READY; }
  async sendKeys() {}
  async typeLiteral() {}
  async paste() {}
}

const dirs: string[] = [];
const sessions: AgentSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.detach?.();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const until = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); } };

const ID = "00000000-0000-4000-8000-000000000002";
const spec = (dir: string, env: Record<string, string>, providerSessionId?: string): SessionSpec => ({
  sessionId: "tg:1", cwd: dir, profile: { name: "main", provider: "claude-tmux", permissions: DEFAULT_PERMISSIONS, options: {} },
  systemPrompt: { fragments: [] }, env: { CLAUDE_CONFIG_DIR: join(dir, "claude"), ...env }, instanceId: "t",
  ...(providerSessionId ? { providerSessionId } : {}) });

test("same env: reattached as is; changed env (reload): respawned with the new env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-env-"));
  dirs.push(dir);
  const tmux = new FakeTmux();
  const p = new ClaudeTmuxProvider({ claudePath: "claude", readyTimeoutMs: 2000, width: 200, height: 50, takeOverLegacy: false,
    timings: { pollRunningMs: 10, pollIdleMs: 10 } }, { log: silentLogger, stateDir: dir });
  p.tmuxFor = () => tmux as unknown as Tmux;

  const s1 = await p.open(spec(dir, { OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9222" }));
  sessions.push(s1);
  s1.detach!();
  const same = await p.open(spec(dir, { OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9222" }, ID));
  sessions.push(same);
  await Bun.sleep(60);
  expect(tmux.spawned).toHaveLength(1);
  same.detach!();

  const s2 = await p.open(spec(dir, { OPENCLI_CDP_ENDPOINT: "http://127.0.0.1:9333" }, ID));
  sessions.push(s2);
  await until(() => tmux.spawned.length === 2);
  expect(tmux.spawned[1]!.OPENCLI_CDP_ENDPOINT).toBe("http://127.0.0.1:9333");
});

test("a pane launched before env was fingerprinted (no env.sha) is not respawned for it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-env-"));
  dirs.push(dir);
  const tmux = new FakeTmux();
  const p = new ClaudeTmuxProvider({ claudePath: "claude", readyTimeoutMs: 2000, width: 200, height: 50, takeOverLegacy: false,
    timings: { pollRunningMs: 10, pollIdleMs: 10 } }, { log: silentLogger, stateDir: dir });
  p.tmuxFor = () => tmux as unknown as Tmux;
  const s1 = await p.open(spec(dir, { A: "1" }));
  sessions.push(s1);
  s1.detach!();
  rmSync(join(dir, "claude-tmux", "tg-1", "env.sha"), { force: true });
  const s2 = await p.open(spec(dir, { A: "2" }, ID));
  sessions.push(s2);
  await Bun.sleep(60);
  expect(tmux.spawned).toHaveLength(1);
});
