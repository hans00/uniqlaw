// People's side of computer use over the API (docs §18.6), with a stand-in podman, driver and VNC server on the PATH.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { silentLogger, type RuntimeEvent } from "@uniqlaw/core";
import { ActivityNotice, ComputerUse, DBus, StopHotkey, Variant, startDaemon, startHubServer, writeNodeConfig } from "../src/index.ts";
import { lastSpecs } from "./fixtures/fake-provider.ts";

const FIX = join(import.meta.dir, "fixtures"), CU = join(import.meta.dir, "../../computer-use/test");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));

const bin = mkdtempSync(join(tmpdir(), "uq-bin-")), oldPath = process.env.PATH;
beforeAll(() => {
  mkdirSync(join(bin, "fake"));
  const sh = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  sh("podman", `exec '${process.execPath}' '${join(CU, "fake-engine.ts")}' podman '${join(bin, "fake")}' "$@"`);
  sh("agent-desktop", `FAKE_LOG='${join(bin, "calls.jsonl")}' exec '${process.execPath}' '${join(CU, "fake-driver.ts")}' "$@"`);
  sh("socat", `exec '${process.execPath}' '${join(CU, "fake-rfb.ts")}' '${join(bin, "rfb-in")}'`);
  process.env.PATH = `${bin}:${oldPath}`;
});
afterAll(() => { process.env.PATH = oldPath; rmSync(bin, { recursive: true, force: true }); });

const until = async (f: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 500; i++) { if (await f()) return; await Bun.sleep(10); } throw new Error(`timed out: ${what}`); };
const V1 = "a".repeat(32), V2 = "b".repeat(32);

async function daemon(web: Record<string, unknown> = {}, o: { settings?: Record<string, unknown>; link?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-proj-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".uniqlaw"));
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ profiles: { main: { provider: "fake" } }, computers: { desktop: {} }, web: { enabled: true, port: 0, ...web },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") } }, ...o.settings }));
  if (o.link) writeNodeConfig(join(dir, ".uniqlaw"), o.link as never);
  rmSync(join(bin, "fake", "podman.json"), { force: true });
  const d = await startDaemon(dir);
  cleanups.push(() => d.stop());
  const base = `http://127.0.0.1:${d.webPort}`;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}${path}`, body === undefined ? { headers } : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, j: await r.json() as any };
  };
  return { dir, d, base, api };
}
async function viewer(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url.replace(/^http/, "ws"), { headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  let got = "";
  ws.onmessage = (e) => { got += Buffer.from(e.data as ArrayBuffer).toString("latin1"); };
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("refused")); });
  cleanups.push(() => ws.close());
  await until(() => got.startsWith("RFB"), "the desktop's greeting");
  ws.send(Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]));
  return ws;
}
const key = (down: number) => Buffer.from([4, down, 0, 0, 0, 0, 0, 97]);
const sent = () => (existsSync(join(bin, "rfb-in")) ? readFileSync(join(bin, "rfb-in")) : Buffer.alloc(0));

test("watch, take over, give back; stop and resume; also through the hub", async () => {
  const { d, base, api } = await daemon();
  const events: RuntimeEvent[] = [];
  d.manager.events.on("event", (e: RuntimeEvent) => { if (e.type === "computer") events.push(e); });
  await until(async () => (await api("/api/computer")).j.desktop?.state === "running", "the desktop runs");
  expect(existsSync(join(bin, "fake", "podman.json"))).toBe(true); // the stand-in, never a real engine
  expect((await api("/api/computer/control", { action: "take", viewer: V1 })).status).toBe(409); // not watching
  const ws = await viewer(`${base}/api/computer/screen?viewer=${V1}`);
  await until(() => sent().length === 14, "the handshake arrives");
  ws.send(key(1)); // only watching: dropped
  expect((await api("/api/computer/control", { action: "take", viewer: V1 })).j.desktop.hold).toMatchObject({ mine: true });
  expect((await api(`/api/computer?viewer=${V2}`)).j.desktop.hold).toMatchObject({ mine: false });
  ws.send(key(1));
  await until(() => sent().length === 22, "the key arrives");
  expect((await api("/api/computer/control", { action: "release", viewer: V2 })).status).toBe(409);
  expect((await api("/api/computer/control", { action: "release", viewer: V1 })).j.desktop.hold).toBeNull();
  await until(() => sent().length === 30, "the key is let go");
  expect(sent().subarray(14)).toEqual(Buffer.concat([key(1), key(0)]));

  expect((await api("/api/computer/control", { action: "halt", fromLabel: "cli" })).j.halted.by).toBe("cli");
  expect((await api("/api/computer/control", { action: "resume" })).j.halted).toBeNull();
  expect((await api("/api/computer/control", { action: "explode" })).status).toBe(409);
  expect(events.filter((e) => e.type === "computer" && e.op === "control").length).toBe(4);
  expect((await api("/api/computer/shots/..%2F..%2Fsettings.json")).status).toBe(404);

  // The hub relays the screen with its own credentials, for browsers signed in there only.
  const stateDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
  const hub = await startHubServer({ port: 0, version: "t", log: silentLogger, stateDir });
  cleanups.push(() => hub.stop());
  const id = (await api("/api/console/me")).j.instanceId as string;
  const at = `${hub.url}/i/${id}/api/computer/screen?viewer=${V2}`;
  await expect(viewer(at)).rejects.toThrow("refused");
  const token = (JSON.parse(readFileSync(join(stateDir, "runtime.json"), "utf8")) as { token: string }).token;
  await viewer(at, { authorization: `Bearer ${token}` });
  const taken = await (await fetch(`${hub.url}/i/${id}/api/computer/control`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ action: "take", viewer: V2 }) })).json() as any;
  expect(taken.desktop.hold).toMatchObject({ by: "Hub (local)", mine: true });
}, 30_000);

test("a paired computer's desktop in the main daemon's console, directly and through the hub", async () => {
  rmSync(join(bin, "rfb-in"), { force: true });
  const main = await daemon({}, { settings: { computers: {} } });
  const stateDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
  const hub = await startHubServer({ port: 0, version: "t", log: silentLogger, stateDir });
  cleanups.push(() => hub.stop());
  const id = (await main.api("/api/console/me")).j.instanceId as string;
  const req = (await main.api("/api/nodes/pair", { name: "Laptop" })).j;
  main.d.manager.nodeDevices.approve(req.code, "test");
  const { token, computer } = (await main.api("/api/nodes/pair/poll", { requestId: req.requestId, pollToken: req.pollToken })).j;
  // The computer is linked through the hub: its second socket has to get through there too.
  const node = await daemon({}, { link: { main: `${hub.url}/i/${id}`, token, computer } });
  const at = `computer=${computer}`;
  await until(async () => (await main.api(`/api/computer?${at}`)).j.desktop?.state === "running", "its desktop runs");
  expect((await main.api("/api/computer?computer=nope")).status).toBe(404);
  expect((await main.api(`/api/computer/actions?${at}`)).status).toBe(404);
  expect((await main.api("/api/computer")).j.desktop).toBeNull(); // this one has none itself

  // Nobody watches: no socket for the computer; and none for another token.
  const screen = `${main.base}/api/nodes/screen/${crypto.randomUUID()}`;
  expect((await fetch(screen, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
  expect((await fetch(screen, { headers: { authorization: "Bearer uqn_x" } })).status).toBe(401);

  const act = (action: string, viewer = V1) => main.api(`/api/computer/control?${at}`, { action, viewer, fromLabel: "Ann" });
  expect((await act("take")).status).toBe(409);
  const ws = await viewer(`${main.base}/api/computer/screen?${at}&viewer=${V1}`);
  await until(() => sent().length === 14, "the handshake arrives");
  ws.send(key(1)); // only watching: dropped, on the computer
  expect((await act("take")).j.desktop.hold).toMatchObject({ mine: true, by: expect.stringMatching(/^Ann \(127\.0\.0\.1:\d+\)$/) });
  expect((await node.api(`/api/computer?viewer=${V1}`)).j.desktop.hold).toMatchObject({ mine: false }); // the same id there is someone else
  ws.send(key(1));
  await until(() => sent().length === 22, "the key arrives");

  // Stopped from the main daemon: either side resumes. Stopped at the computer: only there.
  expect((await act("halt")).j.halted.elsewhere).toBeUndefined();
  expect((await act("resume")).j.halted).toBeNull();
  await act("halt");
  await node.api("/api/computer/control", { action: "halt" });
  expect((await main.api(`/api/computer?${at}`)).j.halted.elsewhere).toBe(true);
  expect((await act("resume")).j.error).toContain("only there");
  await node.api("/api/computer/control", { action: "resume" });

  // Disconnected at the computer: the viewer is gone at once, with what it held.
  const closed = new Promise<void>((r) => { ws.onclose = () => r(); });
  expect((await node.api("/api/node", { action: "disconnect" })).status).toBe(200);
  await closed;
  await until(() => sent().length === 30, "the key is let go");
  expect((await node.api("/api/computer")).j.desktop).toMatchObject({ hold: null, viewers: 0 });
  expect((await act("take")).j.error).toContain("disconnected");
}, 30_000);

test("the main daemon's desktop at a paired computer: only when allowed, also through a hub, gone with the pairing", async () => {
  for (const fromComputers of [false, ["laptop"]]) {
    rmSync(join(bin, "rfb-in"), { force: true });
    const main = await daemon({}, { settings: { computers: { desktop: { fromComputers } } } });
    const stateDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const hub = await startHubServer({ port: 0, version: "t", log: silentLogger, stateDir });
    cleanups.push(() => hub.stop());
    const id = (await main.api("/api/console/me")).j.instanceId as string;
    const req = (await main.api("/api/nodes/pair", { name: "Laptop" })).j;
    main.d.manager.nodeDevices.approve(req.code, "test");
    const { token, computer } = (await main.api("/api/nodes/pair/poll", { requestId: req.requestId, pollToken: req.pollToken })).j;
    expect(computer).toBe("laptop");
    const node = await daemon({}, { settings: { computers: {} }, link: { main: `${hub.url}/i/${id}`, token, computer } });
    await until(() => !!main.d.nodes.linkOf(computer)?.online(), "the link is up");
    const act = (action: string, v = V1) => node.api("/api/node/desktop", { action, viewer: v });
    const screen = `${node.base}/api/node/desktop/screen?viewer=${V1}`;
    if (!fromComputers) {
      expect((await node.api("/api/node/desktop")).j).toMatchObject({ ok: true, allowed: false, desktop: null });
      expect((await act("start")).j.error).toContain("fromComputers");
      const ws = new WebSocket(screen.replace("http", "ws"));
      expect(await new Promise((r) => { ws.onclose = (e) => r(e.reason); })).toContain("doesn't show its desktop");
      continue;
    }
    // Looking at an agent's desktop is the person's own doing: also while no agent may act here.
    await node.api("/api/node", { action: "disconnect" });
    expect((await node.api("/api/node/desktop")).j).toMatchObject({ allowed: true, desktop: { state: expect.any(String) } });
    expect((await act("start")).status).toBe(200);
    await until(async () => (await node.api("/api/node/desktop")).j.desktop?.state === "running", "the desktop runs");
    expect((await act("halt")).status).toBe(409); // the main daemon's to decide
    expect((await act("take")).status).toBe(409); // not watching
    const ws = await viewer(screen);
    await until(() => sent().length === 14, "the handshake arrives");
    ws.send(key(1)); // only watching: dropped, on the main daemon
    expect((await act("take")).j.desktop.hold).toMatchObject({ mine: true, by: "laptop" });
    expect((await main.api(`/api/computer?viewer=${V1}`)).j.desktop.hold).toMatchObject({ mine: false, by: "laptop" });
    ws.send(key(1));
    await until(() => sent().length === 22, "the key arrives");
    const closed = new Promise<void>((r) => { ws.onclose = () => r(); });
    expect(main.d.nodes.revoke(main.d.manager.nodeDevices.list()[0]!.id)).toBe(true);
    await closed;
    await until(() => sent().length === 30, "the key is let go");
    expect((await main.api("/api/computer")).j.desktop).toMatchObject({ hold: null, viewers: 0 });
  }
}, 30_000);

test("the main daemon's desktop at a paired computer: unpaired there, its screen closes", async () => {
  const main = await daemon({}, { settings: { computers: { desktop: { fromComputers: true } } } });
  const req = (await main.api("/api/nodes/pair", { name: "Laptop" })).j;
  main.d.manager.nodeDevices.approve(req.code, "test");
  const { token, computer } = (await main.api("/api/nodes/pair/poll", { requestId: req.requestId, pollToken: req.pollToken })).j;
  const node = await daemon({}, { settings: { computers: {} }, link: { main: main.base, token, computer } });
  await until(() => !!main.d.nodes.linkOf(computer)?.online(), "the link is up");
  await node.api("/api/node/desktop", { action: "start", viewer: V1 });
  await until(async () => (await node.api("/api/node/desktop")).j.desktop?.state === "running", "the desktop runs");
  const ws = await viewer(`${node.base}/api/node/desktop/screen?viewer=${V1}`);
  const closed = new Promise<void>((r) => { ws.onclose = () => r(); });
  await until(async () => (await node.api("/api/node/desktop", { action: "take", viewer: V1 })).status === 200, "taken over");
  expect((await node.api("/api/node", { action: "unpair", link: main.base })).status).toBe(200);
  await closed;
  // Nobody watches any more, so what was held goes back after the usual 30 s (a viewer may come back until then).
  await until(async () => (await main.api("/api/computer")).j.desktop.viewers === 0, "the viewer is gone on the main daemon");
}, 30_000);

test("pictures of a desktop: the agent's own, a driver's only when that is on; one serves everyone who asks", async () => {
  const { api, base } = await daemon({}, { settings: { computers: { desktop: {}, drivers: { "agent-desktop": { command: ["agent-desktop"] } } } } });
  const frame = (desktop: string) => fetch(`${base}/api/computer/frame?desktop=${desktop}`);
  await until(async () => (await api("/api/computer")).j.desktop?.state === "running", "the desktop runs");
  expect((await api("/api/computer")).j.live).toEqual([]);
  expect((await frame("agent-desktop")).status).toBe(404);
  expect((await frame("nope")).status).toBe(404);
  const asked = () => sent().toString("latin1").split("RFB 003").length - 1, before = asked();
  const [a, b] = await Promise.all([frame("container-desktop"), frame("container-desktop")]);
  expect([a.status, a.headers.get("content-type"), a.headers.get("cache-control")]).toEqual([200, "image/png", "no-store"]);
  const png = Buffer.from(await a.arrayBuffer());
  expect([png.subarray(1, 4).toString(), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(["PNG", 3, 2]);
  expect(Buffer.from(await b.arrayBuffer()).equals(png)).toBe(true);
  expect(asked() - before).toBe(1);

  const on = await daemon({}, { settings: { computers: { drivers: { "agent-desktop": { command: ["agent-desktop"], liveView: true } } } } });
  expect((await on.api("/api/computer")).j.live).toEqual(["agent-desktop"]);
  expect(await (await fetch(`${on.base}/api/computer/frame?desktop=agent-desktop`)).text()).toBe("hi");
}, 20_000);

test("the screen needs the console's sign-in, and no page of another site gets it", async () => {
  process.env.UQ_TEST_SCREEN_TOKEN = "sekrit";
  cleanups.push(() => { delete process.env.UQ_TEST_SCREEN_TOKEN; });
  const { base, api } = await daemon({ token: { env: "UQ_TEST_SCREEN_TOKEN" } });
  expect((await api("/api/computer")).status).toBe(401);
  await expect(viewer(`${base}/api/computer/screen?viewer=${V1}`)).rejects.toThrow("refused");
  await expect(viewer(`${base}/api/computer/screen?viewer=${V1}`, { authorization: "Bearer sekrit", origin: "https://evil.example" })).rejects.toThrow("refused");
  await until(async () => (await api("/api/computer", undefined, { authorization: "Bearer sekrit" })).j.desktop?.state === "running", "the desktop runs");
  await viewer(`${base}/api/computer/screen?viewer=${V1}`, { authorization: "Bearer sekrit" });
}, 20_000);

test("a desktop whose viewer is gone goes back to the agents after a while, not on a reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-cu-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const c = new ComputerUse({ dir, log: silentLogger, drivers: [], emit: () => undefined, lingerMs: 150, box: { screen: async () => ["cat"], status: async () => ({ state: "running" }) } as never });
  cleanups.push(() => c.close());
  const sock = () => ({ data: c.socketData(V1, "Ann"), close: () => undefined, sendBinary: () => 0, getBufferedAmount: () => 0 }) as never;
  const a = sock();
  c.screen.open(a);
  c.control("take", { by: "Ann", viewer: V1 });
  c.screen.close(a);
  const b = sock();
  c.screen.open(b);
  await Bun.sleep(250);
  expect(c.hold.state?.by).toBe("Ann");
  c.screen.close(b);
  await until(() => !c.hold.state, "given back");
  expect(await c.chatCommand().run("halt", { channelKey: "tg:1" })).toContain("Computer use is stopped");
  expect(c.halt.state).toBeDefined();
});

test("disconnected while the screen's socket is still connecting: it never begins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-cu-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let began = 0;
  const c = new ComputerUse({ dir, log: silentLogger, drivers: [], emit: () => undefined, box: { screen: async () => { began++; return ["cat"]; }, status: async () => ({ state: "running" }) } as never });
  cleanups.push(() => c.close());
  const closed: unknown[] = [], ws = () => ({ close: (code: number) => { closed.push(code); }, send: () => undefined, bufferedAmount: 0 }) as unknown as WebSocket & { onopen(): void };
  const a = ws(), b = ws(), other = ws(), me = { id: "uplink:1", nameOf: () => undefined };
  c.remoteScreen(me, a, V1, "Ann"); c.remoteScreen(me, b, V2, "Ann"); c.remoteScreen({ ...me, id: "uplink:12" }, other, V1, "Bob");
  b.onopen();
  c.dropRemote("uplink:1");
  expect(closed).toHaveLength(2);
  a.onopen(); other.onopen();
  await Bun.sleep(50);
  expect(began).toBe(2); // b before it, and the other main daemon's
});

/** A session bus of the test's own. */
async function privateBus(dir: string): Promise<string> {
  writeFileSync(join(dir, "bus.conf"), `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${join(dir, "bus")}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  const p = Bun.spawn(["dbus-daemon", "--config-file", join(dir, "bus.conf"), "--nofork", "--nopidfile"], { stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => p.kill());
  await until(() => existsSync(join(dir, "bus")), "the bus");
  return `unix:path=${join(dir, "bus")}`;
}

test("a notification with a Stop button while an agent uses this computer's desktop", async () => {
  if (!Bun.which("dbus-daemon")) return;
  const dir = mkdtempSync(join(tmpdir(), "uq-bus-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const address = await privateBus(dir), N = "org.freedesktop.Notifications", PATH = "/org/freedesktop/Notifications";
  const service = await DBus.session(address);
  cleanups.push(() => service.close());
  await service.requestName(N);
  const posted: unknown[][] = [], closed: number[] = [];
  service.export(PATH, N, { methods: { GetCapabilities: { out: "as", fn: () => ["actions"] }, Notify: { in: "susssasa{sv}i", out: "u", fn: (...a) => posted.push(a) }, CloseNotification: { in: "u", fn: (id) => { closed.push(Number(id)); } } } });

  const c = new ComputerUse({ dir: join(dir, "c"), log: silentLogger, drivers: ["agent-desktop"], emit: () => undefined });
  const n = await ActivityNotice.start({ computer: c, log: silentLogger, address, quietMs: 100 });
  cleanups.push(() => n!.close());
  const g = c.guard("agent-desktop", { screenshots: false }), own = c.guard("container-desktop", { screenshots: false });
  own.onActive!("tg:1", "desktop_click", true); own.onActive!("tg:1", "desktop_click", false); // its own desktop: no one to tell
  for (let i = 0; i < 3; i++) { g.onActive!("tg:1", "desktop_click", true); g.onActive!("tg:1", "desktop_click", false); }
  await until(() => closed.length === 1, "withdrawn when quiet");
  expect(posted.map((a) => [a[3], a[5]])).toEqual([["An agent is using this computer", ["stop", "Stop"]]]);
  g.onActive!("tg:1", "desktop_click", true);
  await until(() => posted.length === 2, "shown again");
  await Bun.sleep(50);
  service.emit(PATH, N, "ActionInvoked", "us", [2, "stop"]);
  await until(() => !!c.halt.state, "stopped from the notification");
  await until(() => closed.length === 2, "withdrawn after the stop");
}, 20_000);

test("one picture for all who ask at the same time, also while the desktop's state is still being asked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-cu-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let taken = 0;
  const c = new ComputerUse({ dir, log: silentLogger, drivers: [], emit: () => undefined, box: { status: async () => { await Bun.sleep(20); return { state: "running", container: "x", image: true, engine: "podman" }; } } as never });
  cleanups.push(() => c.close());
  c.canLook("container-desktop", async () => { taken++; await Bun.sleep(20); return Buffer.from("png"); });
  const all = await Promise.all([1, 2, 3].map(() => c.frame("container-desktop")));
  expect([all.map(String), taken]).toEqual([["png", "png", "png"], 1]);

  // A driver busy with a long action: who asks isn't kept waiting for it, and asks don't pile up.
  let give!: (b: Buffer) => void, asked = 0;
  c.canLook("agent-desktop", () => { asked++; return new Promise((r) => { give = r; }); });
  const t = performance.now();
  expect(await c.frame("agent-desktop")).toBeUndefined();
  expect(performance.now() - t).toBeLessThan(4500);
  const later = c.frame("agent-desktop");
  give(Buffer.from("now"));
  expect(String(await later)).toBe("now");
  expect(asked).toBe(1);
}, 15_000);

test("a shortcut from the system's portal stops computer use; declined or without a portal there is none", async () => {
  if (!Bun.which("dbus-daemon")) return;
  const dir = mkdtempSync(join(tmpdir(), "uq-bus-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const address = await privateBus(dir), P = "/org/freedesktop/portal/desktop", G = "org.freedesktop.portal.GlobalShortcuts", SESSION = `${P}/session/x/y`;
  const c = new ComputerUse({ dir: join(dir, "c"), log: silentLogger, drivers: ["agent-desktop"], emit: () => undefined });
  cleanups.push(() => c.close());
  const start = (signal?: AbortSignal) => StopHotkey.start({ computer: c, log: silentLogger, keys: "CTRL+ALT+Escape", address }, signal);
  expect(await start()).toBeUndefined(); // no portal on this bus

  const portal = await DBus.session(address);
  cleanups.push(() => portal.close());
  await portal.requestName("org.freedesktop.portal.Desktop");
  let code = 0, quiet = false;
  const asked: unknown[][] = [];
  const answer = (options: unknown, results: unknown) => {
    const token = String(new Map(options as [string, Variant][]).get("handle_token")!.value), at = `${P}/request/${client.replaceAll(".", "_")}/${token}`;
    if (!quiet) setTimeout(() => portal.emit(at, "org.freedesktop.portal.Request", "Response", "ua{sv}", [code, results]), 5);
    return at;
  };
  let client = "";
  portal.onSignal((m) => { if (m.member === "NameOwnerChanged" && m.body[2]) client = String(m.body[0]).slice(1); });
  await portal.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s", body: ["type='signal',member='NameOwnerChanged'"] });
  portal.export(P, G, { methods: {
    CreateSession: { in: "a{sv}", out: "o", fn: (o) => answer(o, [["session_handle", new Variant("s", SESSION)]]) },
    BindShortcuts: { in: "oa(sa{sv})sa{sv}", out: "o", fn: (...a) => { asked.push(a); return answer(a[3], [["shortcuts", new Variant("a(sa{sv})", [["stop-computer-use", [["trigger_description", new Variant("s", "Ctrl+Alt+Esc")]]]])]]); } } } });
  const h = await start();
  expect(h?.trigger).toBe("Ctrl+Alt+Esc");
  expect(asked[0]![0]).toBe(SESSION);
  expect(new Map((asked[0]![1] as [string, [string, Variant][]][])[0]![1]).get("preferred_trigger")!.value).toBe("CTRL+ALT+Escape");
  const press = (session: string, id: string) => portal.emit(P, G, "Activated", "osta{sv}", [session, id, 1, []]);
  press(`${P}/session/other`, "stop-computer-use"); press(SESSION, "other");
  await Bun.sleep(50);
  expect(c.halt.state).toBeUndefined();
  press(SESSION, "stop-computer-use");
  await until(() => c.halt.state?.by === "the shortcut at this computer", "stopped by the shortcut");
  // Stopped by a paired main daemon before: pressed here, that one can't let agents act again.
  c.control("resume", { by: "ana" });
  c.control("halt", { by: "main", from: "m1" });
  press(SESSION, "stop-computer-use");
  await until(() => c.halt.state?.by === "the shortcut at this computer", "made a stop of this computer");
  expect(() => c.control("resume", { by: "main", from: "m1" })).toThrow("stopped at the computer");
  h!.close();

  code = 1;
  expect(await start()).toBeUndefined();
  // UniQlaw stops while the question is still open.
  quiet = true;
  const stop = new AbortController(), waiting = start(stop.signal);
  setTimeout(() => stop.abort(), 100);
  expect(await waiting).toBeUndefined();
}, 20_000);

test("a worker's own desktop works while the shared one waits for a reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-proj-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".uniqlaw"));
  rmSync(join(bin, "fake", "podman.json"), { force: true });
  writeFileSync(join(dir, ".uniqlaw", "permissions.json"), JSON.stringify({ rules: [{ rule: "Mcp(container-desktop)", action: "allow" }] }));
  const start = async (size: string) => {
    writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ profiles: { main: { provider: "fake" } }, computers: { desktop: { perWorker: true, size } }, web: { enabled: true, port: 0 }, plugins: { fake: { module: join(FIX, "fake-provider.ts") } } }));
    const d = await startDaemon(dir);
    cleanups.push(() => d.stop());
    return d;
  };
  await (await start("1280x800")).stop();
  const d = await start("1024x768");
  expect(((await (await fetch(`http://127.0.0.1:${d.webPort}/api/computer`)).json()) as any).desktop.outdated).toBe("settings");
  const click = async () => {
    const spec = lastSpecs.at(-1) as { mcp: { url: string } };
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(spec.mcp.url)));
    cleanups.push(() => c.close());
    return ((await c.callTool({ name: "container-desktop__desktop_click", arguments: { ref_id: "@s1:ok" } })).content as { text: string }[])[0]!.text;
  };
  await d.manager.startWorker("api", { name: "fix", profile: "main", cwd: dir });
  expect(await click()).toContain("delivered");
}, 20_000);

test("desktop_play is there only when it is turned on", async () => {
  const tools = async (decider: object) => {
    const { d, dir } = await daemon({}, { settings: { computers: { desktop: {}, decider: { provider: "typesafe-compatible", options: { baseUrl: "http://127.0.0.1:1" }, ...decider } } } });
    await d.manager.startWorker("api", { name: "fix", profile: "main", cwd: dir });
    return (lastSpecs.at(-1) as { mcp: { toolNames: string[] } }).mcp.toolNames.filter((n) => /desktop_play$/.test(n));
  };
  expect(await tools({})).toEqual([]);
  expect(await tools({ play: true })).toEqual(["container-desktop__desktop_play"]);
}, 20_000);
