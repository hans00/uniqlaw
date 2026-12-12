// Per-chat activity record (heartbeat v2, docs/design/heartbeat-v2.md §6): when a human last wrote, when the agent
// last posted, and the agent's recent outreach (posts a beat caused, not a human). Information for the agent's own
// judgement; nothing here holds or blocks a message.

/** Scheduler jobs whose turns are beats: a post they cause is outreach. */
export const BEAT_JOBS: ReadonlySet<string> = new Set(["agenda", "heartbeat"]);

export interface ChatActivityInfo {
  lastHumanAt?: number;
  lastAgentAt?: number;
  /** Recent outreach, oldest first; answered = a human wrote in the chat after it. */
  outreach: { at: number; answered: boolean }[];
}

interface Rec { h?: number; a?: number; o: number[] }
interface Kv { get(k: string): string | undefined; set(k: string, v: string): void }

const KEEP = 10;
const PREFIX = "chat-activity:";

export class ChatActivity {
  private cache = new Map<string, Rec>();
  constructor(private kv: Kv) {}

  private rec(key: string): Rec {
    let r = this.cache.get(key);
    if (!r) {
      try { r = JSON.parse(this.kv.get(PREFIX + key) ?? "") as Rec; } catch { r = undefined; }
      r = { ...(r?.h ? { h: r.h } : {}), ...(r?.a ? { a: r.a } : {}), o: Array.isArray(r?.o) ? r!.o.filter(Number.isFinite) : [] };
      this.cache.set(key, r);
    }
    return r;
  }
  private save(key: string, r: Rec) { try { this.kv.set(PREFIX + key, JSON.stringify(r)); } catch { /* best effort */ } }

  noteHuman(key: string, at = Date.now()) {
    const r = this.rec(key);
    r.h = Math.max(r.h ?? 0, at);
    this.save(key, r);
  }

  /** The agent posted in the chat; outreach = a beat caused it. Several posts of one outreach within a minute count once. */
  noteAgent(key: string, at = Date.now(), outreach = false) {
    const r = this.rec(key);
    r.a = Math.max(r.a ?? 0, at);
    if (outreach) {
      const last = r.o.at(-1);
      if (last === undefined || at - last > 60_000) r.o.push(at);
      if (r.o.length > KEEP) r.o.splice(0, r.o.length - KEEP);
    }
    this.save(key, r);
  }

  get(key: string): ChatActivityInfo {
    const r = this.rec(key);
    return {
      ...(r.h ? { lastHumanAt: r.h } : {}), ...(r.a ? { lastAgentAt: r.a } : {}),
      outreach: r.o.map((at) => ({ at, answered: (r.h ?? 0) > at })),
    };
  }
}
