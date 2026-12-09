// Computer nodes (docs §18): a node daemon pairs with a main daemon, dials in over the WebSocket link, and runs
// workers the main daemon starts; approvals go back to the main daemon's human; results survive a dropped link.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, writeNodeConfig, linkUrl, type Daemon } from "../src/index.ts";
import { instances } from "./fixtures/fake-platform.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-nodes-xdg-"));

function project(extra: Record<string, unknown>, withPlatform: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-nodes-")));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "node-fake" } }, queue: { debounceMs: 0 },
    plugins: { "node-fake": { module: join(FIX, "node-provider.ts") }, ...(withPlatform ? { tg: { module: join(FIX, "fake-platform.ts"), token: `t-${Math.random()}` } } : {}) },
    ...extra,
  }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition") => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await Bun.sleep(50); }
};

/** A main daemon with a fake chat platform, and a node paired with it through the HTTP pairing flow. */
async function pair(opts: { nodeName?: string; mainExtra?: Record<string, unknown>; via?: (mainPort: number) => number; heartbeatMs?: number } = {}) {
  // A fixed port, so the main daemon can be restarted where the node expects it.
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const mainDir = project({ ...opts.mainExtra, web: { ...(opts.mainExtra?.web as object | undefined), port } }, true);
  let main = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  const base = `http://127.0.0.1:${port}`;
  const req = await (await fetch(`${base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: opts.nodeName ?? "Laptop" }) })).json() as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const polled = await (await fetch(`${base}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) })).json() as { status: string; token: string; computer: string };
  expect(polled.status).toBe("approved");
  expect(polled.token.startsWith("uqn_")).toBe(true);
  const nodeDir = project({ web: { enabled: false }, workers: { roots: [] } }, false);
  // The node may reach the main daemon through a proxy (silent-drop test).
  const nodeMain = opts.via ? `http://127.0.0.1:${opts.via(port)}` : base;
  writeNodeConfig(join(nodeDir, ".uniqlaw"), { main: nodeMain, token: polled.token, computer: polled.computer });
  const nodeOpts = opts.heartbeatMs ? { node: { heartbeatMs: opts.heartbeatMs } } : {};
  let node = await startDaemon(nodeDir, nodeOpts);
  cleanups.push(() => node.stop());
  const online = async () => main.manager.listAgents() && (await nodeOnline(main, polled.computer));
  await waitFor(online, 10_000, "node online");
  return { base, nodeDir, computer: polled.computer, token: polled.token,
    get main() { return main; }, get node() { return node; },
    stopNode: () => node.stop(), startNode: async () => { node = await startDaemon(nodeDir, nodeOpts); },
    stopMain: () => main.stop(), startMain: async () => { main = await startDaemon(mainDir); } };
}

/** Whether the main daemon sees the computer online (asks the manager, so it works without web credentials). */
async function nodeOnline(main: Daemon, computer: string) {
  const link = (main.manager as unknown as { computers: Map<string, { online(): boolean }> }).computers.get(computer);
  return !!link?.online();
}

async function fetchComputers(base: string) {
  return ((await (await fetch(`${base}/api/nodes`)).json()) as { computers: { computer: string; online: boolean; workers: { name: string }[] }[] }).computers;
}

test("a node token is no console credential, and the link refuses browsers and bad tokens", async () => {
  const p = await pair({ mainExtra: { web: { localTrust: false } } });
  // The node token opens nothing but the link.
  for (const path of ["/api/agents", "/api/status", "/api/nodes", "/api/console/devices"]) {
    expect((await fetch(`${p.base}${path}`, { headers: { authorization: `Bearer ${p.token}` } })).status).toBe(401);
  }
  const r2 = await fetch(`${p.base}/api/nodes/link`, { headers: { authorization: "Bearer uqn_0000000000000000_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } });
  expect(r2.status).toBe(401);
  const r3 = await fetch(`${p.base}/api/nodes/link`, { headers: { authorization: `Bearer ${p.token}`, origin: p.base } });
  expect(r3.status).toBe(403);
  expect(() => linkUrl("http://192.168.1.5:4632")).toThrow(/plain http/);
  expect(linkUrl("https://agent.example/")).toBe("wss://agent.example/api/nodes/link");
});

test("worker_start({ computer }) runs the worker on the node and returns its answer", async () => {
  const p = await pair();
  expect(p.computer).toBe("laptop");
  const r = await p.main.manager.startWorker("global", { name: "w1", profile: "main", computer: p.computer, task: "hello there", wait: true });
  expect(r.worker).toBe("worker:w1@laptop");
  expect(r.result).toEqual({ ok: true, text: "echo: hello there" });
  // The node ran it as an ordinary worker of its own.
  expect(p.node.manager.listWorkers().map((w) => w.key)).toEqual(["worker:w1"]);
  await waitFor(() => p.main.manager.listAgents().some((a) => a.name === "worker:w1@laptop" && a.computer === "laptop"), 5000, "proxy worker listed");
  // agent_ask by its proxy name reaches the same worker.
  const a = await p.main.manager.ask("global", "worker:w1@laptop", "again", true);
  expect(a.result).toEqual({ ok: true, text: "echo: again" });
});

test("a node worker's permission request is answered by the main daemon's human", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  tg.choiceAnswer = 0;
  const r = await p.main.manager.startWorker("global", { name: "w2", profile: "main", computer: p.computer, task: "perm cleanup", wait: true });
  expect(r.result).toEqual({ ok: true, text: "allowed cleanup" });
  const asked = tg.choices.at(-1)!;
  expect(asked.body).toContain("on computer **laptop**");
  tg.choiceAnswer = 1;
  const d = await p.main.manager.ask("global", "worker:w2@laptop", "perm again", true);
  expect(d.result).toEqual({ ok: true, text: "denied again" });
});

test("a node restarted mid-task fails the task, and the main daemon learns it once the node is back", async () => {
  const p = await pair();
  const r = await p.main.manager.startWorker("global", { name: "w3", profile: "main", computer: p.computer, task: "slow 1500 offline-work", wait: false });
  await Bun.sleep(100);
  expect(p.main.manager.taskStatus(r.taskId!)?.state).toBe("working");
  await p.stopNode();
  await waitFor(async () => !(await nodeOnline(p.main, p.computer)), 5000, "node offline");
  await expect(p.main.manager.startWorker("global", { name: "w9", profile: "main", computer: p.computer })).rejects.toThrow(/offline/);
  expect(p.main.manager.taskStatus(r.taskId!)?.state).toBe("working"); // offline is not failed
  await p.startNode();
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state !== "working", 10_000, "task settled");
  const t = p.main.manager.taskStatus(r.taskId!)!;
  expect(t.state).toBe("failed");
  expect(t.result).toContain("restart");
  expect(p.main.manager.openComputerTasks(p.computer)).toEqual([]);
}, 40_000);

test("work the node finished while the main daemon was down is delivered after both are back", async () => {
  const p = await pair();
  const r = await p.main.manager.startWorker("global", { name: "w4", profile: "main", computer: p.computer, task: "slow 1500 kept-running", wait: false });
  await Bun.sleep(100);
  await p.stopMain();
  await Bun.sleep(2500); // the worker finishes on the node meanwhile; its result waits there
  await p.startMain();
  await waitFor(() => nodeOnline(p.main, p.computer), 15_000, "node reconnected");
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task completed");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("done kept-running");
  expect(p.main.manager.openComputerTasks(p.computer)).toEqual([]);
}, 40_000);

/** A TCP proxy whose current connections can be frozen: bytes stop flowing both ways, nothing is closed. */
function freezableProxy(target: number) {
  type Sock = { write(d: Uint8Array): unknown; end(): unknown };
  const conns: { frozen: boolean; client: Sock; upstream?: Sock; early: Uint8Array[] }[] = [];
  const server = Bun.listen<{ c: (typeof conns)[number] }>({
    hostname: "127.0.0.1", port: 0,
    socket: {
      async open(client) {
        const c: (typeof conns)[number] = { frozen: false, client: client as never, early: [] };
        client.data = { c };
        conns.push(c);
        const up: Sock = await Bun.connect({ hostname: "127.0.0.1", port: target, socket: {
          data(_u, d) { if (!c.frozen) client.write(d); },
          close() { if (!c.frozen) client.end(); },
        } });
        c.upstream = up;
        for (const d of c.early.splice(0)) up.write(d);
      },
      data(client, d) { const c = (client.data as { c: (typeof conns)[number] }).c; if (c.frozen) return; if (c.upstream) c.upstream.write(d); else c.early.push(new Uint8Array(d)); },
      close(client) { const c = (client.data as { c: (typeof conns)[number] }).c; if (!c.frozen) c.upstream?.end(); },
    },
  });
  cleanups.push(() => { for (const c of conns) { try { c.client.end(); c.upstream?.end(); } catch {} } server.stop(true); });
  return { port: server.port, freeze: () => { for (const c of conns) c.frozen = true; }, count: () => conns.length };
}

test("a link that dies silently (no close) is noticed by the heartbeat and replaced", async () => {
  let proxy!: ReturnType<typeof freezableProxy>;
  const p = await pair({ via: (port) => (proxy = freezableProxy(port)).port, heartbeatMs: 200 });
  expect(proxy.count()).toBe(1);
  proxy.freeze();
  // The node gives up on the frozen socket after ~2.5 beats and dials again (a new proxied connection).
  await waitFor(() => proxy.count() >= 2, 5000, "node reconnected");
  await waitFor(() => nodeOnline(p.main, p.computer), 5000, "online again");
  const r = await p.main.manager.startWorker("global", { name: "hb", profile: "main", computer: p.computer, task: "after", wait: true });
  expect(r.result).toEqual({ ok: true, text: "echo: after" });
}, 40_000);

let msgN = 1;
/** A trusted DM from chat <chat> to the main daemon through the fake platform (opens that chat's session). */
async function dm(tg: (typeof instances)[number], chat: string, text: string) {
  await tg.sink!.message({ platform: "tg", channelKey: `tg:${chat}`, replyTarget: { platform: "tg", chatId: chat }, ref: { platform: "tg", chatId: chat, messageId: String(msgN++) },
    sender: { id: chat, name: `user${chat}` }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
}

test("a chat that hands a computer worker a task gets exactly one result turn, also across a main restart", async () => {
  const p = await pair();
  let tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: Message: hi")), 5000, "chat session up");
  await p.main.manager.startWorker("tg:5", { name: "rw", profile: "main", computer: p.computer, task: "slow 200 first", wait: false });
  await waitFor(() => tg.sent.some((m) => m.text.includes("done first")), 10_000, "result turn");
  await Bun.sleep(300);
  expect(tg.sent.filter((m) => m.text.includes("done first")).length).toBe(1);
  // Main daemon down while the worker finishes; the chat still gets the result once, after it is back.
  await p.main.manager.ask("tg:5", "worker:rw@" + p.computer, "slow 1200 second", false);
  await Bun.sleep(100);
  await p.stopMain();
  await Bun.sleep(1800);
  await p.startMain();
  tg = instances.at(-1)!;
  await waitFor(() => tg.sent.some((m) => m.text.includes("done second")), 15_000, "result after restart");
  await Bun.sleep(500);
  expect(tg.sent.filter((m) => m.text.includes("done second")).length).toBe(1);
}, 40_000);

test("a computer worker's approval goes to whoever handed it the task, even after that chat moved on", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  const asked: string[] = [];
  const orig = tg.askChoice.bind(tg);
  tg.askChoice = async (t, req) => { asked.push(t.chatId); return orig(t, req); };
  tg.holdChoices = true;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: Message: hi")), 5000, "chat 5 up");
  // Chat 5's session hands out the task; the approval must come back to chat 5.
  const r = await p.main.manager.startWorker("tg:5", { name: "ap", profile: "main", computer: p.computer, task: "perm deploy", wait: false });
  await waitFor(() => asked.length === 1, 10_000, "approval asked");
  expect(asked).toEqual(["5"]);
  tg.held.shift()!(0);
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("allowed deploy");
}, 40_000);

test("a computer keeps its name across restarts, and a revoked name is never handed to a new computer", async () => {
  const p = await pair({ nodeName: "Box" });
  expect(p.computer).toBe("box");
  const id = p.main.manager.nodeDevices.list()[0]!.id;
  await p.stopMain();
  await p.startMain();
  expect(p.main.manager.computerNames()).toEqual(["box"]);
  // Revoke it, pair another "Box": it gets a new name.
  const nodes = (p.main as unknown as { manager: unknown }) && undefined; void nodes;
  const res = await fetch(`${p.base}/api/nodes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke", id }) });
  expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  const req = await (await fetch(`${p.base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Box" }) })).json() as { code: string };
  const d = p.main.manager.nodeDevices.approve(req.code, "test");
  const list = await (await fetch(`${p.base}/api/nodes`)).json() as { computers: { id: string; computer: string }[] };
  expect(list.computers.find((c) => c.id === d.id)?.computer).toBe("box-2");
}, 40_000);
