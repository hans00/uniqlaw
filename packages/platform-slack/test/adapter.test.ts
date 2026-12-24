import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger, type InboundMessage } from "@uniqlaw/core";
import plugin, { SlackAdapter, markdownToMrkdwn, slackReactionName } from "../src/index.ts";
import { startFakeSlack } from "./fake-slack.ts";

const OWNER = "U111", FRIEND = "U222", STRANGER = "U333";
let fake: ReturnType<typeof startFakeSlack>;
let adapter: SlackAdapter;
let inbox: InboundMessage[];
let dir: string;
const waitFor = async <T>(fn: () => T | undefined | false, ms = 3000): Promise<T> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await Bun.sleep(10); }
  throw new Error("waitFor timed out");
};
let n = 1;
const ev = (user: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ type: "message", user, text, channel: "C1", channel_type: "channel", ts: `1700000${n++}.000200`, ...extra });

beforeEach(async () => {
  fake = startFakeSlack();
  dir = mkdtempSync(join(tmpdir(), "uq-sl-"));
  adapter = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
    plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase,
      allowedUserIds: [OWNER, FRIEND], allowedBotIds: ["BOK"], operatorUserIds: [OWNER], botSettleMs: 100, defaultMode: "channel",
      channels: { CT: { mode: "thread-per-message" } }, messageStream: { mode: "replace" } }))) as SlackAdapter;
  inbox = [];
  await adapter.start({ message: (m) => inbox.push(m) });
});
afterEach(async () => { await adapter.stop(); fake.stop(); rmSync(dir, { recursive: true, force: true }); });

describe("routing", () => {
  test("a streamed bot message is handled once, with its final text; a deleted one never", async () => {
    const bot = { user: undefined, bot_id: "BOK", subtype: "bot_message", username: "helper" };
    const first = { ...ev("", "Let me check the deploy ▍"), ...bot };
    fake.event(first);
    await Bun.sleep(60);
    fake.event({ type: "message", subtype: "message_changed", channel: "C1", message: { ...first, text: "Let me check the deploy log, it ▍" } });
    await Bun.sleep(60);
    fake.event({ type: "message", subtype: "message_changed", channel: "C1", message: { ...first, text: "Let me check the deploy log, it looks fine." } });
    const gone = { ...ev("", "might be silent ▍"), ...bot };
    fake.event(gone);
    fake.event({ type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: gone.ts });
    await waitFor(() => inbox.length === 1);
    await Bun.sleep(250);
    expect(inbox.map((m) => m.text)).toEqual(["Let me check the deploy log, it looks fine."]);
  });

  test("auth + socket; IM → slack:dm:<userId>; channel → slack:<ch>; envelopes acked; names looked up", async () => {
    expect(adapter.botUser).toBe("UBOT");
    const id = fake.event(ev(OWNER, "hello", { channel: "D9", channel_type: "im" }));
    fake.event(ev(FRIEND, `<@UBOT> look`));
    await waitFor(() => inbox.length === 2);
    expect(fake.acks).toContain(id);
    // Two conversations: no order between them.
    inbox.sort((a, b) => (a.channelKey.startsWith("slack:dm:") ? 0 : 1) - (b.channelKey.startsWith("slack:dm:") ? 0 : 1));
    expect(inbox[0]).toMatchObject({ channelKey: `slack:dm:${OWNER}`, multiparty: false, trusted: true, addressed: true, sender: { id: OWNER, name: `Real ${OWNER}`, username: `n${OWNER}` } });
    expect(inbox[1]).toMatchObject({ channelKey: "slack:C1", multiparty: true, addressed: true, text: "look" });
    expect(adapter.channelKeyForTarget({ platform: "slack", chatId: "D9" })).toBe(`slack:dm:${OWNER}`);
    expect(adapter.channelKeyForTarget(adapter.parseTarget(`slack:dm:${OWNER}`)!)).toBe(`slack:dm:${OWNER}`);
  });

  test("thread-per-message: top-level anchors on its ts, replies join; channel mode threads collapse", async () => {
    fake.event(ev(OWNER, "task A", { channel: "CT", ts: "1700000100.000001" }));
    fake.event(ev(OWNER, "more A", { channel: "CT", ts: "1700000101.000001", thread_ts: "1700000100.000001" }));
    fake.event(ev(OWNER, "in thread", { thread_ts: "1700000050.000001" }));
    await waitFor(() => inbox.length === 3);
    // Order holds within a conversation; between conversations it has no meaning.
    const task = inbox.filter((m) => m.channelKey === "slack:CT:1700000100.000001");
    expect(task.map((m) => m.text)).toEqual(["task A", "more A"]);
    expect(task.every((m) => m.replyTarget.threadId === "1700000100.000001")).toBe(true);
    expect(inbox.find((m) => m.channelKey === "slack:C1")).toMatchObject({ text: "in thread", replyTarget: { threadId: "1700000050.000001" } });
    expect(adapter.channelKeyForTarget({ platform: "slack", chatId: "CT", threadId: "1700000100.000001" })).toBe("slack:CT:1700000100.000001");
    expect(adapter.channelKeyForTarget({ platform: "slack", chatId: "C1", threadId: "1.2" })).toBe("slack:C1");
    expect(adapter.channelKeyForTarget({ platform: "slack", chatId: "D7" })).toBe("slack:D7"); // unknown DM channel: plain channel key
  });

  test("one conversation's messages keep their order when an earlier one is slower; other conversations don't wait", async () => {
    fake.flags.slow[`users.info:${FRIEND}`] = 300;
    fake.event(ev(FRIEND, "first")); // C1, its sender's name takes long
    fake.event(ev(OWNER, "second")); // C1
    fake.event(ev(OWNER, "elsewhere", { channel: "CT", ts: "1700000300.000001" })); // another conversation
    await waitFor(() => inbox.length === 1);
    expect(inbox[0]!.text).toBe("elsewhere"); // not held up by C1's slow lookup
    await waitFor(() => inbox.length === 3);
    expect(inbox.filter((m) => m.channelKey === "slack:C1").map((m) => m.text)).toEqual(["first", "second"]);
  });

  test("a lookup or a download that does not answer: the message goes on without the name or the file", async () => {
    adapter.lookupTimeoutMs = 100;
    adapter.attachmentsTimeoutMs = 150;
    fake.flags.slow[`users.info:${FRIEND}`] = 5000;
    fake.flags.slow["conversations.info:C1"] = 5000;
    fake.event(ev(FRIEND, "named?"));
    const m = await waitFor(() => inbox[0], 2000);
    expect(m.sender.name).toBe(FRIEND);
    expect(m.chatTitle).toBeUndefined();
    fake.flags.slow["file:big.png"] = 5000;
    fake.addFile("big.png", new Uint8Array([1]));
    fake.event(ev(OWNER, "with a file", { subtype: "file_share", files: [{ url_private_download: `${fake.fileBase}/big.png`, mimetype: "image/png", name: "big.png" }] }));
    const f = await waitFor(() => inbox[1], 2000);
    expect(f).toMatchObject({ text: "with a file", attachments: [] });
  });

  test("allowlists, own/edited messages, bots, file_share attachments", async () => {
    fake.event(ev(STRANGER, "no"));
    fake.event(ev(OWNER, "edit", { subtype: "message_changed" }));
    fake.event({ ...ev("", "self"), user: undefined, bot_id: "BBOT", subtype: "bot_message" });
    fake.event({ ...ev("", "other bot"), user: undefined, bot_id: "BX", subtype: "bot_message" });
    fake.event({ ...ev("", "ok bot"), user: undefined, bot_id: "BOK", subtype: "bot_message", username: "helper" });
    fake.addFile("a.png", new Uint8Array([1]));
    fake.event(ev(OWNER, "", { subtype: "file_share", files: [{ url_private_download: `${fake.fileBase}/a.png`, mimetype: "image/png", name: "a.png" }] }));
    await waitFor(() => inbox.length === 2);
    await Bun.sleep(50);
    // The bot's message is held briefly in case it is being streamed, so the file share lands first.
    expect(inbox[1]).toMatchObject({ text: "ok bot", sender: { id: "BOK", isBot: true, name: "helper" } });
    expect(inbox[0]!.attachments[0]!.kind).toBe("image");
    expect(existsSync(inbox[0]!.attachments[0]!.path)).toBe(true);
  });
});

describe("outbound", () => {
  test("sendFile: external upload flow into the thread, with caption", async () => {
    const f = join(dir, "chart.png");
    await Bun.write(f, "12345"); // non-zero bytes: Bun's multipart parser drops all-NUL file parts
    const ref = await adapter.sendFile({ platform: "slack", chatId: "C1", threadId: "1.5" }, { path: f, name: "chart.png", kind: "image", caption: "**here**" });
    expect(ref).toMatchObject({ platform: "slack", chatId: "C1", threadId: "1.5" });
    expect(fake.callsOf("files.getUploadURLExternal")[0]!.body).toEqual({ filename: "chart.png", length: "5" });
    expect(fake.uploads).toEqual([{ id: "F5", name: "chart.png", size: 5 }]);
    expect(fake.callsOf("files.completeUploadExternal")[0]!.body).toEqual({ files: [{ id: "F5", title: "chart.png" }], channel_id: "C1", thread_ts: "1.5", initial_comment: "*here*" });
    // Taken back: the file itself, not just a message.
    expect(await adapter.delete(ref!)).toBe(true);
    expect(fake.callsOf("files.delete")[0]!.body).toEqual({ file: "F5" });
    expect(fake.callsOf("chat.delete")).toHaveLength(0);
  });

  test("send (markdown blocks + mrkdwn fallback, split past 12,000 chars, threaded), edit, delete, react with shortcodes", async () => {
    const ref = await adapter.send({ platform: "slack", chatId: "C1", threadId: "1.5" }, `**bold** [x](https://e.com)\n${"a".repeat(13_000)}`);
    const posts = fake.callsOf("chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({ channel: "C1", thread_ts: "1.5" });
    expect(posts[0]!.body.text.startsWith("*bold* <https://e.com|x>")).toBe(true);
    expect(posts[0]!.body.blocks[0]).toEqual({ type: "markdown", text: expect.stringMatching(/^\*\*bold\*\* \[x\]\(https:\/\/e\.com\)/) });
    expect(await adapter.edit(ref!, "new")).toBe(true);
    expect(fake.callsOf("chat.update")[0]!.body).toMatchObject({ channel: "C1", ts: ref!.messageId, text: "new", blocks: [{ type: "markdown", text: "new" }] });
    expect(await adapter.edit(ref!, "x".repeat(13_000))).toBe(false); // needs two messages: the caller posts anew
    expect(await adapter.delete(ref!)).toBe(true);
    await adapter.react(ref!, ["👍", ":fire:", "🦄"]);
    expect(fake.callsOf("reactions.add").map((c) => c.body.name)).toEqual(["+1", "fire"]);
  });

  test("tables go out as table blocks; prose around them as markdown blocks", async () => {
    const md = "Results:\n\n| Name | Score | Link |\n|---|---|:-:|\n| **Ann** | 1,200 | [x](https://e.com) |\n| Bob | 37.5 |  |\n\nDone.";
    await adapter.send({ platform: "slack", chatId: "C1" }, md);
    const [post] = fake.callsOf("chat.postMessage");
    expect(post!.body.blocks.map((b: { type: string }) => b.type)).toEqual(["markdown", "table", "markdown"]);
    const table = post!.body.blocks[1];
    expect(table.column_settings).toEqual([{}, { align: "right" }, { align: "center" }]);
    expect(table.rows[0][0]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Name", style: { bold: true } }] }] });
    expect(table.rows[1][0].elements[0].elements).toEqual([{ type: "text", text: "Ann", style: { bold: true } }]);
    expect(table.rows[1][1]).toEqual({ type: "raw_text", text: "1,200" });
    expect(table.rows[1][2].elements[0].elements).toEqual([{ type: "link", url: "https://e.com", text: "x" }]);
    expect(table.rows[2][2]).toEqual({ type: "raw_text", text: " " });
    // The fallback text keeps the table readable as an aligned code block.
    expect(post!.body.text).toContain("```\nName  Score  Link\n");
  });

  test("while streaming, an unfinished table at the end stays Markdown (with the cursor); finished ones become blocks", async () => {
    const ref = await adapter.send({ platform: "slack", chatId: "C1" }, "| a | b |\n|---|---|\n| 1 | 2 | ▍");
    expect(fake.callsOf("chat.postMessage")[0]!.body.blocks).toEqual([{ type: "markdown", text: "| a | b |\n|---|---|\n| 1 | 2 | ▍" }]);
    expect(fake.callsOf("chat.postMessage")[0]!.body.text.endsWith("▍")).toBe(true);
    await adapter.edit(ref!, "| a | b |\n|---|---|\n| 1 | 2 |\n\nmore ▍");
    expect(fake.callsOf("chat.update")[0]!.body.blocks.map((b: { type: string }) => b.type)).toEqual(["table", "markdown"]);
  });

  test("a table over the table-block limits but within data_table's: a data_table in its own message, captioned", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => `| ${i} | **v${i}** |`).join("\n");
    await adapter.send({ platform: "slack", chatId: "C1" }, `## Q3 items\n\nAll of them:\n\n| n | v |\n|---|---|\n${rows}\n\nDone.`);
    const posts = fake.callsOf("chat.postMessage").map((c) => c.body.blocks.map((b: { type: string }) => b.type));
    expect(posts).toEqual([["markdown"], ["data_table"], ["markdown"]]);
    const dt = fake.callsOf("chat.postMessage")[1]!.body.blocks[0];
    expect(dt).toMatchObject({ caption: "Q3 items", page_size: 20 });
    expect(dt.rows).toHaveLength(151);
    expect(dt.rows[1]).toEqual([{ type: "raw_text", text: "0" }, { type: "raw_text", text: "v0" }]);
    expect(fake.uploads).toHaveLength(0);
  });

  test("a table over the data_table limits: first rows in a table block, the whole table as table.csv", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => `| ${i} | v${i} |`).join("\n");
    await adapter.send({ platform: "slack", chatId: "C1" }, `| n | v |\n|---|---|\n${rows}`);
    const post = fake.callsOf("chat.postMessage")[0]!;
    expect(post.body.blocks[0].rows).toHaveLength(100);
    expect(post.body.blocks[1].text).toContain("Showing 99 of 250 rows");
    await waitFor(() => fake.uploads.length === 1);
    expect(fake.uploads[0]!.name).toBe("table.csv");
    expect(fake.callsOf("files.completeUploadExternal")[0]!.body.files[0].title).toBe("table.csv");
  });

  test("snake_case in a cell is not italics", async () => {
    await adapter.send({ platform: "slack", chatId: "C1" }, "| max_output_tokens | a _b_ |\n|---|---|\n| snake_case_value | 1 |");
    const t = fake.callsOf("chat.postMessage")[0]!.body.blocks[0];
    expect(t.rows[0][0].elements[0].elements).toEqual([{ type: "text", text: "max_output_tokens", style: { bold: true } }]);
    expect(t.rows[0][1].elements[0].elements).toEqual([{ type: "text", text: "a ", style: { bold: true } }, { type: "text", text: "b", style: { bold: true, italic: true } }]);
    expect(t.rows[1][0]).toEqual({ type: "raw_text", text: "snake_case_value" });
  });

  test("when Slack refuses the blocks, the reply, edits and approvals still go out as mrkdwn", async () => {
    fake.flags.refuseBlocks = true;
    const ref = await adapter.send({ platform: "slack", chatId: "C1" }, "**hi**\n\n| a |\n|---|\n| 1 |");
    const posts = fake.callsOf("chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body.blocks).toBeUndefined();
    expect(posts[1]!.body.text).toBe("*hi*\n\n```\na\n─\n1\n```");
    expect(ref).toBeDefined();
    expect(await adapter.edit(ref!, "new")).toBe(true);
    expect(fake.callsOf("chat.update").at(-1)!.body).toMatchObject({ text: "new", blocks: [] });
    fake.flags.refuseBlocks = false;
  });

  test("a CSV that can't be attached is said so", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => `| ${i} |`).join("\n");
    const realSendFile = adapter.sendFile.bind(adapter);
    adapter.sendFile = async () => undefined;
    try { await adapter.send({ platform: "slack", chatId: "C1" }, `| n |\n|---|\n${rows}`); } finally { adapter.sendFile = realSendFile; }
    expect(fake.callsOf("chat.postMessage").at(-1)!.body.text).toContain("Could not attach table.csv");
  });

  test("operator DM via conversations.open; parseTarget", async () => {
    const [t] = adapter.operatorTargets();
    await adapter.send(t!, "hi");
    expect(fake.callsOf("conversations.open")[0]!.body).toEqual({ users: OWNER });
    expect(fake.callsOf("chat.postMessage")[0]!.body.channel).toBe(`D${OWNER}`);
    expect(adapter.parseTarget("slack:C1:1700000000.000100")).toEqual({ platform: "slack", chatId: "C1", threadId: "1700000000.000100" });
    expect(adapter.parseTarget("slack:dm:U1")).toEqual({ platform: "slack", chatId: "dm:U1" });
    expect(adapter.parseTarget("discord:1")).toBeUndefined();
  });

  test("format helpers", () => {
    expect(markdownToMrkdwn("# Title\n- item\n`**code**`")).toBe("*Title*\n• item\n`**code**`");
    expect(slackReactionName("thumbsup")).toBe("thumbsup");
  });
});

describe("askChoice", () => {
  test("operators answer via block_actions; strangers get an ephemeral; message updated", async () => {
    const p = adapter.askChoice({ platform: "slack", chatId: "C1" }, { title: "Run?", body: "rm x", options: ["Allow", "Deny"], approverIds: [], timeoutMs: 5000 });
    const post = await waitFor(() => fake.callsOf("chat.postMessage").find((c) => c.body.blocks));
    const btns = post.body.blocks[1].elements;
    expect(btns.map((b: { style?: string }) => b.style)).toEqual(["primary", "danger"]);
    fake.interactive({ type: "block_actions", user: { id: FRIEND }, channel: { id: "C1" }, actions: [{ action_id: btns[0].action_id }] });
    await waitFor(() => fake.callsOf("chat.postEphemeral")[0]);
    const id = fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "C1" }, actions: [{ action_id: btns[0].action_id }] });
    expect(await p).toBe(0);
    expect(fake.acks).toContain(id);
    expect(fake.callsOf("chat.update").at(-1)!.body.text).toContain("✅ Allow");
  });

  test("timeout resolves null and updates the message", async () => {
    expect(await adapter.askChoice({ platform: "slack", chatId: "C1" }, { title: "Q", options: ["a"], approverIds: [FRIEND], timeoutMs: 80 })).toBeNull();
    expect(fake.callsOf("chat.update").at(-1)!.body.text).toContain("Timed out");
  });

  test("signal abort (settled elsewhere): resolves null and marks the message cancelled", async () => {
    const ac = new AbortController();
    const p = adapter.askChoice({ platform: "slack", chatId: "C1" }, { title: "Q", options: ["a"], approverIds: [], timeoutMs: 0, signal: ac.signal });
    await Bun.sleep(50);
    ac.abort();
    expect(await p).toBeNull();
    await waitFor(() => fake.callsOf("chat.update").some((c) => /Cancelled/.test(String(c.body?.text))));
  });

  test("timeoutMs 0 (approval.timeoutSec 0) never times out", async () => {
    let settled = false;
    const p = adapter.askChoice({ platform: "slack", chatId: "C1" }, { title: "Q", options: ["a"], approverIds: [FRIEND], timeoutMs: 0 });
    void p.then(() => { settled = true; });
    await Bun.sleep(150);
    expect(settled).toBe(false);
    expect(fake.callsOf("chat.update").some((c) => /Timed out/.test(String(c.body?.text)))).toBe(false);
    await adapter.stop();
    expect(await p).toBeNull();
  });
});

describe("agent mode (docs §19.5)", () => {
  let agent: SlackAdapter;
  let got: InboundMessage[];
  let stops: string[];
  beforeEach(async () => {
    agent = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER],
        agent: { enabled: true, suggestedPrompts: [{ title: "Today", message: "What happened today?" }] } }))) as SlackAdapter;
    got = []; stops = [];
    await agent.start({ message: (m) => got.push(m), interrupt: (k) => stops.push(k) });
  });
  afterEach(async () => { await agent.stop(); });
  const dm = (text: string, extra: Record<string, unknown> = {}) =>
    ({ type: "message", user: OWNER, text, channel: "DOWN", channel_type: "im", ts: `1700100${n++}.000100`, ...extra });

  test("each DM thread is a session; a top-level message starts one, named after its first line", async () => {
    const first = dm("Plan the Q3 offsite\nwith budget");
    fake.event(first);
    fake.event(dm("and hotels?", { thread_ts: first.ts }));
    fake.event(dm("unrelated"));
    await waitFor(() => got.length === 3);
    expect(got[0]!.channelKey).toBe(`slack:dm:${OWNER}:${first.ts}`);
    expect(got[0]!.replyTarget).toMatchObject({ chatId: "DOWN", threadId: first.ts });
    expect(got[1]!.channelKey).toBe(got[0]!.channelKey);
    expect(got[2]!.channelKey).not.toBe(got[0]!.channelKey);
    // Named once the session exists: after the bot set its status there (Slack refuses it before).
    await Bun.sleep(30);
    expect(fake.callsOf("agents.sessions.rename")).toHaveLength(0);
    await agent.turnState(got[0]!.replyTarget, "working");
    expect(fake.callsOf("agents.sessions.rename").map((c) => c.body)).toEqual([{ channel_id: "DOWN", thread_ts: first.ts, title: "Plan the Q3 offsite" }]);
    await agent.turnState(got[1]!.replyTarget, "idle"); // same session: not again
    await agent.turnState(got[2]!.replyTarget, "working");
    expect(fake.callsOf("agents.sessions.rename")).toHaveLength(2);
    // Keys round-trip.
    expect(agent.channelKeyForTarget(agent.parseTarget(got[0]!.channelKey)!)).toBe(got[0]!.channelKey);
  });

  test("a session the user renamed keeps its title", async () => {
    const m = dm("x");
    fake.event({ type: "agent_session_title_changed", channel: "DOWN", thread_ts: m.ts, title: "Mine", user: OWNER });
    await Bun.sleep(50);
    fake.event(m);
    await waitFor(() => got.length === 1);
    await agent.turnState(got[0]!.replyTarget, "working");
    expect(fake.callsOf("agents.sessions.rename")).toHaveLength(0);
  });

  test("turn state → session status (deduplicated), the stop button → interrupt", async () => {
    const t = { platform: "slack", chatId: "DOWN", threadId: "1.5" };
    await agent.turnState(t, "working");
    await agent.turnState(t, "working");
    await agent.turnState(t, "waiting");
    await agent.turnState(t, "idle");
    await agent.turnState({ platform: "slack", chatId: "DOWN" }, "working"); // no thread: no session
    expect(fake.callsOf("agents.sessions.setStatus").map((c) => c.body)).toEqual([
      { channel_id: "DOWN", thread_ts: "1.5", status: "processing" },
      { channel_id: "DOWN", thread_ts: "1.5", status: "suspended" },
      { channel_id: "DOWN", thread_ts: "1.5", status: "active" },
    ]);
    fake.event({ type: "agent_session_stopped", channel: "DOWN", thread_ts: "1.5", user: OWNER, streaming_message_ts: [] });
    await waitFor(() => stops.length === 1);
    expect(stops).toEqual([`slack:dm:${OWNER}:1.5`]);
  });

  test("suggested prompts when the Messages tab opens (once, without thread_ts); what the user looks at goes to the agent", async () => {
    fake.event({ type: "app_home_opened", user: OWNER, channel: "DOWN", tab: "messages" });
    fake.event({ type: "app_home_opened", user: OWNER, channel: "DOWN", tab: "messages" });
    fake.event({ type: "app_home_opened", user: OWNER, channel: "DOWN", tab: "home" });
    await waitFor(() => fake.callsOf("assistant.threads.setSuggestedPrompts").length === 1);
    await Bun.sleep(50);
    expect(fake.callsOf("assistant.threads.setSuggestedPrompts")).toHaveLength(1);
    expect(fake.callsOf("assistant.threads.setSuggestedPrompts")[0]!.body).toEqual({ channel_id: "DOWN", prompts: [{ title: "Today", message: "What happened today?" }] });
    fake.event({ type: "app_context_changed", user: OWNER, context: { entities: [{ type: "slack#/types/channel_id", value: "CGEN", team_id: "T1" }] } });
    await Bun.sleep(50);
    fake.event(dm("summarise this"));
    await waitFor(() => got.length === 1);
    expect(got[0]!.contextLines).toEqual(["[Slack: the user is looking at CGEN]"]);
  });

  test("without agent mode, DMs stay one session and turnState does nothing", async () => {
    await adapter.turnState({ platform: "slack", chatId: "D1", threadId: "1.5" }, "working");
    expect(fake.callsOf("agents.sessions.setStatus")).toHaveLength(0);
    expect(adapter.channelKeyForTarget({ platform: "slack", chatId: "dm:U1", threadId: "1.5" })).toBe("slack:dm:U1");
  });
});

describe("agent mode: who may stop what", () => {
  test("the stop button counts only in a DM, from a user we accept; channel threads get no session status", async () => {
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER], agent: { enabled: true } }))) as SlackAdapter;
    const stops: string[] = [];
    await a.start({ message: () => {}, interrupt: (k) => stops.push(k) });
    fake.event({ type: "agent_session_stopped", channel: "C1", thread_ts: "1.5", user: OWNER, streaming_message_ts: [] });
    fake.event({ type: "agent_session_stopped", channel: "DX", thread_ts: "1.5", user: STRANGER, streaming_message_ts: [] });
    fake.event({ type: "agent_session_stopped", channel: "DOWN", thread_ts: "1.5", user: OWNER, streaming_message_ts: [] });
    await waitFor(() => stops.length === 1);
    await Bun.sleep(50);
    expect(stops).toEqual([`slack:dm:${OWNER}:1.5`]);
    await a.turnState({ platform: "slack", chatId: "C1", threadId: "1.5" }, "working");
    expect(fake.callsOf("agents.sessions.setStatus")).toHaveLength(0);
    await a.stop();
  });
});

describe("agent mode: native streaming", () => {
  test("only in agent-mode DM threads; append, stop keeps the session's status; a user stop ends it", async () => {
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER], agent: { enabled: true } }))) as SlackAdapter;
    await a.start({ message: () => {} });
    expect(await a.openStream({ platform: "slack", chatId: "C1", threadId: "1.5" }, "x")).toBeUndefined();
    expect(await a.openStream({ platform: "slack", chatId: "DOWN" }, "x")).toBeUndefined();
    expect(await adapter.openStream({ platform: "slack", chatId: "DOWN", threadId: "1.5" }, "x")).toBeUndefined(); // agent mode off

    const t = { platform: "slack", chatId: "DOWN", threadId: "1.5" };
    await a.turnState(t, "working");
    const s = (await a.openStream(t, "Hello"))!;
    expect(fake.callsOf("chat.startStream")[0]!.body).toEqual({ channel: "DOWN", thread_ts: "1.5", markdown_text: "Hello" });
    expect(s.ref).toMatchObject({ chatId: "DOWN", threadId: "1.5" });
    expect(await s.append(" world")).toBe(true);
    await s.stop();
    await s.stop(); // once only
    expect(fake.callsOf("chat.stopStream").map((c) => c.body)).toEqual([{ channel: "DOWN", ts: s.ref.messageId, session_status: "processing" }]);
    expect(await s.append("more")).toBe(false);

    const s2 = (await a.openStream(t, "Again"))!;
    fake.flags.appendError = "stopped_by_user";
    expect(await s2.append(" and")).toBe(false);
    await s2.stop();
    expect(fake.callsOf("chat.stopStream")).toHaveLength(1); // Slack already ended it
    fake.flags.appendError = "";

    expect(s2.limit).toBe(11_500);

    // Task cards: same gate, chunks only, updates by id.
    expect(await a.openTaskStream({ platform: "slack", chatId: "C1", threadId: "1.5" }, { id: "a", title: "x", status: "in_progress" })).toBeUndefined();
    const k = (await a.openTaskStream(t, { id: "tool1", title: "Bash:  ls\n -la", status: "in_progress" }))!;
    expect(fake.callsOf("chat.startStream").at(-1)!.body).toEqual({ channel: "DOWN", thread_ts: "1.5", task_display_mode: "timeline",
      chunks: [{ type: "task_update", id: "tool1", title: "Bash: ls -la", status: "in_progress" }] });
    expect(await k.task({ id: "tool1", title: "Bash: ls -la", status: "complete", output: "3 files" })).toBe(true);
    expect(fake.callsOf("chat.appendStream").at(-1)!.body.chunks).toEqual([{ type: "task_update", id: "tool1", title: "Bash: ls -la", status: "complete", output: "3 files" }]);
    await k.stop();
    expect(fake.callsOf("chat.stopStream").at(-1)!.body).toEqual({ channel: "DOWN", ts: k.ref.messageId, session_status: "processing" });

    const s3 = (await a.openStream(t, "x".repeat(11_000)))!;
    expect(await s3.append("y".repeat(600))).toBe(false); // would pass 12,000: stopped instead
    expect(fake.callsOf("chat.stopStream")).toHaveLength(3); // s, the task stream, s3
    await a.stop();
  });
});

describe("scope check at start", () => {
  test("warns about scopes missing for what is turned on; silent when Slack lists none", async () => {
    const { scopeWarnings } = await import("../src/adapter.ts");
    expect(scopeWarnings(null, true)).toEqual([]);
    expect(scopeWarnings("chat:write,files:write,reactions:write", false)).toEqual([]);
    const w = scopeWarnings("chat:write,files:write,reactions:write,im:history", true);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("assistant:write");
  });
});

describe("Slack's expansion of markdown blocks", () => {
  test("markdownBlockCount: headings, rules and tables are blocks; what lies between is one", async () => {
    const { markdownBlockCount } = await import("../src/blocks.ts");
    expect(markdownBlockCount("one\n\ntwo")).toBe(1);
    expect(markdownBlockCount("one\n\n- a\n- b\n\n```\n# not a heading\n```\n\n> q")).toBe(1);
    expect(markdownBlockCount("one\n\n---\n\ntwo")).toBe(3);
    expect(markdownBlockCount("# A\n\n## B\n\n### C")).toBe(3);
    expect(markdownBlockCount("one\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\ntwo")).toBe(3);
    expect(markdownBlockCount(Array.from({ length: 25 }, (_, i) => `## H${i}\n\npara ${i}`).join("\n\n"))).toBe(50);
  });

  test("many short sections are split across messages at headings, ≤ 50 blocks each after expansion", async () => {
    const { markdownToSlackMessages, markdownBlockCount } = await import("../src/blocks.ts");
    const md = Array.from({ length: 60 }, (_, i) => `## Section ${i}\n\nText ${i}.\n\n- a\n- b`).join("\n\n");
    const { messages } = markdownToSlackMessages(md);
    expect(messages.length).toBe(3);
    for (const m of messages) {
      expect(m.blocks.every((b) => b.type === "markdown")).toBe(true);
      expect(m.blocks).toHaveLength(1);
      expect(markdownBlockCount(String(m.blocks[0]!.text))).toBeLessThanOrEqual(50);
      expect(String(m.blocks[0]!.text).startsWith("## Section")).toBe(true);
      expect(Object.keys(m.blocks[0]!)).toEqual(["type", "text"]);
    }
    expect(messages.map((m) => m.blocks[0]!.text).join("\n\n")).toBe(md);
  });
});

describe("a message Slack finds too big", () => {
  test("msg_blocks_too_long → the same blocks in two (or more) messages, not plain text", async () => {
    fake.flags.maxBlockChars = 900;
    try {
      const md = Array.from({ length: 8 }, (_, i) => `## Part ${i}\n\n${"word ".repeat(30)}`).join("\n\n") + "\n\n| a | b |\n|---|---|\n| 1 | 2 |";
      await adapter.send({ platform: "slack", chatId: "C1" }, md);
      const posts = fake.callsOf("chat.postMessage");
      const okPosts = posts.filter((c) => JSON.stringify(c.body.blocks ?? []).length <= 900);
      expect(okPosts.length).toBeGreaterThanOrEqual(3);
      expect(okPosts.every((c) => Array.isArray(c.body.blocks) && c.body.blocks.length > 0)).toBe(true); // never plain text
      const md2 = okPosts.flatMap((c) => c.body.blocks).filter((b: any) => b.type === "markdown").map((b: any) => b.text).join("\n\n");
      for (let i = 0; i < 8; i++) expect(md2).toContain(`## Part ${i}`);
      expect(okPosts.some((c) => c.body.blocks.some((b: any) => b.type === "table"))).toBe(true);
    } finally { fake.flags.maxBlockChars = Infinity; }
  });
});

describe("agent mode options: feedback, streaming, tasks", () => {
  const make = async (agent: Record<string, unknown>, sink: Partial<import("@uniqlaw/core").InboundSink> = {}) => {
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER], agent: { enabled: true, ...agent } }))) as SlackAdapter;
    await a.start({ message: () => {}, ...sink });
    return a;
  };
  const ref = { platform: "slack", chatId: "DOWN", messageId: "5.5", threadId: "1.5" };

  test("feedback on: the turn's reply gets its blocks again plus feedback buttons; a click is reported and acknowledged", async () => {
    const got: { key: string; f: unknown }[] = [];
    const a = await make({ feedback: true }, { feedback: (key, f) => got.push({ key, f }) });
    await a.finishReply(ref, "**Done.**\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    const u = fake.callsOf("chat.update").at(-1)!.body;
    expect(u).toMatchObject({ channel: "DOWN", ts: "5.5" });
    expect(u.blocks.map((b: { type: string }) => b.type)).toEqual(["markdown", "table", "context_actions"]);
    expect(u.blocks[2].elements[0]).toMatchObject({ type: "feedback_buttons", positive_button: { value: "positive" }, negative_button: { value: "negative" } });
    // Not outside DM threads, nor for a reply over one message.
    await a.finishReply({ platform: "slack", chatId: "C1", messageId: "6.6", threadId: "1.5" }, "x");
    await a.finishReply(ref, "x".repeat(30_000));
    expect(fake.callsOf("chat.update")).toHaveLength(1);

    fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "DOWN" }, container: { type: "message", message_ts: "5.5", channel_id: "DOWN" },
      message: { ts: "5.5", thread_ts: "1.5" }, actions: [{ type: "feedback_buttons", action_id: "uq_feedback", value: "negative" }] });
    fake.interactive({ type: "block_actions", user: { id: "UNOBODY" }, channel: { id: "DOWN" }, message: { ts: "5.5", thread_ts: "1.5" },
      actions: [{ type: "feedback_buttons", action_id: "uq_feedback", value: "positive" }] });
    await waitFor(() => fake.callsOf("chat.postEphemeral").length >= 1);
    await Bun.sleep(30);
    expect(got).toEqual([{ key: `slack:dm:${OWNER}:1.5`, f: { positive: false, messageId: "5.5", userId: OWNER } }]);
    expect(fake.callsOf("chat.postEphemeral")).toHaveLength(1);
    await a.stop();
  });

  test("feedback off (the default): nothing added", async () => {
    const a = await make({});
    await a.finishReply(ref, "Done.");
    expect(fake.callsOf("chat.update")).toHaveLength(0);
    await a.stop();
  });

  test("streaming: edit → no native stream; tasks: plan → plan display, off → no task stream", async () => {
    const t = { platform: "slack", chatId: "DOWN", threadId: "1.5" };
    const e = await make({ streaming: "edit", tasks: "plan" });
    expect(await e.openStream(t, "x")).toBeUndefined();
    await e.openTaskStream(t, { id: "a", title: "x", status: "in_progress" });
    expect(fake.callsOf("chat.startStream").at(-1)!.body.task_display_mode).toBe("plan");
    await e.stop();
    const o = await make({ tasks: "off" });
    expect(await o.openTaskStream(t, { id: "a", title: "x", status: "in_progress" })).toBeUndefined();
    await o.stop();
  });
});

describe("agent mode in channel threads (agent.channels)", () => {
  const make = async (channels: boolean, mode = "thread-per-message", sink: Partial<import("@uniqlaw/core").InboundSink> = {}) => {
    const got: InboundMessage[] = [];
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER],
        defaultMode: mode, agent: { enabled: true, channels } }))) as SlackAdapter;
    await a.start({ message: (m) => got.push(m), ...sink });
    return { a, got };
  };
  const mention = (ts: string) => ({ type: "message", user: OWNER, text: `<@${fake.botUserId}> hi`, channel: "C1", channel_type: "channel", ts });

  test("a thread-per-message channel thread streams with the asker as recipient, shows status, and its stop button works", async () => {
    const stops: string[] = [];
    const { a, got } = await make(true, "thread-per-message", { interrupt: (k) => stops.push(k) });
    fake.event(mention("1700300001.000100"));
    await waitFor(() => got.length === 1);
    const t = got[0]!.replyTarget;
    await a.turnState(t, "working");
    expect(fake.callsOf("agents.sessions.setStatus").at(-1)!.body).toEqual({ channel_id: "C1", thread_ts: "1700300001.000100", status: "processing" });
    const s = (await a.openStream(t, "Hi"))!;
    expect(fake.callsOf("chat.startStream").at(-1)!.body).toEqual({ channel: "C1", thread_ts: "1700300001.000100", markdown_text: "Hi",
      recipient_user_id: OWNER, recipient_team_id: "T0TEAM" });
    await s.stop();
    await a.openTaskStream(t, { id: "x", title: "Bash: ls", status: "in_progress" });
    expect(fake.callsOf("chat.startStream").at(-1)!.body).toMatchObject({ recipient_user_id: OWNER, task_display_mode: "timeline" });
    fake.event({ type: "agent_session_stopped", channel: "C1", thread_ts: "1700300001.000100", user: OWNER, streaming_message_ts: [] });
    fake.event({ type: "agent_session_stopped", channel: "C1", thread_ts: "1700300001.000100", user: "UNOBODY", streaming_message_ts: [] });
    await waitFor(() => stops.length === 1);
    await Bun.sleep(30);
    expect(stops).toEqual(["slack:C1:1700300001.000100"]);
    await a.stop();
  });

  test("off by default, and never for a channel in channel mode", async () => {
    for (const [on, mode] of [[false, "thread-per-message"], [true, "channel"]] as const) {
      const stops: string[] = [];
      const { a, got } = await make(on, mode, { interrupt: (k) => stops.push(k) });
      fake.event(mention(`17003000${on ? 2 : 3}.000100`));
      await waitFor(() => got.length === 1);
      const t = { ...got[0]!.replyTarget, threadId: got[0]!.replyTarget.threadId ?? "1.1" };
      expect(await a.openStream(t, "Hi")).toBeUndefined();
      await a.turnState(t, "working");
      fake.event({ type: "agent_session_stopped", channel: "C1", thread_ts: t.threadId, user: OWNER, streaming_message_ts: [] });
      await Bun.sleep(30);
      expect(stops).toEqual([]);
      await a.stop();
    }
    expect(fake.callsOf("agents.sessions.setStatus")).toHaveLength(0);
  });
});

describe("suggested replies and agent titles", () => {
  test("buttons under the reply; a click is the user's next message and the buttons give way to the choice", async () => {
    const ref = await adapter.send({ platform: "slack", chatId: "C1", threadId: "1.5" }, "Done. What next?");
    await adapter.finishReply(ref!, "Done. What next?", { replies: ["Run the tests", "Open a PR"] });
    const u = fake.callsOf("chat.update").at(-1)!.body;
    const actions = u.blocks.at(-1);
    expect(actions).toMatchObject({ type: "actions", block_id: "uq_replies" });
    expect(actions.elements.map((e: any) => [e.action_id, e.text.text, e.value])).toEqual([["uq_reply:0", "Run the tests", "Run the tests"], ["uq_reply:1", "Open a PR", "Open a PR"]]);
    expect(u.blocks.some((b: any) => b.type === "context_actions")).toBe(false); // no feedback outside agent mode

    inbox.length = 0;
    fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "C1" }, action_ts: "1700400000.000001",
      message: { ts: ref!.messageId, thread_ts: "1.5", text: "Done. What next?", blocks: [{ type: "markdown", text: "Done. What next?" }, actions] },
      actions: [{ type: "button", action_id: "uq_reply:1", value: "Open a PR", action_ts: "1700400000.000001" }] });
    await waitFor(() => inbox.length === 1);
    expect(inbox[0]).toMatchObject({ text: "Open a PR", sender: { id: OWNER }, addressed: true, replyTarget: { chatId: "C1", threadId: "1.5" } });
    const after = fake.callsOf("chat.update").at(-1)!.body;
    expect(after.blocks.map((b: any) => b.type)).toEqual(["markdown", "context"]);
    expect(after.blocks[1].elements[0].text).toContain("→ Open a PR");
  });

  test("a click by someone not allowed is refused", async () => {
    inbox.length = 0;
    fake.interactive({ type: "block_actions", user: { id: STRANGER }, channel: { id: "C1" }, action_ts: "1700400001.000001",
      message: { ts: "9.9", blocks: [] }, actions: [{ type: "button", action_id: "uq_reply:0", value: "x" }] });
    await waitFor(() => fake.callsOf("chat.postEphemeral").length === 1);
    expect(inbox).toHaveLength(0);
  });

  test("a reply over one message: the buttons get a message of their own", async () => {
    const ref = { platform: "slack", chatId: "C1", messageId: "5.5", threadId: "1.5" };
    await adapter.finishReply(ref, "x".repeat(30_000), { replies: ["More"] });
    expect(fake.callsOf("chat.update")).toHaveLength(0);
    const p = fake.callsOf("chat.postMessage").at(-1)!.body;
    expect(p).toMatchObject({ channel: "C1", thread_ts: "1.5", text: "Suggested replies" });
    expect(p.blocks[0].type).toBe("actions");
  });

  test("setTitle names an agent session, keeps a title the user set, and refuses elsewhere", async () => {
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER], agent: { enabled: true } }))) as SlackAdapter;
    await a.start({ message: () => {} });
    expect(await a.setTitle({ platform: "slack", chatId: "DOWN", threadId: "1.5" }, "Offsite plan")).toBeUndefined();
    expect(fake.callsOf("agents.sessions.rename").at(-1)!.body).toEqual({ channel_id: "DOWN", thread_ts: "1.5", title: "Offsite plan" });
    fake.event({ type: "agent_session_title_changed", channel: "DOWN", thread_ts: "2.5", title: "Mine", user: OWNER });
    await Bun.sleep(30);
    expect(await a.setTitle({ platform: "slack", chatId: "DOWN", threadId: "2.5" }, "X")).toMatch(/user named/);
    expect(await a.setTitle({ platform: "slack", chatId: "C1", threadId: "1.5" }, "X")).toMatch(/no title/);
    expect(await adapter.setTitle({ platform: "slack", chatId: "DOWN", threadId: "1.5" }, "X")).toMatch(/no title/); // agent mode off
    expect(fake.callsOf("agents.sessions.rename")).toHaveLength(1);
    await a.stop();
  });
});

test("sessionPrompt: agent sessions are told to title (DMs) and to offer next steps; other chats get nothing", async () => {
  expect(adapter.sessionPrompt("slack:dm:U111:1.5", ["chat_title", "suggest_replies"])).toBeUndefined(); // agent mode off
  const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
    plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER],
      channels: { CT: { mode: "thread-per-message" } }, agent: { enabled: true, channels: true } }))) as SlackAdapter;
  const dmp = a.sessionPrompt("slack:dm:U111:1.5", ["chat_title", "suggest_replies"])!;
  expect(dmp).toContain("`chat_title`");
  expect(dmp).toContain("`suggest_replies`");
  const ch = a.sessionPrompt("slack:CT:1.5", ["chat_title", "suggest_replies"])!;
  expect(ch).not.toContain("chat_title");
  expect(ch).toContain("suggest_replies");
  expect(a.sessionPrompt("slack:dm:U111:1.5", [])).not.toContain("suggest_replies");
  expect(a.sessionPrompt("slack:C1", ["suggest_replies"])).toBeUndefined();
  expect(a.sessionPrompt("slack:C1:1.5", ["suggest_replies"])).toBeUndefined(); // channel mode, not thread-per-message
});

test("askQuestions: one form (radio / checkboxes + Submit); submit reads the state, asks for what is missing, then closes", async () => {
  const p = adapter.askQuestions({ platform: "slack", chatId: "C1", threadId: "1.5" }, { approverIds: [OWNER], timeoutMs: 0, questions: [
    { question: "Which DB?", header: "DB", options: [{ label: "Postgres", description: "server" }, { label: "SQLite" }] },
    { question: "Which extras?", options: [{ label: "Tests" }, { label: "CI" }], multiSelect: true },
  ] });
  await waitFor(() => fake.callsOf("chat.postMessage").length === 1);
  const post = fake.callsOf("chat.postMessage")[0]!.body;
  expect(post.thread_ts).toBe("1.5");
  expect(post.blocks.map((b: any) => b.accessory?.type ?? b.type)).toEqual(["section", "radio_buttons", "input", "checkboxes", "input", "actions"]);
  expect(post.blocks[1].accessory.options[0]).toEqual({ text: { type: "plain_text", text: "Postgres" }, value: "0", description: { type: "plain_text", text: "server" } });
  const a0 = post.blocks[1].accessory.action_id, a1 = post.blocks[3].accessory.action_id, submit = post.blocks[5].elements[0].action_id;
  const o1 = post.blocks[4].element.action_id;
  expect(post.blocks[5].elements[1].text.text).toBe("💬 Chat about this");
  const ts = "1"; // the form is found by its token, not the message ts
  const click = (user: string, values: Record<string, unknown>) => fake.interactive({ type: "block_actions", user: { id: user }, channel: { id: "C1" },
    message: { ts, thread_ts: "1.5" }, state: { values }, actions: [{ type: "button", action_id: submit }] });
  // Picking a radio option is only a state change.
  fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "C1" }, message: { ts }, actions: [{ type: "radio_buttons", action_id: a0 }] });
  click(STRANGER, {});
  click(OWNER, { "q:0": { [a0]: { type: "radio_buttons", selected_option: { value: "1" } } } });
  await waitFor(() => fake.callsOf("chat.postEphemeral").length === 2);
  expect(fake.callsOf("chat.postEphemeral").map((c) => c.body.text)).toEqual(["You are not allowed to answer this", "Please answer: Which extras?"]);
  click(OWNER, { "q:0": { [a0]: { type: "radio_buttons", selected_option: { value: "1" } } },
    "q:1": { [a1]: { type: "checkboxes", selected_options: [{ value: "0" }, { value: "1" }] } }, "o:1": { [o1]: { type: "plain_text_input", value: " Docs " } } });
  expect(await p).toEqual({ "Which DB?": "SQLite", "Which extras?": "Tests, CI, Docs" });
  const done = fake.callsOf("chat.update").at(-1)!.body;
  expect(done.blocks[0].text.text).toContain("→ *SQLite*");
  expect(done.blocks.at(-1).type).toBe("context");
});

test("askQuestions: aborted → null and the form says so", async () => {
  const ac = new AbortController();
  const p = adapter.askQuestions({ platform: "slack", chatId: "C1" }, { approverIds: [], timeoutMs: 0, signal: ac.signal,
    questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] });
  await waitFor(() => fake.callsOf("chat.postMessage").length === 1);
  ac.abort();
  expect(await p).toBeNull();
  expect(fake.callsOf("chat.update").at(-1)!.body.text).toContain("Cancelled");
});

test("askQuestions: typed text answers a one-choice question on its own; Chat about this resolves \"chat\"", async () => {
  const q = [{ question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
  const p1 = adapter.askQuestions({ platform: "slack", chatId: "C1" }, { approverIds: [OWNER], timeoutMs: 0, questions: q });
  await waitFor(() => fake.callsOf("chat.postMessage").length === 1);
  let b = fake.callsOf("chat.postMessage")[0]!.body.blocks;
  fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "C1" }, message: { ts: "1" }, actions: [{ type: "button", action_id: b.at(-1).elements[0].action_id }],
    state: { values: { "q:0": { [b[1].accessory.action_id]: { selected_option: { value: "0" } } }, "o:0": { [b[2].element.action_id]: { value: "DuckDB" } } } } });
  expect(await p1).toEqual({ "Which DB?": "DuckDB" });

  const p2 = adapter.askQuestions({ platform: "slack", chatId: "C1" }, { approverIds: [OWNER], timeoutMs: 0, questions: q });
  await waitFor(() => fake.callsOf("chat.postMessage").length === 2);
  b = fake.callsOf("chat.postMessage")[1]!.body.blocks;
  fake.interactive({ type: "block_actions", user: { id: OWNER }, channel: { id: "C1" }, message: { ts: "2" }, actions: [{ type: "button", action_id: b.at(-1).elements[1].action_id }] });
  expect(await p2).toBe("chat");
  expect(fake.callsOf("chat.update").at(-1)!.body.text).toContain("chose to talk about it");
});

test("tasks: status → tool calls go to the session's loading text (latest wins), not a message; other modes don't take them", async () => {
  const make = async (tasks: string) => {
    const a = (await plugin.create({ log: silentLogger, instanceId: "t", projectDir: dir, stateDir: dir, timezone: "UTC" },
      plugin.configSchema.parse({ appToken: "xapp-test", botToken: "xoxb-test", webApiBase: fake.webApiBase, allowedUserIds: [OWNER], agent: { enabled: true, tasks } }))) as SlackAdapter;
    await a.start({ message: () => {} });
    return a;
  };
  const t = { platform: "slack", chatId: "DOWN", threadId: "1.5" };
  const a = await make("status");
  expect(await a.showActivity(t, "Bash: ls")).toBe(true);
  expect(await a.showActivity(t, "Read: a.md")).toBe(true);
  expect(await a.showActivity(t, "Read:   b.md")).toBe(true);
  await waitFor(() => fake.callsOf("agents.sessions.setStatus").length === 2);
  await Bun.sleep(30);
  expect(fake.callsOf("agents.sessions.setStatus").map((c) => c.body)).toEqual([
    { channel_id: "DOWN", thread_ts: "1.5", status: "processing", loading_messages: ["Bash: ls"] },
    { channel_id: "DOWN", thread_ts: "1.5", status: "processing", loading_messages: ["Read: b.md"] },
  ]);
  expect(await a.openTaskStream(t, { id: "x", title: "x", status: "in_progress" })).toBeUndefined();
  expect(await a.showActivity({ platform: "slack", chatId: "C1", threadId: "1.5" }, "x")).toBe(false); // not a session
  await a.stop();
  const b = await make("timeline");
  expect(await b.showActivity(t, "Bash: ls")).toBe(false);
  await b.stop();
});

describe("bold next to CJK or full-width text", () => {
  test("a space goes outside ** where it touches a non-ASCII character (or a letter, when the span's edge is punctuation)", async () => {
    const { fixEmphasis } = await import("../src/format.ts");
    expect(fixEmphasis("**重點：**文字")).toBe("**重點：** 文字");
    expect(fixEmphasis("請看**「重點」**內容")).toBe("請看 **「重點」** 內容");
    expect(fixEmphasis("9B **23.8%**（fnb 85.2%）")).toBe("9B **23.8%** （fnb 85.2%）");
    expect(fixEmphasis("至：**https://x.tools**（13）")).toBe("至： **https://x.tools** （13）");
    expect(fixEmphasis("價格**$5**元")).toBe("價格 **$5** 元");
    expect(fixEmphasis("a**(b)**c")).toBe("a **(b)** c");
    // Already fine (whitespace, ASCII punctuation, line edges), a link, or code: untouched.
    for (const ok of ["**bold:** text", "這是 **重點** 。", "**重點**", "(**x**)", "- **run plan**\n- b", "**Jev (1.14)** x", "a **b**c", "請看**[文件](https://example.com)**內容",
      "``` ` **重點：**文字 ```", "`` ` **重點：**文字 ``", "x\n\n    **重點：**文字\n", "````\n**重點：**文字\n```\n**重點：**文字\n````", "~~~\n**重點：**文字\n~~~", "`**重點：**文字`"]) expect(fixEmphasis(ok)).toBe(ok);
    expect(fixEmphasis("- a\n    **重點：**文字")).toBe("- a\n    **重點：** 文字");
    expect(fixEmphasis("`x` **重點：**文字")).toBe("`x` **重點：** 文字");
    const once = fixEmphasis("**重點：**文字"); expect(fixEmphasis(once)).toBe(once);
  });
});
