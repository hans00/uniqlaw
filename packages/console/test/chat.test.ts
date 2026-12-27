// The console chat (docs §17 M8): transcript → chat items, and the markdown renderer (elements only, never HTML).
import { describe, expect, test } from "bun:test";
import type { VNode } from "preact";
import { parsePrompt, sameTool, toChat, type Entry } from "../src/app/chat-model.ts";
import { Md } from "../src/app/md.tsx";

/** Left out of the markup below: how an element looks and behaves (md.test.tsx has inline code's click). */
const SKIPPED = new Set(["class", "target", "rel", "role", "tabIndex", "title", "data-copied"]);
/** A rendered tree as compact markup, to compare against. */
function html(n: unknown): string {
  if (n === null || n === undefined || n === false || n === true) return "";
  if (Array.isArray(n)) return n.map(html).join("");
  if (typeof n !== "object") return String(n);
  const v = n as VNode<Record<string, unknown>>;
  if (typeof v.type === "function") return html((v.type as (p: unknown) => unknown)(v.props));
  const { children, ...attrs } = v.props;
  const a = Object.entries(attrs).filter(([k, x]) => x !== undefined && typeof x !== "function" && !SKIPPED.has(k)).map(([k, x]) => ` ${k}="${x}"`).join("");
  return `<${v.type}${a}>${html(children)}</${v.type}>`;
}
const md = (text: string) => html(Md({ text })).replace(/^<div>|<\/div>$/g, "");

describe("markdown", () => {
  test("paragraphs keep line breaks; emphasis, code and links", () => {
    expect(md("Hello **bold** and *it* and `x*y*`\nnext ~~old~~")).toBe("<p>Hello <strong>bold</strong> and <em>it</em> and <code>x*y*</code><br></br>next <s>old</s></p>");
    expect(md("see [docs](https://ex.com/a) or https://ex.com/b.")).toBe('<p>see <a href="https://ex.com/a">docs</a> or <a href="https://ex.com/b">https://ex.com/b</a>.</p>');
  });
  test("never links unsafe schemes and never interprets HTML", () => {
    expect(md("[x](javascript:alert(1))")).not.toContain("href");
    expect(md("<img src=x onerror=alert(1)>")).toBe("<p><img src=x onerror=alert(1)></p>");
  });
  test("headings, lists, quotes, fences, tables, rules", () => {
    expect(md("# Title\n- a\n- b\n  - c\n1. one\n2. two")).toBe("<h3>Title</h3><ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol><li>one</li><li>two</li></ol>");
    expect(md("> quoted\n> more\n\n---")).toBe("<blockquote><p>quoted<br></br>more</p></blockquote><hr></hr>");
    expect(md("```ts\nconst a = 1;\n```")).toBe('<pre data-lang="ts"><code>const a = 1;</code></pre>');
    expect(md("| a | b |\n|---|--:|\n| 1 | 2 |")).toBe('<div><table><thead><tr><th>a</th><th style="text-align:right">b</th></tr></thead><tbody><tr><td>1</td><td style="text-align:right">2</td></tr></tbody></table></div>');
    expect(md("- [x] done\n- [ ] todo")).toContain('<input type="checkbox" checked="true" disabled="true"></input>done');
  });
});

describe("transcript to chat", () => {
  test("old prompts lose their time, source and Message: prefixes", () => {
    const [m] = parsePrompt("[2026-12-02 17:26:33 Asia/Taipei]\n[Telegram from Hans (@HansX · 7)]\n[Replying to you 09:12: \"earlier answer\"]\nMessage: hello\nthere", 1);
    expect(m).toMatchObject({ type: "msg", text: "hello\nthere", from: { kind: "human", platform: "telegram", name: "Hans", username: "HansX", id: "7" },
      reply: { fromBot: true, snippet: "earlier answer" } });
    const q = parsePrompt("[Queued messages while agent was busy]\n\n---\nQueued #1\n[2026-12-02 10:00:00 UTC]\n[Telegram from A (1)]\nMessage: one\n\n---\nQueued #2\n[2026-12-02 10:00:01 UTC]\n[Telegram from B (2)]\nMessage: two", 1);
    expect(q.map((x) => x.type === "msg" && [x.from.kind === "human" && x.from.name, x.text.trim()])).toEqual([["A", "one"], ["B", "two"]]);
    const [r] = parsePrompt("[2026-12-02 10:00:00 UTC]\n[Result of your agent_ask t1 to tg:5]\nthe answer", 1);
    expect(r).toMatchObject({ from: { kind: "system", label: "Result of your agent_ask t1 to tg:5" }, text: "the answer" });
  });

  test("structured prompts, replies, grouped tool calls, notes", () => {
    const entries: Entry[] = [
      { id: 1, kind: "prompt", text: "…composed…", at: 1, meta: { msgs: [{ at: 1, text: "hi", from: { kind: "human", platform: "telegram", name: "Hans" } }] } },
      { id: 2, kind: "tool", text: "🛠️ Bash: List files · ls", at: 2, meta: { id: "t1", name: "Bash", reason: "List files", input: "{\"command\":\"ls\"}", ok: true, result: "a\nb" } },
      { id: 3, kind: "tool", text: "📖 Read · a", at: 3, meta: { id: "t2", name: "Read" } },
      { id: 4, kind: "assistant", text: "Done [react:👍]", at: 4 },
      { id: 5, kind: "turn_end", text: "done", at: 5, meta: { reason: "done" } },
      { id: 6, kind: "assistant", text: "NO_REPLY", at: 6 },
      { id: 7, kind: "turn_end", text: "error: boom", at: 7, meta: { reason: "error", error: "boom" } },
    ];
    const chat = toChat(entries);
    expect(chat.map((c) => c.type)).toEqual(["msg", "tools", "agent", "agent", "note"]);
    expect(chat[1]).toMatchObject({ calls: [{ id: "t1", reason: "List files", ok: true, result: "a\nb" }, { id: "t2" }] });
    expect(chat[2]).toMatchObject({ text: "Done", silent: false });
    expect(chat[3]).toMatchObject({ silent: true });
    expect(chat[4]).toMatchObject({ tone: "error", text: "The turn failed. boom" });
  });

  test("automatic permissions are no messages and don't split the calls; denials and people's decisions show", () => {
    const tool = (id: number, name = "press", meta = {}): Entry => ({ id, kind: "tool", text: `🖥️ Desktop · ${name} · x: y`, at: id, meta: { id: `t${id}`, name, title: `Desktop · ${name}`, ok: true, ...meta } });
    const perm = (id: number, meta: Record<string, unknown>): Entry => ({ id, kind: "permission", text: `p${id}`, at: id, meta });
    const chat = toChat([tool(1), perm(2, { decision: "allow", by: "policy" }), tool(3), perm(4, { decision: "allow", by: "judge" }), tool(5, "press", { allowed: { by: "policy", rule: "Mcp(container-desktop)" } }),
      perm(6, { decision: "deny", by: "policy" }), tool(7), tool(8, "screenshot"), perm(9, { decision: "allow" }), perm(10, { decision: "allow", by: "operator" })]);
    expect(chat.map((c) => (c.type === "tools" ? c.calls.length : c.type === "note" && [c.text, c.tone]))).toEqual([3, ["p6", "warn"], 2, ["p9", "info"], ["p10", "info"]]);
    const [a, , b] = chat.map((c) => (c.type === "tools" ? c.calls : []));
    expect(a!.map((c) => c.allowed)).toEqual([undefined, undefined, "Mcp(container-desktop)"]);
    expect([sameTool(a!), sameTool(b!), sameTool(a!.slice(0, 1))]).toEqual(["🖥️ Desktop · press ×3", undefined, undefined]);
    // Rows of an older daemon have no title.
    const old = toChat([1, 2].map((id) => ({ id, kind: "tool", text: `🛠️ Bash: why ${id} · ls`, at: id, meta: { name: "Bash" } })))[0]!;
    expect(old.type === "tools" && sameTool(old.calls)).toBe("🛠️ Bash ×2");
  });

  test("an agent reply says whether it was shown in a chat; older entries say nothing (shown)", () => {
    const chat = toChat([
      { id: 1, kind: "assistant", text: "to the chat", at: 1, meta: { shown: true } },
      { id: 2, kind: "assistant", text: "to an agent", at: 2, meta: { shown: false } },
      { id: 3, kind: "assistant", text: "old", at: 3 },
    ]);
    expect(chat.map((c) => (c as { shown?: boolean }).shown)).toEqual([true, false, undefined]);
    expect("shown" in chat[2]!).toBe(false);
  });
});

test("a file the agent sent (send_file) is its message with the file; other system rows stay notes", () => {
  const chat = toChat([
    { id: 1, kind: "system", text: "📎 r.pdf — the report", at: 1, meta: { file: { id: "f-123456789", name: "r.pdf", kind: "file", size: 2048 }, caption: "the report" } },
    { id: 2, kind: "system", text: "restarted", at: 2 },
  ]);
  expect(chat).toEqual([
    { type: "agent", key: "1", at: 1, text: "the report", silent: false, file: { id: "f-123456789", name: "r.pdf", kind: "file", size: 2048 } },
    { type: "note", key: "2", at: 2, text: "restarted", tone: "info" },
  ]);
});
