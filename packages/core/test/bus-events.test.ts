// Live events for the console's network graph (docs §17 M5): bus traffic between sessions, and tool calls
// (subagent tools carry a label).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager, DEFAULT_PERMISSIONS, StateStore, parseSettings, silentLogger, type InboundMessage, type Profile, type RuntimeEvent } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const until = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); } };

function setup(script: Script) {
  const dir = mkdtempSync(join(tmpdir(), "uq-bus-"));
  const store = new StateStore(join(dir, "state.db"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 } });
  const provider = new FakeProvider(script, CAPS);
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: { ...DEFAULT_PERMISSIONS } };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  const events: RuntimeEvent[] = [];
  mgr.events.on("event", (e: RuntimeEvent) => events.push(e));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  return { mgr, events };
}
const msg = (chat: string, text: string): InboundMessage => ({ platform: "tg", channelKey: `tg:${chat}`, replyTarget: { platform: "tg", chatId: chat },
  ref: { platform: "tg", chatId: chat, messageId: "m1" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
type Bus = Extract<RuntimeEvent, { type: "bus" }>;
type Tool = Extract<RuntimeEvent, { type: "tool" }>;

test("ask, its result and notify are bus events (no message text)", async () => {
  const r = setup((_i, s) => s.emit({ type: "text", segmentId: "a", final: "ok" }, { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  await r.mgr.handleInbound(msg("1", "hi")); await r.mgr.handleInbound(msg("2", "hi"));
  await until(() => ["tg:1", "tg:2"].every((k) => r.mgr.runtimes.get(k)?.state === "idle"));
  const { taskId, result } = await r.mgr.ask("tg:1", "tg:2", "secret question", true);
  expect(result?.ok).toBe(true);
  const bus = r.events.filter((e): e is Bus => e.type === "bus");
  expect(bus.map((b) => [b.from, b.to, b.mode, b.taskId])).toEqual([["tg:1", "tg:2", "ask", taskId], ["tg:2", "tg:1", "result", taskId]]);
  expect(bus[1]!.ok).toBe(true);
  expect(JSON.stringify(bus)).not.toContain("secret question");
  const routes = r.mgr["deps"].store.recentTaskRoutes(Date.now() - 60_000);
  expect(routes).toMatchObject([{ fromSession: "tg:1", toSession: "tg:2", mode: "ask", state: "completed" }]);
  expect(JSON.stringify(routes)).not.toContain("secret question");
  await r.mgr.notify("tg:1", "tg:2", "fyi");
  expect(r.events.filter((e): e is Bus => e.type === "bus").at(-1)).toMatchObject({ from: "tg:1", to: "tg:2", mode: "notify" });
});

test("tool calls are tool events; Task / Agent carry their description as a label", async () => {
  const r = setup((_i, s) => s.emit(
    { type: "tool_start", id: "t1", name: "Task", input: { description: "Find the flaky test", prompt: "long prompt…", subagent_type: "general" } },
    { type: "tool_start", id: "t2", name: "Bash", input: { command: "ls" } },
    { type: "tool_end", id: "t2", ok: true },
    { type: "tool_end", id: "t1", ok: false },
    { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  await r.mgr.handleInbound(msg("1", "go"));
  await until(() => r.events.filter((e) => e.type === "tool").length === 4);
  const tools = r.events.filter((e): e is Tool => e.type === "tool").map(({ at: _at, ...t }) => t);
  expect(tools).toEqual([
    { channelKey: "tg:1", type: "tool", op: "start", id: "t1", name: "Task", title: "Task", label: "Find the flaky test" },
    { channelKey: "tg:1", type: "tool", op: "start", id: "t2", name: "Bash", title: "Bash" },
    { channelKey: "tg:1", type: "tool", op: "end", id: "t2", name: "Bash", title: "Bash", ok: true },
    { channelKey: "tg:1", type: "tool", op: "end", id: "t1", name: "Task", title: "Task", ok: false },
  ]);
});
