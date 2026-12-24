// Heartbeat v2 core hooks: per-chat activity (last human / agent message, outreach), session info for the agenda
// scheduler, plugin chat commands, fireScheduled's outcome.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePermissionsFile, DEFAULT_PERMISSIONS, ChannelManager, ChatActivity, StateStore, parseSettings, silentLogger, type ChatCommand, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

let dir: string;
let store: StateStore;
let managers: ChannelManager[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uq-act-")); store = new StateStore(join(dir, "state.db")); });
afterEach(async () => {
  for (const m of managers) await m.stop();
  managers = [];
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(script: Script, chatCommands?: ChatCommand[], settings: Record<string, unknown> = {}, permissions?: Record<string, unknown>) {
  const s = parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 }, ...settings });
  const provider = new FakeProvider(script, CAPS);
  const platform = new FakePlatform();
  const prof: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  const mgr = new ChannelManager({
    log: silentLogger, settings: s, store, projectDir: dir, instanceId: "test",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", prof]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
    ...(chatCommands ? { chatCommands } : {}),
    ...(permissions ? { permissions: parsePermissionsFile(permissions) } : {}),
  });
  managers.push(mgr);
  return { mgr, provider, platform };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); }
};
const reply = (text: string): Script => (_i, s) => { s.emit({ type: "text", segmentId: "a", final: text }, { type: "turn_end", turnId: s.turnId(), reason: "done" }); };
const dm = (chatId: string, text: string, trusted = true) => ({ platform: "tg", channelKey: `tg:${chatId}`, replyTarget: { platform: "tg", chatId }, ref: { platform: "tg", chatId, messageId: "m" },
  sender: { id: chatId, name: "u" + chatId }, trusted, multiparty: false, text, attachments: [], receivedAt: Date.now() });

test("ChatActivity: outreach is answered once a human writes after it; several posts within a minute count once", () => {
  const kv = new Map<string, string>();
  const a = new ChatActivity({ get: (k) => kv.get(k), set: (k, v) => void kv.set(k, v) });
  a.noteAgent("c", 1_000, true);
  a.noteAgent("c", 30_000, true);
  a.noteAgent("c", 200_000, true);
  expect(a.get("c").outreach).toEqual([{ at: 1_000, answered: false }, { at: 200_000, answered: false }]);
  a.noteHuman("c", 100_000);
  expect(a.get("c").outreach.map((o) => o.answered)).toEqual([true, false]);
  // persisted: a fresh instance reads it back
  const b = new ChatActivity({ get: (k) => kv.get(k), set: (k, v) => void kv.set(k, v) });
  expect(b.get("c")).toEqual({ lastHumanAt: 100_000, lastAgentAt: 200_000, outreach: [{ at: 1_000, answered: true }, { at: 200_000, answered: false }] });
});

test("a human message and the reply to it are activity, not outreach; a beat's post in the chat is outreach", async () => {
  const { mgr, platform } = setup(reply("ok"));
  await mgr.handleInbound(dm("100", "hi"));
  await until(() => platform.sent.length === 1);
  let act = mgr.chatActivity("tg:100");
  expect(act.lastHumanAt).toBeGreaterThan(0);
  expect(act.lastAgentAt).toBeGreaterThanOrEqual(act.lastHumanAt!);
  expect(act.outreach).toEqual([]);

  // an agenda beat in the chat itself
  expect(await mgr.fireScheduled({ channelKey: "tg:100", job: "agenda", text: "[agenda] look again", sourceLine: "[agenda]", raw: true, deliverTo: "tg:100" })).toBe(true);
  await until(() => platform.sent.length === 2);
  act = mgr.chatActivity("tg:100");
  expect(act.outreach.length).toBe(1);
  expect(act.outreach[0]!.answered).toBe(false);
  await Bun.sleep(5);
  await mgr.handleInbound(dm("100", "thanks"));
  expect(mgr.chatActivity("tg:100").outreach[0]!.answered).toBe(true);
});

test("a cron job's post is not outreach", async () => {
  const { mgr, platform } = setup(reply("digest"));
  await mgr.fireScheduled({ channelKey: "tg:300", job: "daily", text: "send the digest", sourceLine: "[cron]", deliverTo: "tg:300" });
  await until(() => platform.sent.length === 1);
  expect(mgr.chatActivity("tg:300").lastAgentAt).toBeGreaterThan(0);
  expect(mgr.chatActivity("tg:300").outreach).toEqual([]);
});

test("notify / agent_trigger from a heartbeat beat count as outreach in the chat they reach", async () => {
  let mgrRef!: ChannelManager;
  const script: Script = async (input, s) => {
    if (input.text.includes("NOTIFY")) await mgrRef.notify("heartbeat", "tg:400", "hello from the beat");
    if (input.text.includes("TRIGGER")) await mgrRef.trigger("heartbeat", "tg:500", "ask how the week went");
    const visible = input.text.includes("ask how the week went") || input.text.includes("hi");
    s.emit({ type: "text", segmentId: "a", final: visible ? "how did the week go?" : "NO_REPLY" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  };
  const { mgr, platform } = setup(script);
  mgrRef = mgr;
  // tg:500 needs a chat to answer on
  await mgr.handleInbound(dm("500", "hi"));
  await until(() => mgr.chatActivity("tg:500").lastHumanAt !== undefined);
  await mgr.fireScheduled({ channelKey: "heartbeat", job: "heartbeat", text: "NOTIFY", sourceLine: "[heartbeat]", deliverTo: "none" });
  await until(() => platform.sent.some((m) => m.text === "hello from the beat"));
  expect(mgr.chatActivity("tg:400").outreach.length).toBe(1);

  expect(mgr.chatActivity("tg:500").outreach).toEqual([]); // its reply to "hi" answered a human
  await mgr.fireScheduled({ channelKey: "heartbeat", job: "heartbeat", text: "TRIGGER", sourceLine: "[heartbeat]", deliverTo: "none" });
  await until(() => mgr.chatActivity("tg:500").outreach.length === 1, 3000);
  // a trigger from a session that is not in a beat is not outreach
  await mgr.trigger("tg:400", "tg:500", "ask how the week went");
  await until(() => platform.sent.filter((m) => m.target.chatId === "500").length === 3, 3000);
  expect(mgr.chatActivity("tg:500").outreach.length).toBe(1);
});

test("plugin chat commands: trusted senders only; the reply is the command's text", async () => {
  const seen: { arg: string; key: string }[] = [];
  const cmd: ChatCommand = { name: "heartbeat", description: "agenda", run: async (arg, ctx) => { seen.push({ arg, key: ctx.channelKey }); return `got ${arg || "(none)"}`; } };
  const { mgr, platform, provider } = setup(reply("model reply"), [cmd]);
  await mgr.handleInbound(dm("100", "/heartbeat list"));
  expect(seen).toEqual([{ arg: "list", key: "tg:100" }]);
  expect(platform.sent.at(-1)!.text).toBe("got list");
  expect(provider.sessions.has("tg:100")).toBe(false);
  // untrusted: not a command, goes to the agent like any message
  await mgr.handleInbound(dm("200", "/heartbeat list", false));
  expect(seen.length).toBe(1);
});

test("an operators' command is not for the person at a paired computer, trusted as they are", async () => {
  let runs = 0;
  const { mgr } = setup(reply("model reply"), [{ name: "desktop", description: "stop", operatorsOnly: true, run: async () => { runs++; return "ok"; } }]);
  await mgr.handleInbound({ ...dm("100", "/desktop resume"), channelKey: "computer:laptop" });
  expect(runs).toBe(0);
  await mgr.handleInbound(dm("100", "/desktop resume"));
  expect(runs).toBe(1);
});

test("sessionInfo: kinds, a chat whose platform is gone, a worker that no longer exists, queued input", async () => {
  const { mgr } = setup(reply("ok"));
  expect(mgr.sessionInfo("tg:1")).toMatchObject({ kind: "chat", exists: true, queued: 0, held: false, ephemeral: false });
  expect(mgr.sessionInfo("heartbeat")).toMatchObject({ kind: "internal", exists: true });
  expect(mgr.sessionInfo("worker:gone")).toMatchObject({ kind: "worker", exists: false });
  store.noteChat({ channelKey: "slack:C1", platform: "slack", chatId: "C1", dm: false });
  expect(mgr.sessionInfo("slack:C1")).toMatchObject({ kind: "chat", exists: false });
  expect(mgr.toolAllowed("tg:1", "agenda_add")).toBe(true);
});

test("tool policy: the agenda tools are in the cron group", async () => {
  const { mgr } = setup(reply("ok"), undefined, {}, { rules: [
    { rule: "*", action: "deny", scope: { channels: ["tg:9"] } }, { rule: "UniQlaw(chat)", action: "default", scope: { channels: ["tg:9"] } },
    { rule: "UniQlaw(memory)", action: "default", scope: { channels: ["tg:9"] } }, { rule: "UniQlaw(cron)", action: "deny", scope: { channels: ["tg:8"] } }] });
  expect(mgr.toolAllowed("tg:9", "agenda_add")).toBe(false);
  expect(mgr.toolAllowed("tg:8", "heartbeat_next")).toBe(false);
  expect(mgr.toolAllowed("heartbeat", "agenda_update")).toBe(true);
});

test("a heartbeat beat whose reply is delivered to a chat (replyTo) is outreach there", async () => {
  const { mgr, platform } = setup(reply("a note for you"));
  await mgr.fireScheduled({ channelKey: "heartbeat", job: "agenda", text: "[beat]", sourceLine: "[heartbeat]", raw: true, deliverTo: "tg:600" });
  await until(() => platform.sent.some((m) => m.target.chatId === "600"));
  expect(mgr.chatActivity("tg:600").outreach.length).toBe(1);
});
