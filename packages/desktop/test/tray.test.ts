// The D-Bus client and the tray icon on a private bus (its own dbus-daemon, minimal config, no service activation):
// never the user's session bus. gdbus, an independent D-Bus implementation, plays the desktop's side.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DBus, Variant, decode, encode } from "@uniqlaw/daemon";
import { Tray, menuItems, type TrayActions } from "../src/tray.ts";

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
  expect(labels({ connection: "unreachable", approvals: 0, workers: 0 })).toContain("Disconnect (off)");
});

test.skipIf(!haveDbus)("the tray registers with the watcher, and the desktop reads it and clicks its menu", async () => {
  // A stand-in StatusNotifierWatcher (what GNOME's AppIndicator extension or KDE provide).
  const watcher = await DBus.session(address);
  expect(await watcher.requestName("org.kde.StatusNotifierWatcher")).toBe(true);
  const registered: string[] = [];
  watcher.export("/StatusNotifierWatcher", "org.kde.StatusNotifierWatcher", { methods: { RegisterStatusNotifierItem: { in: "s", fn: (s) => { registered.push(String(s)); } } } });

  const clicked: string[] = [];
  const actions: TrayActions = { toggle: () => clicked.push("toggle"), stopAll: () => clicked.push("stopAll"), open: () => clicked.push("open"), quit: () => clicked.push("quit") };
  const tray = (await Tray.start(actions, { address }))!;
  expect(registered).toEqual([tray.name]);
  tray.update({ connection: "connected", computer: "desk", approvals: 0, workers: 1 });

  const dest = ["--dest", tray.name];
  expect(await gdbus("call", ...dest, "--object-path", "/StatusNotifierItem", "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierItem", "IconName"))
    .toBe("(<'network-transmit-receive'>,)");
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
  // Clicking the approvals line opens the window.
  await gdbus("call", ...dest, "--object-path", "/MenuBar", "--method", "com.canonical.dbusmenu.Event", "2", "clicked", "<0>", "0");
  await Bun.sleep(50);
  expect(clicked).toEqual(["toggle", "open"]);
  tray.close();
  watcher.close();
});

test.skipIf(!haveDbus)("without a tray host the tray says so and the app goes on", async () => {
  const logs: string[] = [];
  const tray = await Tray.start({ toggle() {}, stopAll() {}, open() {}, quit() {} }, { address, log: (s) => logs.push(s) });
  expect(tray).toBeDefined();
  expect(logs.join()).toMatch(/no tray host/);
  tray!.close();
  expect(await Tray.start({ toggle() {}, stopAll() {}, open() {}, quit() {} }, { address: "unix:path=/nonexistent/bus", log: (s) => logs.push(s) })).toBeUndefined();
});
