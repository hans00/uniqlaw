// A blocking agent_ask (wait=true) that stops waiting — its timeout, or its MCP caller cancelling / hanging up —
// must not lose the answer. Was: the answer resolved a promise nobody awaited any more, so the asker only found it
// with task_status; and a later ask from the same asker merged into that turn ("merged into task …; result
// delivered there") got nothing either. Now the task goes on as an async one: the answer arrives as a new message.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_PERMISSIONS, ChannelManager, McpGateway, StateStore, parseSettings, silentLogger, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); }
};

const ANSWER = "Running the tests now.\n\nAll tests pass.";

function setup(o: { askTimeoutSec?: number; queueMode?: "queue" | "steer"; maxPending?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-detach-"));
  const store = new StateStore(join(dir, "state.db"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus: false },
    queue: { debounceMs: 0, mode: o.queueMode ?? "queue" }, bus: { askTimeoutSec: o.askTimeoutSec ?? 600, ...(o.maxPending ? { maxPending: o.maxPending } : {}) } });
  const gate: { release?: () => void } = {};
  const script: Script = async (input, s) => {
    if (input.text.includes("long job")) {
      s.emit({ type: "text", segmentId: "a", final: "Running the tests now." });
      await new Promise<void>((r) => { gate.release = r; });
      s.emit({ type: "text", segmentId: "b", final: "All tests pass." }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
    } else {
      s.emit({ type: "text", segmentId: "a", final: "noted" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
    }
  };
  const provider = new FakeProvider(script, CAPS);
  const profile: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  let mgr!: ChannelManager;
  const gw = new McpGateway(() => mgr, silentLogger);
  gw.start("127.0.0.1", 0);
  mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", new FakePlatform()]]), profiles: new Map([["main", profile]]),
    gatewayFor: (k) => gw.endpointFor(k), systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => gw.stop(), () => mgr.stop());
  // The asker is a session, so async results are delivered to it (CLI/API callers only keep them in the task).
  store.upsertSession({ channelKey: "tg:-1", profile: "main", provider: "fake", providerSessionId: null, multiparty: false, createdAt: 0, lastActivityAt: 0, lastTarget: null, adapterState: null });
  return { gw, mgr, provider, gate, store };
}

/** Result messages the asker received: [taskId, text]. */
const results = (provider: FakeProvider, key = "tg:-1") => {
  const s = provider.sessions.get(key);
  return s ? [...s.sent, ...s.steered].flatMap((i) => {
    const m = i.text.match(/Result of your agent_ask ([\w-]+)/);
    return m ? [[m[1]!, i.text] as const] : [];
  }) : [];
};

test("a blocking ask that times out hands back its taskId, and the answer arrives later as a new message", async () => {
  const { mgr, provider, gate } = setup({ askTimeoutSec: 1 });
  const r = await mgr.ask("tg:-1", "tg:-2", "long job", true);
  expect(r.result).toBeUndefined();
  expect(r.detachedAfterSec).toBeGreaterThanOrEqual(1);
  expect(mgr.taskReport(r.taskId)!.state).toBe("working"); // not dropped

  gate.release!();
  await until(() => results(provider).length > 0);
  const [[id, text]] = results(provider);
  expect(id).toBe(r.taskId);
  expect(text).toContain(ANSWER);
  expect(mgr.taskReport(r.taskId)).toMatchObject({ state: "completed", result: ANSWER });
});

test("an ask merged into the turn of a timed-out blocking ask gets the answer delivered too", async () => {
  const { mgr, provider, gate } = setup({ askTimeoutSec: 1, queueMode: "steer" });
  const blocked = await mgr.ask("tg:-1", "tg:-2", "long job", true);
  expect(blocked.detachedAfterSec).toBeDefined();
  const later = await mgr.ask("tg:-1", "tg:-2", "any news?", false); // joins the running turn
  await until(() => provider.sessions.get("tg:-2")!.steered.length === 1);
  gate.release!();
  await until(() => results(provider).length > 0);
  await Bun.sleep(100);
  expect(mgr.taskReport(later.taskId)!.result).toBe(`merged into task ${blocked.taskId}; result delivered there`);
  // "Delivered there" holds: one message, for the task the merged one points to, with the whole answer.
  const got = results(provider);
  expect(got.map(([id]) => id)).toEqual([blocked.taskId]);
  expect(got[0]![1]).toContain(`also answers your agent_asks ${later.taskId}`);
  expect(got[0]![1]).toContain(ANSWER);
});

test("a blocking ask answered in time returns the answer and delivers no extra message", async () => {
  const { mgr, provider, gate } = setup({ askTimeoutSec: 5 });
  const p = mgr.ask("tg:-1", "tg:-2", "long job", true);
  await until(() => !!gate.release);
  gate.release!();
  const r = await p;
  expect(r.result).toEqual({ ok: true, text: ANSWER });
  expect(r.detachedAfterSec).toBeUndefined();
  await Bun.sleep(100);
  expect(results(provider)).toEqual([]);
});

test("agent_ask over MCP: a caller that cancels the blocking call still gets the answer as a new message", async () => {
  const { gw, provider, gate, store } = setup();
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(gw.endpointFor("tg:-1")!.url)));
  cleanups.push(() => c.close());
  const ac = new AbortController();
  const call = c.callTool({ name: "agent_ask", arguments: { to: "tg:-2", message: "long job" } }, undefined, { signal: ac.signal });
  await until(() => !!gate.release);
  const taskId = store.openTasks().find((t) => t.fromSession === "tg:-1")!.taskId;
  ac.abort();
  await expect(call).rejects.toThrow(); // the client stops waiting (and tells the server it cancelled)
  await Bun.sleep(100);

  gate.release!();
  await until(() => results(provider).length > 0);
  const [[id, text]] = results(provider);
  expect(id).toBe(taskId);
  expect(text).toContain(ANSWER);
});

test("agent_ask over MCP: a caller that hangs up on the blocking call still gets the answer as a new message", async () => {
  const { gw, provider, gate, store } = setup();
  const ac = new AbortController();
  const call = fetch(gw.endpointFor("tg:-1")!.url, {
    method: "POST", signal: ac.signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "agent_ask", arguments: { to: "tg:-2", message: "long job" } } }),
  });
  await until(() => !!gate.release);
  const taskId = store.openTasks().find((t) => t.fromSession === "tg:-1")!.taskId;
  ac.abort();
  await expect(call).rejects.toThrow();
  await Bun.sleep(100);

  gate.release!();
  await until(() => results(provider).length > 0);
  expect(results(provider).map(([id]) => id)).toEqual([taskId]);
});

test("blocking asks count against bus.maxPending, so ones that keep timing out can't pile up async tasks", async () => {
  // Was: a blocking ask was admitted without the maxPending check, and its slot was only taken when it stopped
  // waiting, so a session could pass the limit by asking with wait=true and letting each one time out.
  const { mgr, provider, gate } = setup({ askTimeoutSec: 1, maxPending: 1 });
  const first = await mgr.ask("tg:-1", "tg:-2", "long job", true);
  expect(first.detachedAfterSec).toBeDefined();
  await expect(mgr.ask("tg:-1", "tg:-3", "another long job", true)).rejects.toThrow(/too many outstanding/);
  await expect(mgr.ask("tg:-1", "tg:-3", "another long job", false)).rejects.toThrow(/too many outstanding/);

  gate.release!(); // the first one's answer is delivered: its slot is free again
  await until(() => results(provider).length > 0);
  const quick = await mgr.ask("tg:-1", "tg:-3", "quick", true);
  expect(quick.result).toEqual({ ok: true, text: "noted" });
  // A blocking ask answered in time gives its slot back.
  expect((await mgr.ask("tg:-1", "tg:-3", "quick again", true)).result).toEqual({ ok: true, text: "noted" });
});
