import { expect, test } from "bun:test";
import { addEntries, applyEvent, updateEntries, chatBlocked, connection, emptyChat, rows } from "../src/model.ts";
import type { NodeStatus } from "../src/client.ts";

const st = (o: Partial<NodeStatus>): NodeStatus => ({ main: "http://m", linked: true, access: "connected", workers: [], approvals: [], ...o });

test("connection state: one word for header and tray", () => {
  expect(connection(undefined)).toBe("starting");
  expect(connection(undefined, "no daemon")).toBe("unreachable");
  expect(connection(st({}))).toBe("connected");
  expect(connection(st({ linked: false }))).toBe("link-down");
  // Disconnected wins over the link state: it is the user's choice, shown as such.
  expect(connection(st({ linked: false, access: "disconnected" }))).toBe("disconnected");
});

test("chat works while disconnected, not without the link", () => {
  expect(chatBlocked(st({ access: "disconnected" }))).toBeUndefined();
  expect(chatBlocked(st({ linked: false }))).toBe("Reconnecting…");
  expect(chatBlocked(undefined)).toBe("Not running");
});

test("live replies show until the transcript has them; prompts come and go", () => {
  let s = emptyChat();
  s = addEntries(s, [{ id: 1, kind: "prompt", at: 1, text: "x", meta: { msgs: [{ at: 1, text: "hello", from: { kind: "human", platform: "console", name: "Desk", id: "computer:desk" } }] } }]);
  expect(rows(s).map((r) => [r.kind, r.kind === "tools" ? "" : r.text])).toEqual([["me", "hello"]]);
  let r = applyEvent(s, { type: "turn_start", channelKey: "computer:desk" });
  expect(r.state.working).toBe(true);
  // A tool call: its row is in the transcript from its start; its end brings the result.
  expect(applyEvent(r.state, { type: "tool", op: "start", id: "t1", name: "Bash", channelKey: "computer:desk" }).reload).toBe(false);
  expect(applyEvent(r.state, { type: "tool", op: "end", id: "t1", name: "Bash", ok: true, channelKey: "computer:desk" }).reload).toBe(true);
  {
    // Its row already here: the result goes into it (the transcript changes that row in place, no new row to fetch).
    const t = addEntries(r.state, [{ id: 3, kind: "tool", at: 3, text: "🛠️ Bash · ls", meta: { id: "t1", name: "Bash" } }]);
    const e = applyEvent(t, { type: "tool", op: "end", id: "t1", name: "Bash", ok: false, summary: "no such file", channelKey: "computer:desk" });
    expect(e.reload).toBe(false);
    expect(e.state.entries.at(-1)!.meta).toMatchObject({ id: "t1", ok: false, result: "no such file" });
    expect(rows(e.state).at(-1)).toMatchObject({ kind: "tools", calls: [{ ok: false, result: "no such file" }] });
    // Read again after a link was down: rows here take the new copy, new ones are added.
    const u = updateEntries(t, [{ id: 3, kind: "tool", at: 3, text: "🛠️ Bash · ls", meta: { id: "t1", name: "Bash", ok: true } }, { id: 4, kind: "assistant", at: 4, text: "done" }]);
    expect([u.entries.at(-2)!.meta, u.entries.at(-1)!.text, u.lastId]).toEqual([{ id: "t1", name: "Bash", ok: true }, "done", 4]);
  }
  // An older server's tool-status message (its lines are tool calls in the transcript): the tool row shows it.
  {
    const t = applyEvent(addEntries(r.state, [{ id: 2, kind: "tool", at: 2, text: "🧩 agents_list", meta: { id: "t1", name: "agents_list" } }]),
      { type: "console", op: "send", id: "cs", text: "🧩 agents_list", channelKey: "computer:desk" }).state;
    expect(rows(t).map((x) => x.kind)).toEqual(["me", "tools"]);
    expect(rows(applyEvent(t, { type: "console", op: "edit", id: "cs", text: "🧩 agents_list\nNot a tool line", channelKey: "computer:desk" }).state).at(-1)).toMatchObject({ kind: "agent", live: true });
  }
  r = applyEvent(r.state, { type: "console", op: "send", id: "cm1", text: "Hi th", channelKey: "computer:desk" });
  r = applyEvent(r.state, { type: "console", op: "edit", id: "cm1", text: "Hi there", channelKey: "computer:desk" });
  expect(rows(r.state).at(-1)).toMatchObject({ kind: "agent", text: "Hi there", live: true });
  r = applyEvent(r.state, { type: "console", op: "choice", id: "cc2", title: "Run a command", options: ["Allow", "Deny"], text: "rm -rf build", channelKey: "computer:desk" });
  expect(r.state.choices).toEqual([{ id: "cc2", title: "Run a command", options: ["Allow", "Deny"], body: "rm -rf build" }]);
  r = applyEvent(r.state, { type: "console", op: "choice_done", id: "cc2", channelKey: "computer:desk" });
  expect(r.state.choices).toEqual([]);
  r = applyEvent(r.state, { type: "turn_end", channelKey: "computer:desk", reason: "done" });
  expect(r.reload).toBe(true);
  expect(r.state.working).toBe(false);
  // The transcript row replaces the draft.
  s = addEntries(r.state, [{ id: 2, kind: "assistant", at: 2, text: "Hi there" }]);
  expect(rows(s).filter((x) => x.kind === "agent")).toEqual([{ kind: "agent", key: expect.any(String), text: "Hi there", at: 2 }]);
  // Old rows are not added twice.
  expect(addEntries(s, [{ id: 2, kind: "assistant", at: 2, text: "Hi there" }])).toBe(s);
});
