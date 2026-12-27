// Computer nodes (docs §18): a node daemon pairs with a main daemon, dials in over the WebSocket link, and runs
// workers the main daemon starts; approvals go back to the main daemon's human; results survive a dropped link.
import { afterEach, expect, test } from "bun:test";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DBus, JUDGE_PROVIDERS, startDaemon, stateDirOf, writeNodeConfig, linkUrl, type Daemon } from "../src/index.ts";
import type { StateStore } from "@uniqlaw/core";
import { privateBus } from "./fixtures/private-bus.ts";
import { instances } from "./fixtures/fake-platform.ts";
import { freePort } from "./fixtures/free-port.ts";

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
async function pair(opts: { nodeName?: string; mainExtra?: Record<string, unknown>; via?: (mainPort: number) => number; heartbeatMs?: number; nodeWeb?: boolean; linkDownNoticeMs?: number; notifyBus?: string; nodeExtra?: Record<string, unknown>;
  /** The link's id on the computer: "" is a computer's first pairing; one paired later (or again) has an id. */ linkId?: string;
  /** The computer's own `.uniqlaw/permissions.json`. */ nodePermissions?: Record<string, unknown> } = {}) {
  // A fixed port, so the main daemon can be restarted where the node expects it.
  const port = freePort();
  const nodePort = opts.nodeWeb ? freePort() : 0;
  const mainDir = project({ ...opts.mainExtra, web: { ...(opts.mainExtra?.web as object | undefined), port } }, true);
  const mainOpts = opts.linkDownNoticeMs !== undefined ? { node: { linkDownNoticeMs: opts.linkDownNoticeMs } } : {};
  let main = await startDaemon(mainDir, mainOpts);
  cleanups.push(() => main.stop());
  const base = `http://127.0.0.1:${port}`;
  const req = await (await fetch(`${base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: opts.nodeName ?? "Laptop" }) })).json() as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const polled = await (await fetch(`${base}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) })).json() as { status: string; token: string; computer: string };
  expect(polled.status).toBe("approved");
  expect(polled.token.startsWith("uqn_")).toBe(true);
  const nodeDir = project({ web: opts.nodeWeb ? { port: nodePort } : { enabled: false }, workers: { roots: [] }, ...opts.nodeExtra }, false);
  if (opts.nodePermissions) writeFileSync(join(nodeDir, ".uniqlaw", "permissions.json"), JSON.stringify(opts.nodePermissions));
  // The node may reach the main daemon through a proxy (silent-drop test).
  const nodeMain = opts.via ? `http://127.0.0.1:${opts.via(port)}` : base;
  if (opts.linkId) writeFileSync(join(nodeDir, ".uniqlaw", "node.json"), JSON.stringify({ links: [{ id: opts.linkId, main: nodeMain, token: polled.token, computer: polled.computer }] }), { mode: 0o600 });
  else writeNodeConfig(join(nodeDir, ".uniqlaw"), { main: nodeMain, token: polled.token, computer: polled.computer });
  const nodeOpts = { node: { ...(opts.heartbeatMs ? { heartbeatMs: opts.heartbeatMs } : {}), ...(opts.notifyBus ? { notifications: { address: opts.notifyBus } } : {}) } };
  let node = await startDaemon(nodeDir, nodeOpts);
  cleanups.push(() => node.stop());
  const online = async () => main.manager.listAgents() && (await nodeOnline(main, polled.computer));
  await waitFor(online, 10_000, "node online");
  return { base, nodeDir, computer: polled.computer, token: polled.token, nodeBase: `http://127.0.0.1:${nodePort}`,
    mainDir, get main() { return main; }, get node() { return node; },
    stopNode: () => node.stop(), startNode: async () => { node = await startDaemon(nodeDir, nodeOpts); },
    stopMain: () => main.stop(), startMain: async () => { main = await startDaemon(mainDir, mainOpts); } };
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
  const p = await pair({ via: (port) => (proxy = freezableProxy(port)).port, heartbeatMs: 500 });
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
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat session up");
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

test("/attach from a chat here drives a worker on a computer: replies and its approvals come to that chat; agents wait until /detach", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  await p.main.manager.startWorker("global", { name: "aw", profile: "main", computer: p.computer });
  await waitFor(() => mainLink(p).workers().some((w) => w.name === "aw"), 5000, "worker listed");
  const said = (re: RegExp) => tg.sent.some((m) => m.target.chatId === "5" && re.test(m.text));
  await dm(tg, "5", "/attach");
  await waitFor(() => said(/worker:aw@laptop — main in/), 5000, "listed in /attach");
  await dm(tg, "5", "/attach aw@laptop");
  await waitFor(() => said(/Attached to worker:aw@laptop .*on computer laptop/), 5000, "attached");
  // Held on both sides: no agent can hand it work meanwhile.
  expect(p.node.manager.heldBy("worker:aw")).toBe("uplink:attach:tg:5");
  await expect(p.main.manager.ask("global", "worker:aw@laptop", "sneak", true)).rejects.toThrow(/driven by a human \(tg:5\)/);
  // The human's words reach the worker as a human turn; the reply comes back to this chat.
  await dm(tg, "5", "hello worker");
  await waitFor(() => said(/echo: hello worker/), 10_000, "reply in the chat");
  // Its permission prompt is asked in this chat, not of the operators.
  tg.choiceAnswer = 0;
  await dm(tg, "5", "perm deploy");
  await waitFor(() => said(/allowed deploy/), 10_000, "allowed");
  expect(tg.choiceTargets.at(-1)).toMatchObject({ platform: "tg", chatId: "5" });
  // This daemon's own commands stay here; others don't reach the computer.
  await dm(tg, "5", "/pair");
  await waitFor(() => said(/pairing|Pairing|pending/i), 5000, "/pair answered here");
  await dm(tg, "5", "/profile x");
  await waitFor(() => said(/\/profile doesn't reach a worker on a computer/), 5000, "refused");
  // Detach: the hold is gone there too, and agents can ask it again.
  await dm(tg, "5", "/detach");
  await waitFor(() => said(/Detached from worker:aw@laptop/), 5000, "detached");
  await waitFor(() => !p.node.manager.heldBy("worker:aw"), 5000, "released on the computer");
  expect((await p.main.manager.ask("global", "worker:aw@laptop", "after", true)).result).toEqual({ ok: true, text: "echo: after" });
  await dm(tg, "5", "back home");
  await waitFor(() => said(/echo: back home/), 5000, "own session again");
}, 40_000);

test("review fixes: switching /attach between workers on one computer; the kill switch stops a held worker; a relayed hop is checked on every route", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  for (const name of ["sa", "sb"]) await p.main.manager.startWorker("global", { name, profile: "main", computer: p.computer });
  await waitFor(() => mainLink(p).workers().filter((w) => w.name === "sa" || w.name === "sb").length === 2, 5000, "workers listed");
  const said = (re: RegExp) => tg.sent.some((m) => m.target.chatId === "7" && re.test(m.text));
  await dm(tg, "7", "/attach sa@laptop");
  await waitFor(() => said(/Attached to worker:sa@laptop/), 5000, "attached to sa");
  // Straight to another worker on the same computer: the new hold there must survive the switch.
  await dm(tg, "7", "/attach sb@laptop");
  await waitFor(() => said(/Attached to worker:sb@laptop/), 5000, "attached to sb");
  await waitFor(() => p.node.manager.heldBy("worker:sb") === "uplink:attach:tg:7", 5000, "sb held there");
  expect(p.node.manager.heldBy("worker:sa")).toBeUndefined();
  await dm(tg, "7", "to sb");
  await waitFor(() => said(/echo: to sb/), 10_000, "sb answers");
  // A hop from another daemon is checked before routing to a computer.
  await expect(p.main.manager.ask("worker:x@elsewhere", "worker:sa@laptop", "deep", true, "ask", { hop: 99 })).rejects.toThrow(/delegation chain too deep/);
  // The kill switch stops sb although a human drives it.
  const runtimes = (p.node.manager as unknown as { runtimes: Map<string, unknown> }).runtimes;
  expect(runtimes.has("worker:sb")).toBe(true);
  await p.node.uplink!.kill();
  expect(runtimes.has("worker:sb")).toBe(false);
}, 40_000);

test("a chat that detached while the computer was offline releases the worker there once it is back", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  await p.main.manager.startWorker("global", { name: "ow", profile: "main", computer: p.computer });
  await waitFor(() => mainLink(p).workers().some((w) => w.name === "ow"), 5000, "worker listed");
  await dm(tg, "6", "/attach ow@laptop");
  await waitFor(() => tg.sent.some((m) => m.target.chatId === "6" && /Attached to/.test(m.text)), 5000, "attached");
  await p.stopNode();
  await waitFor(async () => !(await nodeOnline(p.main, p.computer)), 5000, "offline");
  await dm(tg, "6", "anyone there?");
  await waitFor(() => tg.sent.some((m) => m.target.chatId === "6" && /offline/.test(m.text)), 5000, "says it is offline");
  await dm(tg, "6", "/detach");
  await p.startNode();
  await waitFor(() => nodeOnline(p.main, p.computer), 10_000, "back");
  await waitFor(() => !p.node.manager.heldBy("worker:ow"), 5000, "hold dropped by attach.sync");
}, 40_000);

test("a computer worker's approval goes to whoever handed it the task, even after that chat moved on", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  const asked: string[] = [];
  const orig = tg.askChoice.bind(tg);
  tg.askChoice = async (t, req) => { asked.push(t.chatId); return orig(t, req); };
  tg.holdChoices = true;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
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

/** The node's own control API (`/api/node`): what `uniqlaw node …` and the tray use. */
async function nodeApi(p: { nodeBase: string }, body?: unknown) {
  const r = await fetch(`${p.nodeBase}/api/node`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json() as Promise<{ ok: boolean; error?: string; access: string; linked: boolean; approvals: { id: string; title: string; options: string[] }[] }>;
}
const mainLink = (p: { main: Daemon; computer: string }) => p.main.nodes.linkOf(p.computer)!;
const pendingNotes = (main: Daemon, key: string) => (main.manager as unknown as { deps: { store: { drainPending(k: string): { payload: string }[] } } }).deps.store.drainPending(key).map((x) => JSON.parse(x.payload) as { label: string; text: string });

test("Disconnect is enforced on the node: the main daemon can't act there, even past its own checks; workers keep running", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  await p.main.manager.startWorker("tg:5", { name: "dc", profile: "main", computer: p.computer, task: "slow 800 long job", wait: false });
  const off = await nodeApi(p, { action: "disconnect" });
  expect(off.ok).toBe(true);
  expect(off.access).toBe("disconnected");
  await waitFor(() => mainLink(p).access() === "disconnected", 5000, "main sees disconnected");
  // The main daemon's own checks refuse, with a reason the agent can act on.
  await expect(p.main.manager.startWorker("tg:5", { name: "dc2", profile: "main", computer: p.computer })).rejects.toThrow(/disconnected computer/);
  await expect(p.main.manager.ask("tg:5", `worker:dc@${p.computer}`, "more", false)).rejects.toThrow(/disconnected computer/);
  // The node refuses on its own, too (a misbehaving main daemon sending raw requests).
  await expect(mainLink(p).request("worker.start", { name: "sneak", from: "x" })).rejects.toThrow(/disconnected this computer/);
  await expect(mainLink(p).request("task.get", { mainTaskId: "whatever-123" })).rejects.toThrow(/disconnected this computer/);
  expect(((await mainLink(p).request<{ workers: { name: string }[] }>("workers.list", {})).workers).map((w) => w.name)).toEqual(["dc"]);
  // The chat waiting on that computer was told once.
  const notes = pendingNotes(p.main, "tg:5");
  expect(notes.filter((n) => n.text.includes("disconnected computer")).length).toBe(1);
  // Workers keep running: the job finishes on the node, but its result is held there.
  await Bun.sleep(1500);
  expect(tg.sent.some((m) => m.text.includes("done long job"))).toBe(false);
  expect((await nodeApi(p, { action: "connect" })).access).toBe("connected");
  await waitFor(() => tg.sent.some((m) => m.text.includes("done long job")), 10_000, "held result after connect");
  await Bun.sleep(300);
  expect(tg.sent.filter((m) => m.text.includes("done long job")).length).toBe(1);
}, 40_000);

test("a result held while disconnected survives a node restart (the state too) and arrives once on connect", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  const r = await p.main.manager.startWorker("tg:5", { name: "hold", profile: "main", computer: p.computer, task: "slow 300 kept", wait: false });
  await nodeApi(p, { action: "disconnect" });
  // Done on the node (its own task table), before it restarts.
  const nodeStore = () => (p.node.manager as unknown as { deps: { store: { get(k: string): string | undefined; getTask(id: string): { state: string } | undefined } } }).deps.store;
  await waitFor(() => { const id = nodeStore().get(`uplink-task:${r.taskId}`); return !!id && nodeStore().getTask(id)?.state === "completed"; }, 10_000, "job done on the node");
  await p.stopNode();
  await p.startNode();
  await waitFor(() => nodeOnline(p.main, p.computer), 10_000, "node back");
  // Still disconnected after the restart: nothing was delivered.
  expect(mainLink(p).access()).toBe("disconnected");
  expect((await nodeApi(p)).access).toBe("disconnected");
  await Bun.sleep(500);
  expect(p.main.manager.taskStatus(r.taskId!)?.state).toBe("working");
  await nodeApi(p, { action: "connect" });
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "result after connect");
  await waitFor(() => tg.sent.some((m) => m.text.includes("done kept")), 10_000, "result turn");
  await Bun.sleep(300);
  expect(tg.sent.filter((m) => m.text.includes("done kept")).length).toBe(1);
}, 40_000);

test("an approval open at the main daemon is withdrawn on Disconnect and answered at the computer", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  const r = await p.main.manager.startWorker("global", { name: "ap", profile: "main", computer: p.computer, task: "perm deploy", wait: false });
  await waitFor(() => tg.held.length === 1, 10_000, "asked at the main daemon");
  // Open here too from the start.
  expect((await nodeApi(p)).approvals.length).toBe(1);
  await nodeApi(p, { action: "disconnect" });
  // Withdrawn at the main daemon (its prompt resolved as aborted); answering it there no longer counts.
  await waitFor(() => tg.choices.length === 1 && !!tg.choices[0]!.signal?.aborted, 5000, "withdrawn at main");
  const open = (await nodeApi(p)).approvals;
  expect(open.length).toBe(1);
  const allow = open[0]!.options.findIndex((o) => /allow/i.test(o));
  expect((await nodeApi(p, { action: "answer", id: open[0]!.id, choice: allow })).ok).toBe(true);
  expect((await nodeApi(p)).approvals.length).toBe(0);
  await nodeApi(p, { action: "connect" });
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("allowed deploy");
  expect(tg.choices.length).toBe(1); // not asked again at the main daemon
}, 40_000);

test("an approval answered at the computer while connected is withdrawn at the main daemon", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  const r = await p.main.manager.startWorker("global", { name: "ap2", profile: "main", computer: p.computer, task: "perm wipe", wait: false });
  await waitFor(() => tg.held.length === 1, 10_000, "asked at the main daemon");
  const a = (await nodeApi(p)).approvals[0]!;
  const deny = a.options.findIndex((o) => /deny/i.test(o));
  await nodeApi(p, { action: "answer", id: a.id, choice: deny });
  await waitFor(() => !!tg.choices[0]!.signal?.aborted, 5000, "withdrawn at main");
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("denied wipe");
}, 40_000);

test("a worker the computer's own chat started asks its approval once there (not again as a chat prompt), and of the operators", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  const chat = (text: string) => fetch(`${p.nodeBase}/api/node/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).then((r) => r.json() as Promise<{ ok: boolean }>);
  const history = async () => (await (await fetch(`${p.nodeBase}/api/node/chat`)).json()) as { entries: { kind: string }[]; choices: unknown[] };
  expect((await chat("hi")).ok).toBe(true);
  await waitFor(async () => (await history()).entries.some((e) => e.kind === "assistant"), 10_000, "chat up");
  const from = `computer:${p.computer}`;
  const result = (id: string) => p.main.manager.taskStatus(id);
  // The agent starts the worker in a turn answering the person at the computer, so its approvals route to that chat.
  const inTurn = async (n: number) => {
    await chat(`slow 20000 busy${n}`);
    await waitFor(() => p.main.manager.runtimes.get(from)?.approvalRoute()?.chatId === from, 10_000, "a turn of the computer's chat");
  };
  // 1. The operator answers: the computer's copy goes away.
  await inTurn(1);
  const r1 = await p.main.manager.startWorker(from, { name: "cw1", profile: "main", computer: p.computer, task: "perm deploy", wait: false });
  await waitFor(() => tg.held.length === 1, 10_000, "operators asked");
  await waitFor(async () => (await nodeApi(p)).approvals.length === 1, 5000, "open at the computer");
  await Bun.sleep(300);
  expect((await history()).choices).toEqual([]); // not a second card in the chat
  expect(tg.choices[0]!.body).toContain(`on computer **${p.computer}**`);
  tg.held[0]!(0); // Allow
  await waitFor(() => result(r1.taskId!)?.state === "completed", 10_000, "task 1 done");
  expect(result(r1.taskId!)?.result).toBe("allowed deploy");
  expect((await nodeApi(p)).approvals).toEqual([]);
  // The agent's reply to the worker's result is for the person at the computer: in its chat, not the operators'.
  const shownHere = async () => (await history()).entries.some((e) => e.kind === "assistant" && /allowed deploy/.test((e as { text?: string }).text ?? "") && (e as { meta?: { shown?: boolean } }).meta?.shown === true);
  // After the busy turn (slow 20000) it is queued behind.
  await waitFor(shownHere, 30_000, "the result's reply in the computer's chat");
  expect(tg.sent.some((m) => /allowed deploy/.test(m.text))).toBe(false);
  // 2. Answered at the computer: the operators' copy is withdrawn.
  await inTurn(2);
  const r2 = await p.main.manager.startWorker(from, { name: "cw2", profile: "main", computer: p.computer, task: "perm wipe", wait: false });
  await waitFor(async () => (await nodeApi(p)).approvals.length === 1 && tg.held.length === 2, 10_000, "asked again");
  const a2 = (await nodeApi(p)).approvals[0]!;
  await nodeApi(p, { action: "answer", id: a2.id, choice: a2.options.findIndex((o) => /deny/i.test(o)) });
  await waitFor(() => !!tg.choices[1]!.signal?.aborted, 5000, "withdrawn at the operators");
  await waitFor(() => result(r2.taskId!)?.state === "completed", 10_000, "task 2 done");
  expect(result(r2.taskId!)?.result).toBe("denied wipe");
  // 3. No operator to ask: the main daemon does not decide (no deny); the computer's own approval does.
  tg.operatorTargets = () => [];
  await inTurn(3);
  const r3 = await p.main.manager.startWorker(from, { name: "cw3", profile: "main", computer: p.computer, task: "perm reboot", wait: false });
  await waitFor(async () => (await nodeApi(p)).approvals.length === 1, 10_000, "open at the computer");
  await Bun.sleep(500);
  expect((await nodeApi(p)).approvals.length).toBe(1);
  expect(result(r3.taskId!)?.state).toBe("working");
  expect((await history()).choices).toEqual([]);
  expect(tg.choices.length).toBe(2);
  const a3 = (await nodeApi(p)).approvals[0]!;
  await nodeApi(p, { action: "answer", id: a3.id, choice: a3.options.findIndex((o) => /allow/i.test(o)) });
  await waitFor(() => result(r3.taskId!)?.state === "completed", 10_000, "task 3 done");
  expect(result(r3.taskId!)?.result).toBe("allowed reboot");
}, 90_000);

test("sessions waiting on a computer whose link stays down are told once", async () => {
  const p = await pair({ linkDownNoticeMs: 300 });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  await p.main.manager.startWorker("tg:5", { name: "ld", profile: "main", computer: p.computer, task: "slow 3000 x", wait: false });
  await p.stopNode();
  await Bun.sleep(800);
  const notes = pendingNotes(p.main, "tg:5");
  expect(notes.filter((n) => n.text.includes("is offline")).length).toBe(1);
}, 40_000);

test("the person at a computer chats with the main agent over the link, also while disconnected; replies and prompts come back only there", async () => {
  const p = await pair({ nodeWeb: true, mainExtra: { files: { maxMB: 6 } } });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  const seen: { op: string; text?: string; id?: string; channelKey: string }[] = [];
  p.node.manager.events.on("event", (ev) => { if (ev.type === "console") seen.push(ev as never); });
  const chat = (text: string) => fetch(`${p.nodeBase}/api/node/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).then((r) => r.json() as Promise<{ ok: boolean; key: string; error?: string }>);
  const sent = await chat("hello there");
  expect(sent).toMatchObject({ ok: true, key: `computer:${p.computer}` });
  await waitFor(() => seen.some((e) => e.text?.includes("echo: hello there")), 10_000, "reply streamed to the node");
  expect(seen.every((e) => e.channelKey === `computer:${p.computer}`)).toBe(true);
  // A reply to an earlier message: the main daemon shortens the quote; the transcript row carries it, the agent sees it.
  const post = (body: unknown) => fetch(`${p.nodeBase}/api/node/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, ...(await r.json() as { ok: boolean; error?: string }) }));
  const quote = `${"x".repeat(80)}. ${"y".repeat(200)}`;
  expect(await post({ text: "about that", reply: { snippet: `  ${quote}  `, author: "UniQlaw", fromBot: true, messageId: "2" } })).toMatchObject({ ok: true });
  type Row = { kind: string; text: string; meta?: { msgs?: { text: string; reply?: unknown }[] } };
  const rows = async () => ((await (await fetch(`${p.nodeBase}/api/node/chat`)).json()) as { entries: Row[] }).entries;
  await waitFor(async () => (await rows()).some((e) => e.kind === "prompt" && e.meta?.msgs?.some((m) => m.text === "about that" && !!m.reply)), 10_000, "reply in the transcript");
  const row = (await rows()).find((e) => e.meta?.msgs?.some((m) => m.text === "about that"))!;
  expect(row.meta!.msgs!.find((m) => m.text === "about that")!.reply).toEqual({ author: "UniQlaw", fromBot: true, snippet: `${"x".repeat(80)}.…`, messageId: "2" });
  expect(row.text).toContain(`[Replying to you`);
  // Refused by the computer's API: a bad quote is an error, not a message without it.
  for (const reply of [{ snippet: "", author: "a", fromBot: false }, { snippet: "s".repeat(1001), author: "a", fromBot: false }, { snippet: "s", author: "a".repeat(65), fromBot: false },
    { snippet: "s", author: "a" }, { snippet: "s", fromBot: true }, "quote"]) {
    expect(await post({ text: "bad", reply })).toMatchObject({ status: 400, ok: false });
  }
  // Disconnected: the agent can't act there, but chatting still works.
  await nodeApi(p, { action: "disconnect" });
  await waitFor(() => mainLink(p).access() === "disconnected", 5000, "disconnected");
  expect((await chat("still here?")).ok).toBe(true);
  await waitFor(() => seen.some((e) => e.text?.includes("still here?")), 10_000, "reply while disconnected");
  // Files from the computer (still disconnected): uploaded over the link, kept on the main daemon, given to the agent.
  const fdir = mkdtempSync(join(tmpdir(), "uq-chat-files-"));
  writeFileSync(join(fdir, "shot.png"), "PNG!");
  writeFileSync(join(fdir, "notes.txt"), "hello file");
  const withFiles = (body: unknown) => fetch(`${p.nodeBase}/api/node/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, ...(await r.json() as { ok: boolean; error?: string }) }));
  expect(await withFiles({ text: "files", files: [{ path: join(fdir, "shot.png") }, { path: join(fdir, "notes.txt"), name: "my notes.txt" }] })).toMatchObject({ ok: true });
  await waitFor(() => seen.some((e) => e.text?.includes("files: image:shot.png=PNG!, file:my notes.txt=hello file")), 10_000, "the agent got the files");
  const kept = readdirSync(join(stateDirOf(p.mainDir), "attachments", "computer", p.computer));
  expect(kept.length).toBe(2); // and the next ones beside them
  expect((await withFiles({ text: "", files: [{ path: join(fdir, "nope.txt") }] })).status).toBe(400);
  expect((await withFiles({ files: Array.from({ length: 5 }, () => ({ path: join(fdir, "shot.png") })) })).status).toBe(400);
  // Over 4 MB: more than one piece. Over the main daemon's limit: refused, and its batch's uploads go with it, so
  // the next message with as many files works.
  writeFileSync(join(fdir, "big.bin"), Buffer.alloc(5 * 1024 * 1024 + 3, 7));
  writeFileSync(join(fdir, "huge.bin"), Buffer.alloc(7 * 1024 * 1024, 7));
  const three = ["shot.png", "notes.txt", "big.bin"].map((n) => ({ path: join(fdir, n) }));
  const over = await withFiles({ text: "files", files: [...three, { path: join(fdir, "huge.bin") }] });
  expect(over.ok).toBe(false);
  expect(over.error).toContain("limit");
  expect(await withFiles({ text: "files", files: [...three, { path: join(fdir, "shot.png"), name: "again.png" }] })).toMatchObject({ ok: true });
  await waitFor(() => seen.some((e) => e.text?.includes(`file:big.bin=<${5 * 1024 * 1024 + 3} bytes>, image:again.png=PNG!`)), 20_000, "four files, one in two pieces");
  // A file alone is a message too; the transcript names it.
  expect(await withFiles({ files: [{ path: join(fdir, "notes.txt") }] })).toMatchObject({ ok: true });
  await waitFor(async () => JSON.stringify((await (await fetch(`${p.nodeBase}/api/node/chat`)).json())).includes('"name":"notes.txt"'), 10_000, "file in the transcript");
  rmSync(fdir, { recursive: true, force: true });
  // A permission prompt in that chat is answered from the computer.
  expect((await chat("perm reboot")).ok).toBe(true);
  await waitFor(() => seen.some((e) => e.op === "choice"), 10_000, "prompt at the computer");
  const q = seen.find((e) => e.op === "choice")! as unknown as { id: string; options: string[] };
  const hist = await (await fetch(`${p.nodeBase}/api/node/chat`)).json() as { ok: boolean; entries: unknown[]; choices: { id: string }[] };
  expect(hist.ok).toBe(true);
  expect(hist.entries.length).toBeGreaterThan(0);
  expect(hist.choices.map((c) => c.id)).toEqual([q.id]);
  const allow = q.options.findIndex((o) => /allow/i.test(o));
  const ans = await (await fetch(`${p.nodeBase}/api/node/chat/choice`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: q.id, index: allow }) })).json() as { ok: boolean };
  expect(ans.ok).toBe(true);
  await waitFor(() => seen.some((e) => e.text?.includes("allowed reboot")), 10_000, "allowed");
  // The operators were asked too (either side may answer); the computer answered first, so their copy is withdrawn.
  expect(tg.choices.length).toBe(1);
  expect(tg.choices[0]!.body).toContain(`in the chat of computer **${p.computer}**`);
  expect(tg.choices[0]!.signal?.aborted).toBe(true);
  // This time the operator answers: the computer's copy goes away.
  expect((await chat("perm upgrade")).ok).toBe(true);
  await waitFor(() => tg.held.length === 2, 10_000, "asked the operator again");
  const second = seen.filter((e) => e.op === "choice").at(-1)!;
  tg.held[1]!(1); // Deny
  await waitFor(() => seen.some((e) => e.text?.includes("denied upgrade")), 10_000, "denied by the operator");
  expect(seen.some((e) => e.op === "choice_done" && e.id === second.id)).toBe(true);
  // Replies never went to the main daemon's chat platform (only the operator's copy of the prompt did).
  expect(tg.sent.some((m) => /hello there|still here|reboot|upgrade/.test(m.text))).toBe(false);
  // A computer's chat is no operator chat: no pairing approvals, no takeovers from there.
  const pend = await (await fetch(`${p.base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Sneaky" }) })).json() as { code: string };
  expect((await chat(`/pair approve ${pend.code}`)).ok).toBe(true);
  await waitFor(() => seen.some((e) => e.text?.includes("approved by an operator of the main daemon")), 10_000, "refused");
  expect(p.main.manager.nodeDevices.pending().length).toBe(1);
  expect((await chat("/attach x")).ok).toBe(true);
  await waitFor(() => seen.some((e) => e.text?.includes("Not from a computer's chat")), 10_000, "attach refused");
  // A computer can't answer prompts of other sessions.
  await expect(p.node.uplink!.request("chat.choice", { id: "cc999", index: 0 })).rejects.toThrow(/no longer open/);
}, 40_000);

test("kill: a worker mid-task and one waiting on an approval are stopped; the main agent gets one failed result each, on connect", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  const busy = await p.main.manager.startWorker("global", { name: "k1", profile: "main", computer: p.computer, task: "slow 20000 never", wait: false });
  const asking = await p.main.manager.startWorker("global", { name: "k2", profile: "main", computer: p.computer, task: "perm wipe", wait: false });
  await waitFor(async () => (await nodeApi(p)).approvals.length === 1, 10_000, "approval open");
  const killed = await nodeApi(p, { action: "kill" });
  expect(killed.access).toBe("disconnected");
  // Nothing is delivered while disconnected; the approval is gone here too.
  await Bun.sleep(500);
  expect((await nodeApi(p)).approvals).toEqual([]);
  expect(p.main.manager.taskStatus(busy.taskId!)?.state).toBe("working");
  const nodeStore = (p.node.manager as unknown as { deps: { store: { get(k: string): string | undefined; getTask(id: string): { state: string } | undefined } } }).deps.store;
  const nodeState = (mainTask: string) => nodeStore.getTask(nodeStore.get(`uplink-task:${mainTask}`)!)?.state ?? "missing";
  expect(["failed", "canceled"]).toContain(nodeState(busy.taskId!));
  expect(["failed", "canceled"]).toContain(nodeState(asking.taskId!));
  await nodeApi(p, { action: "connect" });
  await waitFor(() => p.main.manager.taskStatus(busy.taskId!)?.state === "failed" && p.main.manager.taskStatus(asking.taskId!)?.state === "failed", 10_000, "failed results on connect");
  expect(p.main.manager.openComputerTasks(p.computer)).toEqual([]);
  // The approval the main daemon had open was withdrawn.
  expect(tg.choices[0]!.signal?.aborted).toBe(true);
}, 40_000);

test("desktop notifications: approvals at a computer are pushed with buttons; a button answers, an answer elsewhere withdraws", async () => {
  const bus = await privateBus();
  if (!bus) return; // no dbus-daemon here
  cleanups.push(() => bus.stop());
  // A stand-in notification service (what the desktop provides), with action buttons.
  const notifyd = await DBus.session(bus.address);
  cleanups.push(() => notifyd.close());
  expect(await notifyd.requestName("org.freedesktop.Notifications")).toBe(true);
  const posted: { id: number; summary: string; actions: string[] }[] = [];
  const closed: number[] = [];
  notifyd.export("/org/freedesktop/Notifications", "org.freedesktop.Notifications", { methods: {
    GetCapabilities: { out: "as", fn: () => ["actions", "body"] },
    Notify: { in: "susssasa{sv}i", out: "u", fn: (...a) => { const id = posted.length + 1; posted.push({ id, summary: String(a[3]), actions: a[5] as string[] }); return id; } },
    CloseNotification: { in: "u", fn: (id) => { closed.push(Number(id)); } },
  } });
  const click = (id: number, key: string) => notifyd.emit("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", "us", [id, key]);
  const p = await pair({ nodeWeb: true, notifyBus: bus.address });
  const tg = instances.at(-1)!;
  tg.holdChoices = true;
  // 1. A worker's approval: notified with its options as buttons; a button answers it (and withdraws main's copy).
  const r = await p.main.manager.startWorker("global", { name: "nt", profile: "main", computer: p.computer, task: "perm deploy", wait: false });
  await waitFor(() => posted.length === 1, 10_000, "notified");
  expect(posted[0]!.summary).toContain("Approval needed");
  const opts = (await nodeApi(p)).approvals[0]!.options;
  expect(posted[0]!.actions).toEqual(opts.flatMap((o, i) => [String(i), o]));
  click(posted[0]!.id, String(opts.findIndex((o) => /allow/i.test(o))));
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "answered from the notification");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("allowed deploy");
  expect(tg.choices[0]!.signal?.aborted).toBe(true);
  // 2. Answered somewhere else (the main daemon's chat): the notification is withdrawn.
  const r2 = await p.main.manager.startWorker("global", { name: "nt2", profile: "main", computer: p.computer, task: "perm wipe", wait: false });
  await waitFor(() => posted.length === 2 && tg.held.length === 2, 10_000, "notified again");
  tg.held[1]!(1);
  await waitFor(() => closed.includes(posted[1]!.id), 10_000, "withdrawn");
  await waitFor(() => p.main.manager.taskStatus(r2.taskId!)?.state === "completed", 10_000, "task done");
  // 3. A prompt in this computer's chat with the main agent is pushed too, and its button answers it.
  await fetch(`${p.nodeBase}/api/node/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "perm reboot" }) });
  await waitFor(() => posted.length === 3, 10_000, "chat prompt notified");
  expect(posted[2]!.summary).toContain("The main agent asks");
  click(posted[2]!.id, "0");
  await waitFor(() => tg.choices.at(-1)!.signal?.aborted === true, 10_000, "operator copy withdrawn");
}, 60_000);

test("relayed tools: a computer's sessions ask the main daemon's agents and post to its chats; disconnected / link_down are typed (notify queues on link_down)", async () => {
  const p = await pair({ nodeWeb: true });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  const nm = p.node.manager;
  // The main daemon's agents show up on the node as main:<name> (refreshed on link-up and each minute).
  await p.node.uplink!.refreshMainAgents();
  const names = nm.listAgents().map((a) => a.name);
  expect(names).toContain("main:tg:5");
  expect(names.some((n) => n.endsWith(`@${p.computer}`))).toBe(false);
  // agent_ask from a worker here: answered by the main daemon's session (there it is a task from <worker>@<computer>).
  const r = await nm.ask("worker:w", "main:tg:5", "a question", true);
  expect(r.result).toMatchObject({ ok: true });
  expect(r.result!.text).toContain("a question");
  // notify to a chat of the main daemon: posted there.
  await nm.notify("worker:w", "tg:5", "build is green");
  await waitFor(() => tg.sent.some((m) => m.text === "build is green"), 5000, "posted on the main daemon's chat");
  // Disconnected: typed errors, nothing reaches the main daemon.
  await nodeApi(p, { action: "disconnect" });
  const d = await nm.ask("worker:w", "main:tg:5", "again", true);
  expect(d.result!.ok).toBe(false);
  expect(d.result!.text).toStartWith("disconnected:");
  await expect(nm.notify("worker:w", "tg:5", "x")).rejects.toThrow(/^disconnected:/);
  await nodeApi(p, { action: "connect" });
  // The main daemon unreachable: link_down.
  await p.stopMain();
  await waitFor(() => !(p.node.uplink!.status().linked), 10_000, "link down");
  const l = await nm.ask("worker:w", "main:tg:5", "again", true);
  expect(l.result!.text).toStartWith("link_down:");
  // notify is queued instead (the outbox test follows it through).
  expect((await nm.notify("worker:w", "tg:5", "x")).owner).toContain("queued");
}, 40_000);

test("relayed agent_ask outlives a dropped link (answered once, after the reconnect); a main daemon restart fails it clearly", async () => {
  let proxy!: ReturnType<typeof freezableProxy>;
  const p = await pair({ via: (port) => (proxy = freezableProxy(port)).port, heartbeatMs: 200 });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  const nm = p.node.manager;
  await p.node.uplink!.refreshMainAgents();
  // The link dies silently while the main daemon's session is still answering; the node reconnects (heartbeat).
  const pending = nm.ask("worker:w", "main:tg:5", "slow 1500 across the drop", true);
  await Bun.sleep(300);
  proxy.freeze();
  await waitFor(() => proxy.count() > 1, 10_000, "reconnected over a new connection");
  const r = await pending;
  expect(r.result).toEqual({ ok: true, text: "done across the drop" });
  // Forgotten there once the computer acknowledged it.
  await waitFor(() => (p.main.manager as unknown as { deps: { store: StateStore } }).deps.store.entries(`node-ask:${p.computer}:`).length === 0, 5000, "acknowledged");
  // The main daemon restarts mid-answer: the computer is told, not left waiting.
  const lost = nm.ask("worker:w", "main:tg:5", "slow 3000 never", true);
  await Bun.sleep(300);
  await p.stopMain();
  await p.startMain();
  const l = await lost;
  expect(l.result!.ok).toBe(false);
  expect(l.result!.text).toContain("restarted before this was answered");
}, 40_000);

test("relayed tools: agent_trigger makes a main daemon session answer its own chat; send_file uploads in pieces and posts there", async () => {
  const p = await pair({ mainExtra: { files: { maxMB: 10 } } });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  const nm = p.node.manager;
  await p.node.uplink!.refreshMainAgents();
  // agent_trigger: the session on the main daemon runs a turn and answers in its chat.
  const t = await nm.trigger("worker:w", "main:tg:5", "tell them the deploy is done");
  expect(t.taskId).toMatch(/^[\w-]{8,}$/);
  await waitFor(() => tg.sent.some((m) => m.target.chatId === "5" && m.text.includes("tell them the deploy is done")), 10_000, "answered in chat 5");
  // send_file: 9 MB in three pieces (a link frame is at most 8 MB), posted by the main daemon.
  const dir = mkdtempSync(join(tmpdir(), "uq-node-file-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, "report.bin");
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 7));
  const r = await nm.sendFile("worker:w", { path: big, target: "tg:5", caption: "the report" });
  expect(r).toEqual({ target: "tg:5", file: "report.bin" });
  const posted = tg.files.at(-1)!;
  expect(posted.target.chatId).toBe("5");
  expect(posted.file).toMatchObject({ name: "report.bin", kind: "file", caption: "the report" });
  expect(mainLink(p).uploadsOpen()).toBe(0); // the temp copy is gone
  // Over the main daemon's limit: refused there, nothing left behind.
  const huge = join(dir, "huge.bin");
  writeFileSync(huge, Buffer.alloc(11 * 1024 * 1024, 1));
  await expect(nm.sendFile("worker:w", { path: huge, target: "tg:5" })).rejects.toThrow(/over this daemon's limit/);
  expect(mainLink(p).uploadsOpen()).toBe(0);
  // Without a target there is no chat here to post to.
  await expect(nm.sendFile("worker:w", { path: big })).rejects.toThrow(/pass target/);
}, 40_000);

test("send_file between agents across the link (both ways), and into a computer's chat to be downloaded there, also while disconnected", async () => {
  const p = await pair({ nodeWeb: true, mainExtra: { files: { maxMB: 10 } } });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  await p.main.manager.startWorker("global", { name: "w1", profile: "main", computer: p.computer, task: "hello", wait: true });
  // Main daemon → a worker on the computer: 9 MB in pieces, kept in the worker's inbox there, told at its next turn.
  const big = join(p.mainDir, "report.bin");
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 7));
  const r = await p.main.manager.sendFile("tg:5", { path: big, target: `worker:w1@${p.computer}`, caption: "read this" });
  expect(r.target).toBe(`worker:w1@${p.computer}`);
  expect(r.path!.startsWith(join(stateDirOf(p.nodeDir), "attachments", "agent", "worker_w1") + "/")).toBe(true);
  expect(readFileSync(r.path!).equals(readFileSync(big))).toBe(true);
  const note = pendingNotes(p.node, "worker:w1")[0];
  // A worker that isn't there gets no inbox (and the sender hears it).
  writeFileSync(join(p.mainDir, "small.txt"), "s");
  const typo = await p.main.manager.sendFile("tg:5", { path: join(p.mainDir, "small.txt"), target: `worker:typo@${p.computer}` }).then(() => "sent", (e: unknown) => String(e));
  expect(typo).toContain('unknown worker "typo"');
  expect(note).toEqual({ label: "file from main:tg:5", text: `file "report.bin" (sent with send_file) is at ${r.path} — read this` });
  // A computer's worker → a main daemon session (main:<name>): kept in its inbox on the main daemon.
  const back = join(p.nodeDir, "answer.txt");
  writeFileSync(back, "the answer");
  await p.node.uplink!.refreshMainAgents();
  const b = await p.node.manager.sendFile("worker:w1", { path: back, target: "main:tg:5" });
  expect(b.path!.startsWith(join(stateDirOf(p.mainDir), "attachments", "agent", "tg_5") + "/")).toBe(true);
  expect(readFileSync(b.path!, "utf8")).toBe("the answer");
  expect(pendingNotes(p.main, "tg:5").at(-1)!.label).toBe(`file from worker:w1@${p.computer}`);
  // Into the computer's chat: a row there; the app downloads it by id through the computer, also while disconnected.
  await p.main.manager.sendFile("tg:5", { path: big, target: `computer:${p.computer}`, name: "report.bin" });
  type Row = { kind: string; meta?: { file?: { id: string; name: string; size: number } } };
  const rows = async () => ((await (await fetch(`${p.nodeBase}/api/node/chat`)).json()) as { entries: Row[] }).entries;
  const f = (await rows()).find((e) => e.meta?.file)!.meta!.file!;
  expect(f).toMatchObject({ name: "report.bin", size: 9 * 1024 * 1024 });
  await nodeApi(p, { action: "disconnect" });
  await waitFor(() => mainLink(p).access() === "disconnected", 5000, "disconnected");
  const dl = await fetch(`${p.nodeBase}/api/node/chat/file?id=${f.id}`);
  expect(dl.headers.get("content-disposition")).toBe(`attachment; filename="report.bin"; filename*=UTF-8''report.bin`);
  expect(dl.headers.get("content-type")).toBe("application/octet-stream");
  expect(Buffer.from(await dl.arrayBuffer()).equals(readFileSync(big))).toBe(true);
  // The web console downloads it from the main daemon by id; a raster image may be shown inline, an SVG never.
  expect(Buffer.from(await (await fetch(`${p.base}/api/files/${f.id}`)).arrayBuffer()).length).toBe(9 * 1024 * 1024);
  writeFileSync(join(p.mainDir, "pic.svg"), "<svg onload='alert(1)'/>");
  writeFileSync(join(p.mainDir, "pic.png"), "PNG");
  await p.main.manager.sendFile("tg:5", { path: join(p.mainDir, "pic.svg"), target: `computer:${p.computer}` });
  await p.main.manager.sendFile("tg:5", { path: join(p.mainDir, "pic.png"), target: `computer:${p.computer}` });
  const ids = Object.fromEntries((await rows()).filter((e) => e.meta?.file).map((e) => [e.meta!.file!.name, e.meta!.file!.id]));
  const svg = await fetch(`${p.base}/api/files/${ids["pic.svg"]}?inline=1`);
  expect([svg.headers.get("content-type"), svg.headers.get("content-disposition")?.split(";")[0], svg.headers.get("x-content-type-options")]).toEqual(["application/octet-stream", "attachment", "nosniff"]);
  const png = await fetch(`${p.base}/api/files/${ids["pic.png"]}?inline=1`);
  expect([png.headers.get("content-type"), png.headers.get("content-disposition")?.split(";")[0]]).toEqual(["image/png", "inline"]);
  expect((await fetch(`${p.base}/api/files/not-a-file-id`)).status).toBe(404);
  // Only files of this computer's own chat.
  (p.main.manager as unknown as { deps: { store: StateStore } }).deps.store.set("chat-file:other-file-id", JSON.stringify({ id: "other-file-id", path: big, name: "x", kind: "file", size: 1, chat: "computer:other", at: 1 }));
  expect((await fetch(`${p.nodeBase}/api/node/chat/file?id=other-file-id`)).status).toBe(503);
  // While disconnected the main daemon's agents can't hand the computer files.
  await expect(p.main.manager.sendFile("tg:5", { path: big, target: `worker:w1@${p.computer}` })).rejects.toThrow(/disconnected/);
}, 60_000);

test("outbox: a notify made while the link is down survives a restart of the computer and is posted once when the link is back", async () => {
  const p = await pair({ nodeWeb: true });
  await dm(instances.at(-1)!, "5", "hi");
  await p.stopMain();
  await waitFor(() => !p.node.uplink!.status().linked, 10_000, "link down");
  const r = await p.node.manager.notify("worker:w", "tg:5", "finished while you were away");
  expect(r.owner).toContain("queued");
  // The computer restarts before the link comes back: the queued message is on disk.
  await p.stopNode();
  await p.startNode();
  await p.startMain();
  const tg = instances.at(-1)!;
  await waitFor(() => tg.sent.some((m) => m.text === "finished while you were away"), 15_000, "posted after the link is back");
  // Acknowledged: gone from the outbox, so a further restart doesn't post it again.
  await Bun.sleep(300);
  await p.stopNode();
  await p.startNode();
  await waitFor(async () => !!(await nodeOnline(p.main, p.computer)), 10_000, "online again");
  await Bun.sleep(500);
  expect(tg.sent.filter((m) => m.text === "finished while you were away").length).toBe(1);
}, 60_000);

// The case that was reported: the main agent hands a computer's worker a task; the worker leaves work running,
// answers "in progress" (which completes the task) and goes on by itself when the work comes back. What it said then
// went to the computer's "operators", which is the link, and the link dropped it.
test("a computer's worker that goes on by itself after its task is answered: each later reply reaches the session that started it, once", async () => {
  const p = await pair({ nodeWeb: true, linkId: "k9x" });
  let tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  const got = (re: RegExp) => tg.sent.filter((m) => m.target.chatId === "5" && re.test(m.text)).length;
  const r = await p.main.manager.startWorker("tg:5", { name: "bw", profile: "main", computer: p.computer, task: "bg 300 build", wait: true });
  expect(r.result).toEqual({ ok: true, text: "started build" });
  expect(p.main.manager.taskStatus(r.taskId!)?.state).toBe("completed");
  expect(p.node.manager.listWorkers().map((w) => [w.key, w.owner])).toEqual([["worker:bw", "uplink:k9x"]]);
  // The later turn's reply is a new message for the chat's session (which answers its chat: the fake echoes it).
  await waitFor(() => got(/echo: finished build/) === 1, 10_000, "the later reply at the owner");
  const input = (p.main.manager.transcript?.list("tg:5", 50, 0) ?? []).map((e) => e.text).join("\n");
  expect(input).toContain(`[Output of your worker worker:bw@${p.computer} from its own turn (woke by itself), not an answer to an agent_ask]`);
  expect(p.main.manager.listAgents().find((a) => a.name === `worker:bw@${p.computer}`)?.owner).toBe("tg:5");
  // A turn with nothing to tell (NO_REPLY) sends nothing.
  expect((await p.main.manager.ask("tg:5", `worker:bw@${p.computer}`, "bg 100 quiet", true)).result).toEqual({ ok: true, text: "started quiet" });
  await Bun.sleep(800);
  expect(tg.sent.filter((m) => /NO_REPLY|finished quiet/.test(m.text))).toEqual([]);
  // Disconnected by the person at the computer: held there, like results; delivered on connect.
  await nodeApi(p, { action: "disconnect" });
  await p.node.manager.fireScheduled({ channelKey: "worker:bw", job: "agenda", text: "slow 0 nightly", raw: true, sourceLine: "[agenda]" });
  await Bun.sleep(800);
  expect(got(/done nightly/)).toBe(0);
  await nodeApi(p, { action: "connect" });
  await waitFor(() => got(/echo: done nightly/) === 1, 10_000, "held output after connect");
  // The main daemon down while the worker goes on: kept on the computer, delivered once when the link is back.
  expect((await p.main.manager.ask("tg:5", `worker:bw@${p.computer}`, "bg 1200 release", true)).result).toEqual({ ok: true, text: "started release" });
  await p.stopMain();
  await Bun.sleep(1800);
  await p.startMain();
  tg = instances.at(-1)!;
  await waitFor(() => got(/echo: finished release/) === 1, 15_000, "output after the main daemon is back");
  await Bun.sleep(500);
  expect(got(/finished release/)).toBe(1);
  expect(got(/finished build/)).toBe(0); // nothing from before is sent again
  // Forgotten: the record of who started it goes with it.
  await p.main.manager.stopWorker(`worker:bw@${p.computer}`, true);
  expect(p.main.manager.computerWorkerOwner(p.computer, "bw")).toBeUndefined();
}, 60_000);

test("a computer's worker reaches the session that started it as \"owner\" (the main daemon knows who that is)", async () => {
  const p = await pair({ linkId: "k9x" });
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await waitFor(() => tg.sent.some((m) => m.text.includes("echo: hi")), 5000, "chat 5 up");
  await dm(tg, "6", "hi");
  await p.main.manager.startWorker("tg:5", { name: "ow", profile: "main", computer: p.computer });
  const nm = p.node.manager;
  // agents_list there: the owner first, under the name that works; the link's own name is never one to look for.
  expect(nm.agentsFor("worker:ow")[0]).toMatchObject({ name: "owner", kind: "owner" });
  const seen: string[] = [];
  p.main.manager.events.on("event", (ev: { type: string; from?: string; to?: string; mode?: string }) => { if (ev.type === "bus" && (ev.mode === "ask" || ev.mode === "trigger")) seen.push(`${ev.mode} ${ev.from} -> ${ev.to}`); });
  // agent_ask: answered by the chat's session on the main daemon; what the worker was shown for its owner works too.
  const r = await nm.ask("worker:ow", "owner", "which branch", true);
  expect(r.result).toEqual({ ok: true, text: "echo: which branch" });
  expect((await nm.ask("worker:ow", "uplink:k9x", "and the base", true)).result).toEqual({ ok: true, text: "echo: and the base" });
  expect(seen).toEqual([`ask worker:ow@${p.computer} -> tg:5`, `ask worker:ow@${p.computer} -> tg:5`]);
  // notify: the owner's chat; agent_trigger: the owner answers its own chat.
  await nm.notify("worker:ow", "owner", "tests pass");
  await waitFor(() => tg.sent.some((m) => m.target.chatId === "5" && m.text === "tests pass"), 5000, "notify at the owner's chat");
  await nm.trigger("worker:ow", "owner", "tell them");
  await waitFor(() => tg.sent.some((m) => m.target.chatId === "5" && m.text === "echo: tell them"), 5000, "trigger at the owner");
  expect(tg.sent.some((m) => m.target.chatId === "6" && /tests pass|tell them|which branch/.test(m.text))).toBe(false);
  // send_file: into the owner's inbox on the main daemon.
  writeFileSync(join(p.nodeDir, "log.txt"), "the log");
  const f = await nm.sendFile("worker:ow", { path: join(p.nodeDir, "log.txt"), target: "owner" });
  expect(f.path!.startsWith(join(stateDirOf(p.mainDir), "attachments", "agent", "tg_5") + "/")).toBe(true);
  expect(readFileSync(f.path!, "utf8")).toBe("the log");
  // A worker the computer's own chat started: notify to its owner is a message in that chat (a console chat, which
  // no platform parses: it was "cannot resolve target").
  await p.main.manager.computerChat(p.computer, "hello", "me");
  const chatKey = `computer:${p.computer}`;
  const inChat = () => (p.main.manager.transcript?.list(chatKey, 50, 0) ?? []).filter((e) => e.kind === "assistant").map((e) => e.text);
  await waitFor(() => inChat().includes("echo: hello"), 5000, "the computer's chat is up");
  await p.main.manager.startWorker(chatKey, { name: "cw", profile: "main", computer: p.computer });
  expect(await nm.notify("worker:cw", "owner", "build ok")).toMatchObject({ target: "owner" });
  await waitFor(() => inChat().includes("build ok"), 5000, "notify in the computer's chat");
  expect(pendingNotes(p.main, chatKey).some((n) => n.text === "build ok" && n.label.includes(`worker:cw@${p.computer}`))).toBe(true);
  // A worker started before the main daemon kept this: the first session that gives it a task is its owner.
  await p.main.manager.startWorker("api", { name: "old", profile: "main", computer: p.computer });
  (p.main.manager as unknown as { deps: { store: StateStore } }).deps.store.del(`computer-worker-owner:${p.computer}:old`);
  expect((await nm.ask("worker:old", "owner", "anyone", true)).result).toMatchObject({ ok: false, text: expect.stringContaining("nobody on record") });
  await p.main.manager.ask("tg:6", `worker:old@${p.computer}`, "a task", true);
  expect((await nm.ask("worker:old", "owner", "now", true)).result).toEqual({ ok: true, text: "echo: now" });
  expect(seen.at(-1)).toBe(`ask worker:old@${p.computer} -> tg:6`);
  // A worker that a worker here started: its owner is that worker, on this computer.
  await nm.startWorker("worker:ow", { name: "sub", profile: "main" });
  expect(nm.agentsFor("worker:sub")[0]).toMatchObject({ name: "owner", is: "worker:ow" });
  expect((await nm.ask("worker:sub", "owner", "local", true)).result).toEqual({ ok: true, text: "echo: local" });
}, 40_000);

test("model proxy: a computer's worker uses the main daemon's API key without ever holding it (API keys only)", async () => {
  // A stand-in for the provider's API.
  const seen: { path: string; search: string; headers: Record<string, string>; body: string }[] = [];
  const upstream = Bun.serve({ port: 0, fetch: async (req) => {
    const u = new URL(req.url);
    seen.push({ path: u.pathname, search: u.search, headers: Object.fromEntries(req.headers), body: await req.text() });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ async start(c) {
      c.enqueue(enc.encode("event: message_start\ndata: {}\n\n")); await Bun.sleep(20);
      c.enqueue(enc.encode("event: message_stop\ndata: {}\n\n")); c.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => upstream.stop(true));
  process.env.UQ_TEST_ANTHROPIC_KEY = "sk-ant-real-secret";
  process.env.UQ_TEST_OPENAI_KEY = "sk-openai-real-secret";
  cleanups.push(() => { delete process.env.UQ_TEST_ANTHROPIC_KEY; delete process.env.UQ_TEST_OPENAI_KEY; });
  const up = `http://127.0.0.1:${upstream.port}`;
  const p = await pair({
    mainExtra: { credentials: { ak: { kind: "anthropic-api-key", key: { env: "UQ_TEST_ANTHROPIC_KEY" }, baseUrl: up },
      ok: { kind: "openai-api-key", key: { env: "UQ_TEST_OPENAI_KEY" }, baseUrl: `${up}/v1` } }, computers: { modelProxy: { anthropic: "ak", openai: "ok" } } },
    nodeExtra: { profiles: { main: { provider: "node-fake" }, claude: { provider: "node-fake", credential: "main:anthropic" }, codex: { provider: "node-fake", credential: "main:openai" } } },
  });
  const profiles = (p.node.manager as unknown as { deps: { profiles: Map<string, { credentialResolved?: { kind: string; baseUrl?: string; key?: { file: string } } }> } }).deps.profiles;
  const ac = profiles.get("claude")!.credentialResolved!;
  expect(ac.kind).toBe("anthropic-api-key");
  expect(ac.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/model\/anthropic$/);
  const local = (await Bun.file(ac.key!.file).text()).trim();
  expect(local).not.toContain("real-secret");
  // Anthropic: the worker's request reaches the provider with the main daemon's key; the stream comes back whole.
  const r = await fetch(`${ac.baseUrl}/v1/messages?beta=true`, { method: "POST", headers: { "x-api-key": local, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [] }) });
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
  expect(seen[0]).toMatchObject({ path: "/v1/messages", search: "?beta=true", body: JSON.stringify({ model: "m", messages: [] }) });
  expect(seen[0]!.headers["x-api-key"]).toBe("sk-ant-real-secret");
  expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
  expect(seen[0]!.headers.authorization).toBeUndefined(); // the node token stops at the main daemon
  // OpenAI (codex): bearer key added there.
  const oc = profiles.get("codex")!.credentialResolved!;
  expect(oc.kind).toBe("openai-compatible");
  const o = await fetch(`${oc.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${local}`, "content-type": "application/json" }, body: "{}" });
  expect(o.status).toBe(200);
  await o.text();
  expect(seen[1]).toMatchObject({ path: "/v1/responses" });
  expect(seen[1]!.headers.authorization).toBe("Bearer sk-openai-real-secret");
  // A wrong local token, and paths outside what an agent needs, are refused.
  expect((await fetch(`${ac.baseUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": "nope" }, body: "{}" })).status).toBe(401);
  expect((await fetch(`${ac.baseUrl}/v1/files`, { headers: { "x-api-key": local } })).status).toBe(404);
  expect(seen.length).toBe(2);
}, 40_000);

test("model proxy: a login is never shared, and main:<api> needs a paired computer", async () => {
  const p = await pair({ mainExtra: { credentials: { login: { kind: "provider-login", provider: "claude" } }, computers: { modelProxy: { anthropic: "login" } } },
    nodeExtra: { profiles: { main: { provider: "node-fake" }, claude: { provider: "node-fake", credential: "main:anthropic" } } } });
  const profiles = (p.node.manager as unknown as { deps: { profiles: Map<string, { credentialResolved?: { baseUrl?: string; key?: { file: string } } }> } }).deps.profiles;
  const c = profiles.get("claude")!.credentialResolved!;
  const local = (await Bun.file(c.key!.file).text()).trim();
  const r = await fetch(`${c.baseUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": local }, body: "{}" });
  expect(r.status).toBe(403);
  expect(((await r.json()) as { error: { message: string } }).error.message).toContain("logins are never shared");
  // Not a computer: the profile is refused at start.
  await expect(startDaemon(project({ profiles: { main: { provider: "node-fake" }, x: { provider: "node-fake", credential: "main:anthropic" } } }, false))).rejects.toThrow(/only on a paired computer/);
}, 40_000);

test("first run: a computer pairs through its own API (the desktop app) and links up without a restart", async () => {
  const port = freePort();
  const main = await startDaemon(project({ web: { port } }, true));
  cleanups.push(() => main.stop());
  const nodePort = freePort();
  const node = await startDaemon(project({ web: { port: nodePort } }, false), { node: { pairPollMs: 100 } });
  cleanups.push(() => node.stop());
  const api = (body?: unknown) => fetch(`http://127.0.0.1:${nodePort}/api/node`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then((r) => r.json() as Promise<{ ok: boolean; paired?: boolean; linked?: boolean; computer?: string; pairing?: { state: string; code?: string; error?: string } }>);
  expect(await api()).toMatchObject({ ok: true, paired: false, pairing: { state: "idle" } });
  // A bad address fails visibly.
  expect((await api({ action: "pair", main: `http://127.0.0.1:${freePort()}`, name: "Desk" })).pairing).toMatchObject({ state: "failed" });
  const w = await api({ action: "pair", main: `http://127.0.0.1:${port}`, name: "Desk" });
  expect(w.pairing).toMatchObject({ state: "waiting" });
  const code = w.pairing!.code!;
  expect(code).toMatch(/^\w{4}-\w{4}$/);
  main.manager.nodeDevices.approve(code, "test");
  await waitFor(async () => (await api()).paired === true, 10_000, "paired");
  await waitFor(async () => (await api()).linked === true, 10_000, "linked without a restart");
  expect((await api()).computer).toBe("desk");
  expect(main.manager.computerNames()).toContain("desk");
  expect(node.uplink).toBeDefined();
}, 40_000);

// ── through `uniqlaw hub` (docs §21): a computer pairs with and links to one instance at <hub>/i/<instance> ──

async function hubFor(list: () => import("../src/instance.ts").RuntimeInfo[]) {
  const { startHubServer } = await import("../src/hub-server.ts");
  const { silentLogger } = await import("@uniqlaw/core");
  const hubDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
  const hub = await startHubServer({ port: 0, version: "test", log: silentLogger, stateDir: hubDir, list });
  cleanups.push(() => { hub.stop(); rmSync(hubDir, { recursive: true, force: true }); });
  hubDirs.set(hub, hubDir);
  return hub;
}
const hubDirs = new Map<object, string>();
const hubDirOf = (hub: object) => hubDirs.get(hub)!;

test("a computer pairs, links and works through the hub with its own credentials; a revoke still stops it", async () => {
  const { requestPairing, awaitPairing } = await import("../src/node-pair.ts");
  const port = freePort();
  const mainDir = project({ web: { port } }, true);
  const main = await startDaemon(mainDir);
  cleanups.push(() => main.stop());
  const id = ((await (await fetch(`http://127.0.0.1:${port}/api/console/me`)).json()) as { instanceId: string }).instanceId;
  const hub = await hubFor(() => [{ pid: process.pid, instanceId: id, projectDir: mainDir, startedAt: Date.now(), webPort: port, version: "test" }]);
  const via = `${hub.url}/i/${id}`;
  // Only the computer's routes are open; the rest of the instance still needs the hub's sign-in.
  expect((await fetch(`${via}/api/agents`)).status).toBe(401);
  // The hub's own address is no instance: pairing with it says where to find one (and lists none).
  const atHub = await requestPairing(hub.url, { name: "Hub laptop" }).then(() => "", (e: Error) => e.message);
  expect(atHub).toContain("is a UniQlaw hub, not an instance");
  expect(atHub).not.toContain(id);
  const req = await requestPairing(via, { name: "Hub laptop" });
  // The console's Computers page, through the hub with its sign-in (here the CLI's token): the request, then approve.
  const hubAuth = { authorization: `Bearer ${(JSON.parse(require("node:fs").readFileSync(join(hubDirOf(hub), "runtime.json"), "utf8")) as { token: string }).token}` };
  const listed = await (await fetch(`${via}/api/nodes`, { headers: hubAuth })).json() as { pending: { code: string; name: string }[] };
  expect(listed.pending.map((r) => [r.code, r.name])).toEqual([[req.code, "Hub laptop"]]);
  const ok = await (await fetch(`${via}/api/nodes`, { method: "POST", headers: { ...hubAuth, "content-type": "application/json" }, body: JSON.stringify({ action: "approve", code: req.code }) })).json() as { ok: boolean };
  expect(ok.ok).toBe(true);
  const nodeDir = project({ web: { enabled: false }, workers: { roots: [] } }, false);
  const cfg = await awaitPairing(join(nodeDir, ".uniqlaw"), req, { pollMs: 50 });
  expect(cfg.main).toBe(via);
  let node = await startDaemon(nodeDir);
  cleanups.push(() => node.stop());
  await waitFor(() => nodeOnline(main, cfg.computer), 10_000, "online through the hub");
  await main.manager.startWorker("global", { name: "hw", profile: "main", computer: cfg.computer });
  expect((await main.manager.ask("global", `worker:hw@${cfg.computer}`, "via hub", true)).result).toEqual({ ok: true, text: "echo: via hub" });
  // A restarted computer links again through the hub.
  await node.stop();
  await waitFor(async () => !(await nodeOnline(main, cfg.computer)), 5000, "offline");
  node = await startDaemon(nodeDir);
  await waitFor(() => nodeOnline(main, cfg.computer), 10_000, "back through the hub");
  // A bad token gets no link through the hub either.
  const u = new URL(linkUrl(via));
  const bad = new WebSocket(u.toString(), { headers: { authorization: "Bearer uqn_0000000000000000_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } } as unknown as string[]);
  const badOpened = await new Promise<boolean>((r) => { bad.onopen = () => r(true); bad.onclose = () => r(false); });
  expect(badOpened).toBe(false);
  // Revoked on the instance: the close (4003) reaches the computer through the hub, and it stops dialing.
  const dev = main.manager.nodeDevices.list().find((d) => d.name === "Hub laptop")!;
  expect((await (await fetch(`http://127.0.0.1:${port}/api/nodes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "revoke", id: dev.id }) })).json() as { ok: boolean }).ok).toBe(true);
  const log = join(nodeDir, ".uniqlaw", "logs", "daemon.log");
  await waitFor(() => { try { return require("node:fs").readFileSync(log, "utf8").includes("refused this computer"); } catch { return false; } }, 10_000, "told it was refused");
}, 40_000);

test("the hub passes a computer's requests on as they came: no hub secret or cookie, its address, the model call's path, headers, body and stream", async () => {
  const { nodeModelRoute } = await import("../src/model-proxy.ts");
  const { silentLogger } = await import("@uniqlaw/core");
  const seen: { path: string; headers: Record<string, string>; body: string }[] = [];
  const fake = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url);
    seen.push({ path: u.pathname + u.search, headers: Object.fromEntries(req.headers), body: await req.text() });
    if (u.pathname.endsWith("/denied")) return Response.json({ type: "error" }, { status: 401 });
    if (u.pathname.startsWith("/api/nodes/model/")) {
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("event: a\ndata: 1\n\n")); c.enqueue(new TextEncoder().encode("event: b\ndata: 2\n\n")); c.close(); } }),
        { headers: { "content-type": "text/event-stream", "request-id": "r1" } });
    }
    return Response.json({ ok: true, requestId: "q", code: "ABCD1234", pollToken: "p" });
  } });
  cleanups.push(() => fake.stop(true));
  const hub = await hubFor(() => [{ pid: process.pid, instanceId: "fake", projectDir: "/x", startedAt: 0, webPort: fake.port!, version: "t" }]);
  const r = await fetch(`${hub.url}/i/fake/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json", cookie: "uq_hub=secret",
    "x-uniqlaw-hub": "forged" }, body: JSON.stringify({ name: "n" }) });
  expect(((await r.json()) as { code: string }).code).toBe("ABCD1234");
  const h = seen.at(-1)!.headers;
  expect(h.cookie).toBeUndefined();
  expect(h["x-uniqlaw-hub"]).toBeUndefined();
  expect(h["x-forwarded-for"]).toBe("127.0.0.1"); // the computer's address as the hub sees it (--trusted-proxies)
  expect(seen.at(-1)!.body).toBe(JSON.stringify({ name: "n" }));
  // A model call: everything the provider API needs, streamed back.
  const m = await fetch(`${hub.url}/i/fake/api/nodes/model/anthropic/v1/messages?beta=true`, { method: "POST",
    headers: { authorization: "Bearer uqn_tok", "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: '{"model":"m"}' });
  expect(m.status).toBe(200);
  expect(m.headers.get("content-type")).toBe("text/event-stream");
  expect(m.headers.get("request-id")).toBe("r1");
  expect(await m.text()).toBe("event: a\ndata: 1\n\nevent: b\ndata: 2\n\n");
  expect(seen.at(-1)).toMatchObject({ path: "/api/nodes/model/anthropic/v1/messages?beta=true", body: '{"model":"m"}',
    headers: { authorization: "Bearer uqn_tok", "anthropic-version": "2023-06-01" } });
  // The instance's own refusal reaches the computer as it is.
  expect((await fetch(`${hub.url}/i/fake/api/nodes/model/anthropic/denied`, { method: "POST", body: "{}" })).status).toBe(401);
  // Unknown instance.
  expect((await fetch(`${hub.url}/i/nope/api/nodes/pair`, { method: "POST", body: "{}" })).status).toBe(404);
  // The computer's own model route keeps the hub's path prefix.
  const route = nodeModelRoute({ link: (id) => (id === "" ? { main: `${hub.url}/i/fake`, token: "uqn_x" } : undefined), localToken: "local", log: silentLogger });
  const viaRoute = await route(new Request("http://127.0.0.1/model/anthropic/v1/messages", { method: "POST", headers: { "x-api-key": "local" }, body: "{}" }), "anthropic/v1/messages");
  expect(viaRoute.status).toBe(200);
  expect(seen.at(-1)).toMatchObject({ path: "/api/nodes/model/anthropic/v1/messages", headers: { authorization: "Bearer uqn_x" } });
  // A link other than "" (a computer paired with several): /model/@<link>/… goes to its main daemon with its token.
  const route2 = nodeModelRoute({ link: (id) => (id === "k2" ? { main: `${hub.url}/i/fake`, token: "uqn_k2" } : undefined), localToken: "local", log: silentLogger });
  const viaK2 = await route2(new Request("http://127.0.0.1/model/@k2/anthropic/v1/messages", { method: "POST", headers: { "x-api-key": "local" }, body: "{}" }), "@k2/anthropic/v1/messages");
  expect(viaK2.status).toBe(200);
  expect(seen.at(-1)).toMatchObject({ path: "/api/nodes/model/anthropic/v1/messages", headers: { authorization: "Bearer uqn_k2" } });
  const gone = await route2(new Request("http://127.0.0.1/model/@zz/anthropic/v1/messages", { method: "POST", headers: { "x-api-key": "local" }, body: "{}" }), "@zz/anthropic/v1/messages");
  expect(gone.status).toBe(502);
});

test("the computer's app learns who the main agent is: name, emoji and avatar (also while disconnected)", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const p = await pair({ nodeWeb: true, mainExtra: { identity: { name: "Jev", emoji: "🦊", avatar: `data:image/png;base64,${png}` } } });
  type S = { identity?: { name: string; emoji?: string; avatar?: string } };
  const status = async () => (await (await fetch(`${p.nodeBase}/api/node`)).json()) as S;
  await waitFor(async () => !!(await status()).identity, 5000, "identity");
  const id = (await status()).identity!;
  expect(id).toMatchObject({ name: "Jev", emoji: "🦊" });
  expect(id.avatar).toMatch(/^\w+$/);
  const img = await fetch(`${p.nodeBase}/api/node/identity/avatar`);
  expect(img.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await img.arrayBuffer()).toString("base64")).toBe(png);
  // Asked again while disconnected (it is no control request).
  p.node.uplink!.disconnect();
  expect((await p.node.uplink!.request<{ name: string }>("identity", {})).name).toBe("Jev");
  await expect(p.node.uplink!.request("agents.list", {})).rejects.toThrow(/disconnected/);
});

// ── one computer, several main daemons (docs §18.8) ──

/** A main daemon (with a fake chat platform) and an approved pairing request for a computer named `name`. */
async function mainWithPairing(name: string) {
  const port = freePort();
  const dir = project({ web: { port } }, true);
  const main = await startDaemon(dir);
  cleanups.push(() => main.stop());
  const tg = instances.at(-1)!;
  const base = `http://127.0.0.1:${port}`;
  const req = await (await fetch(`${base}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) })).json() as { requestId: string; code: string; pollToken: string };
  main.manager.nodeDevices.approve(req.code, "test");
  const polled = await (await fetch(`${base}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) })).json() as { token: string; computer: string };
  return { main, tg, base, token: polled.token, computer: polled.computer };
}

test("one computer, two main daemons: each sees and drives only its own workers, approvals and model proxy go to the owner, unpairing one leaves the other", async () => {
  const { addNodeLink, readNodeLinks } = await import("../src/node-uplink.ts");
  const a = await mainWithPairing("Laptop");
  const b = await mainWithPairing("Desk");
  const nodePort = freePort();
  const nodeDir = project({ web: { port: nodePort }, workers: { roots: [] },
    profiles: { main: { provider: "node-fake" }, mp: { provider: "node-fake", credential: "main:anthropic" } } }, false);
  const state = join(nodeDir, ".uniqlaw");
  // The single-main node.json of before stays the first link (id ""); the second is added next to it.
  writeNodeConfig(state, { main: a.base, token: a.token, computer: a.computer });
  const lb = addNodeLink(state, { main: b.base, token: b.token, computer: b.computer });
  expect(lb.id).not.toBe("");
  expect(() => addNodeLink(state, { main: `${b.base}/`, token: b.token })).toThrow(/already paired/);
  expect(readNodeLinks(state).links.map((l) => l.id)).toEqual(["", lb.id]);
  const node = await startDaemon(nodeDir);
  cleanups.push(() => node.stop());
  await waitFor(async () => (await nodeOnline(a.main, a.computer)) && (await nodeOnline(b.main, b.computer)), 10_000, "online at both");

  // Each main daemon starts a worker; the other one never sees it.
  expect((await a.main.manager.startWorker("global", { name: "wa", profile: "main", computer: a.computer, task: "from a", wait: true })).result).toEqual({ ok: true, text: "echo: from a" });
  expect((await b.main.manager.startWorker("global", { name: "wb", profile: "mp", computer: b.computer, task: "from b", wait: true })).result).toEqual({ ok: true, text: "echo: from b" });
  await waitFor(async () => (await fetchComputers(a.base))[0]!.workers.length === 1 && (await fetchComputers(b.base))[0]!.workers.length === 1, 5000, "worker lists");
  expect((await fetchComputers(a.base))[0]!.workers.map((w) => w.name)).toEqual(["wa"]);
  expect((await fetchComputers(b.base))[0]!.workers.map((w) => w.name)).toEqual(["wb"]);
  // A name another main daemon's worker has is not B's; nor is the worker.
  await expect(b.main.manager.startWorker("global", { name: "wa", profile: "main", computer: b.computer })).rejects.toThrow(/taken on this computer by another main daemon/);
  await expect(b.main.manager.ask("global", `worker:wa@${b.computer}`, "steal", true)).rejects.toThrow(/unknown worker "wa"/);
  expect(node.manager.listWorkers().map((w) => [w.key, w.owner]).sort()).toEqual([["worker:wa", "uplink"], ["worker:wb", `uplink:${lb.id}`]]);

  // A worker's model proxy is its own main daemon's: B's worker goes through /model/@<b>/.
  const cred = node.manager.profileFor("worker:wb").credentialResolved as { baseUrl?: string };
  expect(cred.baseUrl).toMatch(new RegExp(`/model/@${lb.id}/anthropic$`));
  expect(node.links!.linkFor("worker:wa").main).toBe(a.base);
  expect(node.links!.linkFor("worker:wb").main).toBe(b.base);

  // What a worker says in a turn of its own goes to its own main daemon only (there to the operators: "global",
  // which started it, is no session).
  await node.manager.fireScheduled({ channelKey: "worker:wb", job: "agenda", text: "slow 0 own-turn", raw: true, sourceLine: "[agenda]" });
  await waitFor(() => b.tg.sent.some((m) => m.text.includes("done own-turn")), 10_000, "B's worker output at B");
  expect(b.tg.sent.find((m) => m.text.includes("done own-turn"))!.text).toContain(`worker:wb@${b.computer}`);
  expect(a.tg.sent.some((m) => m.text.includes("own-turn"))).toBe(false);

  // Disconnect is per main daemon: B can't act here any more, A carries on; Connect gives B back.
  const nodeAct = (body: unknown) => fetch(`http://127.0.0.1:${nodePort}/api/node`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then((r) => r.json() as Promise<{ ok: boolean; access: string; links: { id: string; access: string }[] }>);
  const accessAt = async (base: string) => ((await (await fetch(`${base}/api/nodes`)).json()) as { computers: { access: string }[] }).computers[0]!.access;
  const off = await nodeAct({ action: "disconnect", link: lb.id });
  expect(off.links.map((l) => [l.id, l.access])).toEqual([["", "connected"], [lb.id, "disconnected"]]);
  expect(off.access).toBe("connected");
  await waitFor(async () => (await accessAt(b.base)) === "disconnected", 5000, "B told");
  expect(await accessAt(a.base)).toBe("connected");
  await expect(b.main.manager.startWorker("global", { name: "wb2", profile: "main", computer: b.computer })).rejects.toThrow(/disconnected/);
  expect((await a.main.manager.ask("global", `worker:wa@${a.computer}`, "while B is off", true)).result).toEqual({ ok: true, text: "echo: while B is off" });
  expect((await nodeAct({ action: "connect", link: lb.id })).links.every((l) => l.access === "connected")).toBe(true);
  await waitFor(async () => (await accessAt(b.base)) === "connected", 5000, "B back");

  // A worker's approval goes to the main daemon that handed it the task.
  const askedA: string[] = [], askedB: string[] = [];
  for (const [m, list] of [[a, askedA], [b, askedB]] as const) {
    const orig = m.tg.askChoice.bind(m.tg);
    m.tg.askChoice = async (t, req) => { list.push(req.title); return orig(t, req); };
    m.tg.holdChoices = true;
  }
  const tb = await b.main.manager.startWorker("global", { name: "wb", profile: "mp", computer: b.computer, task: "perm deploy", wait: false });
  await waitFor(() => askedB.length === 1, 10_000, "approval at B");
  expect(askedA).toEqual([]);
  // The computer's own view: both links, their workers and the open approval, each tagged with its link.
  const st = await (await fetch(`http://127.0.0.1:${nodePort}/api/node`)).json() as { links: { id: string; main: string; linked: boolean }[]; workers: { name: string; link: string }[]; approvals: { link: string }[] };
  expect(st.links.map((l) => [l.id, l.main, l.linked])).toEqual([["", a.base, true], [lb.id, b.base, true]]);
  expect(st.workers.map((w) => [w.name, w.link]).sort()).toEqual([["wa", ""], ["wb", lb.id]]);
  expect(st.approvals.map((x) => x.link)).toEqual([lb.id]);
  b.tg.held.shift()!(0);
  await waitFor(() => b.main.manager.taskStatus(tb.taskId!)?.state === "completed", 10_000, "B's task done");

  // A chat of B attached to its worker: replies and the worker's approvals come back to that chat of B.
  b.tg.holdChoices = false; b.tg.choiceAnswer = 0;
  const saidB = (re: RegExp) => b.tg.sent.some((m) => m.target.chatId === "8" && re.test(m.text));
  await dm(b.tg, "8", `/attach wb@${b.computer}`);
  await waitFor(() => saidB(/Attached to worker:wb@/), 5000, "attached at B");
  expect(node.manager.heldBy("worker:wb")).toBe(`uplink:attach:@${lb.id}:tg:8`);
  await dm(b.tg, "8", "perm ship");
  await waitFor(() => saidB(/allowed ship/), 10_000, "approval asked in B's chat and allowed");
  expect(b.tg.choiceTargets.at(-1)).toMatchObject({ platform: "tg", chatId: "8" });
  expect(askedA).toEqual([]);
  await dm(b.tg, "8", "/detach");
  await waitFor(() => !node.manager.heldBy("worker:wb"), 5000, "detached");

  // A worker that B's worker starts is B's too (its tools and its listing); notify from it posts in B's chats.
  await node.manager.startWorker("worker:wb", { name: "wsub", profile: "main" });
  expect(node.links!.linkFor("worker:wsub").main).toBe(b.base);
  await waitFor(async () => (await fetchComputers(b.base))[0]!.workers.some((w) => w.name === "wsub"), 5000, "sub-worker listed at B");
  expect((await fetchComputers(a.base))[0]!.workers.map((w) => w.name)).toEqual(["wa"]);
  await node.links!.relay.notify("worker:wsub", "tg:77", "hello from wsub");
  await waitFor(() => b.tg.sent.some((m) => m.target.chatId === "77" && m.text.includes("hello from wsub")), 5000, "notify at B");
  expect(a.tg.sent.some((m) => m.text.includes("hello from wsub"))).toBe(false);
  // Its parent forgotten, and the name then taken by A's worker: wsub is still B's (its root was recorded).
  await node.manager.stopWorker("worker:wb", true, { force: true });
  expect((await a.main.manager.startWorker("global", { name: "wb", profile: "main", computer: a.computer, task: "a's wb", wait: true })).result).toEqual({ ok: true, text: "echo: a's wb" });
  expect(node.links!.linkFor("worker:wsub").main).toBe(b.base);
  expect(node.links!.linkFor("worker:wb").main).toBe(a.base);
  expect(node.links!.get(lb.id)!.workers().map((w) => w.name)).toEqual(["wsub"]);
  expect(node.links!.get("")!.workers().map((w) => w.name).sort()).toEqual(["wa", "wb"]);
  await node.manager.stopWorker("worker:wb", true, { force: true });

  // The chat with each main agent: `link` picks which.
  const chatKey = async (q: string) => ((await (await fetch(`http://127.0.0.1:${nodePort}/api/node/chat${q}`)).json()) as { key: string }).key;
  expect(await chatKey("")).toBe(`computer:${a.computer}`);
  expect(await chatKey(`?link=${lb.id}`)).toBe(`computer:${b.computer}`);

  // Both main daemons have a chat "tg:9" attached to their worker here; A's resync (after a reconnect) keeps B's.
  const { splitRef } = await import("../src/node-uplink.ts");
  node.manager.attachFromMain("tg:9", "wa");
  node.manager.attachFromMain(`@${lb.id}:tg:9`, "wsub");
  node.manager.syncMainAttaches([], (c) => splitRef(c).id === "");
  const holds = (node.manager as unknown as { deps: { store: StateStore } }).deps.store.entries("chat-attach:uplink:attach:").map(([k, v]) => [k, v]);
  expect(holds).toEqual([[`chat-attach:uplink:attach:@${lb.id}:tg:9`, "worker:wsub"]]);
  node.manager.detachFromMain(`@${lb.id}:tg:9`);

  // Unpair B from the computer: its link closes, its worker goes, A's stays and still works.
  const un = await (await fetch(`http://127.0.0.1:${nodePort}/api/node`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unpair", link: b.base }) })).json() as { ok: boolean; links: { id: string }[] };
  expect(un.ok).toBe(true);
  expect(un.links.map((l) => l.id)).toEqual([""]);
  expect(readNodeLinks(state).links.map((l) => l.main)).toEqual([a.base]);
  await waitFor(async () => !(await nodeOnline(b.main, b.computer)), 5000, "B offline");
  expect(node.manager.listWorkers().map((w) => w.key)).toEqual(["worker:wa"]);
  expect((await a.main.manager.ask("global", `worker:wa@${a.computer}`, "still here", true)).result).toEqual({ ok: true, text: "echo: still here" });

  // Unpaired from A while the daemon is down (`uniqlaw node unpair` edits node.json only): at the next start its
  // worker and state are gone, so a main daemon paired later under the same id inherits nothing.
  const { removeNodeLink } = await import("../src/node-uplink.ts");
  await node.stop();
  expect(removeNodeLink(state, a.base)?.id).toBe("");
  // (A `main:<api>` profile needs a paired main daemon; none is left.)
  const sf = join(state, "settings.json");
  const settings = JSON.parse(require("node:fs").readFileSync(sf, "utf8")) as { profiles: Record<string, unknown> };
  delete settings.profiles.mp;
  writeFileSync(sf, JSON.stringify(settings));
  const again = await startDaemon(nodeDir);
  cleanups.push(() => again.stop());
  expect(again.manager.listWorkers()).toEqual([]);
  const store = (again.manager as unknown as { deps: { store: StateStore } }).deps.store;
  expect([...store.entries("node-link:"), ...store.entries("uplink-task:"), ...store.entries("uplink-ntask:")]).toEqual([]);
}, 90_000);

test("apps over the link: the person at a computer lists, opens and presses the main agent's apps; what they do runs as the computer", async () => {
  const p = await pair({ nodeWeb: true, nodeName: "Desk" });
  // A picture the app shows, served on loopback (the main daemon fetches it, never the computer).
  const pics = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } }) });
  cleanups.push(() => pics.stop(true));
  const { AppStore } = await import("../../apps/src/store.ts");
  // The agent's app, as its tools would have saved it.
  new AppStore({ projectDir: p.mainDir }).save("desk", {
    manifest: { name: "Desk", description: "The desk", actions: { note: { type: "state", patch: [{ op: "add", path: "/notes/-", value: "{{params.text}}" }], toast: "Noted" } } },
    ui: [{ id: "root", component: "Column", children: ["pic", "add"] }, { id: "pic", component: "Image", url: `http://127.0.0.1:${pics.port}/snap.jpg` },
      { id: "add", component: "Button", child: "add_t", action: { event: { name: "note", context: { text: "hi" } } } }, { id: "add_t", component: "Text", text: "Add" }],
    data: { notes: [] },
  });
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${p.nodeBase}${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const seen: Record<string, any>[] = [];
  p.node.manager.events.on("event", (e: { type: string }) => { if (e.type === "app") seen.push(e); });
  const mainSeen: Record<string, any>[] = [];
  p.main.manager.events.on("event", (e: { type: string }) => { if (e.type === "app") mainSeen.push(e); });

  const list = await api("GET", "/api/node/apps");
  expect(list.body).toMatchObject({ ok: true, link: expect.any(String), apps: [{ id: "desk", name: "Desk", tier: "ui", pinned: false }] });
  expect((await api("POST", "/api/node/apps", { do: "get", id: "desk" })).body.app).toMatchObject({ id: "desk", seq: 1, data: { notes: [] }, actions: { note: { type: "state" } } });
  expect((await api("POST", "/api/node/apps", { do: "get", id: "nope" })).body).toMatchObject({ ok: false, error: expect.stringContaining("no app") });
  expect((await api("POST", "/api/node/apps", { do: "save", id: "desk" })).status).toBe(400);

  // Not open here yet: what happens to the app's data is not this computer's business.
  await fetch(`${p.base}/api/apps/desk/actions/note`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params: { text: "from the console" } }) });
  await waitFor(() => mainSeen.some((e) => e.op === "data"), 5000, "the change at the main daemon");
  await Bun.sleep(100);
  expect(seen).toEqual([]);

  const open = await api("POST", "/api/node/apps", { do: "open", id: "desk" });
  expect(open.body).toMatchObject({ ok: true, sub: expect.any(String), ttlMs: expect.any(Number), app: { id: "desk", data: { notes: ["from the console"] } } });
  const run = await api("POST", "/api/node/apps", { do: "action", id: "desk", name: "note", params: { text: "hi" } });
  expect(run.body).toMatchObject({ ok: true, run: expect.any(String), toast: "Noted" });
  await waitFor(() => seen.some((e) => e.op === "data"), 5000, "the change here");
  expect(seen.find((e) => e.op === "data")).toMatchObject({ type: "app", app: "desk", link: list.body.link, patch: expect.any(Array) });
  // The run is the computer's: its device, as paired.
  const ran = mainSeen.filter((e) => e.op === "action" && e.state === "start").at(-1)!;
  expect(ran.device).toBe(p.main.nodes.linkOf(p.computer)!.deviceId);
  expect((await api("POST", "/api/node/apps", { do: "get", id: "desk" })).body.app.data).toEqual({ notes: ["from the console", "hi"] });
  // An action that fails says why (the app's screen takes the value back).
  expect((await api("POST", "/api/node/apps", { do: "action", id: "desk", name: "nope", params: {} })).body).toMatchObject({ ok: false, error: expect.any(String) });

  // Disconnect stops the main agent acting on this computer, not the person here using the agent's apps (as the chat).
  expect((await nodeApi(p, { action: "disconnect" })).access).toBe("disconnected");
  expect((await api("GET", "/api/node/apps")).body.apps.length).toBe(1);
  expect((await api("POST", "/api/node/apps", { do: "action", id: "desk", name: "note", params: { text: "while disconnected" } })).body.ok).toBe(true);
  expect((await nodeApi(p, { action: "connect" })).access).toBe("connected");

  // A picture: the main daemon's bytes, only for an address the app holds.
  const pic = await fetch(`${p.nodeBase}/api/node/apps/image?id=desk&url=${encodeURIComponent(`http://127.0.0.1:${pics.port}/snap.jpg`)}`);
  expect([pic.status, pic.headers.get("content-type"), [...new Uint8Array(await pic.arrayBuffer())]]).toEqual([200, "image/jpeg", [0xff, 0xd8, 0xff, 0xd9]]);
  expect((await fetch(`${p.nodeBase}/api/node/apps/image?id=desk&url=${encodeURIComponent(`http://127.0.0.1:${pics.port}/other.jpg`)}`)).status).toBe(503);

  // A file picked here goes up in pieces and is kept for the app.
  const file = join(p.nodeDir, "bill.txt");
  writeFileSync(file, "x".repeat(200_000));
  const kept = await api("POST", "/api/node/apps/file", { id: "desk", path: file });
  expect(kept.body).toMatchObject({ ok: true, file: { file: expect.any(String), name: "bill.txt", size: 200_000 } });
  expect((await api("POST", "/api/node/apps/file", { id: "desk", path: join(p.nodeDir, "missing.txt") })).status).toBe(400);

  // Pinned from here: the list says so, and the screen learns that the definition changed.
  expect((await api("POST", "/api/node/apps", { do: "pin", id: "desk", pinned: true })).body).toMatchObject({ ok: true, pinned: true });
  expect((await api("GET", "/api/node/apps")).body.apps[0].pinned).toBe(true);

  // Closed: its data no longer comes; a deleted app is still told (the list changes).
  expect((await api("POST", "/api/node/apps", { do: "close", id: "desk", sub: open.body.sub })).body.ok).toBe(true);
  seen.length = 0;
  await fetch(`${p.base}/api/apps/desk/actions/note`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params: { text: "later" } }) });
  await Bun.sleep(200);
  expect(seen.filter((e) => e.op === "data")).toEqual([]);
  expect((await api("POST", "/api/node/apps", { do: "delete", id: "desk" })).body.ok).toBe(true);
  await waitFor(() => seen.some((e) => e.op === "removed"), 5000, "removed here");
  expect((await api("GET", "/api/node/apps")).body.apps).toEqual([]);
}, 60_000);

test("an HTML app over the link: the computer serves its files by the ticket alone, in a box that names its own folder; the page's words and state reach the main daemon", async () => {
  const p = await pair({ nodeWeb: true, nodeName: "Desk" });
  const { AppStore } = await import("../../apps/src/store.ts");
  const { viewCsp } = await import("../../apps/src/view.ts");
  const store = new AppStore({ projectDir: p.mainDir });
  const page = `<!doctype html><title>Plants</title><script type="module" src="./app.js"></script>`;
  store.save("plants", { manifest: { name: "Plants", tier: "html", actions: { water: { type: "state", patch: [{ op: "replace", path: "/watered", value: true }] } } }, html: page,
    files: { "app.js": "export {}", "img/leaf.svg": "<svg/>" }, data: { watered: false } });
  // A file of more than one piece of the link (4 MiB each), and one too large to bring here: written by hand, as
  // a build step would.
  const dir = store.dirOf("plants"), big = Buffer.alloc(9 * 1024 * 1024 + 17, 7);
  big[0] = 1; big[big.length - 1] = 2;
  writeFileSync(join(dir, "big.bin"), big);
  const fd = openSync(join(dir, "huge.bin"), "w"); ftruncateSync(fd, 32 * 1024 * 1024 + 1); closeSync(fd);
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${p.nodeBase}${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const open = await api("POST", "/api/node/apps", { do: "open", id: "plants" });
  expect(open.body).toMatchObject({ ok: true, sub: expect.any(String), app: { id: "plants", tier: "html" }, view: { ticket: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/) } });
  const ticket = open.body.view.ticket as string, host = new URL(p.nodeBase).host, folder = `/api/node/apps/view/_/plants/${ticket}/`;

  // The ticket is the whole right: no token, an Origin of the page's own kind ("null"), and still the file.
  const index = await fetch(`${p.nodeBase}${folder}index.html`, { headers: { origin: "null" } });
  expect([index.status, await index.text()]).toEqual([200, page]);
  expect(Object.fromEntries(["content-type", "content-security-policy", "x-content-type-options", "cache-control", "referrer-policy", "access-control-allow-origin"].map((h) => [h, index.headers.get(h)]))).toEqual({
    "content-type": "text/html; charset=utf-8", "content-security-policy": viewCsp([`http://${host}${folder}`, `https://${host}${folder}`]), "x-content-type-options": "nosniff", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "access-control-allow-origin": "*" });
  // The policy lets the page reach its own folder here and nothing else of this computer's API.
  const csp = index.headers.get("content-security-policy")!;
  expect(csp).toContain("sandbox allow-scripts;");
  expect(csp).toContain(`connect-src http://${host}${folder} https://${host}${folder};`);
  expect(csp).not.toContain("'self'");
  expect(await (await fetch(`${p.nodeBase}${folder}`)).text()).toBe(page);
  const js = await fetch(`${p.nodeBase}${folder}app.js`);
  expect([js.status, js.headers.get("content-type"), await js.text()]).toEqual([200, "text/javascript; charset=utf-8", "export {}"]);
  expect([(await fetch(`${p.nodeBase}${folder}img/leaf.svg`)).headers.get("content-type"), (await fetch(`${p.nodeBase}${folder}_uniqlaw/ext-apps.js`)).status]).toEqual(["image/svg+xml", 200]);
  const head = await fetch(`${p.nodeBase}${folder}app.js`, { method: "HEAD" });
  expect([head.status, head.headers.get("content-security-policy") === csp, await head.text()]).toEqual([200, true, ""]);
  // In pieces: every byte, in order.
  const got = Buffer.from(await (await fetch(`${p.nodeBase}${folder}big.bin`)).arrayBuffer());
  expect([got.length, got.equals(big)]).toEqual([big.length, true]);

  // Everything else is "not found", and says no more: another ticket, another app, the manifest, a way up, a file
  // too large, a link this computer doesn't have, another method.
  const other = "A".repeat(32);
  for (const [method, path] of [["GET", `/api/node/apps/view/_/plants/${other}/index.html`], ["GET", `/api/node/apps/view/_/other/${ticket}/index.html`], ["GET", `${folder}app.json`], ["GET", `${folder}missing.js`],
    ["GET", `${folder}%2e%2e/%2e%2e/app.json`], ["GET", `${folder}..%2f..%2fsettings.json`], ["GET", `${folder}huge.bin`], ["GET", `/api/node/apps/view/nope/plants/${ticket}/index.html`], ["GET", `/api/node/apps/view/_/plants/short/index.html`],
    ["GET", "/api/node/apps/view/"], ["POST", `${folder}index.html`], ["DELETE", `${folder}index.html`]] as const) {
    const r = await fetch(`${p.nodeBase}${path}`, { method });
    expect([method, path, r.status, await r.text(), r.headers.get("access-control-allow-origin")]).toEqual([method, path, 404, "not found", null]);
  }
  // A Host that is not one gets nothing (the policy could not name the folder).
  const raw = await new Promise<string>((resolve, reject) => {
    let text = "";
    void Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(p.nodeBase).port), socket: {
      open(s) { s.write(`GET ${folder}index.html HTTP/1.1\r\nHost: a_b\r\nConnection: close\r\n\r\n`); },
      data(_s, d) { text += d.toString(); }, close() { resolve(text); }, error(_s, e) { reject(e); } } }).catch(reject);
  });
  expect([raw.startsWith("HTTP/1.1 404"), raw.includes("content-security-policy"), raw.endsWith("not found")]).toEqual([true, false, true]);
  // The page's own requests to this computer's API are refused as any other site's are (its origin is "null").
  expect((await fetch(`${p.nodeBase}/api/node/apps`, { headers: { origin: "null" } })).status).toBe(403);

  // What the page says to the agent, and the state it keeps: as this computer.
  const sent: Record<string, any>[] = [];
  const manager = p.main.manager as unknown as { appSend(m: Record<string, any>): Promise<unknown> };
  manager.appSend = async (m) => { sent.push(m); return undefined; };
  expect((await api("POST", "/api/node/apps", { do: "state", id: "plants", data: { watered: true, by: "page" } })).body).toMatchObject({ ok: true, seq: expect.any(Number) });
  expect((await api("POST", "/api/node/apps", { do: "get", id: "plants" })).body.app.data).toEqual({ watered: true, by: "page" });
  expect((await api("POST", "/api/node/apps", { do: "state", id: "plants" })).body).toMatchObject({ ok: false, error: "data is required" });
  expect((await api("POST", "/api/node/apps", { do: "message", id: "plants", text: " " })).body).toMatchObject({ ok: false, error: "text is required" });
  expect((await api("POST", "/api/node/apps", { do: "message", id: "plants", text: "water the fern" })).body).toMatchObject({ ok: true, session: expect.any(String) });
  expect(sent).toMatchObject([{ app: "plants", action: "message", deviceName: "desk", carriesData: true, text: expect.stringContaining(JSON.stringify({ message: "water the fern" })) }]);

  // Disconnect stops the main agent acting here, not the person here using its apps: the page still loads.
  await fetch(`${p.nodeBase}/api/node`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "disconnect" }) });
  expect((await fetch(`${p.nodeBase}${folder}app.js`)).status).toBe(200);
  expect((await api("POST", "/api/node/apps", { do: "state", id: "plants", data: { watered: false } })).body.ok).toBe(true);

  // The same screen again keeps its ticket; closed, the ticket opens nothing.
  expect((await api("POST", "/api/node/apps", { do: "open", id: "plants", sub: open.body.sub })).body.view.ticket).toBe(ticket);
  expect((await api("POST", "/api/node/apps", { do: "close", id: "plants", sub: open.body.sub })).body.ok).toBe(true);
  expect((await fetch(`${p.nodeBase}${folder}index.html`)).status).toBe(404);
  // …and a screen that comes back may ask for the ticket it had, to keep the page it shows.
  expect((await api("POST", "/api/node/apps", { do: "open", id: "plants", ticket })).body.view.ticket).toBe(ticket);
  expect((await fetch(`${p.nodeBase}${folder}index.html`)).status).toBe(200);
}, 60_000);

test("a computer's own judge decides its workers' requests; the main daemon's judge is not asked about them", async () => {
  const judged: string[] = [];
  let nodeScore = 0.99;
  JUDGE_PROVIDERS["test-main-judge"] = async () => ({ name: "MainJudge", judge: async () => { judged.push("at-main"); return { pSafe: 0.99 }; } });
  JUDGE_PROVIDERS["test-node-judge"] = async () => ({ name: "NodeJudge", judge: async () => { judged.push("at-computer"); return { pSafe: nodeScore }; } });
  const judge = (provider: string) => ({ level: "moderate", judge: { provider, allowAbove: 0.9, audit: false } });
  const p = await pair({ nodePermissions: judge("test-node-judge") });
  writeFileSync(join(p.mainDir, ".uniqlaw", "permissions.json"), JSON.stringify(judge("test-main-judge")));
  await p.stopMain();
  await p.startMain();
  await waitFor(() => nodeOnline(p.main, p.computer), 15_000, "node reconnected");
  const tg = instances.at(-1)!;
  const asked = tg.choices.length;
  // Safe by the computer's judge: it runs, and nobody at the main daemon is asked.
  const r = await p.main.manager.startWorker("global", { name: "j1", profile: "main", computer: p.computer, task: "perm tidy", wait: true });
  expect(r.result).toEqual({ ok: true, text: "allowed tidy" });
  expect(tg.choices.length).toBe(asked);
  // Not safe enough: the main daemon's person is asked (not its judge), as for any request the computer can't settle.
  nodeScore = 0.2;
  tg.choiceAnswer = 1;
  const d = await p.main.manager.ask("global", `worker:j1@${p.computer}`, "perm wipe", true);
  expect(d.result).toEqual({ ok: true, text: "denied wipe" });
  expect(tg.choices.length).toBe(asked + 1);
  expect(tg.choices.at(-1)!.body).toContain("on computer **laptop**");
  expect(judged).toEqual(["at-computer", "at-computer"]);
}, 60_000);

test("each instance's own level picks its workers' native mode: a computer's permissions.json, not the main daemon's", async () => {
  const modeFake = { module: join(FIX, "mode-provider.ts") };
  const settings = {
    plugins: { "claude-tmux": modeFake, codex: modeFake }, bindings: { default: "claude" },
    profiles: {
      claude: { provider: "claude-tmux" }, codex: { provider: "codex" },
      // A profile that names its provider's mode itself keeps it at any level.
      manual: { provider: "claude-tmux", options: { permissionMode: "default" } }, plan: { provider: "claude-tmux", options: { permissionMode: "plan" } },
      careful: { provider: "codex", options: { approvalPolicy: "untrusted" } },
    },
  };
  // The main daemon is strict and names a mode in a profile; the computer is moderate (what its setup writes).
  const p = await pair({ mainExtra: { ...settings, workers: { roots: [] } }, nodeExtra: settings, nodePermissions: { level: "moderate" } });
  writeFileSync(join(p.mainDir, ".uniqlaw", "permissions.json"), JSON.stringify({ level: "strict" }));
  await p.stopMain();
  await p.startMain();
  await waitFor(() => nodeOnline(p.main, p.computer), 15_000, "node reconnected");
  let n = 0;
  const mode = async (profile: string, computer?: string) =>
    (await p.main.manager.startWorker("global", { name: `m${++n}`, profile, ...(computer ? { computer } : {}), task: "mode?", wait: true })).result?.text;
  // Here (strict): the providers' asking modes. There (moderate): their automatic ones, inside the sandbox for codex.
  expect([await mode("claude"), await mode("codex")]).toEqual(["claude: default", "codex: untrusted in workspace-write"]);
  expect([await mode("claude", p.computer), await mode("codex", p.computer)]).toEqual(["claude: auto", "codex: on-request in workspace-write"]);
  expect([await mode("manual", p.computer), await mode("plan"), await mode("careful", p.computer)]).toEqual(["manual: default", "plan: plan", "careful: untrusted in workspace-write"]);

  // The computer's level is changed there (its setup page, its settings, or the file) and it restarts: its workers
  // follow, old ones too; nothing changed on the main daemon.
  writeFileSync(join(p.nodeDir, ".uniqlaw", "permissions.json"), JSON.stringify({ level: "locked" }));
  await p.stopNode();
  await waitFor(async () => !(await nodeOnline(p.main, p.computer)), 5000, "node offline");
  await p.startNode();
  await waitFor(() => nodeOnline(p.main, p.computer), 15_000, "node back");
  expect((await p.main.manager.ask("global", `worker:m3@${p.computer}`, "mode?", true)).result?.text).toBe("claude: default");
  expect(await mode("codex", p.computer)).toBe("codex: untrusted in read-only");
  expect(await mode("claude")).toBe("claude: default");
}, 60_000);

test("interrupt over the link: the chat that started a computer's worker cuts its turn off; nobody else may, and what waited is kept", async () => {
  const p = await pair();
  const tg = instances.at(-1)!;
  await dm(tg, "5", "hi");
  await dm(tg, "6", "hi");
  await waitFor(() => tg.sent.filter((m) => m.text.includes("echo: hi")).length === 2, 5000, "chat sessions up");
  const mgr = p.main.manager;
  const to = `worker:iw@${p.computer}`;
  const a = await mgr.startWorker("tg:5", { name: "iw", profile: "main", computer: p.computer, task: "hang A", wait: false });
  const worker = () => p.node.manager.runtimes.get("worker:iw");
  await waitFor(() => worker()?.state === "running", 5000, "worker in its turn");
  const b = await mgr.ask("tg:5", to, "task B", false);
  await waitFor(() => worker()!.queueLength === 1, 5000, "B waiting");

  // Not the chat that started it, or no chat at all: refused on the main daemon, nothing reaches the computer.
  await expect(mgr.ask("tg:6", to, "stop", false, "ask", { interrupt: true })).rejects.toThrow(`interrupt refused: ${to} is not yours ("tg:5" started it)`);
  await expect(mgr.ask("global", to, "stop", false, "ask", { interrupt: true })).rejects.toThrow("is not a chat's session");
  await expect(mgr.startWorker("tg:6", { name: "iw", computer: p.computer, task: "stop", interrupt: true })).rejects.toThrow("is not yours");
  // A session of the computer itself has no say over the main daemon's worker either.
  await expect(p.node.manager.ask("global", "worker:iw", "stop", false, "ask", { interrupt: true })).rejects.toThrow("interrupt refused");
  expect(worker()!.state).toBe("running");
  expect(worker()!.queueLength).toBe(1);

  const c = await mgr.ask("tg:5", to, "task C", true, "ask", { interrupt: true });
  expect(c.interrupt).toContain(`interrupted ${to}'s running turn`);
  expect(c.result).toEqual({ ok: true, text: "echo: task C" });
  // The turn that was cut off: its asker on the main daemon gets who did it and the output up to then.
  await waitFor(() => mgr.taskStatus(a.taskId!)?.state === "failed", 5000, "A's result");
  expect(mgr.taskStatus(a.taskId!)!.result).toContain("Interrupted by tg:5 (on the main daemon) with new instructions");
  expect(mgr.taskStatus(a.taskId!)!.result).toContain("partial A");
  // What waited was not lost: it ran after the interrupting message.
  await waitFor(() => mgr.taskStatus(b.taskId)?.state === "completed", 5000, "B's result");
  expect(mgr.taskStatus(b.taskId)!.result).toBe("echo: task B");
  expect(mgr.taskStatus(c.taskId)!.updatedAt).toBeLessThanOrEqual(mgr.taskStatus(b.taskId)!.updatedAt);

  // A computer whose UniQlaw is from before this option answers without saying what it did: told as it is.
  const link = (mgr as unknown as { computers: Map<string, { ask(o: unknown): Promise<unknown> }> }).computers.get(p.computer)!;
  const ask = link.ask.bind(link);
  link.ask = async (o) => { await ask({ ...(o as object), interrupt: undefined }); return {}; };
  const d = await mgr.ask("tg:5", to, "task D", true, "ask", { interrupt: true });
  expect(d.interrupt).toContain("did not say whether it interrupted");
  expect(d.result).toEqual({ ok: true, text: "echo: task D" });
}, 40_000);
