// Messages typed in the web console (docs §17 M2): trusted operator input to an existing session whose reply and
// permission prompts go to the console (RuntimeEvent "console") only, never to the session's chat platform, and
// which does not become the session's chat target.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager, DEFAULT_PERMISSIONS, StateStore, parseSettings, silentLogger, type InboundMessage, type Profile, type RuntimeEvent } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const until = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); } };

function setup(script: Script, toolStatus: boolean | "on" = false) {
  const dir = mkdtempSync(join(tmpdir(), "uq-cchat-"));
  const store = new StateStore(join(dir, "state.db"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus }, queue: { debounceMs: 0 } });
  const provider = new FakeProvider(script, CAPS);
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: { ...DEFAULT_PERMISSIONS, timeoutSec: 5 } };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  const events: RuntimeEvent[] = [];
  mgr.events.on("event", (e: RuntimeEvent) => events.push(e));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  return { mgr, provider, platform, store, events };
}
const fromChat = (text: string): InboundMessage => ({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" },
  ref: { platform: "tg", chatId: "100", messageId: "m1" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
const consoleOut = (ev: RuntimeEvent[]) => ev.filter((e): e is Extract<RuntimeEvent, { type: "console" }> => e.type === "console");

test("a console message is answered in the console only; the chat keeps its target", async () => {
  const r = setup((input, s) => s.emit({ type: "text", segmentId: "a", final: `echo: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  await r.mgr.handleInbound(fromChat("hi from chat"));
  await until(() => r.platform.sent.some((m) => m.text.includes("hi from chat")));
  const sentBefore = r.platform.sent.length;

  await expect(r.mgr.consoleSend({ channelKey: "nope", text: "x", deviceId: "d1", deviceName: "Laptop" })).rejects.toThrow(/unknown session/);
  await r.mgr.consoleSend({ channelKey: "tg:100", text: "hi from console", deviceId: "d1", deviceName: "Laptop" });
  await until(() => consoleOut(r.events).some((e) => (e.op === "send" || e.op === "edit") && e.text?.includes("hi from console")));
  const out = consoleOut(r.events).find((e) => e.text?.includes("hi from console"))!;
  expect(out).toMatchObject({ deviceId: "d1", channelKey: "tg:100" });
  await until(() => r.events.some((e) => e.type === "turn_end" && e.channelKey === "tg:100") && r.mgr.runtimes.get("tg:100")!.state === "idle");
  expect(r.platform.sent.length).toBe(sentBefore);                                           // nothing went to Telegram
  expect(JSON.parse(r.store.getSession("tg:100")!.lastTarget!)).toEqual({ platform: "tg", chatId: "100" });
  // The agent saw who wrote it.
  expect([...r.provider.sessions.values()].at(-1)!.sent.at(-1)!.text).toContain("hi from console");
});

test("permission prompts of a console turn are asked in the console; any console may answer", async () => {
  const r = setup((input, s) => {
    if (input.text.includes("rm")) s.emit({ type: "permission_request", id: "p1", tool: "Bash", input: { command: "rm -rf build" }, title: "Bash" });
    else s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  await r.mgr.handleInbound(fromChat("hello"));
  await until(() => r.mgr.runtimes.get("tg:100")?.state === "idle");
  await r.mgr.consoleSend({ channelKey: "tg:100", text: "please rm the build dir", deviceId: "d1", deviceName: "Laptop" });
  await until(() => consoleOut(r.events).some((e) => e.op === "choice"));
  const ask = consoleOut(r.events).find((e) => e.op === "choice")!;
  expect(ask.options).toEqual(["Allow", "Deny"]);
  expect(ask.text).toContain("rm -rf build");
  expect(r.platform.choices).toHaveLength(0);                                                // not asked on Telegram
  expect(r.mgr.console.openChoices("tg:100").map((c) => c.id)).toEqual([ask.id]);
  // Live UIs see the prompt open (the office raises a hand) …
  expect(r.events.filter((e) => e.type === "permission")).toMatchObject([{ channelKey: "tg:100", op: "ask", id: "p1", tool: "Bash" }]);
  expect(r.mgr.console.answer(ask.id, 5)).toBe(false);
  expect(r.mgr.console.answer(ask.id, 0)).toBe(true);
  await until(() => [...r.provider.sessions.values()].at(-1)!.permissions.length > 0);
  expect([...r.provider.sessions.values()].at(-1)!.permissions[0]).toMatchObject({ id: "p1", d: { behavior: "allow" } });
  expect(consoleOut(r.events).some((e) => e.op === "choice_done" && e.id === ask.id && e.index === 0)).toBe(true);
  expect(r.mgr.console.openChoices()).toHaveLength(0);
  expect(r.events.filter((e) => e.type === "permission").map((e) => (e as { op: string }).op)).toEqual(["ask", "done"]);   // … and close
  expect(r.mgr.console.answer(ask.id, 0)).toBe(false);
});

test("a console turn's tool calls are not posted as a status message: the console draws them from the transcript", async () => {
  const r = setup((input, s) => s.emit(
    { type: "tool_start", id: "c1", name: "Bash", input: { command: "ls" } },
    { type: "tool_end", id: "c1", ok: true, summary: "a b" },
    { type: "text", segmentId: "a", final: "done" },
    { type: "turn_end", turnId: s.turnId(), reason: "done" }), "on");
  await r.mgr.handleInbound(fromChat("hello"));
  await until(() => r.mgr.runtimes.get("tg:100")?.state === "idle");
  await r.mgr.consoleSend({ channelKey: "tg:100", text: "list it", deviceId: "d1", deviceName: "Laptop" });
  await until(() => consoleOut(r.events).some((e) => e.text === "done"));
  await until(() => r.mgr.runtimes.get("tg:100")?.state === "idle");
  expect(consoleOut(r.events).filter((e) => e.op === "send" || e.op === "edit").map((e) => e.text)).toEqual(["done"]);
  expect(r.events.some((e) => e.type === "transcript" && e.entry.kind === "tool")).toBe(true);
});
