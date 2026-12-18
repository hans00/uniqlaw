// The desktop app's state without any UI: the node's status, the chat with the main agent (transcript rows plus live
// replies still being written), and what to show for each. Pure functions, so they are tested without a window.
import { agentText, toChat, type Item, type SentFile, type ToolCall } from "@uniqlaw/console/chat-model";
import type { ChatChoice, ChatEntry, LiveEvent, NodeStatus } from "./client.ts";
import { EN, type T } from "./i18n.ts";

export interface ChatState {
  entries: ChatEntry[];
  lastId: number;
  /** Live reply text by console message id, until the transcript has the reply. */
  drafts: Record<string, string>;
  choices: ChatChoice[];
  working: boolean;
}

export const emptyChat = (): ChatState => ({ entries: [], lastId: 0, drafts: {}, choices: [], working: false });

/** New transcript rows (from chat history). Keeps the last 300. */
export function addEntries(s: ChatState, rows: ChatEntry[]): ChatState {
  const fresh = rows.filter((e) => e.id > s.lastId);
  if (!fresh.length) return s;
  const hasReply = fresh.some((e) => e.kind === "assistant");
  return { ...s, entries: [...s.entries, ...fresh].slice(-300), lastId: fresh.at(-1)!.id, ...(hasReply ? { drafts: {} } : {}) };
}

/** Rows read again (after a link was down): ones already here take the new copy (a tool row gets its result in
 *  place), new ones are added. */
export function updateEntries(s: ChatState, rows: ChatEntry[]): ChatState {
  const byId = new Map(rows.map((e) => [e.id, e]));
  const kept = { ...s, entries: s.entries.map((e) => byId.get(e.id) ?? e) };
  return addEntries(kept, rows);
}

/** A live event of the chat session. `reload`: the transcript has new rows to fetch. */
export function applyEvent(s: ChatState, ev: LiveEvent): { state: ChatState; reload: boolean } {
  switch (ev.type) {
    case "turn_start": return { state: { ...s, working: true }, reload: false };
    case "turn_end": return { state: { ...s, working: false, drafts: {} }, reload: true };
    case "transcript": return { state: s, reload: true };
    // A tool call ended: its row (in the transcript since it started) gets its result, as the transcript does (the
    // row is changed in place, so it is not among new rows to fetch).
    case "tool": {
      if (ev.op !== "end") return { state: s, reload: false };
      const i = s.entries.findLastIndex((e) => e.kind === "tool" && (e.meta as { id?: unknown } | undefined)?.id === ev.id);
      if (i < 0) return { state: s, reload: true };
      const e = s.entries[i]!;
      const result = typeof ev.summary === "string" && ev.summary ? { result: ev.summary } : {};
      const entries = s.entries.with(i, { ...e, meta: { ...e.meta, ok: ev.ok === true, ...result } });
      return { state: { ...s, entries }, reload: false };
    }
    case "console": {
      const id = String(ev.id ?? "");
      if (ev.op === "send" || ev.op === "edit") return { state: { ...s, drafts: { ...s.drafts, [id]: String(ev.text ?? "") } }, reload: false };
      if (ev.op === "delete") { const { [id]: _, ...rest } = s.drafts; return { state: { ...s, drafts: rest }, reload: false }; }
      if (ev.op === "choice") {
        const c: ChatChoice = { id, title: String(ev.title ?? ""), options: Array.isArray(ev.options) ? ev.options.map(String) : [],
          ...(typeof ev.text === "string" ? { body: ev.text } : {}), ...(typeof ev.expiresAt === "number" ? { expiresAt: ev.expiresAt } : {}) };
        return { state: { ...s, choices: [...s.choices.filter((x) => x.id !== id), c] }, reload: false };
      }
      if (ev.op === "choice_done") return { state: { ...s, choices: s.choices.filter((x) => x.id !== id) }, reload: false };
      return { state: s, reload: false };
    }
    default: return { state: s, reload: false };
  }
}

/** The message a message replies to: `fromBot` = the agent's; else `author`'s. */
/** messageId: the key of the message it answers (a click on the quote goes there). */
export interface RowReply { author: string; fromBot: boolean; snippet: string; messageId?: string }

/** A row of the chat as the app draws it. */
export type Row =
  /** name: the sender's name on the console (what a reply to it names). */
  | { kind: "me"; key: string; text: string; at: number; name: string; files?: string[]; reply?: RowReply }
  /** internal: not a person's (another agent, A2A, a scheduled job, a system notice). */
  | { kind: "other"; key: string; who: string; text: string; at: number; internal: boolean; files?: string[]; reply?: RowReply }
  /** hidden: the reply went to no chat for people (an answer to internal traffic). */
  /** file: one the agent sent into the chat (send_file), downloaded by id. */
  | { kind: "agent"; key: string; text: string; at: number; live?: boolean; hidden?: boolean; file?: SentFile }
  | { kind: "tools"; key: string; at: number; calls: ToolCall[] }
  | { kind: "note"; key: string; text: string; at: number; tone: "info" | "warn" | "error" };

/** The chat as rows: the person at this computer ("me"), the agent's replies, tool calls grouped as one card. */
export function rows(s: ChatState): Row[] {
  const out: Row[] = [];
  for (const it of toChat(s.entries) as Item[]) {
    if (it.type === "msg") {
      const extra = { ...(it.files?.length ? { files: it.files.map((f) => f.name ?? f.kind) } : {}), ...(it.reply ? { reply: it.reply } : {}) };
      // Typed into this chat (here, or from a console in the browser): the user's own messages.
      if (it.from.kind === "human" && it.from.platform === "console") out.push({ kind: "me", key: it.key, text: it.text, at: it.at, name: it.from.name, ...extra });
      else out.push({ kind: "other", key: it.key, who: it.from.kind === "human" ? it.from.name : it.from.kind === "peer" ? it.from.session : it.from.kind, text: it.text, at: it.at, internal: it.from.kind !== "human", ...extra });
    } else if (it.type === "agent") {
      if (!it.silent && (it.text || it.file)) out.push({ kind: "agent", key: it.key, text: it.text, at: it.at, ...(it.shown === false ? { hidden: true } : {}), ...(it.file ? { file: it.file } : {}) });
    }
    else if (it.type === "tools") out.push({ kind: "tools", key: it.key, at: it.at, calls: it.calls });
    else if (it.type === "note") out.push({ kind: "note", key: it.key, text: it.text, at: it.at, tone: it.tone });
  }
  // A live message whose every line is a tool call already in the transcript is an older server's tool-status
  // message (newer ones send none to the console): the tool rows show those calls.
  const toolLines = new Set(out.flatMap((r) => (r.kind === "tools" ? r.calls.map((c) => c.line.trim()) : [])));
  const isToolStatus = (t: string) => { const ls = t.split("\n").map((l) => l.trim()).filter(Boolean); return ls.length > 0 && ls.every((l) => toolLines.has(l)); };
  for (const [id, text] of Object.entries(s.drafts)) {
    const t = agentText(text);
    if (t && !isToolStatus(t)) out.push({ kind: "agent", key: `draft:${id}`, text: t, at: Date.now(), live: true });
  }
  return out;
}

/** Replies people saw among new transcript entries (unread counts): not the ones that went to no chat. */
export const shownReplies = (entries: ChatEntry[]) => entries.filter((e) => e.kind === "assistant" && e.meta?.shown !== false).length;

export type Connection = "unreachable" | "not-paired" | "starting" | "link-down" | "connected" | "disconnected";

/** One word for the header and the tray. */
export function connection(st: NodeStatus | undefined, error?: string): Connection {
  if (!st) return error ? "unreachable" : "starting";
  if (st.paired === false) return "not-paired";
  if (st.access === "disconnected") return "disconnected";
  return st.linked ? "connected" : "link-down";
}

const CONNECTION_TEXT: Record<Connection, string> = {
  unreachable: "Not running", "not-paired": "Not paired", starting: "Starting…", "link-down": "Reconnecting…",
  connected: "Connected", disconnected: "Disconnected",
};
export const connectionText = (c: Connection, t: T = EN) => t(CONNECTION_TEXT[c]);

/** Rows only the curious want to see: info notes, messages not from a person, and the agent's answers to those
 *  (they went to no chat for people). Hidden unless the app's "Show internal messages" is on. Tool calls show (as
 *  folded cards). */
export function internalRow(r: Row): boolean {
  return (r.kind === "agent" && !!r.hidden) || (r.kind === "note" && r.tone === "info") || (r.kind === "other" && r.internal);
}

/** Why the chat box is off, if it is. Chat works while disconnected; it needs the link (of the main agent `link`). */
export function chatBlocked(st: NodeStatus | undefined, link?: string, t: T = EN): string | undefined {
  if (!st) return t("Not running");
  if (st.paired === false) return t("Not paired");
  const l = link !== undefined ? st.links?.find((x) => x.id === link) : undefined;
  if (!(l ? l.linked : st.linked)) return t("Reconnecting…");
  return undefined;
}

/** How the app names a main agent: its name, else its address's host. */
export function linkLabel(l: { main: string; identity?: { name: string; emoji?: string } }): string {
  if (l.identity?.name) return `${l.identity.emoji ? `${l.identity.emoji} ` : ""}${l.identity.name}`;
  try { const u = new URL(l.main); return `${u.host}${u.pathname.replace(/\/+$/, "")}`; } catch { return l.main; }
}
