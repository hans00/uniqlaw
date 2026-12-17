// What the window shows, from the node's status and the chats (view.ts).
import { expect, test } from "bun:test";
import type { NodeStatus } from "../src/client.ts";
import { addEntries, emptyChat } from "../src/model.ts";
import { buildView, dayLabel, previewText, timeText, type AppView } from "../src/view.ts";

const now = new Date(2026, 11, 16, 10, 0);
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
const status = (over: Partial<NodeStatus> = {}): NodeStatus => ({
  main: "http://a", computer: "studio", linked: true, access: "connected",
  links: [
    { id: "", main: "http://a", computer: "studio", linked: true, access: "connected", identity: { name: "小默", emoji: "🐱" } },
    { id: "k2", main: "https://ops.example.com/i/ops", computer: "studio", linked: false, access: "disconnected" },
  ],
  workers: [
    { name: "build", profile: "claude", cwd: "/w/p", state: "working", link: "" },
    { name: "ops1", profile: "codex", cwd: "/w/o", state: "idle", link: "k2" },
  ],
  approvals: [{ id: "a1", title: "Run a command", body: "**rm**", options: ["Allow", "Deny"], createdAt: 1, link: "k2" }],
  ...over,
});
const base = (over: Partial<AppView> = {}): AppView => ({ chats: new Map(), current: "", unread: new Map(), avatars: new Map(), busy: false, atLogin: true, pairReset: 0, now, ...over });

test("a chat per main agent, its state on this computer, the newest line and unread replies", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "hi", from: { kind: "human", platform: "console", name: "Desk", id: "computer:desk" } }] } },
    { id: 2, kind: "assistant", text: "**Done**:\n```\nok\n```", at: at(16, 9, 5) },
  ]);
  const v = buildView(base({ status: status(), chats: new Map([["", chat]]), unread: new Map([["k2", 3], ["", 5]]), avatars: new Map([["", "/c/a.png"]]) }));
  expect(v.view).toBe("app");
  expect(v.chats).toEqual([
    { id: "", name: "🐱 小默", avatar: "/c/a.png", preview: "Done: [code]", time: "09:05", unread: 0, state: "connected" },
    { id: "k2", name: "ops.example.com/i/ops", avatar: "", preview: "", time: "", unread: 3, state: "disconnected" },
  ]);
  expect(v.messages.map((m) => [m.kind, m.time])).toEqual([["day", ""], ["me", "09:00"], ["agent", "09:05"]]);
  expect(v.messages[0]).toMatchObject({ key: "day:2026-12-16", text: "Today" });
  expect(v.messages[2]!.who).toBe("🐱 小默");
  // The open chat's own workers and approvals only.
  expect(v.workers.map((w) => w.name)).toEqual(["build"]);
  expect(v.asks).toEqual([]);
  expect(v.headerStatus).toBe("1 worker");
  expect(v.computer).toBe("studio");
});

test("the second chat: access revoked, link down, its approval and workers", () => {
  const v = buildView(base({ status: status(), current: "k2" }));
  expect(v.current).toBe("k2");
  expect(v.access).toBe("disconnected");
  expect(v.linked).toBe(false);
  expect(v.headerStatus).toBe("reconnecting…");
  expect(v.blocked).toBe("Reconnecting…");
  expect(v.asks).toEqual([{ id: "a1", kind: "approval", title: "Run a command", body: "**rm**", options: ["Allow", "Deny"] }]);
  expect(v.workers.map((w) => w.name)).toEqual(["ops1"]);
  // An older server asks the same approval in the chat too: one card. Other questions stay.
  const chat = { ...emptyChat(), choices: [{ id: "c1", title: "Run a command", options: ["Allow", "Deny"] }, { id: "c2", title: "Pick one", options: ["a", "b"] }] };
  expect(buildView(base({ status: status(), current: "k2", chats: new Map([["k2", chat]]) })).asks.map((x) => x.id)).toEqual(["a1", "c2"]);
  // A chat that is gone (unpaired): the first again.
  expect(buildView(base({ status: status(), current: "gone" })).current).toBe("");
});

test("one main agent: everything is its; not paired yet: the pairing page", () => {
  const one = status({ links: [status().links![0]!], approvals: [{ id: "a", title: "t", options: ["ok"], createdAt: 1 }] });
  expect(buildView(base({ status: one })).asks.map((a) => a.id)).toEqual(["a"]);
  const p = buildView(base({ status: { main: "", linked: false, access: "connected", workers: [], approvals: [], paired: false, pairing: { state: "waiting", main: "x", name: "", code: "ABCD-EFGH" } } }));
  expect([p.view, p.pairingCode, p.atLogin]).toEqual(["pair", "ABCD-EFGH", true]);
  const f = buildView(base({ status: { main: "", linked: false, access: "connected", workers: [], approvals: [], paired: false, pairing: { state: "failed", error: "denied" } } }));
  expect([f.pairingCode, f.pairingError]).toEqual(["", "denied"]);
});

test("no daemon: an error, and the chat box off", () => {
  const v = buildView(base({ statusError: "connection refused" }));
  expect(v.error).toBe("UniQlaw isn't running on this computer: connection refused");
  expect(v.blocked).toBe("Not running");
  expect(v.headerStatus).toBe("not running");
});

test("times and previews", () => {
  expect(timeText(at(16, 9, 7), now)).toBe("09:07");
  expect(timeText(at(15, 23), now)).toBe("Yesterday");
  expect(timeText(at(15, 23), now, true)).toBe("Yesterday 23:00");
  expect(timeText(at(12, 8), now)).toBe("Sat");
  expect(timeText(new Date(2026, 0, 2).getTime(), now)).toBe("1/2");
  expect(timeText(new Date(2025, 0, 2).getTime(), now)).toBe("2025/1/2");
  expect(previewText("# Title\n> **bold** `x`\n\n```\ncode\n```")).toBe("Title bold x [code]");
});

const desk = { kind: "human", platform: "console", name: "Desk", id: "computer:desk" };
const one = () => status({ links: [status().links![0]!], approvals: [] });

test("internal messages (other agents, jobs, info notes, answers to them) only when asked for, in the list's preview too", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "hi", from: desk }] } },
    { id: 2, kind: "assistant", text: "hello", at: at(16, 9, 1), meta: { shown: true } },
    { id: 3, kind: "prompt", text: "y", at: at(16, 9, 2), meta: { msgs: [{ at: at(16, 9, 2), text: "build done", from: { kind: "peer", session: "worker:build", mode: "ask" } }] } },
    { id: 4, kind: "tool", text: "Bash ls", at: at(16, 9, 3), meta: { name: "Bash", input: "ls" } },
    // Its answer to the worker went to no chat for people.
    { id: 5, kind: "assistant", text: "thanks, build", at: at(16, 9, 4), meta: { shown: false } },
  ]);
  const hidden = buildView(base({ status: one(), chats: new Map([["", chat]]) }));
  // Tool calls show (as a card); the preview is the newest message, not a tool card or a hidden answer.
  expect(hidden.messages.map((m) => m.kind)).toEqual(["day", "me", "agent", "tools"]);
  expect(hidden.chats[0]!.preview).toBe("hello");
  const all = buildView(base({ status: one(), chats: new Map([["", chat]]), showInternal: true }));
  expect(all.messages.map((m) => m.kind)).toEqual(["day", "me", "agent", "other", "tools", "agent"]);
  expect(all.messages[3]!.who).toBe("worker:build");
  expect(all.chats[0]!.preview).toBe("thanks, build");
});

test("tool calls: one card per run of calls, each call's state and the start of its result", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "tool", text: "Bash ls", at: at(16, 9), meta: { name: "Bash", input: "ls", ok: true, result: `a\n${"x".repeat(500)}` } },
    { id: 2, kind: "tool", text: "Read /etc/x", at: at(16, 9), meta: { name: "Read", input: "/etc/x", ok: false, result: "denied" } },
    { id: 3, kind: "tool", text: "Grep foo", at: at(16, 9), meta: { name: "Grep", input: "foo" } },
    { id: 4, kind: "assistant", text: "done", at: at(16, 9, 1) },
    { id: 5, kind: "tool", text: "WebFetch x", at: at(16, 9, 2), meta: { name: "WebFetch", input: "x" } },
    { id: 6, kind: "turn_end", text: "done", at: at(16, 9, 3), meta: { reason: "done" } },
  ]);
  const v = buildView(base({ status: one(), chats: new Map([["", chat]]) }));
  const tools = v.messages.filter((m) => m.kind === "tools");
  expect(tools.map((m) => m.text)).toEqual(["Used 3 tools", "WebFetch x"]);
  expect(tools[0]!.calls.map((c) => [c.name, c.line, c.state])).toEqual([["Bash", "Bash ls", "ok"], ["Read", "Read /etc/x", "err"], ["Grep", "Grep foo", "ended"]]);
  expect(tools[0]!.calls[0]!.detail.length).toBe(400);
  expect(tools[0]!.calls[1]!.detail).toBe("denied");
  expect(tools[0]!.calls[2]!.detail).toBe("foo");
  // The turn not over yet: running.
  const running = buildView(base({ status: one(), chats: new Map([["", addEntries(emptyChat(), [{ id: 1, kind: "tool", text: "Bash ls", at: at(16, 9), meta: { name: "Bash" } }])]]) }));
  expect(running.messages[1]!.calls[0]!.state).toBe("run");
  expect(tools[0]!.groupStart && tools[0]!.groupEnd).toBe(true);
});

test("date lines between days; a sender's messages within 5 minutes are one group", () => {
  const msg = (id: number, t: number, text: string, from: unknown = desk) => ({ id, kind: "prompt", text, at: t, meta: { msgs: [{ at: t, text, from }] } });
  const chat = addEntries(emptyChat(), [
    msg(1, at(14, 22), "late"),
    msg(2, at(16, 9), "a"), msg(3, at(16, 9, 2), "b"), msg(4, at(16, 9, 10), "c"),
    { id: 5, kind: "assistant", text: "x", at: at(16, 9, 11) }, { id: 6, kind: "assistant", text: "y", at: at(16, 9, 12) },
    msg(7, at(16, 9, 13), "from ann", { kind: "human", platform: "telegram", name: "Ann" }), msg(8, at(16, 9, 13), "from bob", { kind: "human", platform: "telegram", name: "Bob" }),
  ]);
  const v = buildView(base({ status: one(), chats: new Map([["", chat]]) }));
  expect(v.messages.map((m) => [m.kind, m.text, m.groupStart, m.groupEnd])).toEqual([
    ["day", "Monday", true, true],
    ["me", "late", true, true],
    ["day", "Today", true, true],
    ["me", "a", true, false], ["me", "b", false, true], ["me", "c", true, true],
    ["agent", "x", true, false], ["agent", "y", false, true],
    ["other", "from ann", true, true], ["other", "from bob", true, true],
  ]);
  expect(v.messages[0]!.key).toBe("day:2026-12-14");
  expect(dayLabel(at(15, 1), now)).toBe("Yesterday");
  expect(dayLabel(at(2, 1), now)).toBe("December 2");
  expect(dayLabel(new Date(2025, 4, 1).getTime(), now)).toBe("May 1, 2025");
  expect(dayLabel(at(12, 1), now, "zh-TW")).toBe("星期六");
  expect(dayLabel(at(16, 1), now, "ja")).toBe("今日");
});

test("a message's reply: the agent's message names the agent, the person's own says You", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [
      { at: at(16, 9), text: "about that", from: desk, reply: { author: "小默", fromBot: true, snippet: "the plan" } },
      { at: at(16, 9), text: "and this", from: desk, reply: { author: "Desk", fromBot: false, snippet: "my note" } },
      { at: at(16, 9), text: "re", from: { kind: "human", platform: "telegram", name: "Ann" }, reply: { author: "Bob", fromBot: false, snippet: "hey" } },
      { at: at(16, 9), text: "plain", from: desk },
    ] } },
  ]);
  const v = buildView(base({ status: one(), chats: new Map([["", chat]]) }));
  expect(v.messages.slice(1).map((m) => m.reply)).toEqual([
    { who: "🐱 小默", text: "the plan", key: "" }, { who: "You", text: "my note", key: "" }, { who: "Bob", text: "hey", key: "" }, { who: "", text: "", key: "" },
  ]);
});

test("pictures sent from here are drawn from their local file; other files are names", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "", from: desk, files: [{ kind: "image", name: "shot.png" }, { kind: "file", name: "notes.txt" }, { kind: "image", name: "gone.png" }] }] } },
    { id: 2, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "", from: { kind: "human", platform: "telegram", name: "Ann" }, files: [{ kind: "image", name: "shot.png" }] }] } },
  ]);
  const imageOf = (n: string) => (n === "shot.png" ? "/home/me/shot.png" : undefined);
  const v = buildView(base({ status: one(), chats: new Map([["", chat]]), imageOf }));
  expect([v.messages[1]!.images, v.messages[1]!.files]).toEqual([["/home/me/shot.png"], ["notes.txt", "gone.png"]]);
  // Someone else's: not ours to draw.
  expect([v.messages[2]!.images, v.messages[2]!.files]).toEqual([[], ["shot.png"]]);
  expect(v.chats[0]!.preview).toBe("📎 shot.png");
});

test("a worker's session: all of it, its answers too (they go to no chat for people)", () => {
  const w = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "build it", from: { kind: "peer", session: "computer:studio", mode: "ask" } }] } },
    { id: 2, kind: "tool", text: "Bash make", at: at(16, 9, 1), meta: { name: "Bash", ok: true } },
    { id: 3, kind: "assistant", text: "built", at: at(16, 9, 2), meta: { shown: false } },
  ]);
  const v = buildView(base({ status: status(), worker: { name: "build", chat: w } }));
  expect(v.workerView).toEqual({ name: "build", state: "working", detail: "claude · /w/p" });
  expect(v.messages.map((m) => [m.kind, m.who])).toEqual([["day", ""], ["other", "computer:studio"], ["tools", ""], ["agent", "build"]]);
  expect(v.working).toBe(true);
  // Gone from the status: the chat again.
  expect(buildView(base({ status: status({ workers: [] }), worker: { name: "build", chat: w } })).workerView.name).toBe("");
});

test("in the app's language", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(15, 9), meta: { msgs: [{ at: at(15, 9), text: "hi", from: desk }] } },
    { id: 2, kind: "tool", text: "Bash ls", at: at(15, 9), meta: { name: "Bash" } },
    { id: 3, kind: "tool", text: "Bash ls", at: at(15, 9), meta: { name: "Bash" } },
    { id: 4, kind: "turn_end", text: "error", at: at(15, 9), meta: { reason: "error", error: "boom" } },
  ]);
  const v = buildView(base({ status: status(), chats: new Map([["", chat]]), lang: "zh-TW" }));
  expect([v.headerStatus, v.lang]).toEqual(["1 個 worker", "zh-TW"]);
  expect(v.messages.map((m) => m.text)).toEqual(["昨天", "hi", "用了 2 個工具", "這一輪失敗了。 boom"]);
  expect(v.chats[0]!.time).toBe("昨天");
  expect(buildView(base({ status: status(), current: "k2", lang: "ja" })).headerStatus).toBe("再接続中…");
  expect(timeText(at(12, 8), now, false, "zh-TW")).toBe("週六");
});
