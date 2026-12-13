// Real codex on a computer node (docs §18 C1): the main daemon starts a worker on a paired node; codex runs on the
// node with that machine's own login and works in the node's directory.
// Gated: UNIQLAW_E2E=1 bun test packages/daemon/test/nodes.e2e.test.ts (spends a little Codex quota).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, writeNodeConfig, type Daemon } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const cleanups: (() => unknown)[] = [];
afterAll(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function project(settings: Record<string, unknown>, permissions?: Record<string, unknown>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-nodes-e2e-")));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify(settings));
  if (permissions) writeFileSync(join(dir, ".uniqlaw", "permissions.json"), JSON.stringify(permissions));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test.skipIf(!E2E)("codex runs as a worker on a paired computer and works in that computer's directory", async () => {
  process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-nodes-e2e-xdg-"));
  const main = await startDaemon(project({ profiles: { main: { provider: "codex" } }, queue: { debounceMs: 0 } }));
  cleanups.push(() => main.stop());
  const base = `http://127.0.0.1:${main.webPort}`;
  const req = await (await fetch(`${base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "e2e-box" }) })).json() as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const p = await (await fetch(`${base}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) })).json() as { token: string; computer: string };
  // The node: codex with this machine's own login (no credential configured), `allow *` so no human is needed.
  const nodeDir = project({ bindings: { default: "coder" }, profiles: { coder: { provider: "codex", model: process.env.CODEX_MODEL ?? "gpt-6-luna", options: { effort: "low" },
  } }, queue: { debounceMs: 0 }, web: { enabled: false } }, { rules: [{ rule: "*", action: "allow" }] });
  writeNodeConfig(join(nodeDir, ".uniqlaw"), { main: base, token: p.token, computer: p.computer });
  const node: Daemon = await startDaemon(nodeDir);
  cleanups.push(() => node.stop());
  const end = Date.now() + 15_000;
  while (!main.manager.listAgents() || !(main.manager as unknown as { computers: Map<string, { online(): boolean }> }).computers.get(p.computer)?.online()) {
    if (Date.now() > end) throw new Error("node did not come online");
    await Bun.sleep(100);
  }
  const r = await main.manager.startWorker("global", { name: "cx", profile: "coder", computer: p.computer, wait: true,
    task: "Create a file named hello.txt in your current directory containing exactly the word PONG (no newline needed). Then reply with exactly: DONE" });
  expect(r.worker).toBe(`worker:cx@${p.computer}`);
  expect(r.result?.ok).toBe(true);
  expect(r.result?.text).toContain("DONE");
  expect(r.cwd).toBe(nodeDir);
  expect(existsSync(join(nodeDir, "hello.txt"))).toBe(true);
  expect(readFileSync(join(nodeDir, "hello.txt"), "utf8").trim()).toBe("PONG");
}, 240_000);

// Real Claude Code on a computer through the model proxy (docs §18.6d): the computer has no key; the main daemon's
// Anthropic API key is used for it. Gated: UNIQLAW_E2E=1 with ANTHROPIC_API_KEY set (spends a few tokens).
test.skipIf(!E2E || !process.env.ANTHROPIC_API_KEY)("claude on a computer runs on the main daemon's API key through the model proxy, never holding it", async () => {
  process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-nodes-e2e-xdg-"));
  const mainDir = project({ profiles: { main: { provider: "claude-sdk" } }, queue: { debounceMs: 0 },
    credentials: { "anthropic-key": { kind: "anthropic-api-key", key: { env: "ANTHROPIC_API_KEY" } } },
    computers: { modelProxy: { anthropic: "anthropic-key" } } });
  const main = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  const base = `http://127.0.0.1:${main.webPort}`;
  const req = await (await fetch(`${base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "proxy-box" }) })).json() as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const p = await (await fetch(`${base}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) })).json() as { token: string; computer: string };
  // The computer: Claude Code with the main daemon's key (main:anthropic) and a throwaway home, so it can't fall
  // back on a login of this machine's user.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "uq-nodes-e2e-home-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const nodeDir = project({ bindings: { default: "claude" }, profiles: { claude: { provider: "claude-sdk", model: process.env.CLAUDE_MODEL ?? "haiku",
    credential: "main:anthropic", env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
  } }, queue: { debounceMs: 0 }, web: { enabled: false } }, { rules: [{ rule: "*", action: "allow" }] });
  writeNodeConfig(join(nodeDir, ".uniqlaw"), { main: base, token: p.token, computer: p.computer });
  const node: Daemon = await startDaemon(nodeDir);
  cleanups.push(() => node.stop());
  const end = Date.now() + 15_000;
  while (!(main.manager as unknown as { computers: Map<string, { online(): boolean }> }).computers.get(p.computer)?.online()) {
    if (Date.now() > end) throw new Error("node did not come online");
    await Bun.sleep(100);
  }
  const r = await main.manager.startWorker("global", { name: "px", profile: "claude", computer: p.computer, wait: true,
    task: "Reply with exactly: PROXY-OK" });
  expect(r.result?.ok).toBe(true);
  expect(r.result?.text).toContain("PROXY-OK");
  // It went through the main daemon's proxy, and the key is nowhere on the computer's side.
  const log = readFileSync(join(mainDir, ".uniqlaw", "logs", "daemon.log"), "utf8");
  expect(log).toMatch(/model proxy.*"api":"anthropic".*"status":200/);
  const key = process.env.ANTHROPIC_API_KEY!;
  const files = (d: string): string[] => [...new Bun.Glob("**/*").scanSync({ cwd: d, dot: true, absolute: true })];
  const leaked = [...files(nodeDir), ...files(home)].some((f) => { try { return readFileSync(f, "utf8").includes(key); } catch { return false; } });
  expect(leaked).toBe(false);
}, 240_000);
