// The desktop app end to end: the resident app, the tray, the window's logic against real daemons, and the real
// window (Slint) drawing it. Clicks are the window's own test (window/tests/ui.rs); here the intents a click sends
// come through a test socket (UNIQLAW_WINDOW_TEST_SOCKET), which also gets every command the window gets. Only
// through scripts/gui-test.sh (private Xvfb and D-Bus); skipped everywhere else, so a test run never opens a window
// on the user's desktop.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { autostartFile } from "../src/autostart.ts";
import { locateNode } from "../src/client.ts";
import type { Command, Intent } from "../src/controller.ts";
import { windowBinary } from "../src/launch.ts";
import { runningResident } from "../src/resident.ts";
import type { ViewState } from "../src/view.ts";
import { DBus, Variant, isAlive, readRuntime } from "@uniqlaw/daemon";
import { anotherMain, cleanup, cleanups, pairedNode, unpairedNode, waitFor } from "./pair.ts";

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
    env: { ...process.env, LC_ALL: "", LC_MESSAGES: "", LANG: "C.UTF-8", LANGUAGE: "", UNIQLAW_WINDOW_TEST_SOCKET: sock, UNIQLAW_DESKTOP_POLL_MS: "300", UNIQLAW_COLOR_SCHEME: SCHEME, ...env } });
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
  app.act({ t: "setup", roots: "~", atLogin: true });
  // The app started the daemon itself and it is not paired yet: the pairing page.
  v = await app.until((x) => x.view === "pair" && x.atLogin, "pairing page", 30_000);
  await shot("11-started");
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8")).workers.roots).toEqual(["~"]);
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

  // Quit (the app ends): the daemon it ran stops with it; the window goes too.
  process.kill(resident, "SIGTERM");
  await waitFor(() => !isAlive(resident) && !isAlive(daemon), 20_000, "app and daemon stopped");
  await app.proc.exited;
  // Opened again (e.g. at the next login): it starts UniQlaw again by itself.
  const again = await launch(dir, env);
  await again.until((x) => x.view === "pair", "pairing page again", 30_000);
  await shot("12-reopened");
}, 120_000);
