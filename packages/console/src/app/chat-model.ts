// Turns a session transcript into a chat (docs §17 M8): who said what, the agent's replies, its tool calls grouped
// under the reply they led to, and short notes for the rest. Prompts carry their messages as structured meta
// (`msgs`); older entries only have the composed prompt text, which is parsed back (time, source and "Message:"
// prefixes removed).

import { N } from "./mark.ts";

export interface Entry { id: number; kind: string; text: string; at: number; meta?: Record<string, unknown> }

export type From =
  | { kind: "human"; platform: string; name: string; username?: string; id?: string }
  | { kind: "peer"; session: string; mode: string }
  | { kind: "scheduler"; job: string }
  | { kind: "a2a"; remote: string }
  | { kind: "system"; reason: string; label?: string };

/** messageId: in a console chat, the key of the message it answers. */
export interface Reply { author: string; fromBot: boolean; snippet: string; messageId?: string }
/** `ended`: its turn is over but no result ever came (the provider sends none for this tool): not running. */
/** `title`: the tool for people ("🖥️ Desktop · press"). `allowed`: the rule or judge that let it run without asking. */
export interface ToolCall { id: string; key: string; name: string; title: string; line: string; allowed?: string; reason?: string; input?: string; ok?: boolean; result?: string; ended?: boolean; at: number }

/** A file the agent sent into the chat (send_file), kept on the main daemon to be downloaded by id. */
export interface SentFile { id: string; name: string; kind: string; size: number }

export type Item =
  | { type: "msg"; key: string; at: number; from: From; text: string; reply?: Reply; files?: { kind: string; name?: string }[] }
  /** shown: false = it went to no chat people read (an answer to another agent, background output kept here);
   *  absent (older entries) = shown. */
  | { type: "agent"; key: string; at: number; text: string; silent: boolean; shown?: boolean; file?: SentFile }
  | { type: "tools"; key: string; at: number; calls: ToolCall[] }
  | { type: "thinking"; key: string; at: number; text: string }
  | { type: "note"; key: string; at: number; text: string; tone: "info" | "warn" | "error" };

/** The line of a folded group whose calls are all of one tool: "🖥️ Desktop · screenshot ×12". Undefined: they differ. */
export function sameTool(calls: ToolCall[]): string | undefined {
  const [first] = calls;
  return first && calls.length > 1 && calls.every((c) => c.title === first.title) ? `${first.title} ×${calls.length}` : undefined;
}
/** The tool a status line names: its emoji and the title (older rows, which have none in their meta: up to the reason
 *  or the detail). */
const titleOf = (line: string, title: unknown) =>
  typeof title === "string" && line.includes(title) ? line.slice(0, line.indexOf(title) + title.length) : line.split(/: | · /)[0]!;

const SILENT = /^[\s`"'*_~]*(NO_REPLY|HEARTBEAT_OK)[\s`"'*_~.!?]*$/;
/** Agent text as people saw it: no reaction tags, no trailing silent token. */
export const agentText = (s: string) => s.replace(/\[react:[^\]]*\]/g, "").replace(/\s*[`"'*_~]*NO_REPLY[`"'*_~.!?\s]*$/, "").trim();

/** `[Telegram from Hans (@HansX · 7)]` → a human sender. */
function parseSource(line: string): From {
  const h = line.match(/^\[(\S+) from (.+?) \(([^)]*)\)\]$/);
  if (h) {
    const ident = h[3]!.split(" · ");
    const username = ident.find((x) => x.startsWith("@"))?.slice(1);
    return { kind: "human", platform: h[1]!.toLowerCase(), name: h[2]!, ...(username ? { username } : {}), id: ident.at(-1) };
  }
  const peer = line.match(/^\[(?:Agent message from session|Triggered by session) (\S+)/);
  if (peer) return { kind: "peer", session: peer[1]!, mode: line.startsWith("[Triggered") ? "trigger" : "ask" };
  const a2a = line.match(/^\[A2A request from remote agent (\S+)/);
  if (a2a) return { kind: "a2a", remote: a2a[1]! };
  const job = line.match(/^\[([\w:.-]+)\]$/);
  if (job) return { kind: "scheduler", job: job[1]! };
  return { kind: "system", reason: "notice", label: line.replace(/^\[|\]$/g, "") };
}

const STAMP = /^\[\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?[^\]]*\]$/;
const REPLY = /^\[Replying to (.+?)(?: \d\d:\d\d)?: "([\s\S]*)"\]$/;

/** One block "[stamp]\n[source]\n(context)\nMessage: text" (or a raw block: "[stamp]\n[label]\ntext"). */
function parseBlock(block: string, at: number): Item | undefined {
  const lines = block.split("\n");
  let i = 0;
  if (STAMP.test(lines[i] ?? "")) i++;
  const src = lines[i];
  if (!src || !/^\[.*\]$/.test(src)) return undefined;
  i++;
  const from = parseSource(src);
  let reply: Reply | undefined;
  while (i < lines.length && /^\[.*\]$/.test(lines[i]!) && !lines[i]!.startsWith("Message:")) {
    const r = lines[i]!.match(REPLY);
    if (r) reply = { author: r[1] === "you" ? "" : r[1]!, fromBot: r[1] === "you", snippet: r[2]! };
    i++;
  }
  let text = lines.slice(i).join("\n");
  if (text.startsWith("Message: ")) text = text.slice(9);
  return { type: "msg", key: "", at, from, text, ...(reply ? { reply } : {}) };
}

/** Messages inside a composed prompt (single, or "[Queued messages while agent was busy]" with "Queued #n" blocks). */
export function parsePrompt(text: string, at: number): Item[] {
  const queued = text.split(/\n---\nQueued #\d+\n/);
  if (queued.length > 1) return queued.slice(1).map((b) => parseBlock(b, at)).filter((x): x is Item => !!x);
  // Anything the runtime put before the message (activity notes, memory hints) is context, not what was said.
  const start = text.search(/^\[\d{4}-\d\d-\d\d[ T]\d\d:\d\d[^\]]*\]\n\[/m);
  const one = start >= 0 ? parseBlock(text.slice(start), at) : undefined;
  return one ? [one] : [{ type: "msg", key: "", at, from: { kind: "system", reason: "prompt" }, text }];
}

function msgsOf(e: Entry): Item[] {
  const msgs = e.meta?.msgs as { at: number; text: string; from: From; reply?: Reply; files?: { kind: string; name?: string }[] }[] | undefined;
  const items = msgs?.length
    ? msgs.map((m): Item => ({ type: "msg", key: "", at: m.at, from: m.from, text: m.text, ...(m.reply ? { reply: m.reply } : {}), ...(m.files?.length ? { files: m.files } : {}) }))
    : parsePrompt(e.text, e.at);
  return items.map((it, k) => ({ ...it, key: `${e.id}.${k}` }));
}

// Texts are English keys the view translates.
const TURN_END: Record<string, { text: string; tone: "warn" | "error" }> = {
  interrupted: { text: N("Stopped."), tone: "warn" },
  error: { text: N("The turn failed."), tone: "error" },
};

export function toChat(entries: Entry[]): Item[] {
  const out: Item[] = [];
  for (const e of entries) {
    switch (e.kind) {
      case "prompt": out.push(...msgsOf(e)); break;
      case "assistant": {
        const silent = SILENT.test(e.text);
        out.push({ type: "agent", key: String(e.id), at: e.at, text: silent ? "" : agentText(e.text), silent,
          ...(typeof e.meta?.shown === "boolean" ? { shown: e.meta.shown } : {}) });
        break;
      }
      case "thinking": out.push({ type: "thinking", key: String(e.id), at: e.at, text: e.text }); break;
      case "tool": {
        const m = e.meta ?? {};
        const call: ToolCall = { id: String(m.id ?? e.id), key: String(e.id), name: String(m.name ?? ""), title: titleOf(e.text, m.title), line: e.text, at: e.at,
          ...(typeof (m.allowed as { rule?: unknown } | undefined)?.rule === "string" ? { allowed: (m.allowed as { rule: string }).rule } : {}),
          ...(typeof m.reason === "string" ? { reason: m.reason } : {}), ...(typeof m.input === "string" ? { input: m.input } : {}),
          ...(typeof m.ok === "boolean" ? { ok: m.ok } : {}), ...(typeof m.result === "string" ? { result: m.result } : {}) };
        const prev = out.at(-1);
        if (prev?.type === "tools") prev.calls.push(call);
        else out.push({ type: "tools", key: String(e.id), at: e.at, calls: [call] });
        break;
      }
      case "permission": {
        const d = e.meta?.decision;
        // Allowed without asking anyone (rows of an older daemon; newer ones keep it with the call): not a message, and
        // between two calls it would split their group.
        if (d === "allow" && (e.meta?.by === "policy" || e.meta?.by === "judge")) break;
        out.push({ type: "note", key: String(e.id), at: e.at, text: e.text, tone: d === "deny" ? "warn" : "info" });
        break;
      }
      case "turn_end": {
        for (const it of out) if (it.type === "tools") for (const c of it.calls) if (c.ok === undefined) c.ended = true;
        const reason = (e.meta?.reason as string | undefined) ?? e.text.split(":")[0]!;
        const n = TURN_END[reason];
        if (n) out.push({ type: "note", key: String(e.id), at: e.at, text: e.meta?.error ? `${n.text} ${String(e.meta.error)}` : n.text, tone: n.tone });
        break;
      }
      case "system": {
        // A file the agent sent (send_file): its message, with the caption as its text.
        const f = e.meta?.file as Partial<SentFile> | undefined;
        if (f && typeof f.id === "string" && typeof f.name === "string") {
          const file: SentFile = { id: f.id, name: f.name, kind: typeof f.kind === "string" ? f.kind : "file", size: typeof f.size === "number" ? f.size : 0 };
          out.push({ type: "agent", key: String(e.id), at: e.at, text: typeof e.meta?.caption === "string" ? agentText(e.meta.caption) : "", silent: false, file });
          break;
        }
        out.push({ type: "note", key: String(e.id), at: e.at, text: e.text, tone: "info" });
        break;
      }
      default: out.push({ type: "note", key: String(e.id), at: e.at, text: e.text, tone: "info" });
    }
  }
  return out;
}
