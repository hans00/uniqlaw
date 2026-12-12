// Heartbeat v2 (docs/design/heartbeat-v2.md): an agenda the agent keeps and paces itself. Due items are grouped by
// their run target (the session that added them, or the heartbeat session); each target gets one beat with its own
// due items. The heartbeat session also wakes when its own heartbeat_next delay has passed.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { ChatActivityInfo, ChatCommand, GatewayTool, Logger, Scheduler, SchedulerApi, SessionInfo } from "@uniqlaw/core";
import { AgendaFile, addedAt, formatLocal, itemState, oneLine, parseDuration, parseLook, type AgendaDoc, type AgendaItem, type ItemState } from "./agenda.ts";
import { inExcludeWindow } from "./exclude.ts";

export interface AgendaConfig {
  /** Session key of the heartbeat session (settings `target`, default "heartbeat"). */
  target: string;
  file: string;
  minDelay: number;      // minutes
  maxDelay: number;      // minutes
  idleWindow: number;    // minutes
  maxBeatsPerDay: number;
  excludeWindows: { start: string; end: string }[];
  replyTo?: string;
  profile?: string;
  model?: string;
  prompt: string;
  templateFile: string;
}

/** `run` value naming the heartbeat session. */
export const HEARTBEAT_RUN = "heartbeat";
const DORMANT_CAP = 10;
const CLOSED_KEEP_MS = 7 * 86_400_000;
const MIN = 60_000;

interface Closed { id: string; what: string; run?: string; from?: string; reason: string; at: number }
interface Group { target: string; items: AgendaItem[]; notes: string[]; selfWake: boolean }

export class AgendaScheduler implements Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private api?: SchedulerApi;
  readonly file: AgendaFile;
  private warned = new Set<string>();
  private ticking = false;

  constructor(private cfg: AgendaConfig, private projectDir: string, private tz: string, private log: Logger, private now: () => number = () => Date.now()) {
    this.file = new AgendaFile(resolve(projectDir, cfg.file), tz);
  }

  start(api: SchedulerApi) {
    this.api = api;
    // Bootstrap the heartbeat session's own pacing: its first beat comes minDelay after agenda mode starts.
    if (!this.kv("hb:nextWake")) this.kvSet("hb:nextWake", this.now() + this.cfg.minDelay * MIN);
    this.timer = setInterval(() => void this.tick(), MIN);
    this.log.info("heartbeat (agenda mode) started", { file: this.file.path, target: this.cfg.target });
  }
  stop() { clearInterval(this.timer); }

  // ── kv ──
  private kv(k: string): number { return Number(this.api?.kvGet(k) ?? 0) || 0; }
  private kvSet(k: string, v: number | string) { this.api?.kvSet(k, String(v)); }
  private kvJson<T>(k: string, d: T): T { try { return JSON.parse(this.api?.kvGet(k) ?? "") as T; } catch { return d; } }

  /** When the item's current look was set: exact for tool edits; a hand-written or hand-changed look counts from when
   *  it is first seen (a new item: from its `from` time). Keyed by id, re-armed whenever the look text changes. */
  private armedAt(item: AgendaItem): number {
    const k = `arm:${item.id}`;
    const rec = this.kvJson<{ look: string; at: number } | null>(k, null);
    if (rec && rec.look === item.look) return rec.at;
    // First sight: armed when added (or when last delivered, if earlier); a changed look: armed now.
    const at = rec ? this.now() : Math.min(addedAt(item, this.tz) ?? Infinity, item.looked ?? Infinity, this.now());
    this.arm(item.id, item.look, at);
    return at;
  }
  private arm(id: string, look: string, at = this.now()) { this.api?.kvSet(`arm:${id}`, JSON.stringify({ look, at })); }

  private runTarget(item: AgendaItem): string { return !item.run || item.run === HEARTBEAT_RUN ? this.cfg.target : item.run; }
  private isHeartbeat(key: string) { return key === this.cfg.target || key === HEARTBEAT_RUN; }

  /** Ids with parse problems (unreadable stamp, duplicate id, bad look) in the last read: never scheduled. */
  private bad = new Set<string>();
  private readDoc(): AgendaDoc {
    const doc = this.file.read();
    this.bad = new Set(doc.problems.map((p) => p.id));
    return doc;
  }

  /** looked, unless it belongs to an earlier look (the look changed by hand since). */
  private liveLooked(item: AgendaItem): number | undefined {
    return item.looked !== undefined && item.looked >= this.armedAt(item) ? item.looked : undefined;
  }

  stateOf(item: AgendaItem): ItemState {
    if (this.bad.has(item.id)) return "invalid";
    const t = this.runTarget(item);
    const lastHumanAt = this.isHeartbeat(t) ? undefined : this.api?.chatActivity?.(t).lastHumanAt;
    return itemState(item, this.now(), this.tz, { ...(lastHumanAt ? { lastHumanAt } : {}), armedAt: this.armedAt(item) });
  }

  closed(): Closed[] {
    const cut = this.now() - CLOSED_KEEP_MS;
    return this.kvJson<Closed[]>("closed", []).filter((c) => c.at >= cut);
  }

  // ── tick ──────────────────────────────────────────────────────────────────

  /** One pass: fire a beat for every target that has something due and is free. Returns the targets fired. */
  async tick(): Promise<string[]> {
    if (this.ticking || !this.api) return [];
    this.ticking = true;
    try { return await this.pass(); } finally { this.ticking = false; }
  }

  private async pass(): Promise<string[]> {
    const api = this.api!;
    const now = this.now();
    const doc = this.readDoc();
    for (const p of doc.problems) {
      const k = `${p.id}:${p.problem}`;
      if (!this.warned.has(k)) { this.warned.add(k); this.log.warn("agenda: unreadable item", p); }
    }
    this.checkMissedNext(now);
    if (this.kv("pausedUntil") > now) return [];
    if (inExcludeWindow(new Date(now), this.cfg.excludeWindows, this.tz)) return [];

    const stale = doc.items.filter((i) => !this.bad.has(i.id) && i.looked !== undefined && this.liveLooked(i) === undefined).map((i) => i.id);
    if (stale.length) {
      await this.file.update((d) => { for (const it of d.items) if (stale.includes(it.id)) delete it.looked; });
      for (const it of doc.items) if (stale.includes(it.id)) delete it.looked;
    }
    const groups = new Map<string, Group>();
    const group = (t: string) => { let g = groups.get(t); if (!g) { g = { target: t, items: [], notes: [], selfWake: false }; groups.set(t, g); } return g; };
    for (const item of doc.items) {
      if (this.stateOf(item) !== "due") continue;
      const target = this.runTarget(item);
      if (this.isHeartbeat(target)) { group(this.cfg.target).items.push(item); continue; }
      const why = this.unusable(target);
      if (why) {
        const g = group(this.cfg.target);
        g.items.push(item);
        g.notes.push(`Item ${item.id} was meant to run in ${target}, which ${why}.${item.from ? ` It came from ${item.from.split("·")[0]!.trim()}.` : ""}`);
        continue;
      }
      group(target).items.push(item);
    }
    const nextWake = this.kv("hb:nextWake");
    if (nextWake && now >= nextWake) group(this.cfg.target).selfWake = true;

    const fired: string[] = [];
    for (const g of groups.values()) {
      const day = formatLocal(now, this.tz).slice(0, 10);
      if (this.kv(`beats:${day}`) >= this.cfg.maxBeatsPerDay) {
        if (!this.warned.has(`cap:${day}`)) { this.warned.add(`cap:${day}`); this.log.warn("agenda: daily beat cap reached; beats wait until tomorrow", { cap: this.cfg.maxBeatsPerDay }); }
        break;
      }
      if (this.deferred(g.target, now)) continue;
      const heartbeat = g.target === this.cfg.target;
      const text = heartbeat ? this.heartbeatPrompt(g, doc.items) : this.chatPrompt(g);
      const ok = await api.fire({
        channelKey: g.target, job: "agenda", text, raw: true,
        sourceLine: heartbeat ? "[UniQlaw heartbeat · agenda]" : "[UniQlaw agenda]",
        ...(heartbeat
          ? { ...(this.cfg.replyTo ? { deliverTo: this.cfg.replyTo } : {}), ...(this.cfg.profile ? { profile: this.cfg.profile } : {}), ...(this.cfg.model ? { model: this.cfg.model } : {}) }
          : this.info(g.target)?.kind === "chat" ? { deliverTo: g.target } : {}),
      }).catch((e) => { this.log.error("agenda beat failed", { target: g.target, e: String(e) }); return false; });
      if (ok === false) continue;
      this.kvSet(`lastBeat:${g.target}`, now);
      this.kvSet(`beats:${day}`, this.kv(`beats:${day}`) + 1);
      if (heartbeat) { this.kvSet("hb:beatAt", now); this.kvSet("hb:nextWake", 0); }
      if (g.items.length) {
        const ids = new Set(g.items.map((i) => i.id));
        await this.file.update((d) => { for (const it of d.items) if (ids.has(it.id)) it.looked = now; });
      }
      this.log.info("agenda beat", { target: g.target, items: g.items.map((i) => i.id), selfWake: g.selfWake });
      fired.push(g.target);
    }
    return fired;
  }

  private info(key: string): SessionInfo | undefined { return this.api?.sessionInfo?.(key); }

  /** Why a run target can't take its beat now (gone, or without the agenda tools), or undefined. */
  private unusable(target: string): string | undefined {
    const info = this.info(target);
    if (info && (!info.exists || info.kind === "a2a" || info.ephemeral)) return "no longer exists";
    if (this.api?.toolAllowed && !this.api.toolAllowed(target, "agenda_update")) return "can no longer use the agenda tools";
    return undefined;
  }

  /** Mechanical deferral (§5.2): busy, queued input, held, idleWindow (chats), minDelay since its last beat. */
  private deferred(target: string, now: number): boolean {
    const api = this.api!;
    if (api.isBusy(target)) return true;
    const info = this.info(target);
    if (info && (info.queued > 0 || info.held)) return true;
    if (now - this.kv(`lastBeat:${target}`) < this.cfg.minDelay * MIN) return true;
    if (info?.kind === "chat") {
      const a = api.chatActivity?.(target);
      const last = Math.max(a?.lastHumanAt ?? 0, a?.lastAgentAt ?? 0);
      if (now - last < this.cfg.idleWindow * MIN) return true;
    }
    return false;
  }

  /** The heartbeat beat ended without heartbeat_next: next wake = last delay doubled, up to maxDelay (§5.4). */
  private checkMissedNext(now: number) {
    const beatAt = this.kv("hb:beatAt");
    if (!beatAt || this.kv("hb:nextCalledAt") >= beatAt || this.kv("hb:nextWake")) return;
    if (this.api!.isBusy(this.cfg.target) || (this.info(this.cfg.target)?.queued ?? 0) > 0 || now - beatAt < MIN) return;
    const last = this.kv("hb:lastDelay") || this.cfg.minDelay * MIN;
    const delay = Math.min(last * 2, this.cfg.maxDelay * MIN);
    this.kvSet("hb:lastDelay", delay);
    this.kvSet("hb:nextWake", now + delay);
    this.kvSet("hb:nextCalledAt", now);
    this.api!.kvSet("hb:reason", "(heartbeat_next was not called; last delay doubled)");
    this.log.warn("agenda: the heartbeat beat ended without heartbeat_next", { nextInMin: Math.round(delay / MIN) });
  }

  // ── prompts ───────────────────────────────────────────────────────────────

  private itemLine(it: AgendaItem): string {
    const bits = [`look: ${it.look}`, ...(it.doneWhen ? [`done-when: ${it.doneWhen}`] : []), ...(this.liveLooked(it) !== undefined ? [`last looked ${formatLocal(it.looked!, this.tz)}`] : [])];
    const log = it.log.length ? ` Log: ${it.log.slice(-3).join(" | ")}` : "";
    return `- ${it.id} · ${it.what} (${bits.join("; ")}).${log}`;
  }

  private ago(t: number): string {
    const m = Math.max(0, Math.round((this.now() - t) / MIN));
    return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  }

  /** §6: information for the agent's own judgement, never a rule. */
  private outreachInfo(chat: string, label: string): string | undefined {
    const a: ChatActivityInfo | undefined = this.api?.chatActivity?.(chat);
    const parts: string[] = [];
    const last = a?.outreach.at(-1);
    if (last) parts.push(`your last outreach there was ${this.ago(last.at)}, ${last.answered ? "answered" : "unanswered"}`);
    const recent = a?.outreach.slice(-3) ?? [];
    const un = recent.filter((o) => !o.answered).length;
    if (recent.length > 1) parts.push(`${un} of your last ${recent.length} went unanswered`);
    if (a?.lastHumanAt) parts.push(`the human last wrote ${this.ago(a.lastHumanAt)}`);
    const stops = this.closed().filter((c) => (c.run === chat || c.from?.startsWith(chat)) ).slice(-5);
    const closedLine = stops.length ? ` Closed there recently: ${stops.map((c) => `"${c.what}" (${c.reason})`).join("; ")}.` : "";
    if (!parts.length && !closedLine) return undefined;
    return `[${label}: ${parts.join("; ") || "no outreach yet"}.${closedLine}]`;
  }

  private chatPrompt(g: Group): string {
    return [
      "[UniQlaw agenda — not a message from the user. Items you asked to look at again:]",
      "First: is the conversation here still going on or unresolved? If now isn't a good moment, push look later (agenda_update) and reply NO_REPLY.",
      ...g.items.map((i) => this.itemLine(i)),
      this.outreachInfo(g.target, "Outreach in this chat"),
      "Decide whether anything needs doing now. Update or close each item with agenda_update / agenda_done (an item you leave as is won't come back on its own unless it repeats).",
      "If nothing is worth saying, reply NO_REPLY.",
    ].filter(Boolean).join("\n");
  }

  private standing(): string {
    const p = resolve(this.projectDir, this.cfg.templateFile);
    const tpl = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
    return [tpl, this.cfg.prompt.trim()].filter(Boolean).join("\n\n");
  }

  private heartbeatPrompt(g: Group, all: AgendaItem[]): string {
    const states = all.map((i) => ({ i, s: this.stateOf(i) }));
    const dormant = states.filter((x) => x.s === "dormant").map((x) => x.i);
    const waiting = states.filter((x) => x.s === "waiting").length;
    const chats = [...new Set(g.items.map((i) => i.from?.split("·")[0]?.trim()).filter((c): c is string => !!c && this.info(c)?.kind === "chat"))];
    const streak = this.kv("hb:noopStreak");
    const standing = this.standing();
    return [
      "[UniQlaw heartbeat — not a message from the user.]",
      g.items.length ? "Due agenda items:" : (g.selfWake ? "No agenda items are due; this is the wake you asked for." : ""),
      ...g.items.map((i) => this.itemLine(i)),
      ...g.notes.map((n) => `[${n}]`),
      waiting ? `[${waiting} other item(s) are not due yet.]` : "",
      dormant.length ? `[Dormant items, delivered and untouched: ${dormant.length} (${dormant.slice(0, DORMANT_CAP).map((d) => `${d.id} ${d.run ?? HEARTBEAT_RUN}, looked ${d.looked !== undefined ? formatLocal(d.looked, this.tz).slice(5, 10) : "?"}`).join("; ")}${dormant.length > DORMANT_CAP ? "; …" : ""}).]` : "",
      ...chats.map((c) => this.outreachInfo(c, `Outreach in ${c}`)),
      streak ? `[Quiet beats in a row: ${streak}.]` : "",
      standing ? `Standing instructions:\n${standing}` : "",
      "For each due item, decide whether anything needs doing now: act with your tools, update or close it (agenda_update / agenda_done). If an item really belongs to a conversation, ask that conversation's session to add it there (agent_trigger), then close yours.",
      "Then call heartbeat_next with when to look again, a one-sentence reason, and noop: true if nothing needed doing. With noop, reply NO_REPLY.",
    ].filter(Boolean).join("\n");
  }

  // ── tools ─────────────────────────────────────────────────────────────────

  private requireApi(): SchedulerApi { if (!this.api) throw new Error("the agenda is not running yet"); return this.api; }

  /** run argument → stored run value, or an error (§4: no silent rewrites). */
  private resolveRun(run: unknown, caller: string): string {
    const r = typeof run === "string" ? run.trim() : undefined;
    if (r === HEARTBEAT_RUN || r === this.cfg.target) return HEARTBEAT_RUN;
    if (r && r !== "self" && r !== caller) throw new Error(`run can only be this session or heartbeat; you can set run: heartbeat`);
    if (this.isHeartbeat(caller)) return HEARTBEAT_RUN;
    const info = this.info(caller);
    if (info && (info.kind === "a2a" || info.ephemeral)) throw new Error(`this session can't own agenda items (it won't be here when they come due); you can set run: heartbeat`);
    return caller;
  }

  /** look argument → stored look ("now" / "in <dur>" become a time), or an error. */
  private resolveLook(look: unknown, run: string): string {
    const raw = String(look ?? "").trim();
    let v = raw;
    if (/^now$/i.test(raw)) v = formatLocal(this.now(), this.tz);
    const inM = /^in (.+)$/i.exec(raw);
    if (inM) { const d = parseDuration(inM[1]!); if (!d) throw new Error(`can't read the duration "${inM[1]}" (e.g. 30m, 4h, 3d)`); v = formatLocal(this.now() + d, this.tz); }
    const l = parseLook(v, this.tz);
    if (typeof l === "string") throw new Error(l);
    if (l.afterReply) {
      const target = run === HEARTBEAT_RUN ? this.cfg.target : run;
      if (this.isHeartbeat(target) || this.info(target)?.kind !== "chat") throw new Error("after-reply needs a chat to reply in; use a time");
    }
    return v;
  }

  private nextId(items: AgendaItem[]): string {
    const max = Math.max(this.kv("lastId"), ...items.map((i) => Number(/^a(\d+)$/.exec(i.id)?.[1] ?? 0)));
    this.kvSet("lastId", max + 1);
    return `a${max + 1}`;
  }

  private describe(i: AgendaItem) {
    return { id: i.id, what: i.what, look: i.look, run: i.run ?? HEARTBEAT_RUN, ...(i.doneWhen ? { doneWhen: i.doneWhen } : {}),
      ...(i.from ? { from: i.from } : {}), ...(i.log.length ? { log: i.log } : {}),
      ...(this.liveLooked(i) !== undefined ? { looked: formatLocal(i.looked!, this.tz) } : {}), state: this.stateOf(i) };
  }

  tools(): GatewayTool[] {
    const text = (n: number) => z.string().min(1).max(n);
    return [
      { name: "agenda_add",
        description: "Keep an eye on something: add an agenda item and you'll be woken to look at it again. look: a time (\"2026-12-18 09:00\", \"now\", \"in 3d\"), \"every 1d\", \"<time> then every 4h\", \"after-reply\" (after the human's next message here) or \"after-reply or <time>\". run: \"self\" (default, this session) or \"heartbeat\" (the internal heartbeat session, for things that belong to no conversation). done_when: when it's finished (you judge it).",
        inputSchema: { what: text(300), look: text(80), done_when: text(300).optional(), run: z.string().optional() },
        handler: async (a, caller) => {
          this.requireApi();
          const run = this.resolveRun(a.run, caller);
          const look = this.resolveLook(a.look, run);
          const who = this.isHeartbeat(caller) ? HEARTBEAT_RUN : caller;
          const r = await this.file.update((d) => {
            const item: AgendaItem = { id: this.nextId(d.items), what: oneLine(String(a.what)), look, run, log: [], extra: [],
              ...(a.done_when ? { doneWhen: oneLine(String(a.done_when)) } : {}), from: `${who} · agent · ${formatLocal(this.now(), this.tz)}` };
            d.items.push(item);
            this.arm(item.id, item.look);
            return item;
          });
          return r === false ? { error: "not saved" } : this.describe(r);
        } },
      { name: "agenda_update",
        description: "Change an agenda item: what, look (same forms as agenda_add; changing it re-arms the item), done_when, run (\"self\" = this session, or \"heartbeat\"), or add a note to its log.",
        inputSchema: { id: z.string(), what: text(300).optional(), look: text(80).optional(), done_when: text(300).optional(), run: z.string().optional(), note: text(300).optional() },
        handler: async (a, caller) => {
          this.requireApi();
          const run = a.run !== undefined ? this.resolveRun(a.run, caller) : undefined;
          const r = await this.file.update((d) => {
            const it = d.items.find((i) => i.id === String(a.id));
            if (!it) throw new Error(`no agenda item "${a.id}"`);
            const newRun = run ?? it.run ?? HEARTBEAT_RUN;
            if (a.look !== undefined) { it.look = this.resolveLook(a.look, newRun); delete it.looked; this.arm(it.id, it.look); }
            else if (run !== undefined && /after-reply/i.test(it.look)) this.resolveLook(it.look, newRun);
            if (run !== undefined) it.run = run;
            if (a.what !== undefined) it.what = oneLine(String(a.what));
            if (a.done_when !== undefined) it.doneWhen = oneLine(String(a.done_when));
            if (a.note !== undefined) it.log = [...it.log, `${formatLocal(this.now(), this.tz).slice(5)} ${oneLine(String(a.note))}`].slice(-5);
            return it;
          });
          return r === false ? { error: "not saved" } : this.describe(r);
        } },
      { name: "agenda_done", description: "Close an agenda item (done, no longer relevant, or the person asked you to stop). reason is kept for 7 days so you don't re-add it.",
        inputSchema: { id: z.string(), reason: text(200) },
        handler: async (a) => {
          this.requireApi();
          const r = await this.file.update((d) => {
            const i = d.items.findIndex((x) => x.id === String(a.id));
            if (i < 0) throw new Error(`no agenda item "${a.id}"`);
            return d.items.splice(i, 1)[0]!;
          });
          if (r === false) return { error: "not saved" };
          const closed = [...this.closed(), { id: r.id, what: r.what, ...(r.run ? { run: r.run } : {}), ...(r.from ? { from: r.from } : {}), reason: oneLine(String(a.reason)), at: this.now() }].slice(-50);
          this.api!.kvSet("closed", JSON.stringify(closed));
          return { closed: r.id };
        } },
      { name: "agenda_list", description: "List agenda items with their state (due, waiting, dormant = delivered once and left as is). run: \"self\" or \"heartbeat\" to filter.",
        inputSchema: { due_only: z.boolean().optional(), run: z.string().optional() },
        handler: async (a, caller) => {
          this.requireApi();
          const want = a.run === undefined ? undefined : this.isHeartbeat(String(a.run)) || (a.run === "self" && this.isHeartbeat(caller)) ? HEARTBEAT_RUN : a.run === "self" ? caller : String(a.run);
          const items = this.readDoc().items.filter((i) => want === undefined || (i.run ?? HEARTBEAT_RUN) === want).map((i) => this.describe(i));
          return { items: a.due_only ? items.filter((i) => i.state === "due") : items, recentlyClosed: this.closed().slice(-10).map((c) => ({ id: c.id, what: c.what, reason: c.reason })) };
        } },
      { name: "heartbeat_next",
        description: "Heartbeat session only, at the end of a beat: when to wake next (delaySeconds, clamped to the configured range), a one-sentence reason shown to humans, and noop: true if nothing needed doing (then reply NO_REPLY).",
        inputSchema: { delaySeconds: z.number().positive(), reason: text(200), noop: z.boolean() },
        handler: async (a, caller) => {
          this.requireApi();
          if (!this.isHeartbeat(caller)) throw new Error("heartbeat_next is for the heartbeat session; in this session, pace your items with agenda_update look");
          const delay = Math.min(Math.max(Number(a.delaySeconds) * 1000, this.cfg.minDelay * MIN), this.cfg.maxDelay * MIN);
          const now = this.now();
          this.kvSet("hb:nextWake", now + delay);
          this.kvSet("hb:lastDelay", delay);
          this.kvSet("hb:nextCalledAt", now);
          this.api!.kvSet("hb:reason", oneLine(String(a.reason)));
          const streak = a.noop ? this.kv("hb:noopStreak") + 1 : 0;
          this.kvSet("hb:noopStreak", streak);
          if (a.noop) this.log.info(`heartbeat quiet ×${streak}`, { nextInMin: Math.round(delay / MIN) });
          return { nextWake: formatLocal(now + delay, this.tz), clamped: delay !== Number(a.delaySeconds) * 1000 };
        } },
    ];
  }

  // ── chat commands ─────────────────────────────────────────────────────────

  chatCommands(): ChatCommand[] {
    return [{ name: "heartbeat", description: "the agenda: /heartbeat list | pause [30m|2h|1d] | resume | drop <id>",
      run: async (arg) => {
        this.requireApi();
        const [sub, rest = ""] = arg.trim().split(/\s+(.*)/s);
        switch ((sub || "list").toLowerCase()) {
          case "list": return this.listText();
          case "pause": {
            const d = rest.trim() ? parseDuration(rest) : 100 * 365 * 86_400_000;
            if (!d) return `Can't read "${rest}" (e.g. 30m, 2h, 1d).`;
            this.kvSet("pausedUntil", this.now() + d);
            return rest.trim() ? `⏸ Agenda beats paused until ${formatLocal(this.now() + d, this.tz)}.` : "⏸ Agenda beats paused until /heartbeat resume.";
          }
          case "resume": this.kvSet("pausedUntil", 0); return "▶️ Agenda beats resumed.";
          case "drop": {
            const id = rest.trim();
            if (!id) return "Usage: /heartbeat drop <id>";
            const r = await this.file.update((d) => { const i = d.items.findIndex((x) => x.id === id); return i < 0 ? false : d.items.splice(i, 1)[0]!; });
            if (r === false) return `No agenda item "${id}".`;
            this.api!.kvSet("closed", JSON.stringify([...this.closed(), { id: r.id, what: r.what, ...(r.run ? { run: r.run } : {}), ...(r.from ? { from: r.from } : {}), reason: "dropped by a human (/heartbeat drop)", at: this.now() }].slice(-50)));
            return `🗑 Dropped ${r.id} · ${r.what}`;
          }
          default: return "Usage: /heartbeat list | pause [30m|2h|1d] | resume | drop <id>";
        }
      } }];
  }

  listText(): string {
    const doc = this.readDoc();
    const now = this.now();
    const lines = doc.items.map((i) => {
      const s = this.stateOf(i);
      const mark = s === "due" ? "⏰ due" : s === "dormant" ? "💤 dormant" : s === "invalid" ? "⚠️ unreadable" : "⏳";
      return `• ${i.id} · ${i.what} — ${i.look} → ${i.run ?? HEARTBEAT_RUN} (${mark}${this.liveLooked(i) !== undefined ? `, looked ${formatLocal(i.looked!, this.tz)}` : ""})`;
    });
    const paused = this.kv("pausedUntil") > now ? `⏸ Paused until ${this.kv("pausedUntil") > now + 50 * 365 * 86_400_000 ? "/heartbeat resume" : formatLocal(this.kv("pausedUntil"), this.tz)}.` : "";
    const wake = this.kv("hb:nextWake");
    const reason = this.api?.kvGet("hb:reason");
    const streak = this.kv("hb:noopStreak");
    return [
      paused,
      `Heartbeat: next wake ${wake ? formatLocal(wake, this.tz) : "after the current beat"}${reason ? ` — ${reason}` : ""}${streak ? ` (quiet ×${streak})` : ""}.`,
      lines.length ? `Agenda (${lines.length}):\n${lines.join("\n")}` : "Agenda: empty.",
      ...doc.problems.slice(0, 5).map((p) => `⚠️ ${p.id}: ${p.problem}`),
    ].filter(Boolean).join("\n");
  }

  /** System prompt guidance for sessions that have the agenda tools (§4). */
  promptFragment(o: { channelKey: string; toolNames: string[] }): string | undefined {
    if (!o.toolNames.includes("agenda_add")) return undefined;
    const hb = this.isHeartbeat(o.channelKey);
    return [
      "Agenda (agenda_add / agenda_update / agenda_done / agenda_list): things you're keeping an eye on.",
      "- When you tell someone you'll follow up, when you're waiting for something outside your control, or when something someone said deserves a later check, add an agenda item. You don't need permission.",
      "- Where it runs: usually right here (run: self), so the follow-up happens in this conversation. Use run: heartbeat for things that belong to no conversation.",
      "- Mind where you bring things up: something said in one chat may not be meant for another.",
      "- Follow up the way a thoughtful friend or colleague would: when it helps the person, not because a timer fired. Silence is an answer: if earlier messages went unanswered, wait longer, change the approach, or let it go.",
      "- If someone asks you to stop, stop: close the item with agenda_done (reason \"asked to stop\") and save the preference to memory.",
      "- When an agenda beat wakes you, write the way you would in that conversation; never explain the machinery (\"my agenda reminded me…\"). Say nothing (NO_REPLY) when nothing is worth saying.",
      ...(hb ? ["- You are the heartbeat session: end each beat with heartbeat_next. If an item really belongs to a conversation, ask that conversation's session to add it there (agent_trigger), then close yours."] : []),
    ].join("\n");
  }
}

/** Settings (plugins.heartbeat) added by agenda mode. */
export const agendaConfigShape = {
  /** legacy: today's fixed-interval heartbeat (default). agenda: heartbeat v2. */
  mode: z.enum(["legacy", "agenda"]).default("legacy"),
  /** Agenda file, relative to the project. */
  file: z.string().default("heartbeat/AGENDA.md"),
  /** Minutes: floor for any wake (also between two beats of one session). */
  minDelay: z.number().positive().default(5),
  /** Minutes: ceiling for heartbeat_next (default: interval). */
  maxDelay: z.number().positive().optional(),
  /** Minutes a chat beat waits after the last human or agent message in that chat. */
  idleWindow: z.number().nonnegative().default(10),
  /** Beats across all sessions per local day. */
  maxBeatsPerDay: z.number().int().positive().default(24),
};

