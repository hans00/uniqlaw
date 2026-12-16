// One-time provenance migration of MEMORY.md (dreaming conflicts / provenance, docs §8.7).
// Before it, promoted lines carried only `<!-- src:<key> memory/<note> -->`; the deep phase now needs each entry's day
// (written:) and the channel that wrote it (by:). For every MEMORY.md entry without by:
//   written  not stored: it is the day of the daily note src: points at (hand-written entries have none: "unknown")
//   by       memory_write's record in state.db (memory_meta), else recovered from the id: an id is
//            sha1("<ms>:<source>:<text>")[0..10], so the daily-note line (its day, HH:MM and exact text) is hashed with
//            every known session name over the 60 000 ms of that minute; else "unknown" (also for hand-written entries)
// It runs once (state.db kv "memory:provenance" = version) on the daemon's start and before a dreaming sweep, keeps a
// copy of the old file in memory/.history/premigration-MEMORY-*.md (not pruned), and is idempotent: entries that
// already have by: are left alone, so running it again changes nothing. dryRun lists the changes and writes nothing.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_FILE, chunkMarkdown, cleanChannel, formatAnnotation, wallClock, type EntryAnnotation, type MemoryStore } from "./memory.ts";

export const PROVENANCE_VERSION = "1";
const VERSION_KEY = "provenance";

export interface MigrationChange {
  /** First line of the entry in MEMORY.md (1-based). */
  line: number;
  before: string;
  after: string;
  written: string;
  by: string;
  /** Where by: came from. */
  how: "meta" | "note" | "hash" | "unknown" | "hand-written";
}
export interface MigrationResult {
  version: string; skipped: boolean; dryRun: boolean; changed: MigrationChange[]; backup?: string;
  /** Size of MEMORY.md before and after (the annotations add some 20-60 bytes per entry). */
  bytesBefore: number; bytesAfter: number;
}

/** Keep a pre-image of MEMORY.md under memory/.history/; files with the prefix beyond `keep` are pruned (keep < 0: none). */
export function saveHistory(dir: string, content: string, now: Date, keep: number, prefix = "MEMORY-"): string | undefined {
  if (!content) return undefined;
  const h = join(dir, ".history");
  mkdirSync(h, { recursive: true, mode: 0o700 });
  const file = join(h, `${prefix}${now.toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, content, { mode: 0o600 });
  if (keep >= 0) {
    const old = readdirSync(h).filter((f) => f.startsWith(prefix)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - keep))) rmSync(join(h, f), { force: true });
  }
  return file;
}

/** Epoch ms of the start of a wall-clock minute (day "YYYY-MM-DD", time "HH:MM") in a timezone. */
export function minuteStart(day: string, hhmm: string, tz: string): number {
  const target = Date.parse(`${day}T${hhmm}:00Z`);
  let t = target;
  for (let i = 0; i < 3; i++) {
    const w = wallClock(new Date(t), tz);
    const d = Date.parse(`${w.date}T${w.time}:00Z`) - target;
    if (!d) break;
    t -= d;
  }
  return t;
}

/** The exact text memory_write hashed, rebuilt from a daily-note entry's raw lines, and the minute it was written. */
export function noteEntryOrigin(raw: string[]): { text: string; time: string } | undefined {
  const joined = raw.join("\n").replace(/\s*<!--\s*m:[a-z0-9]+(?:\s+by:[^\s<>]+)?\s*-->\s*$/, "");
  const [first, ...rest] = joined.split("\n");
  const m = first?.match(/^- (\d{2}:\d{2}) ([^]*)$/);
  if (!m) return undefined;
  return { time: m[1]!, text: [m[2]!, ...rest.map((l) => l.replace(/^ {2}/, ""))].join("\n") };
}

/** Which of `sources` wrote entry `id` (text written at some ms within the minute starting at `from`). */
export function recoverSource(id: string, text: string, from: number, sources: string[]): string | undefined {
  for (let ms = from; ms < from + 60_000; ms++) {
    for (const s of sources) {
      if (new Bun.CryptoHasher("sha1").update(`${ms}:${s}:${text}`).digest("hex").startsWith(id)) return s;
    }
  }
  return undefined;
}

export function migrateMemoryProvenance(memory: MemoryStore, opts: { dryRun?: boolean; now?: Date; force?: boolean } = {}): MigrationResult {
  const dryRun = !!opts.dryRun;
  const res: MigrationResult = { version: PROVENANCE_VERSION, skipped: false, dryRun, changed: [], bytesBefore: 0, bytesAfter: 0 };
  if (!dryRun && !opts.force && memory.stateGet(VERSION_KEY) === PROVENANCE_VERSION) return { ...res, skipped: true };
  const path = memory.memoryPath();
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = before.split("\n");
  let sources: string[] | undefined;
  const noteCache = new Map<string, string[] | null>();
  const noteLines = (p: string) => {
    if (!noteCache.has(p)) { const abs = join(memory.dir, p); noteCache.set(p, existsSync(abs) ? readFileSync(abs, "utf8").split("\n") : null); }
    return noteCache.get(p)!;
  };
  /** by: of an entry promoted from daily-note entry `key` in `notePath`. */
  const resolve = (key: string, notePath: string | undefined): { by: string; how: MigrationChange["how"] } => {
    const meta = memory.meta(key);
    if (meta) return { by: cleanChannel(meta.source), how: "meta" };
    if (!key.startsWith("m:") || !notePath) return { by: "unknown", how: "unknown" };
    const chunk = memory.locate(key, notePath);
    if (chunk?.by) return { by: chunk.by, how: "note" };
    const all = noteLines(notePath);
    const day = notePath.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    const origin = chunk && all ? noteEntryOrigin(all.slice(chunk.startLine - 1, chunk.endLine)) : undefined;
    if (!origin || !day) return { by: "unknown", how: "unknown" };
    sources ??= memory.knownSources();
    const s = recoverSource(key.slice(2), origin.text, minuteStart(day, origin.time, memory.timezone), sources);
    return s ? { by: cleanChannel(s), how: "hash" } : { by: "unknown", how: "unknown" };
  };

  // Only list items are entries to annotate: paragraphs, tables and anything inside a code fence are left as they are.
  const fenced = new Set<number>();
  let open = false;
  lines.forEach((l, i) => { const fence = /^\s*(```|~~~)/.test(l); if (open || fence) fenced.add(i + 1); if (fence) open = !open; });
  const chunks = chunkMarkdown(MEMORY_FILE, before).filter((c) => !fenced.has(c.startLine) && /^\s*[-*]\s+/.test(lines[c.startLine - 1]!));
  for (const c of [...chunks].reverse()) {
    const a = c.annot;
    if (a?.by) continue; // already migrated (or written by the new dreaming)
    const written = a?.written ?? a?.src?.path?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    const r = a?.src ? resolve(a.src.key, a.src.path) : { by: "unknown", how: "hand-written" as const };
    // written: comes from the src note's day when the entry is read; it is not stored.
    const annot: EntryAnnotation = { ...(a ?? { prev: [], conflict: [] }), by: r.by };
    const raw = lines.slice(c.startLine - 1, c.endLine);
    const old = raw.join("\n");
    const at = raw.findIndex((l) => /<!--\s*(?:src|written|by|prev|conflict):/.test(l));
    if (at >= 0) raw[at] = raw[at]!.replace(/<!--\s*(?:src|written|by|prev|conflict):[^]*?-->/, formatAnnotation(annot));
    else raw[raw.length - 1] = `${raw.at(-1)} ${formatAnnotation(annot)}`;
    lines.splice(c.startLine - 1, raw.length, ...raw);
    res.changed.unshift({ line: c.startLine, before: old, after: raw.join("\n"), written: written ?? "unknown", by: r.by, how: r.how });
  }
  res.bytesBefore = Buffer.byteLength(before);
  res.bytesAfter = Buffer.byteLength(lines.join("\n"));
  if (dryRun) return res;
  if (res.changed.length) {
    const now = opts.now ?? new Date();
    res.backup = saveHistory(memory.dir, before, now, -1, "premigration-MEMORY-");
    writeFileSync(`${path}.tmp`, lines.join("\n"), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  memory.stateSet(VERSION_KEY, PROVENANCE_VERSION);
  return res;
}
