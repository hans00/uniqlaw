import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager, DEFAULT_PERMISSIONS, Phones, StateStore, TranscriptStore, parseSettings, silentLogger, type InboundMessage, type Profile, type RuntimeEvent } from "../src/index.ts";
import { ConsolePlatform } from "../src/console-platform.ts";
import { FakePlatform, FakeProvider, type FakeSession } from "./fakes.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const until = async (c: () => boolean, ms = 3000) => { const e = Date.now() + ms; while (!c()) { if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(5); } };

function setup(o: { chat?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-phones-"));
  const store = new StateStore(join(dir, "state.db"));
  const provider = new FakeProvider((input: { text: string }, s: FakeSession) => {
    if (input.text.includes("rm")) s.emit({ type: "permission_request", id: "p1", tool: "Bash", input: { command: "rm -rf build" }, title: "Bash" });
    else s.emit({ type: "text", segmentId: "a", final: `echo: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  const platform = new FakePlatform();
  platform.holdChoices = true;
  if (o.chat === false) platform.operatorTargets = () => [];
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 } });
  const transcript = new TranscriptStore(store);
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: { ...DEFAULT_PERMISSIONS, timeoutSec: 5 } };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, transcript, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  const events: RuntimeEvent[] = [];
  mgr.events.on("event", (e: RuntimeEvent) => events.push(e));
  cleanups.push(async () => { await mgr.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { mgr, provider, platform, store, transcript, events, session: () => [...provider.sessions.values()].at(-1)! };
}
const fromChat = (text: string): InboundMessage => ({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" },
  ref: { platform: "tg", chatId: "100", messageId: "m1" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
const phone = { id: "ph1", name: "Pixel", os: "android" as const };

test("registry: kept in state.db, gone with its device or after 30 days; one phone per push token", () => {
  const r = setup();
  let devices = new Set(["d1", "d2"]), now = 1_000_000;
  const p = new Phones(r.store, (id) => devices.has(id), () => now);
  p.register({ id: "d1", name: "Pixel\n7", os: "android", device: "d1", push: { kind: "fcm", token: "T" } });
  expect(p.get("d1")).toMatchObject({ name: "Pixel7", push: { token: "T" }, createdAt: 1_000_000 });
  p.register({ id: "d2", name: "", os: "android", device: "d2", push: { kind: "fcm", token: "T" } });
  expect(p.get("d1")!.push).toBeUndefined();
  p.dropPush("d2", "other"); expect(p.get("d2")!.push).toBeDefined();
  p.dropPush("d2", "T"); expect(p.get("d2")!.push).toBeUndefined();
  devices = new Set(["d2"]);
  expect(p.list().map((x) => x.id)).toEqual(["d2"]);
  now += 31 * 24 * 3600_000;
  expect(p.list()).toEqual([]);
  expect(() => p.register({ id: "a:b", name: "x", os: "ios" })).toThrow(/invalid phone id/);
});

test("a phone has a chat of its own; only a registered phone does", async () => {
  const r = setup();
  await expect(r.mgr.consoleSend({ channelKey: "phone:ph1", text: "hi", deviceId: "ph1", deviceName: "Pixel" })).rejects.toThrow(/unknown session/);
  r.mgr.phones.register(phone);
  await r.mgr.consoleSend({ channelKey: "phone:ph1", text: "hi", deviceId: "ph1", deviceName: "Pixel" });
  await until(() => r.events.some((e) => e.type === "console" && !!e.text?.includes("echo: Message: hi")));
  expect(r.events.find((e) => e.type === "console")).toMatchObject({ deviceId: "ph1", channelKey: "phone:ph1" });
  expect(r.mgr.kindOf("phone:ph1")).toBe("chat");
  expect(r.platform.sent).toHaveLength(0);
  // Another agent's notify reaches it and stays in its history.
  await r.mgr.notify("cron:x", "phone:ph1", "backup done");
  expect(r.transcript.list("phone:ph1").at(-1)).toMatchObject({ kind: "assistant", text: "backup done" });
  await expect(r.mgr.notify("cron:x", "phone:nope", "x")).rejects.toThrow(/cannot resolve/);
});

test("a question in a chat is asked on phones too; the first answer wins, the other copy is withdrawn", async () => {
  const r = setup();
  r.mgr.phones.register(phone);
  await r.mgr.handleInbound(fromChat("rm it"));
  await until(() => r.mgr.console.openChoices().length === 1 && r.platform.choices.length === 1);
  const c = r.mgr.console.openChoices("tg:100")[0]!;
  expect(c.body).toContain("rm -rf build");
  expect(r.mgr.console.answer(c.id, 1)).toBe(true);
  await until(() => r.session().permissions.length > 0);
  expect(r.session().permissions[0]).toMatchObject({ id: "p1", d: { behavior: "deny" } });
  expect(r.platform.choices[0]!.signal!.aborted).toBe(true);
});

test("answered in the chat: the phones' copy goes away", async () => {
  const r = setup();
  r.mgr.phones.register(phone);
  await r.mgr.handleInbound(fromChat("rm it"));
  await until(() => r.platform.held.length === 1 && r.mgr.console.openChoices().length === 1);
  r.platform.held[0]!(0);
  await until(() => r.session().permissions.length > 0);
  expect(r.session().permissions[0]).toMatchObject({ d: { behavior: "allow" } });
  expect(r.mgr.console.openChoices()).toHaveLength(0);
});

test("no phone: asked in the chat only", async () => {
  const r = setup();
  await r.mgr.handleInbound(fromChat("rm it"));
  await until(() => r.platform.choices.length === 1);
  expect(r.mgr.console.openChoices()).toHaveLength(0);
});

test("without a chat platform's operators, the phone is where operators are reached", async () => {
  const r = setup({ chat: false });
  r.mgr.phones.register(phone);
  await r.mgr.notifyOperators("someone asks to pair");
  expect(r.transcript.list("phone:ph1").at(-1)).toMatchObject({ text: "someone asks to pair" });
});

test("a question's id is not used again after a restart", async () => {
  const ids = [1, 2].map(() => {
    const c = new ConsolePlatform(() => {});
    void c.askChoice({ platform: "console", chatId: "d" }, { title: "Bash", options: ["Allow", "Deny"], approverIds: [], timeoutMs: 0 });
    return c.openChoices()[0]!.id;
  });
  expect(ids[0]).not.toBe(ids[1]!);
});
