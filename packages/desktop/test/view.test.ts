// What the window shows, from the node's status and the chats (view.ts).
import { expect, test } from "bun:test";
import type { NodeStatus } from "../src/client.ts";
import { addEntries, emptyChat } from "../src/model.ts";
import { buildView, previewText, timeText, type AppView } from "../src/view.ts";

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
  expect(v.messages.map((m) => [m.kind, m.time])).toEqual([["me", "09:00"], ["agent", "09:05"]]);
  // The open chat's own workers and approvals only.
  expect(v.workers.map((w) => w.name)).toEqual(["build"]);
  expect(v.asks).toEqual([]);
  expect(v.headerStatus).toBe("Linked · 1 worker on this computer");
  expect(v.computer).toBe("studio");
});

test("the second chat: access revoked, link down, its approval and workers", () => {
  const v = buildView(base({ status: status(), current: "k2" }));
  expect(v.current).toBe("k2");
  expect(v.access).toBe("disconnected");
  expect(v.linked).toBe(false);
  expect(v.headerStatus).toBe("Link down — reconnecting");
  expect(v.blocked).toContain("No link");
  expect(v.asks).toEqual([{ id: "a1", kind: "approval", title: "Run a command", body: "**rm**", options: ["Allow", "Deny"] }]);
  expect(v.workers.map((w) => w.name)).toEqual(["ops1"]);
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
  expect(v.error).toContain("not reachable");
  expect(v.blocked).toContain("not reachable");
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

test("internal messages (other agents, jobs, notices, tool calls) only when asked for, in the list's preview too", () => {
  const chat = addEntries(emptyChat(), [
    { id: 1, kind: "prompt", text: "x", at: at(16, 9), meta: { msgs: [{ at: at(16, 9), text: "hi", from: { kind: "human", platform: "console", name: "Desk", id: "computer:desk" } }] } },
    { id: 2, kind: "assistant", text: "hello", at: at(16, 9, 1) },
    { id: 3, kind: "prompt", text: "y", at: at(16, 9, 2), meta: { msgs: [{ at: at(16, 9, 2), text: "build done", from: { kind: "peer", session: "worker:build", mode: "ask" } }] } },
    { id: 4, kind: "tool", text: "Bash ls", at: at(16, 9, 3), meta: { name: "Bash", input: "ls" } },
  ]);
  const st = status({ links: [status().links![0]!], approvals: [] });
  const hidden = buildView(base({ status: st, chats: new Map([["", chat]]) }));
  expect(hidden.messages.map((m) => m.kind)).toEqual(["me", "agent"]);
  expect(hidden.chats[0]!.preview).toBe("hello");
  const all = buildView(base({ status: st, chats: new Map([["", chat]]), showInternal: true }));
  expect(all.messages.map((m) => m.kind)).toEqual(["me", "agent", "other", "tools"]);
  expect(all.messages[2]!.who).toBe("worker:build");
});
