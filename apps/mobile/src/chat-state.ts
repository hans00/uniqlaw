// One session's chat as the app keeps it: the transcript, plus what is live and not in it yet.
import type { Choice, LiveEvent } from "./api.ts";
import type { Entry } from "./shared.ts";

export interface ChatState {
  entries: Entry[];
  /** Replies being written, by message id. */
  drafts: Record<string, string>;
  choices: Choice[];
  working: boolean;
}
export const EMPTY: ChatState = { entries: [], drafts: {}, choices: [], working: false };
const MAX = 500;

export const lastId = (s: ChatState) => s.entries.at(-1)?.id ?? 0;

/** New rows of the transcript. A tool's row changes when it ends, so known rows are replaced too. */
export function addEntries(s: ChatState, fresh: Entry[]): ChatState {
  if (!fresh.length) return s;
  const known = new Map(fresh.map((e) => [e.id, e]));
  const last = lastId(s);
  const entries = [...s.entries.map((e) => known.get(e.id) ?? e), ...fresh.filter((e) => e.id > last)].slice(-MAX);
  return { ...s, entries };
}

/** A live event of this session. `reload`: the transcript has news. */
export function onLive(s: ChatState, ev: LiveEvent): { state: ChatState; reload: boolean } {
  const keep = (state: ChatState, reload = false) => ({ state, reload });
  switch (ev.type) {
    case "turn_start": return keep({ ...s, working: true });
    case "turn_end": return keep({ ...s, working: false, drafts: {} }, true);
    case "tool": return keep(s, ev.op === "end");
    case "transcript": return keep((ev.entry as { kind?: string } | undefined)?.kind === "assistant" ? { ...s, drafts: {} } : s, true);
    case "console": {
      const id = String(ev.id ?? "");
      if (ev.op === "send" || ev.op === "edit") return keep({ ...s, drafts: { ...s.drafts, [id]: String(ev.text ?? "") } });
      if (ev.op === "delete") { const { [id]: _, ...drafts } = s.drafts; return keep({ ...s, drafts }); }
      if (ev.op === "choice") return keep({ ...s, choices: [...s.choices.filter((c) => c.id !== id), choiceOf(ev)] });
      if (ev.op === "choice_done") return keep({ ...s, choices: s.choices.filter((c) => c.id !== id) });
      return keep(s);
    }
    default: return keep(s);
  }
}

export const choiceOf = (ev: LiveEvent): Choice => ({ id: String(ev.id), channelKey: String(ev.channelKey ?? ""), title: String(ev.title ?? ""), options: (ev.options as string[] | undefined) ?? [],
  createdAt: Number(ev.at) || 0, ...(ev.text ? { body: String(ev.text) } : {}), ...(ev.expiresAt ? { expiresAt: Number(ev.expiresAt) } : {}) });
