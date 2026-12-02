// What the console's chat reads from a transcript (docs §17 M8): the messages of a prompt as structured meta, tool
// calls with the agent's reason, their input and result, and thinking. Tool status lines carry the reason too.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager, DEFAULT_PERMISSIONS, StateStore, TranscriptStore, formatToolStatus, parseSettings, silentLogger, toolReason, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider } from "./fakes.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const until = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); } };

test("tool status lines put the agent's reason first; a field already shown is not repeated", () => {
  expect(formatToolStatus("Bash", { command: "git status", description: "Show working tree status" })).toBe("🛠️ Bash: Show working tree status · git status");
  expect(formatToolStatus("Bash", { command: "ls" })).toBe("🛠️ Bash · ls");
  expect(toolReason("Task", { description: "Find the bug", subagent_type: "x" })).toBeUndefined();
  expect(toolReason("shell", { command: "rm x", justification: "Clean the build" })).toBe("Clean the build");
});

test("prompts record their messages; tools their reason, input and result; thinking is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-chatt-"));
  const store = new StateStore(join(dir, "state.db"));
  const transcript = new TranscriptStore(store);
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 } });
  const provider = new FakeProvider((_input, s) => s.emit(
    { type: "thinking", segmentId: "th", text: "Let me look." },
    { type: "tool_start", id: "c1", name: "Bash", input: { command: "ls", description: "List files" } },
    { type: "tool_end", id: "c1", ok: true, summary: "a\nb" },
    { type: "text", segmentId: "a", final: "Two files." },
    { type: "turn_end", turnId: s.turnId(), reason: "done" }), CAPS);
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: DEFAULT_PERMISSIONS };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, transcript, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());

  await mgr.handleInbound({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "m1" },
    sender: { id: "7", name: "Hans", username: "HansX" }, trusted: true, multiparty: false, text: "what is here?", attachments: [], receivedAt: Date.now(),
    replyTo: { messageId: "m0", author: "Bot", fromBot: true, snippet: "earlier" } });
  await until(() => transcript.list("tg:100").some((e) => e.kind === "turn_end"));
  const rows = transcript.list("tg:100");
  const prompt = rows.find((e) => e.kind === "prompt")!;
  expect(prompt.meta?.msgs).toEqual([expect.objectContaining({ text: "what is here?", from: { kind: "human", platform: "tg", name: "Hans", username: "HansX", id: "7" },
    reply: { author: "Bot", fromBot: true, snippet: "earlier" } })]);
  expect(rows.find((e) => e.kind === "thinking")?.text).toBe("Let me look.");
  expect(rows.find((e) => e.kind === "tool")).toMatchObject({ text: "🛠️ Bash: List files · ls", meta: { id: "c1", name: "Bash", reason: "List files", ok: true, result: "a\nb" } });
  // The chat's tool status line shows the reason as well.
  expect(platform.sent.some((m) => m.text.includes("Bash: List files"))).toBe(true);
});

test("chat messages crossing the boundary are counted: in on arrival, out per send (not per edit)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-msgev-"));
  const store = new StateStore(join(dir, "state.db"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, output: { toolStatus: false } });
  const provider = new FakeProvider((_i, s) => s.emit({ type: "text", segmentId: "a", final: "hi back" }, { type: "turn_end", turnId: s.turnId(), reason: "done" }), CAPS);
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: DEFAULT_PERMISSIONS };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  const seen: { type: string; dir?: string; platform?: string; chat?: string }[] = [];
  mgr.events.on("event", (e) => seen.push(e));
  await mgr.handleInbound({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "m1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hello", attachments: [], receivedAt: Date.now() });
  await until(() => platform.sent.some((m) => m.text.includes("hi back")));
  const msgs = seen.filter((e) => e.type === "message");
  expect(msgs[0]).toMatchObject({ dir: "in", platform: "tg", chat: "tg:100" });
  expect(msgs.filter((m) => m.dir === "out").length).toBe(platform.sent.length);
  expect(msgs.at(-1)).toMatchObject({ dir: "out", platform: "tg", chat: "tg:100" });
});
