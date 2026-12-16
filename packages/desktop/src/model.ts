// The desktop app's state without any UI: the node's status, the chat with the main agent (transcript rows plus live
// replies still being written), and what to show for each. Pure functions, so they are tested without a window.
import { agentText, toChat, type Item } from "@uniqlaw/console/chat-model";
import type { ChatChoice, ChatEntry, LiveEvent, NodeStatus } from "./client.ts";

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

/** A live event of the chat session. `reload`: the transcript has new rows to fetch. */
export function applyEvent(s: ChatState, ev: LiveEvent): { state: ChatState; reload: boolean } {
  switch (ev.type) {
    case "turn_start": return { state: { ...s, working: true }, reload: false };
    case "turn_end": return { state: { ...s, working: false, drafts: {} }, reload: true };
    case "transcript": return { state: s, reload: true };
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

/** A row of the chat as the app draws it. */
export type Row =
  | { kind: "me"; key: string; text: string; at: number; files?: string[] }
  /** internal: not a person's (another agent, A2A, a scheduled job, a system notice). */
  | { kind: "other"; key: string; who: string; text: string; at: number; internal: boolean; files?: string[] }
  | { kind: "agent"; key: string; text: string; at: number; live?: boolean }
  | { kind: "tools"; key: string; text: string; at: number }
  | { kind: "note"; key: string; text: string; at: number; tone: "info" | "warn" | "error" };

/** The chat as rows: the person at this computer ("me"), the agent's replies, tool calls folded to one line. */
export function rows(s: ChatState): Row[] {
  const out: Row[] = [];
  for (const it of toChat(s.entries) as Item[]) {
    if (it.type === "msg") {
      // Typed into this chat (here, or from a console in the browser): the user's own messages.
      const files = it.files?.length ? { files: it.files.map((f) => f.name ?? f.kind) } : {};
      if (it.from.kind === "human" && it.from.platform === "console") out.push({ kind: "me", key: it.key, text: it.text, at: it.at, ...files });
      else out.push({ kind: "other", key: it.key, who: it.from.kind === "human" ? it.from.name : it.from.kind === "peer" ? it.from.session : it.from.kind, text: it.text, at: it.at, internal: it.from.kind !== "human", ...files });
    } else if (it.type === "agent") { if (!it.silent && it.text) out.push({ kind: "agent", key: it.key, text: it.text, at: it.at }); }
    else if (it.type === "tools") out.push({ kind: "tools", key: it.key, at: it.at, text: it.calls.length === 1 ? it.calls[0]!.line : `${it.calls.length} tool calls · ${it.calls.at(-1)!.line}` });
    else if (it.type === "note") out.push({ kind: "note", key: it.key, text: it.text, at: it.at, tone: it.tone });
  }
  for (const [id, text] of Object.entries(s.drafts)) {
    const t = agentText(text);
    if (t) out.push({ kind: "agent", key: `draft:${id}`, text: t, at: Date.now(), live: true });
  }
  return out;
}

export type Connection = "unreachable" | "not-paired" | "starting" | "link-down" | "connected" | "disconnected";

/** One word for the header and the tray. */
export function connection(st: NodeStatus | undefined, error?: string): Connection {
  if (!st) return error ? "unreachable" : "starting";
  if (st.paired === false) return "not-paired";
  if (st.access === "disconnected") return "disconnected";
  return st.linked ? "connected" : "link-down";
}

export const CONNECTION_TEXT: Record<Connection, string> = {
  unreachable: "Not running", "not-paired": "Not paired yet", starting: "Starting…", "link-down": "Link down — reconnecting",
  connected: "Connected", disconnected: "Disconnected — the agent can't act here",
};

/** Rows only the curious want to see: tool calls, info notes and messages not from a person. Hidden unless the
 *  app's "Show internal messages" is on. */
export function internalRow(r: Row): boolean {
  return r.kind === "tools" || (r.kind === "note" && r.tone === "info") || (r.kind === "other" && r.internal);
}

/** Why the chat box is off, if it is. Chat works while disconnected; it needs the link (of the main agent `link`). */
export function chatBlocked(st: NodeStatus | undefined, link?: string): string | undefined {
  if (!st) return "The UniQlaw daemon on this computer is not reachable.";
  if (st.paired === false) return "Pair this computer with a main agent first.";
  const l = link !== undefined ? st.links?.find((x) => x.id === link) : undefined;
  if (!(l ? l.linked : st.linked)) return "No link to the main agent right now; chat comes back when it reconnects.";
  return undefined;
}

/** How the app names a main agent: its name, else its address's host. */
export function linkLabel(l: { main: string; identity?: { name: string; emoji?: string } }): string {
  if (l.identity?.name) return `${l.identity.emoji ? `${l.identity.emoji} ` : ""}${l.identity.name}`;
  try { const u = new URL(l.main); return `${u.host}${u.pathname.replace(/\/+$/, "")}`; } catch { return l.main; }
}
