// Heartbeat v2 agenda: file format, due rules, tools, beats (grouping, deferral, fallback, pacing), /heartbeat.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger, type ChatActivityInfo, type GatewayTool, type SchedulerApi, type SessionInfo } from "@uniqlaw/core";
import { AgendaScheduler, heartbeatConfigSchema, itemState, parseAgenda, parseLook, renderAgenda, type AgendaConfig } from "../src/index.ts";
import heartbeatPlugin from "../src/heartbeat-plugin.ts";

const dirs: string[] = [];
const scheds: AgendaScheduler[] = [];
afterEach(() => {
  for (const s of scheds.splice(0)) s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uq-agenda-")); dirs.push(d); return d; };
const T = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);
const MIN = 60_000;

interface World {
  busy: Set<string>;
  sessions: Map<string, Partial<SessionInfo>>;
  activity: Map<string, ChatActivityInfo>;
  denied: Set<string>;
  fireOk: boolean;
}

function setup(cfg: Partial<AgendaConfig> = {}, start = "2026-12-12 10:00") {
  const dir = tmp();
  let now = T(start);
  const kv = new Map<string, string>();
  const fired: Parameters<SchedulerApi["fire"]>[0][] = [];
  const w: World = { busy: new Set(), sessions: new Map(), activity: new Map(), denied: new Set(), fireOk: true };
  const kindOf = (k: string): SessionInfo["kind"] => (k.startsWith("tg:") ? "chat" : k.startsWith("a2a:") ? "a2a" : k.startsWith("worker:") ? "worker" : "internal");
  const api: SchedulerApi = {
    fire: async (o) => { if (!w.fireOk) return false; fired.push(o); return true; },
    isBusy: (k) => w.busy.has(k),
    kvGet: (k) => kv.get(k), kvSet: (k, v) => void kv.set(k, v),
    sessionInfo: (k) => ({ kind: kindOf(k), exists: true, queued: 0, held: false, ephemeral: false, ...w.sessions.get(k) }),
    toolAllowed: (k) => !w.denied.has(k),
    chatActivity: (k) => w.activity.get(k) ?? { outreach: [] },
  };
  const full: AgendaConfig = { target: "heartbeat", file: "heartbeat/AGENDA.md", minDelay: 5, maxDelay: 120, idleWindow: 10, maxBeatsPerDay: 24,
    excludeWindows: [], prompt: "", templateFile: "heartbeat/HEARTBEAT.md", ...cfg };
  const s = new AgendaScheduler(full, dir, "UTC", silentLogger, () => now);
  scheds.push(s);
  s.start(api);
  const tools = Object.fromEntries(s.tools().map((t) => [t.name, t])) as Record<string, GatewayTool>;
  const call = (name: string, args: Record<string, unknown>, caller: string) => tools[name]!.handler(args, caller) as Promise<any>;
  return { s, dir, kv, fired, w, api, call, advance: (min: number) => { now += min * MIN; }, setNow: (x: string) => { now = T(x); }, now: () => now,
    file: () => readFileSync(join(dir, "heartbeat/AGENDA.md"), "utf8") };
}

describe("agenda file", () => {
  test("parse → render keeps hand-written lines and reports problems", () => {
    const text = [
      "# Agenda", "my notes up here", "",
      "## a1 · Check whether the parcel arrived", "- look: 2026-12-14 09:00", "- run: tg:1", "- done-when: it's delivered",
      "- from: tg:1 · Hans · 2026-12-12 10:00", "- log: 12-13 not yet", "- priority: high", "free text line", "- looked: 2026-12-13 09:00", "",
      "## a2 · Broken", "- look: whenever", "",
    ].join("\n");
    const doc = parseAgenda(text, "UTC");
    expect(doc.items.map((i) => i.id)).toEqual(["a1", "a2"]);
    expect(doc.items[0]).toMatchObject({ what: "Check whether the parcel arrived", run: "tg:1", doneWhen: "it's delivered", log: ["12-13 not yet"], looked: T("2026-12-13 09:00") });
    expect(doc.problems.map((p) => p.id)).toEqual(["a2"]);
    const out = renderAgenda(doc, "UTC");
    expect(out).toContain("my notes up here");
    expect(out).toContain("- priority: high");
    expect(out).toContain("free text line");
    expect(parseAgenda(out, "UTC").items).toEqual(doc.items);
  });

  test("look grammar", () => {
    expect(parseLook("2026-12-18 09:00", "UTC")).toEqual({ at: T("2026-12-18 09:00") });
    expect(parseLook("every 4h", "UTC")).toEqual({ every: 4 * 60 * MIN });
    expect(parseLook("2026-12-18 then every 1d", "UTC")).toEqual({ at: T("2026-12-18 09:00"), every: 1440 * MIN });
    expect(parseLook("after-reply or 2026-12-20 18:00", "UTC")).toEqual({ afterReply: true, at: T("2026-12-20 18:00") });
    expect(parseLook("2026-12-18 09:00", "UTC+08:00")).toEqual({ at: Date.parse("2026-12-18T01:00:00Z") });
    expect(typeof parseLook("someday", "UTC")).toBe("string");
  });

  test("due rules: one-shot fires once then dormant; cadences come back; after-reply re-arms", () => {
    const base = { id: "x", what: "w", log: [], extra: [], from: "tg:1 · a · 2026-12-12 10:00" };
    const st = (look: string, now: string, looked?: string, lastHuman?: string) =>
      itemState({ ...base, look, ...(looked ? { looked: T(looked) } : {}) }, T(now), "UTC", lastHuman ? { lastHumanAt: T(lastHuman) } : {});
    expect(st("2026-12-13 09:00", "2026-12-13 08:59")).toBe("waiting");
    expect(st("2026-12-13 09:00", "2026-12-13 09:00")).toBe("due");
    expect(st("2026-12-13 09:00", "2026-12-20 09:00", "2026-12-13 09:00")).toBe("dormant");
    expect(st("every 1d", "2026-12-13 09:59")).toBe("waiting");
    expect(st("every 1d", "2026-12-13 10:00")).toBe("due");
    expect(st("every 1d", "2026-12-14 09:00", "2026-12-13 10:00")).toBe("waiting");
    expect(st("2026-12-13 09:00 then every 4h", "2026-12-13 09:00")).toBe("due");
    expect(st("2026-12-13 09:00 then every 4h", "2026-12-13 12:00", "2026-12-13 09:00")).toBe("waiting");
    expect(st("2026-12-13 09:00 then every 4h", "2026-12-13 13:00", "2026-12-13 09:00")).toBe("due");
    expect(st("after-reply", "2026-12-13 09:00")).toBe("waiting");
    expect(st("after-reply", "2026-12-13 09:00", undefined, "2026-12-12 11:00")).toBe("due");
    expect(st("after-reply", "2026-12-13 09:00", "2026-12-12 12:00", "2026-12-12 11:00")).toBe("waiting");
    expect(st("after-reply or 2026-12-14 09:00", "2026-12-14 09:00")).toBe("due");
    expect(st("after-reply or 2026-12-14 09:00", "2026-12-15 09:00", "2026-12-14 09:00")).toBe("waiting");
  });
});

describe("agenda tools", () => {
  test("agenda_add: run defaults to the caller; another session's key is rejected with a hint", async () => {
    const { call, file } = setup();
    const r = await call("agenda_add", { what: "Ask how the interview went", look: "2026-12-15 18:00", done_when: "they told me" }, "tg:1");
    expect(r).toMatchObject({ id: "a1", run: "tg:1", state: "waiting" });
    expect(file()).toContain("## a1 · Ask how the interview went");
    expect(file()).toContain("- from: tg:1 · agent · 2026-12-12 10:00");
    await expect(call("agenda_add", { what: "x", look: "every 1d", run: "tg:2" }, "tg:1")).rejects.toThrow(/run: heartbeat/);
    expect(await call("agenda_add", { what: "Renew the domain", look: "every 1w", run: "heartbeat" }, "tg:1")).toMatchObject({ id: "a2", run: "heartbeat" });
    expect(await call("agenda_add", { what: "Weekly check", look: "now" }, "heartbeat")).toMatchObject({ id: "a3", run: "heartbeat", look: "2026-12-12 10:00", state: "due" });
  });

  test("rejections: A2A / ephemeral owners, after-reply without a chat, unreadable look", async () => {
    const { call, w } = setup();
    await expect(call("agenda_add", { what: "x", look: "every 1d" }, "a2a:abc")).rejects.toThrow(/can't own agenda items/);
    w.sessions.set("job:1", { ephemeral: true });
    await expect(call("agenda_add", { what: "x", look: "every 1d" }, "job:1")).rejects.toThrow(/run: heartbeat/);
    await expect(call("agenda_add", { what: "x", look: "after-reply" }, "heartbeat")).rejects.toThrow(/needs a chat/);
    await expect(call("agenda_add", { what: "x", look: "after-reply", run: "heartbeat" }, "tg:1")).rejects.toThrow(/needs a chat/);
    await expect(call("agenda_add", { what: "x", look: "someday" }, "tg:1")).rejects.toThrow(/can't read look/);
    expect(await call("agenda_add", { what: "x", look: "after-reply or in 2d" }, "tg:1").catch((e) => String(e))).toMatch(/can't read/);
    expect(await call("agenda_add", { what: "x", look: "in 2d" }, "tg:1")).toMatchObject({ look: "2026-12-14 10:00" });
  });

  test("agenda_update re-arms on a new look and keeps 5 log lines; agenda_done remembers why", async () => {
    const { call, file, kv } = setup();
    await call("agenda_add", { what: "Parcel", look: "now" }, "tg:1");
    for (let i = 1; i <= 7; i++) await call("agenda_update", { id: "a1", note: `n${i}` }, "tg:1");
    expect(file().match(/- log:/g)!.length).toBe(5);
    const r = await call("agenda_update", { id: "a1", look: "2026-12-20 09:00" }, "tg:1");
    expect(r).toMatchObject({ look: "2026-12-20 09:00", state: "waiting" });
    await expect(call("agenda_update", { id: "a9", note: "x" }, "tg:1")).rejects.toThrow(/no agenda item/);
    expect(await call("agenda_done", { id: "a1", reason: "asked to stop" }, "tg:1")).toEqual({ closed: "a1" });
    expect(file()).not.toContain("## a1");
    expect(JSON.parse(kv.get("closed")!)[0]).toMatchObject({ id: "a1", reason: "asked to stop" });
    // ids are never reused
    expect(await call("agenda_add", { what: "next", look: "every 1d" }, "tg:1")).toMatchObject({ id: "a2" });
  });

  test("heartbeat_next: heartbeat session only, clamped to [minDelay, maxDelay], noop streak", async () => {
    const { call, kv, now } = setup();
    await expect(call("heartbeat_next", { delaySeconds: 600, reason: "r", noop: true }, "tg:1")).rejects.toThrow(/heartbeat session/);
    expect(await call("heartbeat_next", { delaySeconds: 10, reason: "soon", noop: true }, "heartbeat")).toMatchObject({ nextWake: "2026-12-12 10:05", clamped: true });
    expect(await call("heartbeat_next", { delaySeconds: 99_999, reason: "later", noop: true }, "heartbeat")).toMatchObject({ nextWake: "2026-12-12 12:00", clamped: true });
    expect(Number(kv.get("hb:nextWake"))).toBe(now() + 120 * MIN);
    expect(kv.get("hb:noopStreak")).toBe("2");
    await call("heartbeat_next", { delaySeconds: 1800, reason: "x", noop: false }, "heartbeat");
    expect(kv.get("hb:noopStreak")).toBe("0");
  });
});

describe("agenda beats", () => {
  test("a due chat item fires one beat in that chat, then is dormant (fire-once)", async () => {
    const { s, call, fired, advance, file } = setup();
    await call("agenda_add", { what: "Ask about the interview", look: "2026-12-12 10:30", done_when: "answered" }, "tg:1");
    await call("agenda_add", { what: "Water the plants reminder", look: "2026-12-12 10:30" }, "tg:1");
    advance(29);
    expect(await s.tick()).toEqual(["heartbeat"]); // its own bootstrap wake (minDelay after start)
    fired.length = 0;
    advance(1);
    expect(await s.tick()).toEqual(["tg:1"]);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ channelKey: "tg:1", job: "agenda", raw: true, deliverTo: "tg:1" });
    expect(fired[0]!.text).toContain("not a message from the user");
    expect(fired[0]!.text).toContain("a1 · Ask about the interview");
    expect(fired[0]!.text).toContain("a2 · Water the plants reminder");
    expect(fired[0]!.text).toContain("NO_REPLY");
    expect(file()).toContain("- looked: 2026-12-12 10:30");
    advance(24 * 60);
    expect(await s.tick()).toEqual(["heartbeat"]);
    expect(s.listText()).toContain("💤 dormant");
  });

  test("deferral: busy, queued input, a human driving it, idleWindow; a skipped fire keeps the item due", async () => {
    const { s, call, fired, advance, w, file, now } = setup();
    await call("agenda_add", { what: "x", look: "2026-12-12 11:00" }, "tg:1");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(60);
    w.busy.add("tg:1");
    expect(await s.tick()).toEqual([]);
    w.busy.clear();
    w.sessions.set("tg:1", { queued: 1 });
    expect(await s.tick()).toEqual([]);
    w.sessions.set("tg:1", { held: true });
    expect(await s.tick()).toEqual([]);
    w.sessions.delete("tg:1");
    w.activity.set("tg:1", { lastHumanAt: now() - 3 * MIN, outreach: [] });
    expect(await s.tick()).toEqual([]);
    advance(8);
    w.fireOk = false;
    expect(await s.tick()).toEqual([]);
    expect(file()).not.toContain("- looked:");
    w.fireOk = true;
    expect(await s.tick()).toEqual(["tg:1"]);
    expect(fired).toHaveLength(1);
  });

  test("fallback: an item whose session is gone or lost the tools runs in the heartbeat session, with a note", async () => {
    const { s, call, fired, advance, w } = setup();
    await call("agenda_add", { what: "Follow up on the quote", look: "2026-12-12 10:30" }, "tg:1");
    await call("agenda_add", { what: "Worker report", look: "2026-12-12 10:30" }, "worker:build");
    w.sessions.set("tg:1", { exists: false });
    w.denied.add("worker:build");
    advance(30);
    expect(await s.tick()).toEqual(["heartbeat"]);
    const text = fired[0]!.text;
    expect(text).toContain("a1 · Follow up on the quote");
    expect(text).toContain("meant to run in tg:1, which no longer exists");
    expect(text).toContain("meant to run in worker:build, which can no longer use the agenda tools");
    expect(text).toContain("heartbeat_next");
  });

  test("heartbeat pacing: wakes when heartbeat_next's time comes; a missed call doubles the last delay", async () => {
    const { s, call, fired, advance, kv } = setup();
    advance(5);
    expect(await s.tick()).toEqual(["heartbeat"]);
    expect(fired[0]!.text).toContain("this is the wake you asked for");
    await call("heartbeat_next", { delaySeconds: 1200, reason: "nothing yet", noop: true }, "heartbeat");
    advance(19);
    expect(await s.tick()).toEqual([]);
    advance(1);
    expect(await s.tick()).toEqual(["heartbeat"]);
    expect(fired[1]!.text).toContain("Quiet beats in a row: 1");
    // this beat ends without heartbeat_next
    advance(2);
    await s.tick();
    expect(Number(kv.get("hb:nextWake"))).toBe(T("2026-12-12 10:27") + 40 * MIN);
    expect(s.listText()).toContain("heartbeat_next was not called");
  });

  test("gates: quiet hours, pause, daily cap", async () => {
    const { s, call, advance, kv } = setup({ excludeWindows: [{ start: "22:00", end: "07:00" }], maxBeatsPerDay: 2 }, "2026-12-12 21:00");
    await call("agenda_add", { what: "night", look: "2026-12-12 23:00" }, "heartbeat");
    advance(120);
    expect(await s.tick()).toEqual([]);
    const pause = s.chatCommands()[0]!;
    expect(await pause.run("pause 2h", { channelKey: "tg:1" })).toContain("paused until");
    advance(9 * 60); // 08:00 next day, still inside the pause? no: pause ended at 01:00
    expect(await s.tick()).toEqual(["heartbeat"]);
    await pause.run("pause", { channelKey: "tg:1" });
    advance(60);
    expect(await s.tick()).toEqual([]);
    await pause.run("resume", { channelKey: "tg:1" });
    // cap: 2 beats per day
    await call("agenda_add", { what: "b", look: "now" }, "tg:5");
    await call("agenda_add", { what: "c", look: "now" }, "tg:6");
    expect(await s.tick()).toEqual(["tg:5"]);
    expect(kv.get("beats:2026-12-13")).toBe("2");
  });

  test("heartbeat beats list dormant items; outreach info goes to chat beats", async () => {
    const { s, call, fired, advance, w, now } = setup();
    for (let i = 0; i < 12; i++) await call("agenda_add", { what: `one-shot ${i}`, look: "2026-12-12 10:10" }, "heartbeat");
    advance(10);
    await s.tick();
    await call("heartbeat_next", { delaySeconds: 600, reason: "r", noop: false }, "heartbeat");
    advance(10);
    fired.length = 0;
    await s.tick();
    expect(fired[0]!.text).toContain("Dormant items, delivered and untouched: 12 (a1 heartbeat");
    expect(fired[0]!.text).toContain("; …");

    await call("agenda_add", { what: "Ask about the trip", look: "in 10m" }, "tg:7");
    w.activity.set("tg:7", { lastHumanAt: now() - 3 * 86_400_000, lastAgentAt: now() - 86_400_000, outreach: [
      { at: now() - 4 * 86_400_000, answered: true }, { at: now() - 2 * 86_400_000, answered: false }, { at: now() - 86_400_000, answered: false }] });
    advance(10);
    fired.length = 0;
    await s.tick();
    const chat = fired.find((f) => f.channelKey === "tg:7")!.text;
    expect(chat).toContain("your last outreach there was 24 h ago, unanswered");
    expect(chat).toContain("2 of your last 3 went unanswered");
    expect(chat).toContain("First: is the conversation here still going on");
  });

  test("after-reply: due only after a human message later than when it was armed, same minute included", async () => {
    const { s, call, fired, advance, w, now, setNow } = setup({}, "2026-12-12 10:00");
    setNow("2026-12-12 10:00");
    w.activity.set("tg:1", { lastHumanAt: now() + 30_000, outreach: [] });
    advance(0.75); // 10:00:45, after the human's 10:00:30 message
    await call("agenda_add", { what: "Ask how it went", look: "after-reply" }, "tg:1");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(30);
    expect(await s.tick()).toEqual([]);
    w.activity.set("tg:1", { lastHumanAt: now() - 15 * MIN, outreach: [] });
    expect(await s.tick()).toEqual(["tg:1"]); // 10:15 is after it was armed (10:00:45)
  });

  test("a look change re-arms from now (an old item switched to every 1d isn't due at once)", async () => {
    const { s, call, advance } = setup();
    await call("agenda_add", { what: "Old", look: "2026-12-30 09:00" }, "tg:1");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(3 * 24 * 60);
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    expect(await call("agenda_update", { id: "a1", look: "every 1d" }, "tg:1")).toMatchObject({ state: "waiting" });
    advance(60);
    expect(await s.tick()).toEqual([]);
    advance(23 * 60);
    expect(await s.tick()).toContain("tg:1"); // (the heartbeat's own 2 h wake is due too by now)
  });

  test("a look changed by hand re-arms when first seen; a dormant one-shot given a new time fires again", async () => {
    const { s, call, advance, file, dir } = setup();
    await call("agenda_add", { what: "Once", look: "2026-12-12 10:30" }, "tg:1");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(30);
    expect(await s.tick()).toEqual(["tg:1"]);
    advance(3 * 24 * 60);
    expect(s.listText()).toContain("💤 dormant");
    writeFileSync(join(dir, "heartbeat/AGENDA.md"), file().replace("- look: 2026-12-12 10:30", "- look: every 1d"));
    expect(s.listText()).toContain("(⏳");
    writeFileSync(join(dir, "heartbeat/AGENDA.md"), file().replace("- look: every 1d", "- look: 2026-12-15 11:00"));
    advance(30);
    expect(s.listText()).toContain("⏰ due");
  });

  test("looked keeps the exact delivery instant: a one-shot with seconds and a same-minute after-reply don't re-fire", async () => {
    const { s, call, advance, file, w, now } = setup({ idleWindow: 0 });
    await call("agenda_add", { what: "Seconds", look: "2026-12-12T10:30:30Z" }, "tg:1");
    await call("agenda_add", { what: "Reply", look: "after-reply" }, "tg:2");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(30.75); // 10:30:45
    w.activity.set("tg:2", { lastHumanAt: now() - 35_000, outreach: [] }); // 10:30:10, same minute as the delivery
    expect((await s.tick()).sort()).toEqual(["tg:1", "tg:2"]);
    expect(file()).toContain("- looked: 2026-12-12 10:30:45");
    advance(10);
    expect(await s.tick()).toEqual([]);
    expect(s.listText()).toContain("💤 dormant");
  });

  test("a hand edit of look invalidates the old looked, even to a time at or before the last delivery", async () => {
    const { s, call, advance, file, dir } = setup();
    await call("agenda_add", { what: "Once", look: "2026-12-12 10:30" }, "tg:1");
    await call("heartbeat_next", { delaySeconds: 7200, reason: "quiet", noop: true }, "heartbeat");
    advance(30);
    expect(await s.tick()).toEqual(["tg:1"]);
    advance(20);
    writeFileSync(join(dir, "heartbeat/AGENDA.md"), file().replace("- look: 2026-12-12 10:30", "- look: 2026-12-12 10:00"));
    expect(s.listText()).toContain("⏰ due");
    expect(await s.tick()).toEqual(["tg:1"]);
    advance(10);
    expect(await s.tick()).toEqual([]);
  });

  test("items with parse problems (unreadable looked, duplicate id) are never scheduled, only listed", async () => {
    const { s, dir, advance, fired } = setup();
    mkdirSync(join(dir, "heartbeat"), { recursive: true });
    writeFileSync(join(dir, "heartbeat/AGENDA.md"), [
      "# Agenda", "",
      "## x1 · Bad stamp", "- look: 2026-12-12 09:00", "- run: tg:1", "- looked: last tuesday", "",
      "## d1 · First copy", "- look: 2026-12-12 09:00", "- run: tg:2", "",
      "## d1 · Second copy", "- look: 2026-12-12 09:00", "- run: tg:3", "",
    ].join("\n"));
    advance(30);
    const out = await s.tick();
    expect(out.filter((t) => t !== "heartbeat")).toEqual([]);
    for (const f of fired) { expect(f.text).not.toContain("Bad stamp"); expect(f.text).not.toContain("copy"); }
    const list = s.listText();
    expect(list).toContain("x1 · Bad stamp");
    expect(list).toContain("⚠️ x1: can't read looked");
    expect(list).toContain("⚠️ d1: duplicate id");
    expect(list).not.toContain("⏰ due");
  });

  test("/heartbeat list and drop", async () => {
    const { s, call } = setup();
    await call("agenda_add", { what: "Parcel", look: "2026-12-14 09:00" }, "tg:1");
    const cmd = s.chatCommands()[0]!;
    expect(await cmd.run("list", { channelKey: "tg:1" })).toContain("a1 · Parcel — 2026-12-14 09:00 → tg:1 (⏳)");
    expect(await cmd.run("drop a1", { channelKey: "tg:1" })).toContain("Dropped a1");
    expect(await cmd.run("drop a1", { channelKey: "tg:1" })).toContain("No agenda item");
    expect(await cmd.run("", { channelKey: "tg:1" })).toContain("Agenda: empty.");
  });

  test("hand edits between ticks survive; changing look by hand clears nothing it shouldn't", async () => {
    const { s, call, dir, advance, file } = setup();
    await call("agenda_add", { what: "A", look: "2026-12-12 10:30" }, "heartbeat");
    const p = join(dir, "heartbeat/AGENDA.md");
    writeFileSync(p, file() + "\n## mine · Written by hand\n- look: every 1d\n- note: keep me\n");
    advance(30);
    await s.tick();
    expect(file()).toContain("## mine · Written by hand");
    expect(file()).toContain("- note: keep me");
    expect(file()).toMatch(/## a1 · A\n- look: 2026-12-12 10:30\n- run: heartbeat\n- from: heartbeat · agent · 2026-12-12 10:00\n- looked: 2026-12-12 10:30/);
  });
});

describe("plugin wiring", () => {
  test("legacy (default) has no tools, commands or prompt; agenda mode has them", () => {
    const dir = tmp();
    mkdirSync(join(dir, "heartbeat"), { recursive: true });
    const ctx = { projectDir: dir, timezone: "UTC", log: silentLogger } as never;
    const legacy = heartbeatPlugin.create(ctx, heartbeatConfigSchema.parse({})) as AgendaScheduler;
    expect(legacy.tools?.()).toBeUndefined();
    expect((legacy as { chatCommands?: unknown }).chatCommands).toBeUndefined();
    expect((legacy as { promptFragment?: unknown }).promptFragment).toBeUndefined();
    const agenda = heartbeatPlugin.create(ctx, heartbeatConfigSchema.parse({ mode: "agenda", interval: 90 })) as AgendaScheduler;
    expect(agenda.tools().map((t) => t.name)).toEqual(["agenda_add", "agenda_update", "agenda_done", "agenda_list", "heartbeat_next"]);
    expect(agenda.chatCommands().map((c) => c.name)).toEqual(["heartbeat"]);
    expect(agenda.promptFragment({ channelKey: "tg:1", toolNames: ["agenda_add"] })).toContain("run: self");
    expect(agenda.promptFragment({ channelKey: "heartbeat", toolNames: ["agenda_add"] })).toContain("heartbeat_next");
    expect(agenda.promptFragment({ channelKey: "tg:1", toolNames: [] })).toBeUndefined();
  });
});
