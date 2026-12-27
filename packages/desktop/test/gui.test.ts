// The desktop app end to end: the resident app, the tray, the window's logic against real daemons, and the real
// window (Slint) drawing it. Clicks are the window's own test (window/tests/ui.rs); here the intents a click sends
// come through a test socket (UNIQLAW_WINDOW_TEST_SOCKET), which also gets every command the window gets. Only
// through scripts/gui-test.sh (private Xvfb and D-Bus); skipped everywhere else, so a test run never opens a window
// on the user's desktop.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { webviewBinary } from "../src/app-webview.ts";
import { autostartFile } from "../src/autostart.ts";
import { locateNode } from "../src/client.ts";
import type { Command, Intent } from "../src/controller.ts";
import { windowBinary } from "../src/launch.ts";
import { runningResident } from "../src/resident.ts";
import type { ViewState } from "../src/view.ts";
import { DBus, Variant, isAlive, readRuntime } from "@uniqlaw/daemon";
import { anotherMain, cleanup, cleanups, pairedNode, unpairedNode, waitFor } from "./pair.ts";
import { MARKDOWN_SAMPLE } from "../../daemon/test/fixtures/markdown-sample.ts";
import { GALLERY_ACTIONS, GALLERY_DATA, GALLERY_UI } from "../../console/test/apps-fixtures.ts";
import { VEGA_CATALOG_ID, vegaChart } from "@uniqlaw/console/apps-vega";

const isolated = process.env.UNIQLAW_GUI_TEST === "1" && !!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !!windowBinary();
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-desktop-gui-xdg-"));
afterEach(cleanup);
/** The app under test: the sources, or a built binary (UNIQLAW_DESKTOP_BIN, e.g. from scripts/build.sh). */
const APP = process.env.UNIQLAW_DESKTOP_BIN ? [process.env.UNIQLAW_DESKTOP_BIN] : [process.execPath, join(import.meta.dir, "..", "src", "main.ts")];

/** The desktop's colour scheme the app is told (theme "system"); UNIQLAW_GUI_SCHEME=light for a run in light. */
const SCHEME = process.env.UNIQLAW_GUI_SCHEME === "light" ? "light" : "dark";

/** The X screen as a PNG, for a person to look at after the run. */
async function shot(name: string) {
  const dir = process.env.UNIQLAW_GUI_SHOTS;
  if (!dir) return;
  // The window draws on its next frame (software GL here).
  await Bun.sleep(1000);
  await Bun.spawn(["import", "-window", "root", join(dir, `${name}.png`)]).exited;
}

/** The app, started like a person would (`uniqlaw-desktop --project DIR`), and its window as the test sees it. */
async function launch(projectDir: string, env: Record<string, string> = {}) {
  const sock = join(mkdtempSync(join(tmpdir(), "uq-win-sock-")), "s");
  const commands: Command[] = [];
  let conn: { write(s: string): unknown } | undefined;
  let buf = "";
  const server = Bun.listen({ unix: sock, socket: {
    open(s) { conn = s; },
    data(_s, d) {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, nl); buf = buf.slice(nl + 1); if (l.trim()) commands.push(JSON.parse(l) as Command); }
    },
  } });
  const proc = Bun.spawn([...APP, "--project", projectDir], { stdio: ["ignore", "inherit", "inherit"],
    // English whatever the machine's locale (the test reads labels).
    env: { ...process.env, LC_ALL: "", LC_MESSAGES: "", LANG: "C.UTF-8", LANGUAGE: "", UNIQLAW_WINDOW_TEST_SOCKET: sock, UNIQLAW_DESKTOP_POLL_MS: "300", UNIQLAW_COLOR_SCHEME: SCHEME,
      // Maps without tiles: the test asks no tile server.
      UNIQLAW_DESKTOP_TILES: "0", ...env } });
  cleanups.push(() => { server.stop(true); rmSync(dirname(sock), { recursive: true, force: true }); });
  cleanups.push(async () => { const pid = runningResident(projectDir); if (pid) process.kill(pid, "SIGTERM"); proc.kill(); await proc.exited; });
  const states = () => commands.filter((c): c is Extract<Command, { t: "state" }> => c.t === "state").map((c) => c.state);
  const view = () => states().at(-1);
  return {
    proc, commands, view,
    /** Waits until the window shows what `cond` wants. */
    async until(cond: (v: ViewState) => boolean, what: string, ms = 20_000) {
      await waitFor(() => { const v = view(); return !!v && cond(v); }, ms, what);
      return view()!;
    },
    /** A command for the window itself (opening a panel, for screenshots). */
    window(c: Command) { if (!conn) throw new Error("the window is not connected"); conn.write(`${JSON.stringify({ window: c })}\n`); },
    /** What a click in the window sends. */
    act(i: Intent) { if (!conn) throw new Error("the window is not connected"); conn.write(`${JSON.stringify(i)}\n`); },
  };
}

test.skipIf(!isolated)("the desktop app: the chat, access for this computer, an approval at the computer, the tray", async () => {
  // A stand-in notification service (what the desktop provides); the node daemon posts to it.
  const notifyd = await DBus.session();
  cleanups.push(() => notifyd.close());
  expect(await notifyd.requestName("org.freedesktop.Notifications")).toBe(true);
  const notes: string[] = [];
  notifyd.export("/org/freedesktop/Notifications", "org.freedesktop.Notifications", { methods: {
    GetCapabilities: { out: "as", fn: () => ["actions", "body"] },
    Notify: { in: "susssasa{sv}i", out: "u", fn: (...a) => { notes.push(`notify:${String(a[3])}`); return 7; } },
    CloseNotification: { in: "u", fn: (id) => { notes.push(`close:${String(id)}`); } },
  } });
  const p = await pairedNode({ notifyBus: process.env.DBUS_SESSION_BUS_ADDRESS! });
  const client = await locateNode(p.nodeDir);
  // A stand-in tray host on the private session bus (gui-test.sh starts one per run).
  const bus = await DBus.session();
  cleanups.push(() => bus.close());
  expect(await bus.requestName("org.kde.StatusNotifierWatcher")).toBe(true);
  const items: string[] = [];
  bus.export("/StatusNotifierWatcher", "org.kde.StatusNotifierWatcher", { methods: { RegisterStatusNotifierItem: { in: "s", fn: (s) => { items.push(String(s)); } } } });
  const menu = (id: number) => bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "Event", signature: "isvu", body: [id, "clicked", new Variant("i", 0), 0] });
  const layout = async () => JSON.stringify(await bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "GetLayout", signature: "iias", body: [0, -1, []] }));
  const app = await launch(p.nodeDir);

  let v = await app.until((x) => x.view === "app" && x.linked, "linked");
  expect(v.computer).toBe(p.computer);
  expect(v.chats.map((c) => c.state)).toEqual(["connected"]);
  await shot("1-connected");

  // Revoke this computer's access (the info column), and chat while it is revoked.
  app.act({ t: "access", link: v.current, on: false });
  await app.until((x) => x.access === "disconnected" && x.chats[0]!.state === "disconnected", "revoked");
  await waitFor(() => p.main.nodes.linkOf(p.computer)!.access() === "disconnected", 5000, "main sees it");
  app.act({ t: "send", link: v.current, text: "hello from the desk" });
  v = await app.until((x) => x.messages.some((m) => m.kind === "agent" && m.text.includes("echo: hello from the desk")), "reply", 15_000);
  expect(v.messages.find((m) => m.kind === "me")!.text).toBe("hello from the desk");
  // A file: picked (the test names it; a person gets the desktop's file chooser), shown above the box, sent.
  const file = join(p.nodeDir, "report.txt");
  writeFileSync(file, "quarterly");
  app.act({ t: "attach", paths: [file] });
  await app.until((x) => x.attachments.map((a) => a.name).join() === "report.txt" && !x.attachments[0]!.image, "file picked");
  await shot("2a-file-picked");
  app.act({ t: "send", link: v.current, text: "here it is" });
  v = await app.until((x) => !x.attachments.length && x.messages.some((m) => m.kind === "me" && m.files.join() === "report.txt"), "file sent", 15_000);
  await shot("2b-file-sent");
  v = await app.until((x) => x.chats[0]!.preview.includes("echo: here it is"), "reply to the file", 15_000);
  await shot("2-chat-revoked");
  app.act({ t: "access", link: v.current, on: true });
  await app.until((x) => x.access === "connected", "access back");
  // A message's words (step 2c): a table is drawn as one, inline code is a patch of colour without an outline (a
  // click copies it), and an address is a link, also right before Chinese punctuation. The window's own test clicks
  // them (window/tests/ui.rs); here they are drawn by the real window, for the pictures.
  app.act({ t: "send", link: v.current, text: "show `code`, https://example.com/a?b=1 and\n\n| a | b |\n|--|--|\n| 1 | 2 |\n\nmarkdown" });
  v = await app.until((x) => x.messages.some((m) => m.kind === "agent" && m.text === MARKDOWN_SAMPLE), "the reply with a table", 15_000);
  await shot("2c-chat-markdown");

  // A worker's approval shows up in the chat of the main agent that owns the worker, and is answered there.
  const r = await p.main.manager.startWorker("global", { name: "gw", profile: "main", computer: p.computer, task: "perm format disk", wait: false });
  v = await app.until((x) => x.asks.some((a) => a.kind === "approval"), "approval");
  const ask = v.asks.find((a) => a.kind === "approval")!;
  expect(v.workers.map((w) => w.name)).toEqual(["gw"]);
  expect(v.headerStatus).toBe("1 worker");
  await waitFor(() => notes.includes("notify:Approval needed: Run a command"), 5000, "desktop notification");
  await shot("3-approval");
  app.act({ t: "answer", kind: "approval", id: ask.id, index: ask.options.findIndex((o) => /deny/i.test(o)) });
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("denied format disk");
  await app.until((x) => !x.asks.length, "approval gone");
  await waitFor(() => notes.includes("close:7"), 5000, "notification withdrawn once answered");

  // The info column and Settings, for the screenshots.
  app.window({ t: "open", panel: "info" });
  await shot("4-info");
  app.window({ t: "open", panel: "settings" });
  await shot("4b-settings");
  // Light, and back to the desktop's scheme (dark here: UNIQLAW_COLOR_SCHEME); the setting is kept in the state dir.
  app.act({ t: "theme", value: "light" });
  await app.until((x) => x.theme === "light", "light theme");
  await shot("4c-settings-light");
  app.window({ t: "open", panel: "info" });
  await shot("4d-info-light");
  app.act({ t: "theme", value: "system" });
  await app.until((x) => x.theme === SCHEME && x.themeSetting === "system", "system theme");
  app.window({ t: "open", panel: "" });

  // The tray: registered, its menu follows the state, Disconnect works from it, Stop all asks in the window.
  await waitFor(() => items.length === 1, 5000, "tray registered");
  await waitFor(async () => (await layout()).includes("Disconnect"), 5000, "tray menu");
  await menu(4);
  await waitFor(() => p.main.nodes.linkOf(p.computer)!.access() === "disconnected", 5000, "disconnected from the tray");
  await app.until((x) => x.access === "disconnected", "window shows it");
  await waitFor(async () => (await layout()).includes("\"Connect\""), 5000, "tray shows Connect");
  await menu(5);
  await waitFor(() => app.commands.some((c) => c.t === "askKill"), 10_000, "the window asks");
  await shot("5-stop-all-from-tray");
  expect((await client.status()).workers.length).toBe(1); // nothing stopped before the confirm
  app.act({ t: "kill" });
  await waitFor(async () => (await client.status()).workers.every((w) => w.state !== "working"), 10_000, "stopped");
}, 120_000);

test.skipIf(!isolated)("first run: the app pairs this computer; one more main agent; access and unpairing per main agent", async () => {
  const p = await unpairedNode();
  const app = await launch(p.nodeDir, { UNIQLAW_DESKTOP_TRAY: "0" });
  await app.until((x) => x.view === "pair", "pairing page");
  await shot("6-pair-form");
  app.act({ t: "pair", main: p.mainUrl, name: "Studio" });
  let v = await app.until((x) => !!x.pairingCode, "code");
  expect(v.pairingCode).toMatch(/^\w{4}-\w{4}$/);
  await shot("7-pair-code");
  // The operator approves it on the main agent; the window moves on by itself.
  p.main.manager.nodeDevices.approve(v.pairingCode, "test");
  v = await app.until((x) => x.view === "app" && x.linked, "paired");
  expect(v.computer).toBe("studio");
  expect(p.main.manager.computerNames()).toContain("studio");
  await shot("8-paired");

  // One more main agent, from Settings: a second chat.
  const b = await anotherMain();
  const reset = v.pairReset;
  app.act({ t: "pair", main: b.mainUrl, name: "" });
  v = await app.until((x) => !!x.pairingCode, "second code");
  b.main.manager.nodeDevices.approve(v.pairingCode, "test");
  v = await app.until((x) => x.chats.length === 2 && x.chats.every((c) => c.state === "connected"), "two chats", 20_000);
  expect(v.pairReset).toBe(reset + 1); // the form is empty again
  expect(v.links.map((l) => l.address)).toEqual([p.mainUrl, b.mainUrl]);
  const second = v.chats[1]!.id;
  app.act({ t: "select", id: second });
  await app.until((x) => x.current === second, "second chat open");
  await shot("8b-two-main-agents");
  // Apps: both agents' apps, a group for each, whichever chat is open (the second's here); an app is opened through
  // its own agent's link, and two agents' apps of one id are two apps.
  const { AppStore } = await import("../../apps/src/store.ts");
  const small = (name: string, icon: string, status: string, words: string) => ({ manifest: { name, icon, status }, data: {} as never,
    ui: [{ id: "root", component: "Column", children: ["card"] }, { id: "card", component: "Card", child: "words" }, { id: "words", component: "Text", text: words }] as never });
  const mine = new AppStore({ projectDir: p.mainDir }), theirs = new AppStore({ projectDir: b.mainDir });
  mine.save("lights", small("Lights", "light", "2 on", "The lights of the first agent."));
  mine.save("bills", small("Bills", "receipt", "1 due", "The bills."));
  theirs.save("lights", small("Studio lights", "light", "All off", "The lights of the second agent."));
  theirs.save("plants", small("Plants", "water", "", "The plants."));
  app.act({ t: "mode", value: "apps" });
  v = await app.until((x) => x.mode === "apps" && x.apps.length === 4, "both agents' apps");
  expect(v.appGroups.map((g) => [g.link, g.available, g.note])).toEqual([["", true, ""], [second, true, ""]]);
  expect(v.apps.map((a) => [a.link, a.id]).sort()).toEqual([["", "bills"], ["", "lights"], [second, "lights"], [second, "plants"]].sort());
  await shot("8d-apps-of-two-agents");
  app.act({ t: "selectApp", id: "lights", link: "" });
  v = await app.until((x) => x.app.id === "lights" && x.app.link === "" && !x.app.loading, "the first agent's app");
  await waitFor(() => app.commands.some((c) => c.t === "appRows" && c.rows.some((r) => r.text === "The lights of the first agent.")), 10_000, "its words");
  // The chat that is open is still the second agent's.
  expect([v.current, v.app.name]).toEqual([second, "Lights"]);
  app.act({ t: "selectApp", id: "lights", link: second });
  v = await app.until((x) => x.app.id === "lights" && x.app.link === second && !x.app.loading, "the second agent's app of that id");
  await waitFor(() => app.commands.filter((c) => c.t === "appRows").at(-1)!.rows.some((r) => r.text === "The lights of the second agent."), 10_000, "its words");
  expect(v.app.name).toBe("Studio lights");
  await shot("8e-app-of-another-agent");
  app.act({ t: "selectApp", id: "" });
  app.act({ t: "mode", value: "chats" });
  await app.until((x) => x.mode === "chats", "the chats again");
  // Revoke only the second main agent's access, then give it back.
  app.act({ t: "access", link: second, on: false });
  v = await app.until((x) => x.chats[1]!.state === "disconnected", "second revoked");
  expect(v.chats[0]!.state).toBe("connected");
  const client = await locateNode(p.nodeDir);
  expect((await client.status()).links!.map((l) => l.access)).toEqual(["connected", "disconnected"]);
  await shot("8c-one-revoked");
  app.act({ t: "access", link: second, on: true });
  await waitFor(async () => (await client.status()).links!.every((l) => l.access === "connected"), 10_000, "connected again");
  // Unpair the second (Settings, after its confirm): one chat left.
  app.act({ t: "unpair", link: second });
  v = await app.until((x) => x.chats.length === 1, "unpaired");
  expect(v.links[0]!.address).toBe(p.mainUrl);
  expect(v.current).toBe("");
}, 120_000);

test.skipIf(!isolated)("first run of an install: set up, the app runs UniQlaw itself; start at login is an autostart entry; quitting stops it", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "uq-desktop-setup-")), "node");
  cleanups.push(() => rmSync(dirname(dir), { recursive: true, force: true }));
  // Whatever the test leaves running is stopped by its pid (read from the project, checked alive).
  cleanups.push(() => { const rt = readRuntime(dir); if (rt && isAlive(rt.pid)) process.kill(rt.pid, "SIGTERM"); });
  const env = { UNIQLAW_DESKTOP_TRAY: "0", XDG_STATE_HOME: process.env.XDG_STATE_HOME! };
  const app = await launch(dir, env);
  let v = await app.until((x) => x.view === "setup", "setup page");
  expect(v.setupDir).toBe(dir);
  app.act({ t: "setup", roots: "~/nope", atLogin: true });
  await app.until((x) => x.error !== "", "error");
  await shot("10-setup");
  // Start at login on: an autostart entry (the throwaway XDG_CONFIG_HOME of gui-test.sh).
  // The level picked on the page is this computer's own permissions.json.
  app.act({ t: "setup", roots: "~", atLogin: true, level: "strict" });
  // The app started the daemon itself and it is not paired yet: the pairing page.
  v = await app.until((x) => x.view === "pair" && x.atLogin, "pairing page", 30_000);
  await shot("11-started");
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8")).workers.roots).toEqual(["~"]);
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "permissions.json"), "utf8")).level).toBe("strict");
  expect(readFileSync(autostartFile(), "utf8")).toContain(`--project ${dir} --background`);
  const resident = runningResident(dir)!;
  expect(resident).toBeGreaterThan(0);
  const daemon = readRuntime(dir)!.pid;
  expect(isAlive(daemon)).toBe(true);
  // Start at login off: the entry goes; UniQlaw keeps running.
  app.act({ t: "atLogin", on: false });
  await app.until((x) => !x.atLogin, "off");
  expect(existsSync(autostartFile())).toBe(false);
  expect(isAlive(daemon)).toBe(true);

  // The permission level, changed in Settings: saved in this computer's own file; the daemon reloads by itself
  // (same process, its API at a new port, which the app finds again) and then runs with it.
  v = await app.until((x) => x.level === "strict" && !x.levelPending, "the level it was set up with");
  const port = readRuntime(dir)!.webPort;
  app.act({ t: "level", level: "moderate" });
  v = await app.until((x) => x.level === "moderate" && !x.levelPending, "level applied", 30_000);
  expect(v.levelError).toBe("");
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "permissions.json"), "utf8")).level).toBe("moderate");
  expect([readRuntime(dir)!.pid, isAlive(daemon)]).toEqual([daemon, true]);
  console.log(`[gui] daemon API port ${port} → ${readRuntime(dir)!.webPort} after the reload`);

  // Quit (the app ends): the daemon it ran stops with it; the window goes too.
  process.kill(resident, "SIGTERM");
  await waitFor(() => !isAlive(resident) && !isAlive(daemon), 20_000, "app and daemon stopped");
  await app.proc.exited;
  // Opened again (e.g. at the next login): it starts UniQlaw again by itself.
  const again = await launch(dir, env);
  await again.until((x) => x.view === "pair", "pairing page again", 30_000);
  await shot("12-reopened");
}, 120_000);

test.skipIf(!isolated)("Apps: the main agent's app in the window, a switch pressed, pinned into the tray and opened from it", async () => {
  const p = await pairedNode({ notifyBus: process.env.DBUS_SESSION_BUS_ADDRESS! });
  // The agent's app, as its tools would have saved it: every component of the catalog; its actions keep a log.
  const { AppStore } = await import("../../apps/src/store.ts");
  const store = new AppStore({ projectDir: p.mainDir });
  const actions = Object.fromEntries(GALLERY_ACTIONS.map((a) => [a, { type: "state", patch: [{ op: "add", path: "/log/-", value: a }] }]));
  store.save("gallery", { manifest: { name: "Gallery", icon: "home", description: "Every component", actions },
    ui: GALLERY_UI, data: { ...(GALLERY_DATA as Record<string, unknown>), log: [] } as never });
  // A second one with the later components at the top, side by side (for the screenshot).
  const later = [["cal", "timeline", "rating", "file"], ["map", "colour", "range", "video"]];
  store.save("later", { manifest: { name: "Later ones", actions }, data: { ...(GALLERY_DATA as Record<string, unknown>), log: [] } as never,
    ui: [{ id: "root", component: "Row", align: "start", children: ["left", "right"] }, { id: "left", component: "Column", weight: 1, children: later[0]! }, { id: "right", component: "Column", weight: 1, children: later[1]! },
      ...GALLERY_UI.filter((c) => later.flat().includes(c.id))] });
  // The rest of the gallery that is below the fold there, and the skill's example of a room (the ready-made controls).
  const rest = [["dial", "search", "list", "item", "audio"], ["qr", "avatars", "avatar", "avatar_pic", "md", "image", "ask"]];
  store.save("rest", { manifest: { name: "The rest", actions }, data: { ...(GALLERY_DATA as Record<string, unknown>), log: [] } as never,
    ui: [{ id: "root", component: "Row", align: "start", children: ["left", "right"] }, { id: "left", component: "Column", weight: 1, children: ["dial", "search", "list", "audio"] },
      { id: "right", component: "Column", weight: 1, children: ["qr", "avatars", "md", "image", "ask"] },
      { id: "ask", component: "Button", child: "ask_t", confirm: "Turn everything off?", action: { event: { name: "set" } } }, { id: "ask_t", component: "Text", text: "All off" },
      ...GALLERY_UI.filter((c) => rest.flat().includes(c.id))] });
  const room = JSON.parse(readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/examples/living-room.json"), "utf8")) as { manifest: { sources?: unknown }; ui: never; data: never };
  // Without its source: the test has no hub to ask.
  delete room.manifest.sources;
  store.save("living-room", room);
  // The lower half of the room by itself (the window's screenshots show the top of a page), and the bills.
  const ui = room.ui as unknown as { id: string; children?: string[] }[];
  store.save("controls", { ...room, manifest: { ...room.manifest, name: "Controls" }, ui: ui.map((c) => (c.id === "root" ? { ...c, children: ["ac", "media", "blind", "tv"] } : c)) as never });
  const bills = JSON.parse(readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/examples/bills.json"), "utf8")) as { manifest: { sources?: unknown }; ui: never; data: never };
  delete bills.manifest.sources;
  store.save("bills", bills);
  // The gallery's two canvases at the top of a page of their own.
  store.save("drawing", { manifest: { name: "Drawing", actions }, data: { ...(GALLERY_DATA as Record<string, unknown>), log: [] } as never,
    ui: [{ id: "root", component: "Column", children: ["canvas", "canvas_data"] }, ...GALLERY_UI.filter((c) => c.id === "canvas" || c.id === "canvas_data")] });
  // Charts written as Vega-Lite (A2UI's VegaChart), reading the app's rows.
  const sales = ["North", "South", "East", "West"].flatMap((region, r) => ["Tea", "Coffee", "Cocoa"].map((product, i) => ({ region, product, units: 60 + ((r * 37 + i * 53) % 90) })));
  const barsSpec = { description: "Units by region", data: { values: { "@path": "/sales" } }, mark: "bar", encoding: { x: { field: "region", type: "nominal" }, y: { field: "units", type: "quantitative", aggregate: "sum" },
    color: { field: "product", type: "nominal" }, tooltip: [{ field: "region" }, { field: "product" }, { field: "units", aggregate: "sum" }] } };
  const ringSpec = { description: "Share by product", data: { values: { "@path": "/sales" } }, mark: { type: "arc", innerRadius: 45 }, encoding: { theta: { field: "units", type: "quantitative", aggregate: "sum" }, color: { field: "product", type: "nominal" } } };
  const vega = (id: string, spec: unknown) => ({ id, component: "VegaChart", "@catalogId": VEGA_CATALOG_ID, height: 220, spec });
  store.save("charts", { manifest: { name: "Charts", icon: "chart" }, data: { sales } as never,
    ui: [{ id: "root", component: "Column", children: ["bars_card", "ring_card"] }, { id: "bars_card", component: "Card", child: "bars" }, { id: "ring_card", component: "Card", child: "ring" }, vega("bars", barsSpec), vega("ring", ringSpec)] as never });
  // An app with rules of its own (logic.js in the daemon's sandbox) and a clock.
  const lifeDir = join(import.meta.dir, "../../../skills/uniqlaw-apps/examples");
  const life = JSON.parse(readFileSync(join(lifeDir, "life.json"), "utf8")) as { manifest: never; ui: never; data: never };
  store.save("life", { manifest: life.manifest, ui: life.ui, data: life.data, files: { "logic.js": readFileSync(join(lifeDir, "life.logic.js"), "utf8") } });
  const bus = await DBus.session();
  cleanups.push(() => bus.close());
  expect(await bus.requestName("org.kde.StatusNotifierWatcher")).toBe(true);
  const items: string[] = [];
  bus.export("/StatusNotifierWatcher", "org.kde.StatusNotifierWatcher", { methods: { RegisterStatusNotifierItem: { in: "s", fn: (s) => { items.push(String(s)); } } } });
  const menu = (id: number) => bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "Event", signature: "isvu", body: [id, "clicked", new Variant("i", 0), 0] });
  const layout = async () => JSON.stringify(await bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "GetLayout", signature: "iias", body: [0, -1, []] }));
  const app = await launch(p.nodeDir);
  await app.until((x) => x.view === "app" && x.linked, "linked");
  type Rows = Extract<Command, { t: "appRows" }>;
  const rows = () => (app.commands.filter((c): c is Rows => c.t === "appRows").at(-1)?.rows ?? []);
  const row = (key: string) => rows().find((r) => r.key === key);

  // Chats | Apps: the agent's apps; choosing one shows it.
  app.act({ t: "mode", value: "apps" });
  await app.until((x) => x.mode === "apps" && x.apps.some((a) => a.id === "gallery"), "the app in the list");
  await shot("13-apps");
  app.act({ t: "selectApp", id: "later" });
  await app.until((x) => x.app.id === "later" && !x.app.loading, "the other app opened");
  await waitFor(() => !!row("cal") && !!row("map"), 10_000, "its rows");
  await shot("13d-app-later");
  app.act({ t: "selectApp", id: "rest" });
  await app.until((x) => x.app.id === "rest" && !x.app.loading, "the third app opened");
  await waitFor(() => !!row("dial") && !!row("qr"), 10_000, "its rows");
  // A button that asks first shows the question in its place.
  app.act({ t: "appPress", key: "ask", n: 1 });
  await waitFor(() => row("ask")?.kind === "confirm", 10_000, "the question");
  await shot("13e-app-rest");
  app.act({ t: "selectApp", id: "living-room" });
  await app.until((x) => x.app.id === "living-room" && !x.app.loading, "the room opened");
  await waitFor(() => rows().some((r) => r.kind === "tile"), 10_000, "its rows");
  expect(rows().filter((r) => r.kind === "note").map((r) => r.text)).toEqual([]);
  // Its own colour, as this theme shows it; its cards as a grid of equal columns once the window has said how wide.
  expect((await app.until((x) => x.app.id === "living-room", "the room")).app.accent).toMatch(/^#[0-9a-f]{6}$/);
  await waitFor(() => rows().some((r) => r.key === "root#row1" || r.kind === "card" && (r.cell ?? 0) > 0), 10_000, "the cards laid out");
  await shot("13f-app-living-room");
  app.act({ t: "selectApp", id: "controls" });
  await app.until((x) => x.app.id === "controls" && !x.app.loading, "the controls opened");
  await waitFor(() => rows().some((r) => r.variant === "pad"), 10_000, "the pad");
  await shot("13h-app-controls");
  app.act({ t: "selectApp", id: "bills" });
  await app.until((x) => x.app.id === "bills" && !x.app.loading, "the bills opened");
  await waitFor(() => rows().some((r) => r.kind === "table"), 10_000, "its rows");
  await shot("13i-app-bills");
  // A Canvas: the scene is one picture; a drag on it moves what the app bound to the pointer, and its end runs an action.
  app.act({ t: "selectApp", id: "drawing" });
  await app.until((x) => x.app.id === "drawing" && !x.app.loading, "the drawing opened");
  await waitFor(() => row("canvas")?.kind === "canvas" && /xlink:href="[^"]+\.png"/.test(row("canvas")!.text ?? ""), 10_000, "the canvas with its picture");
  expect(row("canvas")!.text).toContain('<g id="knob" transform="translate(60 50)">');
  await shot("13k-app-canvas");
  app.act({ t: "appCanvas", key: "canvas", x: 60, y: 50, scale: 2, phase: "down", n: 1 });
  app.act({ t: "appCanvas", key: "canvas", x: 100, y: 52, scale: 2, phase: "move", n: 2 });
  app.act({ t: "appCanvas", key: "canvas", x: 150, y: 54, scale: 2, phase: "move", n: 3 });
  await waitFor(() => (row("canvas")?.text ?? "").includes('<g id="knob" transform="translate(150 50)">'), 10_000, "the knob where the pointer is");
  expect(JSON.stringify(store.load("drawing")?.data)).toContain('"log":[]');
  app.act({ t: "appCanvas", key: "canvas", x: 150, y: 54, scale: 2, phase: "up", n: 4 });
  await waitFor(() => JSON.stringify(store.load("drawing")?.data).includes('"log":["set"]'), 10_000, "the drag's end ran its action");
  await shot("13l-app-canvas-dragged");
  // Charts: drawn as canvases; a click on a bar makes it say what it stands for.
  app.act({ t: "selectApp", id: "charts" });
  await app.until((x) => x.app.id === "charts" && !x.app.loading, "the charts opened");
  await waitFor(() => row("bars")?.kind === "canvas" && row("ring")?.kind === "canvas", 10_000, "the charts as canvases");
  expect(row("bars")).toMatchObject({ w: 360, h: 220, max: 540, flag: true, label: "Units by region" });
  expect(row("ring")).toMatchObject({ flag: false, label: "Share by product" });
  for (const word of ["North", "Cocoa", "Sum of units"]) expect(row("bars")!.text).toContain(`>${word}</text>`);
  await shot("13m-app-charts");
  const cell = vegaChart({ ...barsSpec, data: { values: sales } } as never, { height: 220 }).cells[0]!, bar = cell.marks[0]!.items[4]!, bx = cell.plot.x + Number(bar.x) + Number(bar.width) / 2, by = cell.plot.y + Number(bar.y) + Number(bar.height) / 2;
  app.act({ t: "appCanvas", key: "bars", x: bx, y: by, scale: 1.5, phase: "down", n: 5 });
  app.act({ t: "appCanvas", key: "bars", x: bx, y: by, scale: 1.5, phase: "up", n: 6 });
  await waitFor(() => /<text[^>]*>region: \w+<\/text>/.test(row("bars")?.text ?? ""), 10_000, "what the bar says");
  expect(row("bars")!.text).toMatch(/>Sum of units: \d+<\/text>/);
  await shot("13n-app-chart-touched");
  // A game: a tap on the board runs a function of its logic.js in the daemon, and a clock moves it on.
  type Life = { gen: number; alive: number; running: boolean; cells: number[] };
  const lifeData = (): Life => store.load("life")!.data as unknown as Life;
  app.act({ t: "selectApp", id: "life" });
  await app.until((x) => x.app.id === "life" && !x.app.loading, "the game opened");
  await waitFor(() => row("board")?.kind === "canvas" && (row("board")!.text ?? "").includes('id="c195"'), 10_000, "the board");
  await shot("13o-app-game");
  // The cell at column 7, row 10: 20 units a cell.
  app.act({ t: "appCanvas", key: "board", x: 150, y: 210, scale: 1.5, phase: "down", n: 7 });
  app.act({ t: "appCanvas", key: "board", x: 150, y: 210, scale: 1.5, phase: "up", n: 8 });
  await waitFor(() => lifeData().cells[10 * 14 + 7] === 1 && lifeData().alive === 9, 10_000, "the tapped cell is alive");
  await waitFor(() => /9 alive/.test(JSON.stringify(rows())), 10_000, "the count on the screen");
  app.act({ t: "appPress", key: "run", n: 9 });
  await waitFor(() => lifeData().gen >= 5, 10_000, "five generations went by");
  await waitFor(() => /Generation (?:[5-9]|\d\d)/.test(JSON.stringify(rows())), 10_000, "the generations on the screen");
  await shot("13p-app-game-running");
  app.act({ t: "appPress", key: "clear", n: 10 });
  await waitFor(() => lifeData().alive === 0 && !lifeData().running, 10_000, "cleared and stopped");
  // Back to all of them.
  app.act({ t: "selectApp", id: "" });
  await app.until((x) => x.app.id === "", "the wall of apps");
  await shot("13j-apps-wall");
  app.act({ t: "selectApp", id: "gallery" });
  await app.until((x) => x.app.id === "gallery" && !x.app.loading, "the app opened");
  await waitFor(() => !!row("switch"), 10_000, "its rows");
  expect(rows().filter((r) => r.kind === "note").map((r) => r.text)).toEqual([]);
  await shot("13a-app-inputs");

  // A switch: shown at once, run by the main daemon as this computer's.
  app.act({ t: "appPick", key: "switch", what: "switch", index: 0, value: "", n: 1 });
  await waitFor(() => row("switch")?.on === true, 10_000, "the switch on");
  await waitFor(() => JSON.stringify(store.load("gallery")?.data).includes('"log":["set"]'), 10_000, "the action ran");
  // The second tab: stats, charts, a table.
  app.act({ t: "appPick", key: "tabs#tabs", what: "tab", index: 1, value: "", n: 2 });
  await waitFor(() => !!row("chart") && !row("switch"), 10_000, "the second tab");
  await shot("13b-app-shows");
  // A Modal's content takes the page's place, with a way back.
  app.act({ t: "appPick", key: "modal", what: "open", index: 0, value: "", n: 3 });
  await waitFor(() => rows().some((r) => r.kind === "close") && !row("tabs"), 10_000, "the modal");
  await shot("13g-app-modal");
  app.act({ t: "appPick", key: rows().find((r) => r.kind === "close")!.key, what: "close", index: 0, value: "", n: 4 });
  await waitFor(() => !!row("tabs"), 10_000, "the page again");
  app.act({ t: "appPick", key: "tabs#tabs", what: "tab", index: 0, value: "", n: 5 });
  await waitFor(() => !!row("map"), 10_000, "the first tab again");

  // Pinned: in the tray's menu; chosen there from the chats, the window is back at the app.
  app.act({ t: "appAct", action: "pin" });
  await app.until((x) => x.app.pinned, "pinned");
  await waitFor(() => items.length === 1, 5000, "tray registered");
  await waitFor(async () => (await layout()).includes("Gallery"), 20_000, "the app in the tray's menu");
  app.act({ t: "mode", value: "chats" });
  await app.until((x) => x.mode === "chats", "the chats");
  await menu(100);
  await app.until((x) => x.mode === "apps" && x.app.id === "gallery", "opened from the tray");
  await waitFor(() => !!row("switch"), 10_000, "its rows again");
  await shot("13c-app-from-tray");
}, 120_000);

/** The page of an HTML app: says hello over the bridge (the library every app gets), then tries what it must not
 *  be able to do, runs an action, and hands what happened to the action `report`. Last, it tries to leave. */
const probePage = (out: string) => `<!doctype html><meta charset="utf-8"><title>Probe</title>
<style>body { font: 16px system-ui, sans-serif; margin: 24px; background: Canvas; color: CanvasText; color-scheme: light dark; } button { font: inherit; padding: 8px 14px; }</style>
<h1 id="h">Probe</h1><p id="count"></p><p id="where"></p><button id="bump">Bump</button>
<script type="module">
import { App } from "./_uniqlaw/ext-apps.js";
import { label } from "./lib/label.js";
const app = new App({ name: "probe", version: "1" });
const seen = [];
app.ontoolresult = (r) => { seen.push(r.structuredContent?.data?.count); document.getElementById("count").textContent = label(r.structuredContent?.data?.count); };
await app.connect();
const ctx = app.getHostContext();
document.getElementById("where").textContent = ctx.platform + " · " + ctx.theme + " · " + ctx.locale;
const tried = async (f) => { try { const v = await f(); return "ok:" + String(v).slice(0, 60); } catch (e) { return "refused:" + (e && e.name); } };
const loaded = (src) => new Promise((done) => { const i = new Image(); i.onload = () => done("ok"); i.onerror = () => done("refused"); i.src = src; });
const r = {
  theme: ctx.theme, platform: ctx.platform, state: JSON.stringify(ctx.viewState), origin: self.origin, top: window.top === window,
  cookie: await tried(() => document.cookie),
  storage: await tried(() => localStorage.getItem("x")),
  ownFile: await tried(async () => (await fetch("./lib/note.txt")).text()),
  api: await tried(async () => (await fetch("/api/node/apps")).status),
  apiStatus: await tried(async () => (await fetch("/api/node")).status),
  apiPost: await tried(async () => (await fetch("/api/node/apps", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ do: "delete", id: "probe" }) })).status),
  apiImage: await loaded("/api/node/identity/avatar"),
  otherTicket: await tried(async () => (await fetch("../" + "x".repeat(32) + "/index.html")).status),
  outside: await tried(async () => (await fetch("${out}/fetch")).text()),
  image: await loaded("${out}/image.png"),
  popup: await tried(() => String(window.open("${out}/popup"))),
  form: await tried(() => { const f = document.createElement("form"); f.action = "${out}/form"; f.method = "post"; document.body.append(f); f.submit(); return "sent"; }),
};
const bumped = await app.callServerTool({ name: "bump", arguments: {} });
r.bumped = !bumped.isError;
const none = await app.callServerTool({ name: "no-such-action", arguments: {} });
r.unknownAction = none.isError ? "refused" : "ran";
// The data the action changed comes back by itself.
for (let i = 0; i < 50 && !seen.includes(2); i++) await new Promise((ok) => setTimeout(ok, 100));
r.pushed = seen.join(",");
await app.callServerTool({ name: "report", arguments: { r: JSON.stringify(r) } });
document.getElementById("h").textContent = "Done";
// Out of its folder: to this computer's API, then to somewhere else. If either worked, this page would be gone.
location.href = "/api/node";
await new Promise((ok) => setTimeout(ok, 400));
location.href = "${out}/top";
await new Promise((ok) => setTimeout(ok, 400));
await app.callServerTool({ name: "stayed", arguments: {} });
</script>`;

/** The processes of this run's webviews (their command lines carry this node's own port), with their parents. */
async function webviews(nodeBase: string): Promise<{ pid: number; ppid: number }[]> {
  const out = await new Response(Bun.spawn(["ps", "-eo", "pid=,ppid=,args="], { stdout: "pipe" }).stdout).text();
  return out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && /uniqlaw-webview/.test(m[3]!.split(" ")[0]!) && m[3]!.includes(`${nodeBase}/api/node/apps/view/`))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
}
/** What a webview and the processes WebKitGTK starts for it hold in memory, in MB. */
async function memoryOf(pid: number): Promise<number> {
  const out = await new Response(Bun.spawn(["ps", "-eo", "pid=,ppid=,rss="], { stdout: "pipe" }).stdout).text();
  const all = out.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((a) => a.length === 3);
  const family = new Set([pid]);
  for (let grew = true; grew;) { grew = false; for (const [p, pp] of all) if (family.has(pp!) && !family.has(p!)) { family.add(p!); grew = true; } }
  return Math.round(all.filter(([p]) => family.has(p!)).reduce((n, a) => n + a[2]!, 0) / 1024);
}

test.skipIf(!isolated || !webviewBinary())("an HTML app: its page in a window of its own (WebKitGTK), the bridge end to end, the page kept in its box, and no process left behind", async () => {
  const seen: string[] = [];
  const elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { seen.push(new URL(req.url).pathname); return new Response("leaked", { headers: { "access-control-allow-origin": "*" } }); } });
  cleanups.push(() => elsewhere.stop(true));
  const out = `http://127.0.0.1:${elsewhere.port}`;
  const p = await pairedNode();
  const { AppStore } = await import("../../apps/src/store.ts");
  const store = new AppStore({ projectDir: p.mainDir });
  store.save("probe", { manifest: { name: "Probe", tier: "html", actions: {
    bump: { type: "state", patch: [{ op: "replace", path: "/count", value: 2 }] },
    report: { type: "state", patch: [{ op: "add", path: "/report", value: "{{params.r}}" }] },
    stayed: { type: "state", patch: [{ op: "add", path: "/stayed", value: true }] } } },
    html: probePage(out), files: { "lib/label.js": "export const label = (n) => `count ${n}`;", "lib/note.txt": "a note" }, data: { count: 1 } });
  store.save("plain", { manifest: { name: "Plain" }, ui: [{ id: "root", component: "Text", text: "Hello" }], data: {} });
  const data = () => (store.load("probe")?.data ?? {}) as { count?: number; report?: string; stayed?: boolean };
  const app = await launch(p.nodeDir);
  type Rows = Extract<Command, { t: "appRows" }>;
  const rows = () => (app.commands.filter((c): c is Rows => c.t === "appRows").at(-1)?.rows ?? []);
  const words = () => rows().filter((r) => r.kind === "text" && !r.key.endsWith("#t")).map((r) => r.text).join(" | ");

  await app.until((x) => x.view === "app" && x.linked, "linked");
  app.act({ t: "mode", value: "apps" });
  const v = await app.until((x) => x.mode === "apps" && x.apps.length === 2, "the apps in the list");
  // Marked: it opens a window of its own.
  expect(v.apps.map((a) => [a.id, a.tag]).sort()).toEqual([["plain", ""], ["probe", "Web page"]]);
  const t0 = Date.now();
  app.act({ t: "selectApp", id: "probe" });
  await waitFor(() => words() === "Shown in its own window.", 30_000, "the app's window up");
  const upMs = Date.now() - t0;
  const [w] = await webviews(p.nodeBase);
  expect(w && isAlive(w.pid)).toBe(true);
  await waitFor(() => data().stayed === true, 30_000, "the page did everything and is still there");
  const r = JSON.parse(data().report!) as Record<string, unknown>;
  // The bridge: where it is, the app's data, an action run by the main daemon, the changed data pushed back.
  expect(r).toMatchObject({ theme: SCHEME, platform: "desktop", state: JSON.stringify({ count: 1 }), top: true, bumped: true, unknownAction: "refused", ownFile: "ok:a note" });
  expect(String(r.pushed).split(",").at(-1)).toBe("2");
  expect(data().count).toBe(2);
  // The box: an origin of its own (no cookie, no storage), nothing of this computer's API, nothing outside.
  expect(r.origin).toBe("null");
  for (const k of ["cookie", "storage", "api", "apiStatus", "apiPost", "otherTicket", "outside"]) expect([k, String(r[k]).startsWith("refused:")]).toEqual([k, true]);
  expect([r.apiImage, r.image]).toEqual(["refused", "refused"]);
  expect(String(r.popup)).not.toContain("object");
  expect(store.has("probe")).toBe(true);
  // Nothing got out, by fetch, picture, popup, form, or by going there.
  await Bun.sleep(300);
  expect(seen).toEqual([]);
  // The window said the page tried to leave.
  await app.until((x) => x.appToasts.some((t) => t.tone === "error" && t.text.includes("which is outside it")), "the refused navigation said");
  const mb = await memoryOf(w!.pid);
  console.log(`[gui] HTML app window: up in ${upMs} ms, ${mb} MB with WebKitGTK's own processes`);
  await shot("desktop-html-main");
  // "Bring it back": the app's window comes to the front (here, over the main window: this display has no window
  // manager to place them side by side).
  app.act({ t: "appPress", key: "html#raise", n: 1 });
  await shot("desktop-html");

  // Another app chosen: the window and its process go.
  app.act({ t: "selectApp", id: "plain" });
  await waitFor(() => !isAlive(w!.pid), 10_000, "the webview gone when another app is chosen");
  await waitFor(async () => (await webviews(p.nodeBase)).length === 0, 5000, "no webview left");
  // Chosen again, then Apps is left for the chats: gone again, and offered again on the way back.
  app.act({ t: "selectApp", id: "probe" });
  await waitFor(() => words() === "Shown in its own window.", 30_000, "the app's window up again");
  const [w2] = await webviews(p.nodeBase);
  app.act({ t: "mode", value: "chats" });
  await waitFor(() => !isAlive(w2!.pid), 10_000, "the webview gone when Apps is left");
  app.act({ t: "mode", value: "apps" });
  await waitFor(() => words() === "Shown in its own window, which is closed now.", 10_000, "offered again");
  await shot("desktop-html-closed");
  app.act({ t: "appPress", key: "html#open", n: 2 });
  await waitFor(() => words() === "Shown in its own window.", 30_000, "opened again");
  // The window's own process is killed outright (no goodbye): the webview still goes, because its stdin closed.
  const [w3] = await webviews(p.nodeBase);
  expect(w3 && isAlive(w3.pid) && w3.ppid > 1).toBe(true);
  process.kill(w3!.ppid, "SIGKILL");
  await waitFor(() => !isAlive(w3!.pid), 10_000, "the webview gone with the app's process");
  await waitFor(async () => (await webviews(p.nodeBase)).length === 0, 5000, "no webview left behind");
}, 180_000);

test.skipIf(!isolated)("an HTML app where no webview can run: said in words, with the main agent's console in the browser", async () => {
  const p = await pairedNode();
  const { AppStore } = await import("../../apps/src/store.ts");
  new AppStore({ projectDir: p.mainDir }).save("probe", { manifest: { name: "Probe", tier: "html" }, html: "<!doctype html><title>Probe</title><p>hi</p>", data: {} });
  // Named, and not there: as on a computer whose package was made without WebKitGTK.
  const app = await launch(p.nodeDir, { UNIQLAW_WEBVIEW_BIN: join(p.nodeDir, "no-such-binary") });
  type Rows = Extract<Command, { t: "appRows" }>;
  const rows = () => (app.commands.filter((c): c is Rows => c.t === "appRows").at(-1)?.rows ?? []);
  await app.until((x) => x.view === "app" && x.linked, "linked");
  app.act({ t: "mode", value: "apps" });
  await app.until((x) => x.mode === "apps" && x.apps.length === 1, "the app in the list");
  app.act({ t: "selectApp", id: "probe" });
  await waitFor(() => rows().some((r) => r.key === "html#browser"), 20_000, "the way to the browser");
  expect(rows().filter((r) => r.kind === "text" && !r.key.endsWith("#t")).map((r) => r.text)).toEqual(
    ["This app is a web page of its own. This computer can't show it in a window: the web view (WebKitGTK) is missing or did not start. It opens in the browser instead."]);
  expect(rows().find((r) => r.key === "html#browser")!.label).toBe("Open in the browser");
  expect(await webviews(p.nodeBase)).toEqual([]);
  await shot("desktop-html-none");
}, 60_000);
