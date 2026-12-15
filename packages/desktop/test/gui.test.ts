// The real window (GPUIX) driven like a user would: Disconnect, chat, answer an approval. Only through
// scripts/gui-test.sh (private Xvfb, software Vulkan, private D-Bus); skipped everywhere else, so a test run never
// opens a window on the user's desktop.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { autostartFile } from "../src/autostart.ts";
import { locateNode } from "../src/client.ts";
import { runningResident } from "../src/resident.ts";
import { DBus, Variant, isAlive, readRuntime } from "@uniqlaw/daemon";
import { anotherMain, cleanup, cleanups, pairedNode, unpairedNode, waitFor } from "./pair.ts";

const isolated = process.env.UNIQLAW_GUI_TEST === "1" && !!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-desktop-gui-xdg-"));
afterEach(cleanup);
/** The app under test: the sources, or a built binary (UNIQLAW_DESKTOP_BIN, e.g. from scripts/build.sh). */
const APP = process.env.UNIQLAW_DESKTOP_BIN ? [process.env.UNIQLAW_DESKTOP_BIN] : [process.execPath, join(import.meta.dir, "..", "src", "main.tsx")];

/** The X screen as a PNG (GPUIX can't capture its surface on Linux yet), for a person to look at after the run. */
async function shot(name: string) {
  const dir = process.env.UNIQLAW_GUI_SHOTS;
  if (!dir) return;
  await Bun.spawn(["import", "-window", "root", join(dir, `${name}.png`)]).exited;
}

test.skipIf(!isolated)("the desktop app: state, Disconnect / Connect, chat, approval at the computer", async () => {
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
  // The resident app by its lock too (an AppImage runtime does not pass the close on to it).
  cleanups.push(() => { const pid = runningResident(p.nodeDir); if (pid) process.kill(pid, "SIGTERM"); });
  const client = await locateNode(p.nodeDir);
  // A stand-in tray host on the private session bus (gui-test.sh starts one per run).
  const bus = await DBus.session();
  cleanups.push(() => bus.close());
  expect(await bus.requestName("org.kde.StatusNotifierWatcher")).toBe(true);
  const items: string[] = [];
  bus.export("/StatusNotifierWatcher", "org.kde.StatusNotifierWatcher", { methods: { RegisterStatusNotifierItem: { in: "s", fn: (s) => { items.push(String(s)); } } } });
  const menu = (id: number) => bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "Event", signature: "isvu", body: [id, "clicked", new Variant("i", 0), 0] });
  const layout = async () => JSON.stringify(await bus.call({ destination: items[0]!, path: "/MenuBar", interface: "com.canonical.dbusmenu", member: "GetLayout", signature: "iias", body: [0, -1, []] }));
  // Imported here: on a platform without the native binary the file still loads (and skips).
  const { launch } = await import("@gpuix/react/automation");
  const app = await launch({ command: APP[0]!, args: [...APP.slice(1), "--project", p.nodeDir],
    env: { GPUIX_BACKGROUND: "1", UNIQLAW_DESKTOP_POLL_MS: "300" } });
  cleanups.push(() => app.close().catch(() => {}));

  await app.getByText("Connected").waitFor({ timeoutMs: 20_000 });
  await shot("1-connected");

  await app.getByTestId("toggle").click();
  await app.getByText("Disconnected — the agent can't act here").waitFor();
  await waitFor(() => p.main.nodes.linkOf(p.computer)!.access() === "disconnected", 5000, "main sees it");

  // Chat while disconnected.
  await app.getByTestId("composer").fill("hello from the desk");
  await app.getByTestId("composer").press("enter");
  // Our message as a bubble (a <text>); the agent's reply is <markdown>, painted inside GPUI, so it is checked in
  // the transcript, and seen on the screenshot.
  await app.getByText("hello from the desk").waitFor({ timeoutMs: 15_000 });
  await waitFor(async () => (await client.chatHistory()).entries.some((e) => e.kind === "assistant" && e.text.includes("echo: hello from the desk")), 10_000, "reply");
  await Bun.sleep(500);
  await shot("2-chat-disconnected");

  await app.getByTestId("toggle").click();
  await app.getByText("Connected").waitFor();

  // A worker's approval shows up here and is answered with a click.
  const r = await p.main.manager.startWorker("global", { name: "gw", profile: "main", computer: p.computer, task: "perm format disk", wait: false });
  await waitFor(async () => (await client.status()).approvals.length === 1, 10_000, "approval");
  const a = (await client.status()).approvals[0]!;
  await app.getByTestId(`approval-${a.id}`).waitFor();
  await waitFor(() => notes.includes("notify:Approval needed: Run a command"), 5000, "desktop notification");
  await shot("3-approval");
  const deny = a.options.findIndex((o) => /deny/i.test(o));
  await app.getByTestId(`answer-${a.id}-${deny}`).click();
  await waitFor(() => p.main.manager.taskStatus(r.taskId!)?.state === "completed", 10_000, "task done");
  expect(p.main.manager.taskStatus(r.taskId!)?.result).toBe("denied format disk");
  await waitFor(() => notes.includes("close:7"), 5000, "notification withdrawn once answered");

  await app.getByTestId("tab-workers").click();
  await app.getByText("gw").waitFor();
  await shot("4-workers");

  // The tray: registered, its menu follows the state, Disconnect works from it, Stop all asks in the window.
  await waitFor(() => items.length === 1, 5000, "tray registered");
  await waitFor(async () => (await layout()).includes("Disconnect"), 5000, "tray menu");
  await menu(4);
  await waitFor(() => p.main.nodes.linkOf(p.computer)!.access() === "disconnected", 5000, "disconnected from the tray");
  await app.getByText("Disconnected — the agent can't act here").waitFor();
  await waitFor(async () => (await layout()).includes("\"Connect\""), 5000, "tray shows Connect");
  await menu(5);
  await app.getByTestId("kill-confirm").waitFor();
  await shot("5-stop-all-from-tray");
  expect((await client.status()).workers.length).toBe(1); // nothing stopped before the confirm
  await app.getByTestId("kill-confirm").click();
  await waitFor(async () => (await client.status()).workers.every((w) => w.state !== "working"), 10_000, "stopped");
}, 120_000);

test.skipIf(!isolated)("first run: the app pairs this computer (address → code → approved on the main agent → connected)", async () => {
  const p = await unpairedNode();
  // The resident app by its lock too (an AppImage runtime does not pass the close on to it).
  cleanups.push(() => { const pid = runningResident(p.nodeDir); if (pid) process.kill(pid, "SIGTERM"); });
  const { launch } = await import("@gpuix/react/automation");
  const app = await launch({ command: APP[0]!, args: [...APP.slice(1), "--project", p.nodeDir],
    env: { GPUIX_BACKGROUND: "1", UNIQLAW_DESKTOP_POLL_MS: "300", UNIQLAW_DESKTOP_TRAY: "0" } });
  cleanups.push(() => app.close().catch(() => {}));
  await app.getByTestId("pair").waitFor({ timeoutMs: 20_000 });
  await app.getByTestId("pair-main").fill(p.mainUrl);
  await app.getByTestId("pair-name").fill("Studio");
  await shot("6-pair-form");
  await app.getByTestId("pair-start").click();
  await app.getByTestId("pair-code").waitFor();
  const code = (await app.getByTestId("pair-code").textContent()).trim();
  expect(code).toMatch(/^\w{4}-\w{4}$/);
  await shot("7-pair-code");
  // The operator approves it on the main agent; the window moves on by itself.
  p.main.manager.nodeDevices.approve(code, "test");
  await app.getByText("Connected").waitFor({ timeoutMs: 20_000 });
  await app.getByText("This computer: studio").waitFor();
  await shot("8-paired");
  expect(p.main.manager.computerNames()).toContain("studio");

  // One more main agent, from the Main agents tab: both are listed, and the chat has a picker.
  const b = await anotherMain();
  await app.getByTestId("tab-links").click();
  await app.getByTestId("main-first").waitFor();
  await app.getByTestId("pair-main").fill(b.mainUrl);
  await app.getByTestId("pair-start").click();
  await app.getByTestId("pair-code").waitFor();
  b.main.manager.nodeDevices.approve((await app.getByTestId("pair-code").textContent()).trim(), "test");
  await waitFor(() => b.main.manager.computerNames().length === 1, 20_000, "paired with the second main");
  const client = await locateNode(p.nodeDir);
  await waitFor(async () => ((await client.status()).links ?? []).length === 2 && (await client.status()).linked, 20_000, "two links up");
  const second = (await client.status()).links![1]!;
  await app.getByTestId(`main-${second.id}`).waitFor({ timeoutMs: 10_000 });
  await shot("8b-two-main-agents");
  await app.getByTestId("tab-chat").click();
  await app.getByTestId("link-picker").waitFor();
  await app.getByTestId(`link-${second.id}`).waitFor();
  await app.getByTestId(`link-${second.id}`).click();
  // Disconnect only the second main agent, then connect it again.
  await app.getByTestId("tab-links").click();
  await app.getByTestId(`access-${second.id}`).waitFor();
  await app.getByTestId(`access-${second.id}`).click();
  await app.getByTestId(`disconnected-${second.id}`).waitFor({ timeoutMs: 10_000 });
  const st = await client.status();
  expect(st.links!.map((l) => l.access)).toEqual(["connected", "disconnected"]);
  await shot("8c-one-disconnected");
  await app.getByTestId(`access-${second.id}`).click();
  await waitFor(async () => (await client.status()).links!.every((l) => l.access === "connected"), 10_000, "connected again");
  // Unpair the second: one main agent left, the picker goes.
  await app.getByTestId(`unpair-${second.id}`).click();
  // The dialog draws on a later frame: wait for its button.
  await app.getByTestId("unpair-confirm").waitFor();
  await app.getByTestId("unpair-confirm").click();
  await waitFor(async () => ((await client.status()).links ?? []).length === 1, 10_000, "unpaired");
  expect((await client.status()).links![0]!.main).toBe(p.mainUrl);
}, 120_000);

test.skipIf(!isolated)("first run of an install: set up, the app runs UniQlaw itself; start at login is an autostart entry; quitting stops it", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "uq-desktop-setup-")), "node");
  cleanups.push(() => rmSync(dirname(dir), { recursive: true, force: true }));
  // Whatever the test leaves running is stopped by its pid (read from the project, checked alive).
  cleanups.push(() => { const rt = readRuntime(dir); if (rt && isAlive(rt.pid)) process.kill(rt.pid, "SIGTERM"); });
  cleanups.push(() => { const pid = runningResident(dir); if (pid) process.kill(pid, "SIGTERM"); });
  const { launch } = await import("@gpuix/react/automation");
  const env = { GPUIX_BACKGROUND: "1", UNIQLAW_DESKTOP_TRAY: "0", UNIQLAW_DESKTOP_POLL_MS: "300", XDG_STATE_HOME: process.env.XDG_STATE_HOME! };
  const app = await launch({ command: APP[0]!, args: [...APP.slice(1), "--project", dir], env });
  cleanups.push(() => app.close().catch(() => {}));
  await app.getByTestId("setup").waitFor({ timeoutMs: 20_000 });
  await app.getByText("Set up UniQlaw on this computer").waitFor();
  await app.getByTestId("setup-roots").fill("~/nope");
  await app.getByTestId("setup-start").click();
  await app.getByTestId("setup-error").waitFor();
  await shot("10-setup");
  await app.getByTestId("setup-roots").fill("~");
  // Start at login is on by default: an autostart entry (the throwaway XDG_CONFIG_HOME of gui-test.sh).
  await app.getByTestId("setup-start").click();
  // The app started the daemon itself and it is not paired yet: the pairing page.
  await app.getByTestId("pair").waitFor({ timeoutMs: 30_000 });
  await app.getByText("On").waitFor({ timeoutMs: 10_000 });
  await shot("11-started");
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8")).workers.roots).toEqual(["~"]);
  const entry = readFileSync(autostartFile(), "utf8");
  expect(entry).toContain(`--project ${dir} --background`);
  const resident = runningResident(dir)!;
  expect(resident).toBeGreaterThan(0);
  const daemon = readRuntime(dir)!.pid;
  expect(isAlive(daemon)).toBe(true);
  // Start at login off: the entry goes; UniQlaw keeps running.
  await app.getByTestId("at-login").click();
  await app.getByText("Off").waitFor({ timeoutMs: 10_000 });
  expect(existsSync(autostartFile())).toBe(false);
  expect(isAlive(daemon)).toBe(true);

  // Quit (the app ends): the daemon it ran stops with it; the window goes too.
  process.kill(resident, "SIGTERM");
  await waitFor(() => !isAlive(resident) && !isAlive(daemon), 20_000, "app and daemon stopped");
  // Opened again (e.g. at the next login): it starts UniQlaw again by itself.
  const again = await launch({ command: APP[0]!, args: [...APP.slice(1), "--project", dir], env });
  cleanups.push(() => again.close().catch(() => {}));
  await again.getByTestId("pair").waitFor({ timeoutMs: 30_000 });
  await shot("12-reopened");
}, 120_000);
