// The D-Bus client and the tray icon on a private bus (its own dbus-daemon, minimal config, no service activation):
// never the user's session bus. gdbus, an independent D-Bus implementation, plays the desktop's side.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DBus, Variant, decode, encode } from "@uniqlaw/daemon";
import { TRAY_APPS_MAX, Tray, iconState, menuItems, type TrayActions } from "../src/tray.ts";
import { trayIconSvg, watchPanelTone } from "../src/tray-icon.ts";

const haveDbus = !!Bun.which("dbus-daemon") && !!Bun.which("gdbus");
let dir = "";
let address = "";
let daemon: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  if (!haveDbus) return;
  dir = mkdtempSync(join(tmpdir(), "uq-dbus-"));
  writeFileSync(join(dir, "bus.conf"), `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${join(dir, "bus")}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  daemon = Bun.spawn(["dbus-daemon", "--config-file", join(dir, "bus.conf"), "--nofork", "--nopidfile", "--print-address"], { stdout: "pipe", stderr: "ignore" });
  const reader = (daemon.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  address = new TextDecoder().decode(value).trim().split("\n")[0]!;
});
afterAll(() => { daemon?.kill(); if (dir) rmSync(dir, { recursive: true, force: true }); });

async function gdbus(...args: string[]) {
  // "--" after the method name: its arguments may start with "-" (GetLayout's -1).
  const m = args.indexOf("--method");
  const argv = m >= 0 ? [...args.slice(0, m + 2), "--", ...args.slice(m + 2)] : args;
  const p = Bun.spawn(["gdbus", ...argv.slice(0, 1), "--address", address, ...argv.slice(1)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err);
  return out.trim();
}

test("messages round-trip through the wire format", () => {
  const body = [42, "hi", [["a", new Variant("i", 7)], ["b", new Variant("as", ["x", "y"])]], [1, [["label", new Variant("s", "L")]], [new Variant("(ia{sv}av)", [2, [], []])]]];
  const buf = encode({ type: 1, serial: 9, flags: 0, path: "/p", interface: "i.f", member: "M", destination: "d.e", signature: "usa{sv}(ia{sv}av)", body });
  const r = decode(buf)!;
  expect(r.size).toBe(buf.length);
  expect(r.msg).toMatchObject({ type: 1, serial: 9, path: "/p", interface: "i.f", member: "M", destination: "d.e", signature: "usa{sv}(ia{sv}av)" });
  expect(JSON.stringify(r.msg.body)).toBe(JSON.stringify(body));
  expect(decode(buf.subarray(0, buf.length - 1))).toBeUndefined();
});

test("the menu follows the state", () => {
  const labels = (s: Parameters<typeof menuItems>[0]) => menuItems(s).filter((m) => !m.separator).map((m) => `${m.label}${m.enabled === false ? " (off)" : ""}`);
  expect(labels({ connection: "connected", computer: "desk", approvals: 0, workers: 2 })).toEqual(["desk: Connected (off)", "Disconnect", "Stop all (2 workers)", "Open window", "Quit"]);
  expect(labels({ connection: "disconnected", approvals: 1, workers: 0 })[1]).toBe("1 approval waiting");
  expect(labels({ connection: "disconnected", approvals: 0, workers: 0 })[1]).toBe("Connect");
  expect(labels({ connection: "connected", approvals: 0, workers: 0, computerUse: "on" })).toContain("Stop computer use");
  expect(labels({ connection: "unreachable", approvals: 0, workers: 0, computerUse: "halted" })).toContain("Resume computer use");
  expect(labels({ connection: "unreachable", approvals: 0, workers: 0 })).toContain("Disconnect (off)");
});

test("pinned apps are in the menu, above Open window; at most ten", () => {
  const apps = Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, name: `App ${i}`, link: "" }));
  const items = menuItems({ connection: "connected", computer: "desk", approvals: 0, workers: 0, apps });
  const shown = items.filter((m) => m.app);
  expect(shown.map((m) => m.label)).toEqual(apps.slice(0, TRAY_APPS_MAX).map((a) => a.name));
  expect(shown.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => 100 + i));
  expect(new Set(items.map((m) => m.id)).size).toBe(items.length);
  expect(items.findIndex((m) => m.app)).toBeLessThan(items.findIndex((m) => m.action === "open"));
  expect(menuItems({ connection: "connected", approvals: 0, workers: 0 }).some((m) => m.app)).toBe(false);
  // Several main agents: whose app each is, in the order given (the window's: agent after agent).
  expect(menuItems({ connection: "connected", approvals: 0, workers: 0, apps: [{ id: "bills", name: "Bills", link: "", agent: "Mo" }, { id: "bills", name: "Bills", link: "k2", agent: "Bo" }] })
    .filter((m) => m.app).map((m) => [m.label, m.app!.link])).toEqual([["Bills · Mo", ""], ["Bills · Bo", "k2"]]);
  // An agent whose link is down: its pinned apps stay in the menu, and can't be chosen.
  expect(menuItems({ connection: "connected", approvals: 0, workers: 0, apps: [{ id: "a", name: "Lights", link: "" }, { id: "b", name: "Printer", link: "k2", off: true }] })
    .filter((m) => m.app).map((m) => [m.label, m.enabled !== false])).toEqual([["Lights", true], ["Printer", false]]);
});

test.skipIf(!haveDbus)("the tray registers with the watcher, and the desktop reads it and clicks its menu", async () => {
  // A stand-in StatusNotifierWatcher (what GNOME's AppIndicator extension or KDE provide).
  const watcher = await DBus.session(address);
  expect(await watcher.requestName("org.kde.StatusNotifierWatcher")).toBe(true);
  const registered: string[] = [];
  watcher.export("/StatusNotifierWatcher", "org.kde.StatusNotifierWatcher", { methods: { RegisterStatusNotifierItem: { in: "s", fn: (s) => { registered.push(String(s)); } } } });

  const clicked: string[] = [];
  const actions: TrayActions = { toggle: () => clicked.push("toggle"), stopAll: () => clicked.push("stopAll"), computerUse: () => clicked.push("computerUse"), open: () => clicked.push("open"), quit: () => clicked.push("quit"),
    openApp: (id, link) => clicked.push(`app ${id} of ${link || "the first"}`) };
  const tray = (await Tray.start(actions, { address, iconBase: dir, env: { UNIQLAW_TRAY_TONE: "light" } }))!;
  expect(registered).toEqual([tray.name]);
  tray.update({ connection: "connected", computer: "desk", approvals: 0, workers: 1, agent: "Jev" });

  const dest = ["--dest", tray.name];
  const prop = async (name: string) => (await gdbus("call", ...dest, "--object-path", "/StatusNotifierItem", "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", name)).match(/'([^']*)'/)?.[1] ?? "";
  // Our own icon, as a file in IconThemePath: the default tile, dark ink for a light panel, not dimmed.
  const iconDir = await prop("IconThemePath");
  const icon = () => prop("IconName").then((n) => readFileSync(join(iconDir, `${n}.svg`), "utf8"));
  expect(await prop("IconName")).toMatch(/^uniqlaw-tray-/);
  expect(await icon()).toContain('fill="#2b2b2b"');
  expect(await icon()).toContain('opacity="1"');
  expect(await gdbus("call", ...dest, "--object-path", "/StatusNotifierItem", "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "ToolTip")).toContain("'Jev'");
  expect(await gdbus("call", ...dest, "--object-path", "/StatusNotifierItem", "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "Menu"))
    .toBe("(<objectpath '/MenuBar'>,)");
  const layout = await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.GetLayout", "0", "-1", "[]");
  expect(layout).toContain("'desk: Connected'");
  expect(layout).toContain("'Disconnect'");
  expect(await gdbus("introspect", ...dest, "--object-path", "/MenuBar")).toContain("GetLayout");

  // Clicking "Disconnect" in the menu.
  await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.Event", "4", "clicked", "<0>", "0");
  await Bun.sleep(50);
  expect(clicked).toEqual(["toggle"]);
  // The state line is not clickable.
  await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.Event", "1", "clicked", "<0>", "0");
  // A new state rebuilds the menu (new revision) and changes the icon.
  tray.update({ connection: "disconnected", computer: "desk", approvals: 1, workers: 1 });
  const after = await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.GetLayout", "0", "-1", "[]");
  expect(after).toContain("'Connect'");
  expect(after).toContain("'1 approval waiting'");
  expect(await gdbus("call", ...dest, "--object-path", "/StatusNotifierItem", "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "Status"))
    .toBe("(<'NeedsAttention'>,)");
  // A new icon under a new name (hosts cache by name), with the dot; the old file is gone.
  expect(await icon()).toContain("#f59e0b");
  expect(readdirSync(iconDir)).toHaveLength(1);
  // The main agent's avatar replaces the tile.
  tray.setAvatar({ type: "image/png", body: new Uint8Array([137, 80, 78, 71]) });
  expect(await icon()).toContain('href="data:image/png;base64,iVBORw=="');
  // Clicking the approvals line opens the window.
  await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.Event", "2", "clicked", "<0>", "0");
  await Bun.sleep(50);
  expect(clicked).toEqual(["toggle", "open"]);
  // A pinned app in the menu: choosing it says which app, of which main agent.
  tray.update({ connection: "connected", computer: "desk", approvals: 0, workers: 0, apps: [{ id: "living-room", name: "Living room", link: "" }, { id: "bills", name: "Bills", link: "k2" }] });
  await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.Event", "101", "clicked", "<0>", "0");
  await Bun.sleep(50);
  expect(clicked.at(-1)).toBe("app bills of k2");
  tray.close();
  expect(existsSync(iconDir)).toBe(false);
  watcher.close();
});

test("the icon: default tile in the panel's ink, dimmed when not connected, a dot when someone must act, or the avatar", () => {
  expect(trayIconSvg({ tone: "dark", state: "on" })).toContain('fill="#f2f2f2"');
  expect(trayIconSvg({ tone: "light", state: "on" })).toContain('fill="#2b2b2b"');
  expect(trayIconSvg({ tone: "dark", state: "off" })).toContain('opacity="0.45"');
  expect(trayIconSvg({ tone: "dark", state: "on" })).not.toContain("#f59e0b");
  expect(trayIconSvg({ tone: "dark", state: "attention" })).toContain("#f59e0b");
  const a = trayIconSvg({ tone: "dark", state: "on", avatar: { type: "image/jpeg", body: new Uint8Array([1, 2, 3]) } });
  expect(a).toContain('href="data:image/jpeg;base64,AQID"');
  expect(a).not.toContain("#f2f2f2");
  expect(iconState({ connection: "connected", approvals: 0, workers: 0 })).toBe("on");
  expect(iconState({ connection: "connected", approvals: 2, workers: 0 })).toBe("attention");
  expect(iconState({ connection: "link-down", approvals: 0, workers: 0 })).toBe("attention");
  expect(iconState({ connection: "disconnected", approvals: 0, workers: 0 })).toBe("off");
});

test.skipIf(!haveDbus)("the panel tone: forced, GNOME (always a dark top bar), else the portal's colour scheme and its changes", async () => {
  expect(await watchPanelTone(undefined, () => {}, { UNIQLAW_TRAY_TONE: "light", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe("light");
  expect(await watchPanelTone(undefined, () => {}, { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe("dark");
  expect(await watchPanelTone(undefined, () => {}, { XDG_CURRENT_DESKTOP: "KDE" })).toBe("light");
  // A stand-in portal on the private bus: dark, then switched to light.
  const portal = await DBus.session(address);
  expect(await portal.requestName("org.freedesktop.portal.Desktop")).toBe(true);
  portal.export("/org/freedesktop/portal/desktop", "org.freedesktop.portal.Settings", {
    methods: { ReadOne: { in: "ss", out: "v", fn: (ns, key) => (ns === "org.freedesktop.appearance" && key === "color-scheme" ? new Variant("u", 1) : new Variant("u", 0)) } },
    signals: { SettingChanged: "ssv" },
  });
  const bus = await DBus.session(address);
  const changes: string[] = [];
  expect(await watchPanelTone(bus, (t) => changes.push(t), { XDG_CURRENT_DESKTOP: "KDE" })).toBe("dark");
  portal.emit("/org/freedesktop/portal/desktop", "org.freedesktop.portal.Settings", "SettingChanged", "ssv", ["org.freedesktop.appearance", "color-scheme", new Variant("u", 2)]);
  const end = Date.now() + 2000;
  while (!changes.length && Date.now() < end) await Bun.sleep(20);
  expect(changes).toEqual(["light"]);
  bus.close();
  portal.close();
});

test.skipIf(!haveDbus)("without a tray host the tray says so and the app goes on", async () => {
  const logs: string[] = [];
  const tray = await Tray.start({ toggle() {}, stopAll() {}, computerUse() {}, open() {}, quit() {}, openApp() {} }, { address, iconBase: dir, env: {}, log: (s) => logs.push(s) });
  expect(tray).toBeDefined();
  expect(logs.join()).toMatch(/no tray host/);
  tray!.close();
  expect(await Tray.start({ toggle() {}, stopAll() {}, computerUse() {}, open() {}, quit() {}, openApp() {} }, { address: "unix:path=/nonexistent/bus", log: (s) => logs.push(s) })).toBeUndefined();
});
