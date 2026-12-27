// A main daemon with a fake chat platform and a node paired with it (node API on loopback), for the desktop tests.
// Same flow as daemon/test/nodes.test.ts; temp dirs and free ports only.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, writeNodeConfig, type Daemon } from "@uniqlaw/daemon";
import { instances } from "../../daemon/test/fixtures/fake-platform.ts";
import { freePort } from "../../daemon/test/fixtures/free-port.ts";

const FIX = join(import.meta.dir, "..", "..", "daemon", "test", "fixtures");
export const cleanups: (() => unknown)[] = [];
export async function cleanup() { for (const c of cleanups.splice(0).reverse()) await c(); }

const freePorts = (n: number) => Array.from({ length: n }, freePort);

function project(extra: Record<string, unknown>, withPlatform: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-desktop-")));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "node-fake" } }, queue: { debounceMs: 0 },
    plugins: { "node-fake": { module: join(FIX, "node-provider.ts") }, ...(withPlatform ? { tg: { module: join(FIX, "fake-platform.ts"), token: `t-${Math.random()}` } } : {}) },
    ...extra,
  }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition") => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await Bun.sleep(50); }
};

export async function pairedNode(opts: { notifyBus?: string } = {}) {
  const [port, nodePort] = freePorts(2) as [number, number];
  const mainDir = project({ web: { port } }, true);
  const main: Daemon = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  // The main daemon's chat platform never answers approvals itself: they are answered at the computer.
  instances.at(-1)!.holdChoices = true;
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const req = await post("/api/nodes/pair", { name: "Desk" }) as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const polled = await post("/api/nodes/pair/poll", { requestId: req.requestId, pollToken: req.pollToken }) as { token: string; computer: string };
  const nodeDir = project({ web: { port: nodePort }, workers: { roots: [] } }, false);
  writeNodeConfig(join(nodeDir, ".uniqlaw"), { main: base, token: polled.token, computer: polled.computer });
  // Its desktop notifications go to the bus given (the GUI test's private one), never a real desktop.
  const node: Daemon = await startDaemon(nodeDir, opts.notifyBus ? { node: { notifications: { address: opts.notifyBus } } } : {});
  cleanups.push(() => node.stop());
  await waitFor(() => !!main.nodes.linkOf(polled.computer)?.online(), 10_000, "node online");
  return { main, mainDir, node, nodeDir, computer: polled.computer, nodeBase: `http://127.0.0.1:${nodePort}` };
}

/** A main daemon and a node daemon that is not paired yet (the desktop app's first run). */
export async function unpairedNode() {
  const [port, nodePort] = freePorts(2) as [number, number];
  const mainDir = project({ web: { port } }, true);
  const main: Daemon = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  const nodeDir = project({ web: { port: nodePort }, workers: { roots: [] } }, false);
  const node: Daemon = await startDaemon(nodeDir, { node: { pairPollMs: 200 } });
  cleanups.push(() => node.stop());
  return { main, mainDir, node, nodeDir, mainUrl: `http://127.0.0.1:${port}` };
}

/** One more main daemon (a computer paired with several, docs §18.8). */
export async function anotherMain() {
  const [port] = freePorts(1) as [number];
  const mainDir = project({ web: { port } }, true);
  const main: Daemon = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  return { main, mainDir, mainUrl: `http://127.0.0.1:${port}` };
}
