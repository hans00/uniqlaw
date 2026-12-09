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

function project(settings: Record<string, unknown>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-nodes-e2e-")));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify(settings));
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
  // The node: codex with this machine's own login (no credential configured), auto-allow so no human is needed.
  const nodeDir = project({ bindings: { default: "coder" }, profiles: { coder: { provider: "codex", model: process.env.CODEX_MODEL ?? "gpt-6-luna", options: { effort: "low" },
    permissions: { approval: { mode: "auto-allow" } } } }, queue: { debounceMs: 0 }, web: { enabled: false } });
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
