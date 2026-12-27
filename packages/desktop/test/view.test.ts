// What the window shows, from the node's status and the chats (view.ts).
import { expect, test } from "bun:test";
import type { NodeStatus } from "../src/client.ts";
import { addEntries, emptyChat } from "../src/model.ts";
import { CANVAS_MAX_HEIGHT, CANVAS_PALETTE, buttonShape, gridColumns } from "../src/app-view.ts";
import { EXTRA_KINDS, ROW_KINDS, appRows, buildView, dayLabel, emptyUi, emptyView, previewText, timeText, type AppUi, type AppView, type RowV } from "../src/view.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPONENT_NAMES, COMPOSITES, MAX_DEPTH, NOT_DRAWN, expand } from "@uniqlaw/console/apps-catalog";
import type { Component, Json } from "@uniqlaw/console/apps-model";
import { AppState, type AppDoc } from "@uniqlaw/console/apps-state";
import { EN, tr } from "../src/i18n.ts";
import { GALLERY_DATA, GALLERY_UI, LIVING_ROOM_DATA, LIVING_ROOM_UI } from "../../console/test/apps-fixtures.ts";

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
    { id: 3, kind: "tool", text: "Read a", at: at(15, 9), meta: { name: "Read" } },
    { id: 4, kind: "turn_end", text: "error", at: at(15, 9), meta: { reason: "error", error: "boom" } },
  ]);
  const v = buildView(base({ status: status(), chats: new Map([["", chat]]), lang: "zh-TW" }));
  expect([v.headerStatus, v.lang]).toEqual(["1 個 worker", "zh-TW"]);
  expect(v.messages.map((m) => m.text)).toEqual(["昨天", "hi", "用了 2 個工具", "這一輪失敗了。 boom"]);
  expect(v.chats[0]!.time).toBe("昨天");
  expect(buildView(base({ status: status(), current: "k2", lang: "ja" })).headerStatus).toBe("再接続中…");
  expect(timeText(at(12, 8), now, false, "zh-TW")).toBe("週六");
});

// ── an app's rows (app-view.ts) ──────────────────────────────────────────────

const appDoc = (ui: Component[], data: Json = {}): AppDoc => ({ id: "g", name: "Gallery", tier: "ui", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:g",
  actions: { press: { type: "agent" }, set: { type: "http" } }, ui: expand(ui), data, seq: 1 });
const drawn = (ui: Component[], data: Json = {}, with_: (u: AppUi) => void = () => {}, lang: "en" | "zh-TW" | "zh-CN" = "en") => {
  const u = emptyUi();
  with_(u);
  return appRows(new AppState(appDoc(ui, data)), u, { t: lang === "en" ? EN : tr(lang), lang, today: "2026-12-26", image: (url) => (url.includes("known") ? "/cache/known.png" : undefined), tile: () => undefined });
};
const rowOf = (rows: RowV[], key: string) => rows.find((r) => r.key === key)!;
type Part = Record<string, Json> & { component: string };
const only = (c: Part, data: Json = {}, with_: (u: AppUi) => void = () => {}) => rowOf(drawn([{ id: "root", component: "Column", children: ["x"] }, { ...c, id: "x" }], data, with_).rows, "x");
/** Every tab, fold and modal of the gallery, so each component is drawn once. */
const galleryRows = (): RowV[] => [0, 1].flatMap((tab) => [undefined, "modal"].flatMap((modal) => drawn(GALLERY_UI, GALLERY_DATA, (u) => { u.tabs.set("tabs", tab); if (modal) u.modal = modal; }).rows));

test("the window's state says nothing about apps until Apps is chosen", () => {
  expect([emptyView().mode, emptyView().apps, emptyView().app.id]).toEqual(["chats", [], ""]);
});

test("every component of the catalog has a row kind, and the window a branch for every kind", () => {
  expect(NOT_DRAWN.desktop).toEqual([]);
  const expected = COMPONENT_NAMES.filter((n) => !COMPOSITES.includes(n) && !NOT_DRAWN.desktop.includes(n));
  expect(expected.filter((n) => !ROW_KINDS[n])).toEqual([]);
  // A2UI's VegaChart is of another catalog, and is drawn as the Canvas its spec comes to.
  expect(Object.keys(ROW_KINDS).filter((n) => !expected.includes(n))).toEqual(["VegaChart"]);
  expect(ROW_KINDS.VegaChart).toBe("canvas");
  // Rows that hold others are drawn by the generated levels (window/build.rs); every other kind is a leaf with a
  // branch of its own in window/ui/apps.slint.
  const rows = [...galleryRows(), ...drawn(LIVING_ROOM_UI, LIVING_ROOM_DATA).rows];
  const holders = new Set(rows.filter((r) => r.holds).map((r) => r.kind));
  expect([...holders].sort()).toEqual(["button", "card", "column", "grid", "list", "modal", "row"]);
  const slint = readFileSync(join(import.meta.dir, "../window/ui/apps.slint"), "utf8");
  const branches = new Set([...slint.matchAll(/n\.kind == "([a-z]+)"/g)].map((m) => m[1]!));
  const kinds = new Set([...Object.values(ROW_KINDS), ...EXTRA_KINDS]);
  expect([...kinds].filter((k) => !holders.has(k) && !branches.has(k))).toEqual([]);
  // The parts of a row that have kinds of their own (a chart's marks, a table's cells, a map's pins…) too.
  const parts = new Set([...slint.matchAll(/it\.kind == "([a-z]+)"/g)].map((m) => m[1]!));
  const partKinds = new Set(rows.flatMap((r) => (r.items ?? []).map((i) => i.kind ?? "")).filter(Boolean));
  expect(partKinds.size).toBeGreaterThan(10);
  expect([...partKinds].filter((k) => !parts.has(k))).toEqual([]);
  // The gallery uses every component; no row has a kind the window doesn't know, and none is a placeholder.
  expect([...new Set(rows.map((r) => r.kind))].filter((k) => !kinds.has(k))).toEqual([]);
  expect(rows.filter((r) => r.kind === "note").map((r) => r.text)).toEqual([]);
  const used = new Set([...expand(GALLERY_UI), ...expand(LIVING_ROOM_UI)].map((c) => c.component));
  expect(expected.filter((n) => !used.has(n))).toEqual([]);
});

test("rows are flat: a holder's children are indexes after it, each saying where it sits", () => {
  const { rows, nodes } = drawn(GALLERY_UI, GALLERY_DATA);
  expect(rows[0]).toMatchObject({ key: "root", kind: "column", holds: true, row: 0, col: 0 });
  rows.forEach((r, i) => { for (const c of r.children ?? []) expect(c).toBeGreaterThan(i); });
  // Every row but the first is some holder's child, once.
  const held = rows.flatMap((r) => r.children ?? []).sort((a, b) => a - b);
  expect(held).toEqual(rows.slice(1).map((_, i) => i + 1));
  // A column puts its children under one another, a row side by side.
  expect(rowOf(rows, "inputs_col").children!.map((c) => [rows[c]!.row, rows[c]!.col]).slice(0, 3)).toEqual([[0, 0], [1, 0], [2, 0]]);
  expect(rowOf(rows, "row").children!.map((c) => [rows[c]!.key, rows[c]!.row, rows[c]!.col])).toEqual([["heading", 0, 0], ["spacer", 0, 1], ["icon", 0, 2], ["button", 0, 3]]);
  // What a person acts on is found again by its row's key.
  expect(nodes.get("button")!.type).toBe("Button");
  expect(rowOf(rows, "heading").text).toBe("Gallery");
  expect(rowOf(rows, "item@[1]").text).toBe("Lamp (2)");
});

test("a Row's free room goes where justify says; a child that stretches takes it instead", () => {
  const ui = (justify: string, more: Component[] = []): Component[] => [{ id: "root", component: "Row", justify, children: ["a", "b", ...more.map((m) => m.id)] },
    { id: "a", component: "Text", text: "A" }, { id: "b", component: "Text", text: "B" }, ...more];
  const cols = (justify: string, more?: Component[]) => { const { rows } = drawn(ui(justify, more)); return rows[0]!.children!.map((c) => (rows[c]!.kind === "spacer" ? "·" : rows[c]!.key)).join(" "); };
  expect(cols("start")).toBe("a b ·");
  expect(cols("end")).toBe("· a b");
  expect(cols("center")).toBe("· a b ·");
  expect(cols("spaceBetween")).toBe("a · b");
  expect(cols("spaceEvenly")).toBe("· a · b ·");
  expect(cols("center", [{ id: "s", component: "Slider", value: 1 }])).toBe("a b s");
  const { rows } = drawn(ui("stretch"));
  expect(rows[0]!.children!.map((c) => rows[c]!.weight)).toEqual([1, 1]);
});

test("Tabs show one tab, an Accordion its open folds, a Modal its content in place of the page", () => {
  const first = drawn(GALLERY_UI, GALLERY_DATA).rows, second = drawn(GALLERY_UI, GALLERY_DATA, (u) => u.tabs.set("tabs", 1)).rows;
  expect(rowOf(first, "tabs#tabs").items!.map((i) => [i.text, i.on])).toEqual([["Inputs", true], ["Shows", false]]);
  expect([!!rowOf(first, "inputs"), !!rowOf(first, "shows"), !!rowOf(second, "inputs"), !!rowOf(second, "shows")]).toEqual([true, false, false, true]);
  expect(rowOf(first, "acc#0")).toMatchObject({ kind: "fold", text: "More", on: true });
  const shut = drawn(GALLERY_UI, GALLERY_DATA, (u) => u.folds.set("acc#0", false)).rows;
  expect([rowOf(shut, "acc#0").on, rowOf(shut, "later")]).toEqual([false, undefined as unknown as RowV]);
  // The modal's trigger is in the page; opened, its content is all there is, under a way back.
  expect(rowOf(first, "modal")).toMatchObject({ kind: "modal", holds: true });
  const open = drawn(GALLERY_UI, GALLERY_DATA, (u) => { u.modal = "modal"; }).rows;
  expect(open.find((r) => r.kind === "close")).toMatchObject({ text: "Back" });
  expect([open.some((r) => r.key === "tabs"), open.length < first.length]).toEqual([false, true]);
});

test("a button that asks first, one that repeats, one whose checks fail", () => {
  const btn = (more: Record<string, Json>, data: Json = {}, with_?: (u: AppUi) => void) => rowOf(drawn([{ id: "root", component: "Column", children: ["x"] },
    { ...more, id: "x", component: "Button", child: "t", action: { event: { name: "press" } } }, { id: "t", component: "Text", text: "Go" }], data, with_).rows, "x");
  expect(btn({})).toMatchObject({ kind: "button", holds: true, label: "Go", enabled: true });
  expect(btn({ repeat: true }).flag).toBe(true);
  expect(btn({ confirm: "Sure?" }, {}, (u) => u.asking.add("x"))).toMatchObject({ kind: "confirm", text: "Sure?", label: "Yes", unit: "Cancel" });
  expect(btn({ "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/name" } } }, message: "Name is needed" }] }, { name: "" }).enabled).toBe(false);
});

test("inputs: what was typed is shown until it is taken, with the hint of how to write it", () => {
  expect(only({ component: "TextField", label: "Name", value: { "@path": "/n" } }, { n: "Ada" })).toMatchObject({ kind: "field", label: "Name", text: "Ada" });
  expect(only({ component: "DateTimeInput", value: "2026-12-26T08:30:00Z", enableDate: true, enableTime: false })).toMatchObject({ kind: "datetime", text: "2026-12-26", hint: "YYYY-MM-DD" });
  expect(only({ component: "DateTimeInput", value: "x" }, {}, (u) => { u.typed.set("x|value", "soon"); u.problems.set("x", "Write it as YYYY-MM-DD."); })).toMatchObject({ text: "soon", note: "Write it as YYYY-MM-DD." });
  expect(only({ component: "NumberInput", value: 3, min: 0, max: 10, unit: "x" })).toMatchObject({ kind: "number", text: "3", value: 3, min: 0, max: 10, unit: "x" });
  expect(only({ component: "Slider", value: 40, min: 0, max: 100 })).toMatchObject({ kind: "slider", value: 40, min: 0, max: 100, step: 1 });
  expect(only({ component: "Switch", label: "Power", value: true, icon: "light", text: "60%" })).toMatchObject({ kind: "switch", on: true, note: "On · 60%" });
  expect(only({ component: "Switch", label: "Power", value: false, confirm: "Off?" }, {}, (u) => u.asking.add("x"))).toMatchObject({ kind: "confirm", text: "Off?" });
  expect(only({ component: "SegmentedControl", value: "b", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] }).items).toEqual([{ text: "A", value: "a", on: false }, { text: "B", value: "b", on: true }]);
  expect(only({ component: "Tile", label: "Air", text: "24 °C", value: "Cool", icon: "thermostat", active: true, action: { event: { name: "press" } } })).toMatchObject({ kind: "tile", label: "Air", text: "24 °C", unit: "Cool", on: true, flag: true });
  expect(only({ component: "Rating", value: 3, max: 5, action: { event: { name: "set" } } })).toMatchObject({ kind: "rating", value: 3, max: 5, flag: true });
  expect(only({ component: "DateRange", start: "2026-12-28", end: "2027-01-02" })).toMatchObject({ kind: "range", text: "2026-12-28", unit: "2027-01-02", hint: "YYYY-MM-DD" });
  expect(only({ component: "ColorPicker", value: "#ffb347" })).toMatchObject({ kind: "color", text: "#ffb347", color: "#ffb347" });
});

test("what is drawn from the data is worked out here: arcs, lines, modules, weeks, tiles", () => {
  const path = /^M [-\d.]+ [-\d.]+ /;
  const dial = only({ component: "Dial", value: 21.5, min: 16, max: 30, step: 0.5, unit: "°C" });
  expect(dial).toMatchObject({ kind: "dial", text: "21.5 °C", w: 180 });
  expect([path.test(dial.path!), path.test(dial.path2!), dial.items!.length]).toEqual([true, true, 1]);
  expect(path.test(only({ component: "Gauge", value: 40, min: 0, max: 100 }).path!)).toBe(true);
  const chart = only({ component: "Chart", type: "line", data: [{ x: "a", y: 1 }, { x: "b", y: 3 }, { x: "c", y: 2 }], x: "x", series: [{ key: "y" }] });
  expect(chart.kind).toBe("chart");
  expect(chart.items!.some((i) => i.kind === "path" && path.test(i.path ?? ""))).toBe(true);
  expect(only({ component: "Chart", type: "line", data: [] }).note).toBe("No data yet");
  const qr = only({ component: "QRCode", value: "https://example.com", size: 120 });
  expect([qr.kind, qr.w, /^M[\d.]+ [\d.]+h/.test(qr.path!), qr.label]).toEqual(["qr", 120, true, "QR code: https://example.com"]);
  expect(only({ component: "QRCode", value: "" })).toMatchObject({ path: "", note: "Nothing to show" });
  const cal = only({ component: "Calendar", month: "2026-12", events: [{ date: "2026-12-24", label: "Eve" }] });
  expect([cal.text, cal.items!.length]).toEqual(["December 2026", 42]);
  expect(cal.items!.find((i) => i.value === "2026-12-26")).toMatchObject({ on: true });
  const table = only({ component: "Table", columns: [{ key: "n", label: "Name", sortable: true }, { key: "v", label: "Value" }], rows: { "@path": "/rows" } }, { rows: Array.from({ length: 230 }, (_, i) => ({ n: `r${i}`, v: i })) });
  expect([table.kind, table.hint]).toEqual(["table", "30 more rows are not shown here."]);
});

test("pictures and map tiles: what is on disk is shown, what is not is asked for", () => {
  const v = drawn([{ id: "root", component: "Column", children: ["a", "b", "m"] }, { id: "a", component: "Image", url: "https://x.test/known.png" },
    { id: "b", component: "Image", url: "https://x.test/other.png", refresh: 5 }, { id: "m", component: "Map", center: { lat: 25.03, lon: 121.56 }, zoom: 12, markers: [{ lat: 25.03, lon: 121.56, label: "Here" }] }]);
  expect(rowOf(v.rows, "a").image).toBe("/cache/known.png");
  expect(rowOf(v.rows, "b").image).toBe("");
  expect(v.images).toEqual(["https://x.test/other.png"]);
  expect(v.refresh).toEqual([{ url: "https://x.test/other.png", every: 5 }]);
  expect(v.tiles.length).toBeGreaterThan(0);
  for (const u of v.tiles) expect(u).toMatch(/^https:\/\/tile\.openstreetmap\.org\/12\/\d+\/\d+\.png$/);
  expect(rowOf(v.rows, "m")).toMatchObject({ kind: "map", hint: "© OpenStreetMap contributors", unit: "Open in a maps app", w: 640 });
  expect(v.maps.get("m")!.zoom).toBe(12);
  // The app's own tile source, when the settings name one.
  const own = appRows(new AppState({ ...appDoc([{ id: "root", component: "Map", center: { lat: 0, lon: 0 }, zoom: 2 }]), tiles: { url: "https://maps.test/{z}/{x}/{y}.png", credit: "© Test" } }), emptyUi(),
    { t: EN, lang: "en", today: "2026-12-26", image: () => undefined, tile: () => undefined });
  expect([own.tiles[0]!.startsWith("https://maps.test/2/"), own.rows[0]!.hint]).toEqual([true, "© Test"]);
});

test("past the levels the window has, a row says so", () => {
  const chain = (n: number): Component[] => [...Array.from({ length: n }, (_, i): Component => ({ id: i === 0 ? "root" : `c${i}`, component: "Column", children: [i === n - 1 ? "leaf" : `c${i + 1}`] })), { id: "leaf", component: "Text", text: "deep" }];
  const depthOf = (rows: RowV[]) => { let d = 0, at = 0; while (rows[at]!.children?.length) { at = rows[at]!.children![0]!; d++; } return { d, last: rows[at]! }; };
  const ok = depthOf(drawn(chain(MAX_DEPTH - 1)).rows);
  expect([ok.d, ok.last.text]).toEqual([MAX_DEPTH - 1, "deep"]);
  const deep = drawn(chain(MAX_DEPTH + 4));
  const cut = depthOf(deep.rows);
  expect(cut.d).toBeLessThan(MAX_DEPTH);
  expect(cut.last).toMatchObject({ kind: "note", text: "Nested too deep to show here.", tone: "warning" });
});

test("an app's rows in the app's language", () => {
  const { rows } = drawn(GALLERY_UI, GALLERY_DATA, (u) => u.tabs.set("tabs", 0), "zh-TW");
  expect(rowOf(rows, "number")).toMatchObject({ hint: "減少", note: "增加" });
  expect(rowOf(rows, "cal").text).toMatch(/2026/);
});

// ── the look (what app-view.ts decides; the window only draws it) ────────────

const drawnAt = (width: number, ui: Component[], data: Json = {}) =>
  appRows(new AppState(appDoc(ui, data)), emptyUi(), { t: EN, lang: "en", today: "2026-12-26", image: () => undefined, tile: () => undefined, width });
const card = (id: string, child: Part): Component[] => [{ id, component: "Card", child: `${id}_in` }, { ...child, id: `${id}_in` }];

test("a column of cards at the top is a grid of cards: equal columns for the width, a wide card on two, the rest on rows of their own", () => {
  const ui: Component[] = [{ id: "root", component: "Column", children: ["h", "a", "t", "b", "c"] }, { id: "h", component: "Text", text: "Home" },
    ...card("a", { component: "Text", text: "A" }), ...card("t", { component: "Table", columns: [{ key: "n" }], rows: [] }), ...card("b", { component: "Text", text: "B" }), ...card("c", { component: "Text", text: "C" })];
  const kids = (rows: RowV[], key: string) => rowOf(rows, key).children!.map((i) => rows[i]!);
  // 764 wide (the window as it opens): two columns of (764 - 14) / 2.
  const two = drawnAt(764, ui).rows;
  expect(kids(two, "root").map((r) => [r.key, r.kind])).toEqual([["h", "text"], ["root#row1", "row"], ["root#row2", "row"], ["root#row3", "row"]]);
  expect(kids(two, "root#row1").map((r) => [r.key, r.cell, r.valign])).toEqual([["a", 375, "stretch"], ["b", 375, "stretch"]]);
  expect(kids(two, "root#row2").map((r) => [r.key, r.cell])).toEqual([["t", 764]]);
  expect(kids(two, "root#row3").map((r) => [r.key, r.kind, r.cell])).toEqual([["c", "card", 375], ["root#row3#rest", "spacer", undefined]]);
  // 1180 wide: three columns; the table takes two of them beside the first card.
  const three = drawnAt(1180, ui).rows;
  expect(kids(three, "root#row1").map((r) => [r.key, r.cell])).toEqual([["a", 384], ["t", 782]]);
  expect(kids(three, "root#row2").map((r) => [r.key, r.cell])).toEqual([["b", 384], ["c", 384], ["root#row2#rest", undefined]]);
  // Narrow: one column, nothing fixed. No width said yet, or a column deeper down: a plain column.
  expect(kids(drawnAt(500, ui).rows, "root").map((r) => [r.key, r.cell])).toEqual([["h", undefined], ["a", undefined], ["t", undefined], ["b", undefined], ["c", undefined]]);
  expect(kids(drawn(ui).rows, "root").map((r) => r.key)).toEqual(["h", "a", "t", "b", "c"]);
  // A card in a card is a flat panel.
  const nested = drawnAt(764, [{ id: "root", component: "Card", child: "in" }, { id: "in", component: "Card", child: "x" }, { id: "x", component: "Text", text: "x" }]).rows;
  expect([rowOf(nested, "root").variant, rowOf(nested, "in").variant]).toEqual([undefined, "inner"]);
});

test("a grid's columns: equal, no narrower than asked, and a grid of cards folds as on the web and the phone", () => {
  const stat = (id: string): Component[] => card(id, { component: "Stat", value: 1, label: "n" });
  const text = (id: string): Component[] => card(id, { component: "Text", text: "t" });
  expect(gridColumns(4, [], undefined)).toBe(4);
  expect(gridColumns(4, [{ type: "Button", children: [] }], 764)).toBe(4);
  expect(gridColumns(4, [{ type: "Button", children: [] }], 300, 150)).toBe(1);
  expect(gridColumns(4, [{ type: "Card", children: [{ type: "Stat" }] }], 764)).toBe(2);
  expect(gridColumns(4, [{ type: "Card", children: [{ type: "Stat" }] }], 500)).toBe(2);
  expect(gridColumns(4, [{ type: "Card", children: [{ type: "Text" }] }], 500)).toBe(1);
  expect(gridColumns(4, [{ type: "Card", children: [{ type: "Stat" }] }], 1180)).toBe(4);
  const rows = drawnAt(764, [{ id: "root", component: "Column", children: ["g"] }, { id: "g", component: "Grid", columns: 4, children: ["s1", "s2", "s3"] }, ...stat("s1"), ...stat("s2"), ...text("s3")]).rows;
  expect(["s1", "s2", "s3"].map((k) => { const r = rowOf(rows, k); return [r.row, r.col, r.cell, r.valign]; })).toEqual([[0, 0, 375, "stretch"], [0, 1, 375, "stretch"], [1, 0, 375, "stretch"]]);
  // The number's line is drawn for the width of its card, with the area under it; its name in capitals.
  const s = rowOf(rows, "s1_in");
  expect([s.kind, s.label]).toEqual(["stat", "N"]);
  const spark = only({ component: "Stat", value: 3, icon: "bolt", tone: "warning", trend: "up", delta: "more", sparkline: [1, 3, 2] });
  expect([spark.tone, spark.variant, spark.hint, spark.w, spark.h, !!spark.path2]).toEqual(["warning", "up", "more", 200, 40, true]);
  expect(spark.items![0]!.path).toStartWith(spark.path!);
  expect(spark.items![0]!.path).toEndWith(" 40 Z");
});

test("buttons by what they hold: a round key, a tile, a patch of colour; a pad of round keys; a bar for a slider", () => {
  expect([buttonShape(["Icon"], false), buttonShape(["Column"], false), buttonShape(["Text"], true), buttonShape(["Text"], false)]).toEqual(["icon", "tile", "swatch", ""]);
  const room = drawn(LIVING_ROOM_UI, LIVING_ROOM_DATA).rows;
  const pads = room.filter((r) => r.kind === "grid" && r.variant === "pad");
  expect(pads.length).toBe(1);
  const keys = pads[0]!.children!.map((i) => room[i]!);
  expect(keys.length).toBe(9);
  expect(keys.every((k) => k.cell === 52)).toBe(true);
  expect(keys.filter((k) => k.kind === "button").every((k) => k.hint === "icon" && k.w === 52)).toBe(true);
  // The pad sits in the middle of its place.
  const around = room.find((r) => r.key === `${pads[0]!.key}#pad`)!;
  expect(around.children!.map((i) => room[i]!.kind)).toEqual(["spacer", "grid", "spacer"]);
  const swatch = room.find((r) => r.kind === "button" && r.hint === "swatch")!;
  expect([swatch.w, swatch.h, swatch.children]).toEqual([34, 34, []]);
  expect(room.filter((r) => r.kind === "slider").map((r) => r.variant ?? "")).toContain("warmth");
  // A button that is active writes in the app's colour; a slider without a name has no line over its bar.
  const active = drawn([{ id: "root", component: "Button", child: "t", active: true, action: { event: { name: "set" } } }, { id: "t", component: "Text", text: "Dinner" }]).rows;
  expect(rowOf(active, "t").tone).toBe("accent");
  expect([only({ component: "Slider", value: 1, max: 5 }).plain, only({ component: "Slider", value: 1, max: 5, label: "Level" }).plain]).toEqual([true, false]);
  // A table's numbers have their thousands apart.
  const table = only({ component: "Table", columns: [{ key: "n", kind: "number" }, { key: "s" }], rows: [{ n: 12000, s: 12000 }] });
  expect(table.items!.filter((i) => i.kind === "text").map((i) => i.text)).toEqual(["12,000", "12000"]);
});

// ---- Canvas

test("a canvas is a row whose text is the scene as an SVG document, in the window's colours and font", () => {
  const u = emptyUi();
  const at = (now: number, data: Json = GALLERY_DATA, dark = true) => appRows(new AppState(appDoc(GALLERY_UI, data)), u, { t: EN, lang: "en", today: "2026-12-26", image: (url) => (url.startsWith("data:image/png") ? "/cache/dot.png" : undefined), tile: () => undefined, dark, font: "Noto Sans", now });
  const first = at(1000), row = rowOf(first.rows, "canvas");
  // The viewBox's size and origin, the widest and the tallest it is drawn; it wants the pointer.
  expect(row).toMatchObject({ kind: "canvas", plain: true, w: 200, h: 100, min: 0, step: 0, max: 320, value: CANVAS_MAX_HEIGHT, flag: true, label: "Canvas text" });
  const svg = row.text!;
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 100" width="200" height="100"><defs><linearGradient id="sky" gradientUnits="userSpaceOnUse"')).toBe(true);
  expect(svg).toContain('<g id="knob" transform="translate(60 50)"><path d="M12 0C');
  expect(svg).toContain(`<text x="100" y="94" font-size="10" font-family="Noto Sans" text-anchor="middle" fill="${CANVAS_PALETTE.dark.fg}">Canvas text</text>`);
  expect(svg).toContain(`stroke="${CANVAS_PALETTE.dark.neutral}" stroke-width="2" stroke-linecap="round" stroke-dasharray="4 3"`);
  // A picture is the file it was fetched into, never an address the app wrote.
  expect(svg).toContain('<image x="176" y="6" width="16" height="16" preserveAspectRatio="xMidYMid meet" xlink:href="/cache/dot.png"/>');
  expect(first.images).toEqual([]);
  expect(first.moving).toBe(false);
  expect(first.canvases.get("canvas")!.nodes.length).toBe(8);
  // One that only shows, its scene from the data: no pointer.
  expect(rowOf(first.rows, "canvas_data")).toMatchObject({ kind: "canvas", flag: false, max: 0, label: "Drawing" });
  expect(rowOf(first.rows, "canvas_data").text).toContain(`fill="${CANVAS_PALETTE.dark.warning}"`);
  // The light theme: its colours.
  expect(rowOf(at(1000, GALLERY_DATA, false).rows, "canvas").text).toContain(`fill="${CANVAS_PALETTE.light.fg}">Canvas text`);
});

test("a VegaChart is a canvas row: the chart as an SVG document, and what a touched mark says in it", () => {
  const u = emptyUi();
  const at = () => appRows(new AppState(appDoc(GALLERY_UI, GALLERY_DATA)), u, { t: EN, lang: "en", today: "2026-12-26", image: () => undefined, tile: () => undefined, dark: true, font: "Noto Sans", now: 1000 });
  const first = at(), row = rowOf(first.rows, "vega");
  // The chart's own size (360 wide, the component's height), at most half as wide again; it wants the pointer.
  expect(row).toMatchObject({ kind: "canvas", plain: true, w: 360, h: 200, min: 0, step: 0, max: 540, value: CANVAS_MAX_HEIGHT, flag: true, label: "Share by device" });
  for (const word of ["Desk", "Lamp", "Device", "share", "on", "off"]) expect(row.text).toContain(`>${word}</text>`);
  expect(row.text).not.toContain("Device: Lamp");
  const chart = first.charts.get("vega")!, [bar] = Object.entries(chart.tips).find(([, lines]) => lines[0] === "name: Lamp")!;
  expect(chart.tips[bar]).toEqual(["name: Lamp", "share: 20"]);
  u.charts.set("vega", bar);
  const said = rowOf(at().rows, "vega").text!;
  expect(said).toContain(">name: Lamp</text>");
  expect(said).toContain(">share: 20</text>");
});

test("a canvas with a transition is drawn on its way: the rows say there is another frame to come", () => {
  const u = emptyUi(), move = (knob: number) => ({ ...(GALLERY_DATA as Record<string, Json>), knob });
  const at = (now: number, knob: number) => appRows(new AppState(appDoc(GALLERY_UI, move(knob))), u, { t: EN, lang: "en", today: "2026-12-26", image: () => undefined, tile: () => undefined, now });
  expect(at(1000, 60).moving).toBe(false);
  // The knob's place changes: 150 ms, ease-out. Half the time is more than half the way.
  const start = at(2000, 160);
  expect(start.moving).toBe(true);
  expect(rowOf(start.rows, "canvas").text).toContain('<g id="knob" transform="translate(60 50)">');
  const mid = rowOf(at(2075, 160).rows, "canvas").text!, x = Number(/<g id="knob" transform="translate\(([\d.]+) 50\)">/.exec(mid)![1]);
  expect(x).toBeGreaterThan(110);
  expect(x).toBeLessThan(160);
  const end = at(2150, 160);
  expect(end.moving).toBe(false);
  expect(rowOf(end.rows, "canvas").text).toContain('<g id="knob" transform="translate(160 50)">');
  // What a pointer is tested against is where things are going, not where they are drawn meanwhile.
  expect(start.canvases.get("canvas")).toBe(end.canvases.get("canvas")!);
  // A picture not fetched yet is asked for, and left out of the document.
  const waiting = appRows(new AppState(appDoc([{ id: "root", component: "Canvas", viewBox: [0, 0, 10, 10], nodes: [{ type: "image", href: "https://example.com/a.png", width: 10, height: 10 }] }], {})), emptyUi(), { t: EN, lang: "en", today: "2026-12-26", image: () => undefined, tile: () => undefined });
  expect(waiting.images).toEqual(["https://example.com/a.png"]);
  expect(waiting.rows[0]!.text).not.toContain("<image");
});

test("the canvas's palette is the window's theme", () => {
  const slint = readFileSync(join(import.meta.dir, "../window/ui/theme.slint"), "utf8");
  const of = (name: string) => { const m = new RegExp(`out property <color> ${name}: dark \\? (#[0-9a-f]{6}) : (#[0-9a-f]{6});`).exec(slint)!; return { dark: m[1]!, light: m[2]! }; };
  for (const [tone, name] of [["fg", "fg"], ["neutral", "muted"], ["info", "info"], ["success", "ok"], ["warning", "warn"], ["error", "danger"]] as const) {
    expect(CANVAS_PALETTE.dark[tone]).toBe(of(name).dark);
    expect(CANVAS_PALETTE.light[tone]).toBe(of(name).light);
  }
});
