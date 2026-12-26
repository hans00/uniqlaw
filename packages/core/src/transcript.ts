// Provider-agnostic, bounded per-session transcript (for the web dashboard).
// Stored in state.db table `transcript`; each session keeps its last `max` entries.
import type { StateStore } from "./state.ts";

export type TranscriptKind = "prompt" | "assistant" | "thinking" | "tool" | "permission" | "turn_end" | "system";

export interface TranscriptEntry {
  id: number;
  channelKey: string;
  at: number;
  kind: TranscriptKind;
  text: string;
  meta?: Record<string, unknown>;
}

export class TranscriptStore {
  constructor(private store: StateStore, private max = 500) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS transcript (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_key TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS transcript_key ON transcript(channel_key, id);`);
  }

  append(channelKey: string, kind: TranscriptKind, text: string, meta?: Record<string, unknown>) {
    const db = this.store.db;
    db.query("INSERT INTO transcript (channel_key, at, kind, text, meta) VALUES (?, ?, ?, ?, ?)")
      .run(channelKey, Date.now(), kind, text.length > 20_000 ? text.slice(0, 20_000) + "…" : text, meta ? JSON.stringify(meta) : null);
    db.query(`DELETE FROM transcript WHERE channel_key = ? AND id <= (
      SELECT id FROM transcript WHERE channel_key = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(channelKey, channelKey, this.max);
  }

  /** Mark the latest call with this tool id as finished, with what it returned (capped). */
  finishTool(channelKey: string, toolId: string, ok: boolean, summary?: string) {
    this.updateTool(channelKey, toolId, { ok, ...(summary ? { result: summary.length > 4000 ? summary.slice(0, 4000) + "…" : summary } : {}) });
  }

  /** Add to the meta of the latest call with this tool id. */
  updateTool(channelKey: string, toolId: string, add: Record<string, unknown>) {
    const row = this.store.db.query("SELECT id, meta FROM transcript WHERE channel_key = ? AND kind = 'tool' AND json_extract(meta, '$.id') = ? ORDER BY id DESC LIMIT 1")
      .get(channelKey, toolId) as { id: number; meta: string } | null;
    if (!row) return;
    this.store.db.query("UPDATE transcript SET meta = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.meta), ...add }), row.id);
  }

  list(channelKey: string, limit = this.max, afterId = 0): TranscriptEntry[] {
    const rows = this.store.db.query("SELECT * FROM transcript WHERE channel_key = ? AND id > ? ORDER BY id DESC LIMIT ?")
      .all(channelKey, afterId, limit) as Record<string, unknown>[];
    return rows.reverse().map((r) => ({
      id: r.id as number, channelKey: r.channel_key as string, at: r.at as number, kind: r.kind as TranscriptKind,
      text: r.text as string, ...(r.meta ? { meta: JSON.parse(r.meta as string) } : {}),
    }));
  }
}

/** Runtime events for live UIs (SSE). */
export type RuntimeEvent =
  | { type: "state"; channelKey: string; state: string; at: number }
  | { type: "turn_start"; channelKey: string; at: number }
  | { type: "turn_end"; channelKey: string; reason: string; error?: string; at: number }
  | { type: "transcript"; channelKey: string; entry: Omit<TranscriptEntry, "id"> }
  /** Output for the web console (console-platform.ts): a reply message and its live edits, typing, and
   *  permission choices. `deviceId` sent the message; `channelKey` is the session. */
  | { type: "console"; op: "send" | "edit" | "delete" | "typing" | "choice" | "choice_done"; deviceId: string; channelKey: string; id: string;
      text?: string; title?: string; options?: string[]; index?: number; expiresAt?: number; at: number }
  /** Message-bus traffic between sessions (docs §17 M5): an ask, trigger, notify, worker task, A2A request, or a
   *  task's result travelling back. `from`/`to` are session keys, remote agent names, `a2a:<remote>` or a caller
   *  label ("cli", "api"). No message text: the graph only draws the packet. */
  | { type: "bus"; from: string; to: string; mode: BusMode; taskId?: string; ok?: boolean; at: number }
  /** A chat message crossing the boundary (docs §17 M11): one that came in from a platform, or one UniQlaw sent
   *  out (send / sendFile; edits are not counted). No text: the console only animates it. `chat` is the chat key. */
  | { type: "message"; dir: "in" | "out"; platform: string; chat: string; at: number }
  /** A tool call starting or ending in a session (the graph shows Claude's Task / Agent calls as subagents).
   *  `title` is the name for people (toolTitle); `label` is set for subagent tools only (their description). */
  | { type: "tool"; channelKey: string; op: "start" | "end"; id: string; name: string; title?: string; label?: string; ok?: boolean;
      /** end: an excerpt of what the tool returned (the console's chat shows it under the call). */
      summary?: string; at: number }
  /** A permission prompt put to a human (any platform, or the console) and its end, however it was decided. */
  | { type: "permission"; channelKey: string; op: "ask" | "done"; id: string; tool: string; at: number }
  /** Computer use (docs §18.6): a session acts on a desktop (start, end), or a person stopped, resumed, took over or
   *  gave back (control). */
  | { type: "computer"; op: "start" | "end" | "control"; desktop?: string; channelKey?: string; at: number }
  /** For phones (docs §22): a question waiting for an operator (`choice`: its id, `options`), that question settled
   *  (`done`), or a finished message to one phone (`phone`). Plain text, shortened; `at` always increases. */
  | { type: "alert"; id: string; kind: "choice" | "done" | "message"; phone?: string; channelKey: string; title: string; text: string;
      choice?: string; options?: string[]; expiresAt?: number; at: number }
  /** Apps (docs/design/apps.md §4.6). `data`: the app's data changed, as a JSON Patch (RFC 6902) on the data as it
   *  was at `seq` - 1; a client that misses a number fetches the whole app again. `def`: its definition changed
   *  (`rev`). `removed`: deleted. `action`: one of its actions started or ended (`run` tells two runs apart;
   *  `device`: who pressed, none for a source; `toast`: a line for whoever pressed). */
  | { type: "app"; op: "data"; app: string; seq: number; patch: { op: string; path: string; from?: string; value?: unknown }[]; at: number }
  | { type: "app"; op: "def" | "removed"; app: string; rev: number; at: number }
  | { type: "app"; op: "action"; app: string; name: string; run: string; state: "start" | "ok" | "error"; error?: string; device?: string;
      toast?: { text: string; tone?: string }; at: number };

export type BusMode = "ask" | "trigger" | "notify" | "result" | "worker" | "a2a";
