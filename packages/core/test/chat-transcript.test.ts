// What the console's chat reads from a transcript (docs §17 M8): the messages of a prompt as structured meta, tool
// calls with the agent's reason, their input and result, and thinking. Tool status lines carry the reason too.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager, DEFAULT_PERMISSIONS, StateStore, TranscriptStore, formatToolStatus, parseSettings, silentLogger, parseRules, approvalJudgeSchema, toolReason, type ApprovalJudgeConfig, type Profile } from "../src/index.ts";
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

/** A running turn on a session with these permission rules. */
async function turnWith(ruleList: Parameters<typeof parseRules>[0], judge?: (command: string) => number) {
  const dir = mkdtempSync(join(tmpdir(), "uq-allow-"));
  const store = new StateStore(join(dir, "state.db"));
  const transcript = new TranscriptStore(store);
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 } });
  let s!: import("./fakes.ts").FakeSession;
  const provider = new FakeProvider((_input, sess) => { s = sess; }, CAPS);
  const platform = new FakePlatform();
  const rules = parseRules(ruleList);
  const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: { ...DEFAULT_PERMISSIONS, rules,
    ...(judge ? { judge: approvalJudgeSchema.parse({ provider: "fake", mode: "enforce" }) as ApprovalJudgeConfig } : {}) } };
  const mgr = new ChannelManager({ log: silentLogger, settings, store, transcript, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}),
    ...(judge ? { approvalJudge: () => ({ name: "Jev", judge: async (i) => ({ pSafe: judge((i.input as { command: string }).command) }) }) } : {}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  await mgr.handleInbound({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "m1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "go", attachments: [], receivedAt: Date.now() });
  await until(() => !!s);
  const rows = () => transcript.list("tg:100").filter((e) => e.kind === "tool" || e.kind === "permission");
  return { s, mgr, platform, rows };
}

test("an automatic permission is kept with its call, not as a row; a denial and a person's decision are rows", async () => {
  const { s, mgr, rows } = await turnWith([{ rule: "Mcp(container-desktop)", action: "allow" }, { rule: "Mcp(container-desktop/desktop_launch)", action: "deny" }]);
  const ask = (tool: string) => mgr.requestPermission("tg:100", { tool: `mcp__container-desktop__${tool}`, input: {} });
  const start = (id: string, tool: string) => s.emit({ type: "tool_start", id, name: `mcp__uniqlaw__container-desktop__${tool}`, input: {} });
  // Asked while its call runs, and a moment before its call is reported.
  start("a", "desktop_press");
  await until(() => rows().length === 1);
  expect(await ask("desktop_press")).toMatchObject({ behavior: "allow" });
  s.emit({ type: "tool_end", id: "a", ok: true });
  expect(await ask("desktop_screenshot")).toMatchObject({ behavior: "allow" });
  start("b", "desktop_screenshot");
  await until(() => rows().length === 2);
  expect(await ask("desktop_launch")).toMatchObject({ behavior: "deny" });
  s.emit({ type: "permission_request", id: "p", tool: "Bash", input: { command: "x" }, title: "Run" }); // the fake platform's person allows
  await until(() => rows().length === 4);
  const allowed = { by: "policy", rule: "Mcp(container-desktop)" };
  expect(rows().map((e) => [e.kind, e.text, e.meta?.allowed ?? e.meta?.decision])).toEqual([
    ["tool", "🖥️ Desktop · press", allowed], ["tool", "🖥️ Desktop · screenshot", allowed],
    ["permission", "Desktop · launch: deny (deny Mcp(container-desktop/desktop_launch))", "deny"], ["permission", "Bash: allow", "allow"]]);
  expect(rows()[0]!.meta).toMatchObject({ ok: true, title: "Desktop · press" });
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
});

test("an automatic permission is not put on a call that may be waiting for a person", async () => {
  const run = async (rules: Parameters<typeof turnWith>[0] = [{ rule: "Bash(ls *)", action: "allow" }], judge?: (command: string) => number) => {
    const r = await turnWith(rules, judge);
    r.platform.holdChoices = true;
    const ask = (command: string) => r.mgr.requestPermission("tg:100", { tool: "Bash", input: { command } });
    const start = async (id: string) => {
      const n = r.rows().filter((e) => e.kind === "tool").length;
      r.s.emit({ type: "tool_start", id, name: "Bash", input: { command: id } });
      await until(() => r.rows().filter((e) => e.kind === "tool").length === n + 1);
    };
    const end = async (id: string) => { r.s.emit({ type: "tool_end", id, ok: true }); await until(() => r.rows().some((e) => e.meta?.id === id && e.meta.ok === true)); };
    const noted = () => Object.fromEntries(r.rows().filter((e) => e.kind === "tool").map((e) => [e.meta!.id, !!e.meta!.allowed]));
    const held = () => until(() => r.platform.held.length === 1);
    return { ...r, ask, start, end, noted, held };
  };
  // A has its permission, B waits for a person, C's permission comes before C is reported.
  {
    const r = await run();
    await r.start("A"); await r.ask("ls a");
    await r.start("B"); const b = r.ask("rm b"); await r.held();
    const c = r.ask("ls c"); // decided after B: requests of a session go one at a time
    r.platform.held[0]!(0);
    expect(await b).toMatchObject({ behavior: "allow" });
    expect(await c).toMatchObject({ behavior: "allow" });
    await r.start("C");
    expect(r.noted()).toEqual({ A: true, B: false, C: false });
  }
  // A is over, so B, which the person allowed, is the only one running.
  {
    const r = await run();
    await r.start("A"); await r.ask("ls a"); await r.end("A");
    await r.start("B"); const b = r.ask("rm b"); await r.held();
    r.platform.held[0]!(0); await b;
    await r.ask("ls c");
    expect(r.noted()).toEqual({ A: true, B: false });
  }
  // A alone has its permission already: another one is not A's, nor surely the next call's.
  {
    const r = await run();
    await r.start("A"); await r.ask("ls a"); await r.ask("ls c"); await r.start("C");
    expect(r.noted()).toEqual({ A: true, C: false });
  }
  // C's permission came first and B was reported before C: it is taken back when B turns out to need a person.
  {
    const r = await run();
    await r.ask("ls c"); await r.start("B");
    expect(r.noted()).toEqual({ B: true });
    const b = r.ask("rm b"); await r.held();
    expect(r.noted()).toEqual({ B: false });
    r.platform.held[0]!(1); await b;
  }
  // Claude Code's permission hook doesn't wait its turn: the judge allows C while B still waits for the person.
  for (const over of [false, true]) {
    const r = await run([], (command) => (command.startsWith("ls") ? 0.99 : 0.5));
    const hook = (command: string) => r.mgr.permissionHook("tg:100", { tool: "Bash", input: { command } });
    await r.start("A"); expect(await hook("ls a")).toEqual({ behavior: "allow" });
    if (over) await r.end("A");
    await r.start("B"); expect(await hook("rm b")).toBeUndefined();
    const b = r.ask("rm b"); await r.held();
    expect(await hook("ls c")).toEqual({ behavior: "allow" });
    expect(r.noted()).toEqual({ A: true, B: false });
    r.platform.held[0]!(0); await b;
  }
  // Two came before their calls.
  {
    const r = await run();
    await r.ask("ls a"); await r.ask("ls b"); await r.start("A"); await r.start("B");
    expect(r.noted()).toEqual({ A: false, B: false });
  }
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

test("an agent reply records whether it was shown in a chat: a human's turn yes, a peer's ask no, background output by backgroundNotify", async () => {
  const run = async (mode: "last" | "off" | "all") => {
    const dir = mkdtempSync(join(tmpdir(), "uq-shown-"));
    const store = new StateStore(join(dir, "state.db"));
    const transcript = new TranscriptStore(store);
    const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, output: { toolStatus: false }, backgroundNotify: { mode } });
    const provider = new FakeProvider((input, s) => s.emit({ type: "text", segmentId: "a", final: `re: ${input.text.split("\n").at(-1)}` },
      { type: "turn_end", turnId: s.turnId(), reason: "done" }), CAPS);
    const platform = new FakePlatform();
    const profile: Profile = { name: "main", provider: "fake", options: {}, permissions: DEFAULT_PERMISSIONS };
    const mgr = new ChannelManager({ log: silentLogger, settings, store, transcript, projectDir: dir, instanceId: "t",
      providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
      gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
    const say = (chat: string, text: string) => mgr.handleInbound({ platform: "tg", channelKey: `tg:${chat}`, replyTarget: { platform: "tg", chatId: chat },
      ref: { platform: "tg", chatId: chat, messageId: `m${chat}` }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
    const replies = (key: string) => transcript.list(key).filter((e) => e.kind === "assistant").map((e) => ({ text: e.text, shown: e.meta?.shown }));
    await say("100", "hello");
    await say("200", "hi");
    await until(() => replies("tg:100").length === 1 && replies("tg:200").length === 1);
    // tg:100 asks tg:200 (async): tg:200's answer is a task result only; it comes back to tg:100 as a background turn.
    await mgr.ask("tg:100", "tg:200", "status?", false);
    await until(() => replies("tg:200").length === 2 && replies("tg:100").length === 2);
    // Output of a turn nobody started (e.g. typed in its terminal): background too.
    provider.sessions.get("tg:100")!.emit({ type: "text", segmentId: "x", final: "on my own" });
    await until(() => replies("tg:100").length === 3);
    return { a: replies("tg:100"), b: replies("tg:200") };
  };
  const last = await run("last");
  expect(last.b).toEqual([{ text: "re: Message: hi", shown: true }, { text: "re: status?", shown: false }]);
  expect(last.a.map((r) => r.shown)).toEqual([true, true, true]);
  const off = await run("off");
  expect(off.b.map((r) => r.shown)).toEqual([true, false]);
  expect(off.a.map((r) => r.shown)).toEqual([true, false, false]);
  const all = await run("all");
  expect(all.b.map((r) => r.shown)).toEqual([true, false]);
  expect(all.a.map((r) => r.shown)).toEqual([true, true, true]); // to the operators' chats
});
