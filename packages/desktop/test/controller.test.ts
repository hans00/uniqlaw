// The window's logic against a stand-in node API: replying to a message, a worker's session, unread counts.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEntry, DeskRef, Desks, LiveEvent, NodeClient, NodeStatus } from "../src/client.ts";
import { Controller, type Command } from "../src/controller.ts";
import { DEFAULT_PREFS, type Prefs } from "../src/prefs.ts";

const desk = { kind: "human", platform: "console", name: "Desk", id: "computer:desk" };
const status = (over: Partial<NodeStatus> = {}): NodeStatus => ({
  main: "http://a", computer: "studio", linked: true, access: "connected",
  links: [{ id: "", main: "http://a", computer: "studio", linked: true, access: "connected", identity: { name: "Mo" } }, { id: "k2", main: "http://b", linked: true, access: "connected" }],
  workers: [{ name: "build", profile: "claude", cwd: "/w/p", state: "working", link: "" }], approvals: [], ...over,
});

/** The node's API as the controller uses it; `fail` makes the next sends fail. */
function fakeNode() {
  const n = {
    /** The main agents' avatars, by link. */
    avatars: new Map<string, Uint8Array>(),
    status: status(),
    chat: new Map<string, ChatEntry[]>([["", [
      { id: 1, kind: "prompt", text: "x", at: 1, meta: { msgs: [{ at: 1, text: "my question", from: desk }] } },
      { id: 2, kind: "assistant", text: "the long answer, in full", at: 2 },
    ]], ["k2", []]]),
    worker: [] as ChatEntry[],
    sends: [] as unknown[][],
    transcripts: [] as string[],
    downloads: [] as string[],
    fail: false,
    /** By link ("here": this computer's own); absent: it can't be asked. */
    desks: {} as Record<string, Desks | string>,
    deskCalls: [] as string[],
    on: undefined as ((e: LiveEvent) => void) | undefined,
    appCalls: [] as string[],
    /** This computer's permission level: saved and running; absent: a daemon from before the setting. */
    level: undefined as { level: string; running: string } | undefined,
    reload: "requested" as "requested" | "unavailable",
    levelCalls: [] as string[],
    app: { id: "desk", name: "Desk", tier: "ui", rev: 1, pinned: true, catalog: "uniqlaw:apps/v1", session: "app:desk", actions: { set: { type: "http" } }, seq: 1, data: { on: false },
      ui: [{ id: "root", component: "Column", children: ["sw"] }, { id: "sw", component: "Switch", label: "Lamp", value: { "@path": "/on" }, action: { event: { name: "set" } } }] },
  };
  const client = {
    status: async () => n.status,
    avatar: async (link = "") => (n.avatars.has(link) ? { type: "image/png", body: n.avatars.get(link)! } : undefined),
    chatHistory: async (after: number, link = "") => ({ key: "", entries: (n.chat.get(link) ?? []).filter((e) => e.id > after), choices: [] }),
    chatSend: async (...a: unknown[]) => { if (n.fail) throw new Error("link down"); n.sends.push(a); return { key: "" }; },
    chatFile: async (id: string) => { n.downloads.push(id); if (n.fail) throw new Error("link down"); return new TextEncoder().encode(`body of ${id}`); },
    sessionTranscript: async (key: string, after = 0) => { n.transcripts.push(`${key}@${after}`); return { key, entries: n.worker.filter((e) => e.id > after) }; },
    desks: async (_v: string, link = "here") => { const d = n.desks[link]; if (d === undefined || typeof d === "string") throw new Error(d ?? "no route"); return d; },
    controlDesk: async (action: string, _v: string, ref: DeskRef) => {
      n.deskCalls.push(`${action} ${ref.link ?? "here"}|${ref.desktop ?? ""}`);
      if (n.fail) throw new Error("someone else has it");
      const d = n.desks[ref.link ?? "here"] as Desks;
      d.desktop = action === "start" ? { state: "running", hold: null } : { ...d.desktop!, hold: action === "take" ? { by: "Desk", mine: true } : null };
      return d;
    },
    deskScreen: (_v: string, ref: DeskRef) => ({ url: `ws://x/${ref.link ?? "here"}`, headers: {} }),
    events: async (on: (e: LiveEvent) => void) => { n.on = on; },
    level: async () => { if (!n.level) throw new Error("HTTP 404"); return { ...n.level, levels: [] }; },
    setLevel: async (level: string) => {
      n.levelCalls.push(level);
      if (n.fail) throw new Error("permissions.json was not changed");
      n.level = { level, running: n.level!.running };
      return { ...n.level, levels: [], reload: n.reload };
    },
    // Apps (the main agent's): one app, "desk", with a switch.
    apps: async (link = "") => { n.appCalls.push(`list ${link}`); return { apps: link === "" ? [{ id: "desk", name: "Desk", tier: "ui", rev: 1, pinned: true }] : [] }; },
    appOpen: async (id: string, sub?: string, link = "") => { n.appCalls.push(`open ${id} ${link}`); return { sub: sub ?? "s1", ttlMs: 60_000, app: n.app }; },
    appClose: async (id: string) => { n.appCalls.push(`close ${id}`); return {}; },
    appGet: async () => ({ app: n.app }),
    appAction: async (id: string, name: string, params: unknown) => { n.appCalls.push(`action ${id} ${name} ${JSON.stringify(params)}`); return { run: "r" }; },
  } as unknown as NodeClient;
  return { n, client };
}

async function started(remembered: string[][] = [], received?: import("../src/received-files.ts").ReceivedFiles, setup?: (n: ReturnType<typeof fakeNode>["n"]) => void,
  more: Partial<ConstructorParameters<typeof Controller>[0]> = {}) {
  const { n, client } = fakeNode();
  setup?.(n);
  const screens: { url: string; closed: boolean; end(why: string): void }[] = [];
  let prefs: Prefs = { ...DEFAULT_PREFS };
  const cmds: Command[] = [];
  const c = new Controller({
    locate: async () => ({ client }), needsSetup: () => false, setup: async () => {}, startDaemon: async () => client,
    setupInfo: () => ({ dir: "/x", agents: [] }), atLogin: { get: async () => false, set: async () => {} }, avatarDir: "/nowhere",
    send: (x) => { if (x.t !== "state") cmds.push(x); }, prefs: { get: () => prefs, set: (p) => { prefs = p; } }, pollMs: 60_000,
    sentFiles: { remember: (p) => remembered.push(p), imageOf: () => undefined }, ...(received ? { received } : {}),
    openScreen: async (o) => { const x = { url: o.url, closed: false, end: o.onEnd }; screens.push(x); return { socket: `/s/${screens.length}`, close: () => { x.closed = true; } }; },
    ...more,
  });
  await c.start();
  await Bun.sleep(5);
  return { c, n, cmds, screens };
}

test("reply to a message, or quote part of it: sent with the message, cleared once sent, back when the send fails", async () => {
  const sent: string[][] = [];
  const { c, n, cmds } = await started(sent);
  const v = c.view();
  const answer = v.messages.find((m) => m.kind === "agent")!;
  await c.handle({ t: "reply", key: answer.key });
  expect(c.view().replying).toEqual({ key: answer.key, who: "Mo", text: "the long answer, in full" });
  // Another chat has its own (none).
  await c.handle({ t: "select", id: "k2" });
  expect(c.view().replying.key).toBe("");
  await c.handle({ t: "select", id: "" });
  await c.handle({ t: "quote", key: answer.key, text: " the long answer " });
  expect(c.view().replying.text).toBe("the long answer");
  n.fail = true;
  await c.handle({ t: "attach", paths: ["/tmp/shot.png", "/tmp/notes.txt"] });
  expect(c.view().attachments).toEqual([{ name: "shot.png", path: "/tmp/shot.png", image: true }, { name: "notes.txt", path: "/tmp/notes.txt", image: false }]);
  await c.handle({ t: "send", link: "", text: "why?" });
  expect([c.view().replying.text, c.view().attachments.length, sent]).toEqual(["the long answer", 2, []]);
  // Its words back in the box (the window cleared it on Send); in a chat not open, when that chat is opened.
  expect(cmds).toEqual([{ t: "unsent", text: "why?" }]);
  await c.handle({ t: "select", id: "k2" });
  await c.handle({ t: "send", link: "", text: "lost?" });
  expect(cmds.length).toBe(1);
  await c.handle({ t: "select", id: "" });
  expect(cmds.at(-1)).toEqual({ t: "unsent", text: "lost?" });
  n.fail = false;
  await c.handle({ t: "send", link: "", text: "why?" });
  expect(n.sends).toEqual([["why?", "", ["/tmp/shot.png", "/tmp/notes.txt"], { snippet: "the long answer", author: "Mo", fromBot: true, messageId: answer.key }]]);
  expect([c.view().replying.key, c.view().attachments, sent]).toEqual(["", [], [["/tmp/shot.png", "/tmp/notes.txt"]]]);
  // Not to one's own message.
  const mine = c.view().messages.find((m) => m.kind === "me")!;
  await c.handle({ t: "reply", key: mine.key });
  expect(c.view().replying.key).toBe("");
  // Cancelled; a key that is no message (a date line, unknown) does nothing.
  await c.handle({ t: "reply", key: answer.key });
  await c.handle({ t: "cancelReply" });
  await c.handle({ t: "reply", key: "day:2026-12-16" });
  expect(c.view().replying.key).toBe("");
  await c.handle({ t: "send", link: "", text: "plain" });
  expect(n.sends.at(-1)![3]).toBeUndefined();
  c.stop();
});

test("a sent reply shows what it answers (kept here when the main daemon doesn't); a click on it goes there and lights it a moment", async () => {
  const { c, n } = await started();
  const answer = c.view().messages.find((m) => m.kind === "agent")!;
  await c.handle({ t: "reply", key: answer.key });
  await c.handle({ t: "send", link: "", text: "why?" });
  // The main daemon's copy of it: an older one without the reply.
  n.chat.get("")!.push({ id: 3, kind: "prompt", text: "x", at: Date.now(), meta: { msgs: [{ at: Date.now(), text: "why?", from: desk }] } });
  n.on!({ type: "transcript", channelKey: "computer:studio" });
  await Bun.sleep(20);
  const sent = c.view().messages.find((m) => m.key === "3.0")!;
  expect(sent.reply).toEqual({ who: "Mo", text: "the long answer, in full", key: answer.key });
  // A click on the quote: the row to show, lit, then not.
  const tick = c.view().jump.tick;
  await c.handle({ t: "jump", key: sent.reply.key });
  const index = c.view().messages.findIndex((m) => m.key === answer.key);
  expect(c.view().jump).toEqual({ key: answer.key, index, tick: tick + 1 });
  await Bun.sleep(1600);
  expect(c.view().jump).toEqual({ key: "", index, tick: tick + 1 });
  // A message not here: nothing.
  await c.handle({ t: "jump", key: "nope" });
  expect(c.view().jump.tick).toBe(tick + 1);
  c.stop();
});

test("a worker's session: loaded, followed by its events, closed when the worker is gone", async () => {
  const { c, n } = await started();
  n.worker = [{ id: 1, kind: "prompt", text: "x", at: 1, meta: { msgs: [{ at: 1, text: "build it", from: { kind: "peer", session: "computer:studio", mode: "ask" } }] } }];
  await c.handle({ t: "openWorker", name: "build" });
  let v = c.view();
  expect(v.workerView).toEqual({ name: "build", state: "working", detail: "claude · /w/p" });
  expect(v.messages.map((m) => m.text)).toEqual([expect.any(String), "build it"]);
  // No replying to a worker's session.
  await c.handle({ t: "reply", key: "1.0" });
  expect(c.view().replying.key).toBe("");
  // Its own events reload it; another worker's don't.
  n.worker.push({ id: 2, kind: "assistant", text: "built", at: 2, meta: { shown: false } });
  n.on!({ type: "transcript", channelKey: "worker:other" });
  await Bun.sleep(5);
  expect(n.transcripts).toEqual(["worker:build@0"]);
  n.on!({ type: "turn_end", channelKey: "worker:build" });
  await Bun.sleep(5);
  expect(n.transcripts).toEqual(["worker:build@0", "worker:build@1"]);
  v = c.view();
  expect(v.messages.at(-1)).toMatchObject({ kind: "agent", text: "built", who: "build" });
  // The status refresh polls it too; the worker gone: the chat again.
  await c.refresh();
  await Bun.sleep(5);
  expect(n.transcripts.at(-1)).toBe("worker:build@2");
  n.status = status({ workers: [] });
  await c.refresh();
  expect(c.view().workerView.name).toBe("");
  // Opened again, then closed by hand.
  n.status = status();
  await c.handle({ t: "openWorker", name: "build" });
  await c.handle({ t: "closeWorker" });
  expect(c.view().workerView.name).toBe("");
  expect(c.view().messages.some((m) => m.text === "my question")).toBe(true);
  c.stop();
});

test("unread: replies that went to a chat for people only", async () => {
  const { c, n } = await started();
  n.chat.set("k2", [{ id: 1, kind: "assistant", text: "first", at: 1 }]);
  n.on!({ type: "transcript", channelKey: "computer:studio", link: "k2" });
  await Bun.sleep(5);
  n.chat.get("k2")!.push({ id: 2, kind: "assistant", text: "to a worker", at: 2, meta: { shown: false } }, { id: 3, kind: "assistant", text: "to you", at: 3, meta: { shown: true } });
  n.on!({ type: "transcript", channelKey: "computer:studio", link: "k2" });
  await Bun.sleep(5);
  expect(c.view().chats.find((x) => x.id === "k2")!.unread).toBe(1);
  c.stop();
});

test("a chat's link back after it was down: what changed meanwhile is read again", async () => {
  const { c, n } = await started();
  const ask = async () => { await c.refresh(); await Bun.sleep(5); };
  n.chat.get("")!.push({ id: 3, kind: "tool", at: 3, text: "🛠️ Bash · ls", meta: { id: "t1", name: "Bash" } });
  n.status = status({ links: [{ ...status().links![0]!, linked: false }, status().links![1]!] });
  await ask();
  // Meanwhile the call ended (its row changed in place) and a reply came: no events reached this computer.
  n.chat.get("")![2] = { id: 3, kind: "tool", at: 3, text: "🛠️ Bash · ls", meta: { id: "t1", name: "Bash", ok: true, result: "a b" } };
  n.chat.get("")!.push({ id: 4, kind: "assistant", text: "all done", at: 4 });
  n.status = status();
  await ask();
  const m = c.view().messages;
  expect(m.at(-1)).toMatchObject({ kind: "agent", text: "all done" });
  expect(JSON.stringify(m.find((x) => x.kind === "tools"))).toContain("a b");
  c.stop();
});

test("a file the agent sent: a click downloads it to Downloads and opens it; again: opens it; a picture is fetched ahead and drawn", async () => {
  const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ReceivedFiles } = await import("../src/received-files.ts");
  const d = mkdtempSync(join(tmpdir(), "uq-ctl-files-"));
  const opened: string[] = [];
  const received = new ReceivedFiles({ file: join(d, "r.json"), downloads: () => join(d, "Downloads"), cache: join(d, "cache"), open: (p) => opened.push(p) });
  const { c, n } = await started([], received);
  n.chat.get("")!.push({ id: 3, kind: "system", text: "📎 r.pdf", at: 3, meta: { file: { id: "file-pdf-1", name: "r.pdf", kind: "file", size: 2048 }, caption: "the report" } },
    { id: 4, kind: "system", text: "📎 p.png", at: 4, meta: { file: { id: "file-png-1", name: "p.png", kind: "image", size: 10 } } });
  await c.refresh(); await Bun.sleep(5);
  n.on?.({ type: "transcript", channelKey: "computer:desk" } as never); await Bun.sleep(20);
  const file = () => c.view().messages.find((m) => m.file.id === "file-pdf-1")!;
  expect(file()).toMatchObject({ kind: "agent", text: "the report", file: { name: "r.pdf", size: "2 KB", state: "" } });
  // The picture: fetched once, without a click, and drawn.
  await Bun.sleep(20);
  expect(n.downloads).toEqual(["file-png-1"]);
  expect(c.view().messages.find((m) => m.file.id === "file-png-1")!.images).toEqual([join(d, "cache", "file-png-1.img")]);
  await c.handle({ t: "file", id: "file-pdf-1" });
  expect(opened).toEqual([join(d, "Downloads", "r.pdf")]);
  expect(readFileSync(opened[0]!, "utf8")).toBe("body of file-pdf-1");
  expect(file().file.state).toBe("saved");
  await c.handle({ t: "file", id: "file-pdf-1" });
  expect([n.downloads.length, opened.length]).toEqual([2, 2]); // opened again, not downloaded again
  // A reply to a file without a caption quotes its name.
  await c.handle({ t: "reply", key: c.view().messages.find((m) => m.file.id === "file-png-1")!.key });
  expect(c.view().replying.text).toBe("📎 p.png");
  await c.handle({ t: "cancelReply" });
  // A failed download: told, and the card offers to try again.
  rmSync(opened[0]!);
  n.fail = true;
  await c.handle({ t: "file", id: "file-pdf-1" });
  expect([file().file.state, c.view().error]).toEqual(["error", "Couldn't download r.pdf: link down"]);
  c.stop();
  rmSync(d, { recursive: true, force: true });
});

test("the agent's desktop: listed, shown while it runs, taken over and given back, gone with the view", async () => {
  const { c, n, screens } = await started([], undefined, (n) => {
    n.desks[""] = { desktop: { state: "stopped", hold: null }, workers: [{ worker: "build", desktop: "d2", state: "running", hold: { by: "Ann", mine: false } }], allowed: true };
    n.desks.here = { desktop: null };
  });
  const v = () => c.view();
  expect(v().desks.map((d) => [d.id, d.name, d.note])).toEqual([["main|", "The agent's desktop", "Not running"], ["main|d2", "Desktop of worker build", "Ann operates it"]]);
  await c.handle({ t: "openDesk", id: "main|" });
  expect([v().desk.id, v().desk.state, v().desk.socket, screens.length]).toEqual(["main|", "stopped", "", 0]);
  await c.handle({ t: "desk", action: "start" });
  expect([v().desk.state, v().desk.socket, screens[0]!.url]).toEqual(["running", "/s/1", "ws://x/"]);
  await c.handle({ t: "desk", action: "take" });
  expect([v().desk.mine, v().desk.held]).toEqual([true, ""]);
  // It ended by itself: said why, and only shown again when asked.
  screens[0]!.end("the desktop stopped");
  expect([v().desk.socket, v().desk.error]).toEqual(["", "the desktop stopped"]);
  await c.handle({ t: "desk", action: "show" });
  expect([v().desk.socket, v().desk.error]).toEqual(["/s/2", ""]);
  // A refusal is told; the screen stays.
  n.fail = true;
  await c.handle({ t: "desk", action: "release" });
  expect([v().desk.error, v().desk.socket]).toEqual(["someone else has it", "/s/2"]);
  n.fail = false;
  // Leaving gives it back first.
  await c.handle({ t: "closeDesk" });
  await Bun.sleep(1);
  expect([v().desk.id, n.deskCalls.at(-1), screens[1]!.closed]).toEqual(["", "release |", true]);
  await c.handle({ t: "openDesk", id: "main|d2" });
  expect([v().desk.held, v().desk.mine]).toEqual(["Ann", false]);
  // Another chat: another main agent's desktops.
  await c.handle({ t: "select", id: "k2" });
  await Bun.sleep(5);
  expect([v().desk.id, v().desks.length, screens[2]!.closed]).toEqual(["", 0, true]);
  c.stop();
});

test("the agent's desktop: why it can't be seen here, and this computer's own", async () => {
  const no = await started([], undefined, (n) => { n.desks[""] = { desktop: null, workers: [], allowed: false }; n.desks.here = { desktop: { state: "none", hold: null } }; });
  expect(no.c.view().deskHint).toContain("computers.desktop.fromComputers");
  expect(no.c.view().desks.map((d) => [d.id, d.name])).toEqual([["here|", "The agent's desktop on this computer"]]);
  no.c.stop();
  const old = await started([], undefined, (n) => { n.desks[""] = "the main daemon is too old to show its desktop here: update it"; });
  expect(old.c.view().deskHint).toContain("too old");
  old.c.stop();
});

test("Chats | Apps: every main agent's apps, a group each; an app's rows go to the window apart from its state, and its events come in", async () => {
  const { c, n, cmds } = await started();
  expect(c.view()).toMatchObject({ mode: "chats", apps: [] });
  await c.handle({ t: "mode", value: "apps" });
  await Bun.sleep(5);
  // Both agents are asked, whichever chat is open; each is a group, also the one without apps.
  expect(n.appCalls.sort()).toEqual(["list ", "list k2"]);
  expect(c.view()).toMatchObject({ view: "app", mode: "apps", apps: [{ id: "desk", link: "", name: "Desk", pinned: true }],
    appGroups: [{ link: "", name: "Mo", available: true, note: "" }, { link: "k2", name: "b", available: true, note: "No apps yet. Ask b in the chat to make one." }] });
  await c.handle({ t: "selectApp", id: "desk", link: "" });
  await Bun.sleep(5);
  expect(c.view().app).toMatchObject({ id: "desk", link: "", name: "Desk", agent: "Mo" });
  const rows = () => cmds.filter((x) => x.t === "appRows").at(-1) as Extract<Command, { t: "appRows" }>;
  expect(rows().rows.map((r) => [r.key, r.kind])).toEqual([["root", "column"], ["sw", "switch"]]);
  // The window says the switch was pressed: shown at once, run through the link with {value}.
  await c.handle({ t: "appPick", key: "sw", what: "switch", index: 0, value: "", n: 1 });
  await Bun.sleep(5);
  expect(n.appCalls.at(-1)).toBe('action desk set {"value":true}');
  expect([rows().ack, rows().rows[1]!.on]).toEqual([1, true]);
  // The main daemon's events for the app arrive on the node's stream, tagged with the link.
  n.on!({ type: "app", link: "", op: "data", app: "desk", seq: 2, patch: [{ op: "replace", path: "/on", value: false }], at: 0 } as unknown as LiveEvent);
  await Bun.sleep(5);
  expect(rows().rows[1]!.on).toBe(false);
  // Another main agent's chat is opened: Apps is as it was, the first agent's app still shown through its own link.
  n.appCalls.length = 0;
  await c.handle({ t: "select", id: "k2" });
  await Bun.sleep(5);
  expect(n.appCalls).toEqual([]);
  expect(c.view()).toMatchObject({ mode: "apps", current: "k2", apps: [{ id: "desk", link: "" }], app: { id: "desk", link: "", agent: "Mo" } });
  await c.handle({ t: "appPick", key: "sw", what: "switch", index: 0, value: "", n: 2 });
  await Bun.sleep(5);
  expect(n.appCalls).toEqual(['action desk set {"value":true}']);
  // The first agent's link drops: its group stays, with its apps, and says they can't be opened now.
  n.status = status({ links: [{ ...status().links![0]!, linked: false }, status().links![1]!] });
  await c.refresh();
  expect(c.view()).toMatchObject({ apps: [{ id: "desk", link: "" }], appGroups: [{ link: "", available: false, note: "Not connected to Mo: its apps show when the link is back." }, { link: "k2", available: true }] });
  // Back: its list and the app shown are asked for again.
  n.appCalls.length = 0;
  n.status = status();
  await c.refresh();
  await Bun.sleep(5);
  expect(n.appCalls.sort()).toEqual(["list ", "open desk "]);
  expect(c.view().appGroups[0]).toMatchObject({ available: true, note: "" });
  // The tray's pinned app: the window in Apps, at the app, the open chat left as it is.
  await c.handle({ t: "selectApp", id: "" });
  await c.handle({ t: "mode", value: "chats" });
  await c.openApp("desk", "");
  await Bun.sleep(5);
  expect(c.view()).toMatchObject({ mode: "apps", current: "k2", app: { id: "desk", link: "" } });
  expect(n.appCalls.at(-1)).toBe("open desk ");
  c.stop();
});

test("Apps: the last agent is unpaired: the app shown is let go; no status at all drops nothing", async () => {
  const one = status({ links: [{ ...status().links![1]!, identity: { name: "Bo" } }] });
  const { c, n } = await started(undefined, undefined, (x) => { x.status = one; });
  await c.handle({ t: "mode", value: "apps" });
  await c.handle({ t: "selectApp", id: "desk", link: "k2" });
  await Bun.sleep(5);
  expect(c.view().app).toMatchObject({ id: "desk", link: "k2" });
  // The node daemon is away for a moment: what is shown stays.
  const status0 = n.status;
  (n as { status?: NodeStatus }).status = undefined;
  await c.refresh().catch(() => undefined);
  expect(c.view().app.id).toBe("desk");
  // Unpaired: the status is there and has no agent.
  n.status = { ...status0, paired: false, linked: false, links: [] } as NodeStatus;
  n.appCalls.length = 0;
  await c.refresh();
  await Bun.sleep(5);
  expect(n.appCalls).toEqual(["close desk"]);
  c.stop();
});

test("Apps: an agent's group has the avatar its chat has", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-avatars-"));
  const withAvatar = status({ links: [status().links![0]!, { ...status().links![1]!, identity: { name: "Bo", avatar: "h1" } }] });
  const { c } = await started(undefined, undefined, (n) => { n.status = withAvatar; n.avatars.set("k2", new Uint8Array([1, 2, 3])); }, { avatarDir: dir });
  await c.handle({ t: "mode", value: "apps" });
  await Bun.sleep(10);
  const v = c.view();
  expect(v.appGroups.map((g) => [g.link, g.name, g.avatar])).toEqual(v.chats.map((x) => [x.id, x.name, x.avatar]));
  expect([v.appGroups[0]!.avatar, existsSync(v.appGroups[1]!.avatar), v.appGroups[1]!.avatar.startsWith(dir)]).toEqual(["", true, true]);
  c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("the tray's pinned app for a window that has just opened: kept until the main agents are known, then shown through its agent's link", async () => {
  const { c, n } = await started(undefined, undefined, (x) => { x.status = { ...x.status, links: [x.status.links![0]!] }; });
  // The app is the second agent's, which this window doesn't know of yet.
  await c.openApp("desk", "k2");
  await Bun.sleep(5);
  expect([c.view().mode, c.view().app.id, n.appCalls]).toEqual(["chats", "", []]);
  n.status = status();
  await c.refresh();
  await Bun.sleep(5);
  // The chat that was open stays open: the app is reached through its own agent's link.
  expect([c.view().mode, c.view().current, c.view().app.id, c.view().app.link, c.view().app.agent]).toEqual(["apps", "", "desk", "k2", "b"]);
  expect(n.appCalls).toContain("open desk k2");
  c.stop();
});

test("this computer's permission level: shown as its daemon says it, changed there, pending until the daemon runs with it", async () => {
  // A daemon from before the setting: no level, no row.
  const old = await started();
  expect([old.c.view().level, old.c.view().levelPending]).toEqual(["", false]);
  old.c.stop();

  const { c, n } = await started([], undefined, (x) => { x.level = { level: "moderate", running: "moderate" }; });
  expect([c.view().level, c.view().levelPending, c.view().levelError]).toEqual(["moderate", false, ""]);
  // The level it has: nothing is sent.
  await c.handle({ t: "level", level: "moderate" });
  expect(n.levelCalls).toEqual([]);
  // Another one: saved at the daemon, which reloads by itself; pending until it runs with it.
  await c.handle({ t: "level", level: "strict" });
  expect(n.levelCalls).toEqual(["strict"]);
  expect([c.view().level, c.view().levelPending, c.view().levelError]).toEqual(["strict", true, ""]);
  n.level = { level: "strict", running: "strict" };
  await c.refresh();
  await Bun.sleep(5);
  expect([c.view().level, c.view().levelPending]).toEqual(["strict", false]);

  // A daemon that can't reload by itself says so; the level is saved and stays pending.
  n.reload = "unavailable";
  await c.handle({ t: "level", level: "locked" });
  expect([c.view().level, c.view().levelPending]).toEqual(["locked", true]);
  expect(c.view().levelError).toContain("could not reload by itself");
  // Not saved: what the daemon has stays shown, with why.
  n.fail = true;
  await c.handle({ t: "level", level: "unrestricted" });
  expect([c.view().level, c.view().levelError]).toEqual(["locked", "permissions.json was not changed"]);
  c.stop();
});

test("first run: the level picked on the setup page goes to the setup", async () => {
  const { client } = fakeNode();
  const calls: unknown[][] = [];
  let set = false;
  const c = new Controller({
    locate: async () => (set ? { client } : { error: "not running" }), needsSetup: () => !set, setup: async (...a) => { calls.push(a); set = true; }, startDaemon: async () => client,
    setupInfo: () => ({ dir: "/x", agents: ["claude"] }), atLogin: { get: async () => false, set: async () => {} }, avatarDir: "/nowhere",
    send: () => {}, prefs: { get: () => ({ ...DEFAULT_PREFS }), set: () => {} }, pollMs: 60_000,
  });
  await c.start();
  expect(c.view().view).toBe("setup");
  await c.handle({ t: "setup", roots: "~", atLogin: false, level: "strict" });
  expect(calls).toEqual([["~", false, "strict"]]);
  expect(c.view().view).toBe("app");
  c.stop();
});

test("a click on a link in a message: web addresses and mail go to the system's opener, nothing else does", async () => {
  const opened: string[] = [];
  let ok = true;
  const { c } = await started([], undefined, undefined, { openUrl: async (url) => { opened.push(url); return ok; } });
  for (const url of ["https://example.com/a?b=1", "HTTP://example.com", "mailto:someone@example.com", "file:///etc/passwd", "javascript:alert(1)", "/usr/bin/true", "steam://run/1",
    "https://example.com/a b", "uniqlaw-code:ls", ""]) await c.handle({ t: "openUrl", url });
  expect(opened).toEqual(["https://example.com/a?b=1", "HTTP://example.com", "mailto:someone@example.com"]);
  expect(c.view().error).toBe("");
  // Nothing took it: said.
  ok = false;
  await c.handle({ t: "openUrl", url: "https://example.com" });
  expect(c.view().error).toBe("Nothing on this computer opens it.");
});
