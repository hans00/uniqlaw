// Heartbeat v2 agenda file (docs/design/heartbeat-v2.md §3): one Markdown file of items the agent keeps an eye on.
// Hand edits are expected: unknown lines are kept, unparsable ones reported, writes re-read first.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseUtcOffset } from "@uniqlaw/core";

export interface AgendaItem {
  id: string;
  what: string;
  look: string;
  /** Session key, or "heartbeat". Missing (hand-written) = heartbeat. */
  run?: string;
  doneWhen?: string;
  from?: string;
  log: string[];
  /** When a beat last delivered it (epoch ms), written by the scheduler. */
  looked?: number;
  /** Other `- key: value` lines and free lines, kept verbatim in order. */
  extra: string[];
}

export interface AgendaDoc { preamble: string[]; items: AgendaItem[]; problems: { id: string; problem: string }[] }

const HEAD = /^##\s+(\S+)\s+[·\-–—:]\s+(.+?)\s*$/;
const FIELD = /^-\s+([a-z][\w-]*)\s*:\s*(.*)$/i;
const KNOWN = new Set(["look", "run", "done-when", "from", "log", "looked"]);
export const LOG_KEEP = 5;

const DEFAULT_PREAMBLE = [
  "# Agenda",
  "",
  "<!-- Kept by UniQlaw (heartbeat, agenda mode). One \"## <id> · <what>\" block per item; edit freely.",
  "     look: <YYYY-MM-DD HH:MM> | every <n>m|h|d|w | <time> then every <n>… | after-reply | after-reply or <time>",
  "     run: the session that looks at it, or heartbeat. looked: written by UniQlaw. -->",
  "",
];

// ── time ────────────────────────────────────────────────────────────────────

/** Minutes the timezone is ahead of UTC at instant t. */
function offsetAt(t: number, tz: string): number {
  const off = parseUtcOffset(tz);
  if (off !== null) return off;
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
    return Math.round((local - Math.floor(t / 60_000) * 60_000) / 60_000);
  } catch { return 0; }
}

/** Epoch ms of a wall-clock time in tz. */
export function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  let t = asUtc - offsetAt(asUtc, tz) * 60_000;
  t = asUtc - offsetAt(t, tz) * 60_000;
  return t;
}

/** "YYYY-MM-DD HH:MM" in tz. */
export function formatLocal(t: number, tz: string): string {
  const s = new Date(t + offsetAt(t, tz) * 60_000).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)}`;
}

/** "YYYY-MM-DD HH:MM:SS[.mmm]" in tz: the exact instant, for stamps (`looked`) that must round-trip. */
export function formatLocalExact(t: number, tz: string): string {
  const s = new Date(t + offsetAt(t, tz) * 60_000).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 19)}${t % 1000 ? s.slice(19, 23) : ""}`;
}

const UNIT: Record<string, number> = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

export function parseDuration(s: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|w)$/i.exec(s.trim());
  return m ? Number(m[1]) * UNIT[m[2]!.toLowerCase()]! : undefined;
}

/** An absolute time: ISO with offset / Z, or a local "YYYY-MM-DD[ T]HH:MM[:SS]" / "YYYY-MM-DD" (09:00) in tz. */
export function parseTime(s: string, tz: string): number | undefined {
  const t = s.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(t) && /T|\s\d/.test(t)) { const v = Date.parse(t.replace(" ", "T")); return Number.isFinite(v) ? v : undefined; }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(t);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const h = m[4] !== undefined ? Number(m[4]) : 9, mi = m[5] !== undefined ? Number(m[5]) : 0;
  const sec = m[6] !== undefined ? Number(m[6]) : 0, ms = m[7] !== undefined ? Number(m[7].padEnd(3, "0")) : 0;
  if (h > 23 || mi > 59 || sec > 59) return undefined;
  return zonedEpoch(y, mo, d, h, mi, tz) + sec * 1000 + ms;
}

export interface Look { at?: number; every?: number; afterReply?: boolean }

/** look grammar: <time> | every <dur> | <time> then every <dur> | after-reply | after-reply or <time>. */
export function parseLook(s: string, tz: string): Look | string {
  const t = s.trim().replace(/\s+/g, " ");
  if (/^after-reply$/i.test(t)) return { afterReply: true };
  let m = /^after-reply or (.+)$/i.exec(t);
  if (m) { const at = parseTime(m[1]!, tz); return at === undefined ? `can't read the time "${m[1]}"` : { afterReply: true, at }; }
  m = /^every (.+)$/i.exec(t);
  if (m) { const every = parseDuration(m[1]!); return every ? { every } : `can't read the duration "${m[1]}" (e.g. 30m, 4h, 1d, 2w)`; }
  m = /^(.+?) then every (.+)$/i.exec(t);
  if (m) {
    const at = parseTime(m[1]!, tz), every = parseDuration(m[2]!);
    if (at === undefined) return `can't read the time "${m[1]}"`;
    return every ? { at, every } : `can't read the duration "${m[2]}"`;
  }
  const at = parseTime(t, tz);
  return at === undefined ? `can't read look "${s}" (a time like 2026-12-18 09:00, "every 1d", "<time> then every 4h", "after-reply", "after-reply or <time>")` : { at };
}

/** When the item was added: the time at the end of its `from` line ("<key> · <who> · YYYY-MM-DD HH:MM"). */
export function addedAt(item: AgendaItem, tz: string): number | undefined {
  const last = item.from?.split("·").at(-1)?.trim();
  return last ? parseTime(last, tz) : undefined;
}

export type ItemState = "due" | "waiting" | "dormant" | "invalid";

/**
 * Due rules (§5.1): one-shot times fire once (then dormant until look changes); cadences come back at looked + every;
 * after-reply re-arms on the next human message after looked (or after it was added).
 */
export function itemState(item: AgendaItem, now: number, tz: string, o: { lastHumanAt?: number; armedAt?: number }): ItemState {
  const look = parseLook(item.look, tz);
  if (typeof look === "string") return "invalid";
  // armedAt: when this look was set (exact; a look change re-arms). Without it, when the item was added.
  // A delivery before the current look was armed belongs to an earlier look and doesn't count.
  const looked = item.looked !== undefined && (o.armedAt === undefined || item.looked >= o.armedAt) ? item.looked : undefined;
  const base = Math.max(looked ?? -Infinity, o.armedAt ?? addedAt(item, tz) ?? now);
  const atFired = look.at !== undefined && looked !== undefined && looked >= look.at;
  if (look.afterReply) {
    const replied = (o.lastHumanAt ?? 0) > base;
    const timeDue = look.at !== undefined && now >= look.at && !atFired;
    return replied || timeDue ? "due" : "waiting";
  }
  if (look.every !== undefined) {
    if (look.at !== undefined && now < look.at) return "waiting";
    if (look.at !== undefined && !atFired) return "due";
    return now >= base + look.every ? "due" : "waiting";
  }
  if (atFired) return "dormant";
  return now >= look.at! ? "due" : "waiting";
}

// ── file ────────────────────────────────────────────────────────────────────

export function parseAgenda(text: string, tz: string): AgendaDoc {
  const preamble: string[] = [];
  const items: AgendaItem[] = [];
  const problems: { id: string; problem: string }[] = [];
  let cur: AgendaItem | undefined;
  for (const line of text.split(/\r?\n/)) {
    const h = HEAD.exec(line);
    if (h && line.startsWith("## ")) {
      cur = { id: h[1]!, what: h[2]!, look: "", log: [], extra: [] };
      items.push(cur);
      continue;
    }
    if (!cur) { preamble.push(line); continue; }
    const f = FIELD.exec(line.trim());
    if (!f) { if (line.trim()) cur.extra.push(line); continue; }
    const key = f[1]!.toLowerCase(), val = f[2]!.trim();
    switch (key) {
      case "look": cur.look = val; break;
      case "run": cur.run = val; break;
      case "done-when": cur.doneWhen = val; break;
      case "from": cur.from = val; break;
      case "log": cur.log.push(val); break;
      case "looked": { const t = parseTime(val, tz); if (t !== undefined) cur.looked = t; else problems.push({ id: cur.id, problem: `can't read looked "${val}"` }); break; }
      default: cur.extra.push(line);
    }
  }
  while (preamble.length && !preamble.at(-1)!.trim()) preamble.pop();
  const seen = new Set<string>();
  for (const it of items) {
    if (!it.look) problems.push({ id: it.id, problem: "no look line" });
    else { const l = parseLook(it.look, tz); if (typeof l === "string") problems.push({ id: it.id, problem: l }); }
    if (seen.has(it.id)) problems.push({ id: it.id, problem: "duplicate id" });
    seen.add(it.id);
  }
  return { preamble, items, problems };
}

export function renderAgenda(doc: AgendaDoc, tz: string): string {
  const out = [...(doc.preamble.length ? doc.preamble : DEFAULT_PREAMBLE)];
  if (out.at(-1)?.trim()) out.push("");
  for (const it of doc.items) {
    out.push(`## ${it.id} · ${oneLine(it.what)}`);
    out.push(`- look: ${oneLine(it.look)}`);
    if (it.run) out.push(`- run: ${oneLine(it.run)}`);
    if (it.doneWhen) out.push(`- done-when: ${oneLine(it.doneWhen)}`);
    if (it.from) out.push(`- from: ${oneLine(it.from)}`);
    for (const l of it.log.slice(-LOG_KEEP)) out.push(`- log: ${oneLine(l)}`);
    if (it.looked !== undefined) out.push(`- looked: ${formatLocalExact(it.looked, tz)}`);
    out.push(...it.extra.filter((l) => !KNOWN.has(FIELD.exec(l.trim())?.[1]?.toLowerCase() ?? "")));
    out.push("");
  }
  return out.join("\n").replace(/\n+$/, "\n");
}

export const oneLine = (s: string) => s.replace(/\s*\r?\n\s*/g, " ").trim();

/** The agenda file: read on demand; changes go through update() (serialized, re-read first, atomic write). */
export class AgendaFile {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string, private tz: string) {}

  read(): AgendaDoc {
    const text = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
    return parseAgenda(text, this.tz);
  }

  /** Apply fn to a fresh read and write the result (unless fn returns false). Calls run one at a time. */
  update<T>(fn: (doc: AgendaDoc) => T | false): Promise<T | false> {
    const run = async () => {
      const doc = this.read();
      const r = fn(doc);
      if (r === false) return false;
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}`;
      writeFileSync(tmp, renderAgenda(doc, this.tz));
      renameSync(tmp, this.path);
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }
}
