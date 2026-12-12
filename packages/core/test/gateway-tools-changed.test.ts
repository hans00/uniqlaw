// Tool-set changes reach clients that are already connected (docs §8.3): a client keeps the tools/list it fetched at
// initialize, so the gateway sends notifications/tools/list_changed on the session's event-stream whenever what that
// session would be served differs from what it last fetched, across a daemon restart too.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpGateway } from "../src/gateway.ts";
import type { ChannelManager } from "../src/manager.ts";
import type { ToolPolicy } from "../src/channel-policy.ts";
import type { GatewayTool } from "../src/plugin.ts";

const log = { debug() {}, info() {}, warn() {}, error() {}, child() { return log; } } as never;
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const until = async (c: () => boolean, ms = 5000) => { const e = Date.now() + ms; while (!c()) { if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(10); } };

const agendaTool: GatewayTool = { name: "agenda_list", description: "List the agenda.", inputSchema: { id: z.string().optional() }, handler: async () => "[]" };
// Listed to every session; only the heartbeat target may call it (checked in the handler, like the agenda plugin's).
const heartbeatNext: GatewayTool = { name: "heartbeat_next", description: "Heartbeat session only.", inputSchema: { delaySeconds: z.number() }, handler: async () => "ok" };

async function connect(url: string) {
  const c = new Client({ name: "t", version: "0" });
  let changed = 0;
  c.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed++; });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  cleanups.push(() => c.close());
  return { c, changed: () => changed };
}

test("after a daemon restart that adds tools, a client that kept its link is told the list changed and sees them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-gw-tools-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gateway.json");
  const mgr = () => ({ toolPolicy: () => undefined }) as unknown as ChannelManager;

  const a = new McpGateway(mgr, log, file);
  a.start("127.0.0.1", 0);
  const url = a.endpointFor("telegram:1")!.url;
  const cl = await connect(url);
  expect((await cl.c.listTools()).tools.map((t) => t.name)).not.toContain("agenda_list");
  await until(() => a.link("telegram:1")?.streams === 1); // its event-stream is open
  a.stop();

  const b = new McpGateway(mgr, log, file, { toolsCheckMs: 50 });
  b.addTools([agendaTool, heartbeatNext]); // the new run has a plugin's tools (agenda mode on)
  b.start("127.0.0.1", 0);
  cleanups.push(() => b.stop());
  // The client's event-stream comes back on its own (SDK retry); the gateway tells it the list changed.
  await until(() => cl.changed() > 0);
  const names = (await cl.c.listTools()).tools.map((t) => t.name);
  expect(names).toContain("agenda_list");
  expect(names).toContain("heartbeat_next"); // the existing chat session that is the heartbeat target can pace itself
  expect(b.toolsStaleSince("telegram:1")).toBeUndefined();
});

test("a restart with the same tools sends nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-gw-tools-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gateway.json");
  const mgr = () => ({ toolPolicy: () => undefined }) as unknown as ChannelManager;
  const a = new McpGateway(mgr, log, file);
  a.start("127.0.0.1", 0);
  const cl = await connect(a.endpointFor("telegram:1")!.url);
  await cl.c.listTools();
  await until(() => a.link("telegram:1")?.streams === 1);
  a.stop();
  const b = new McpGateway(mgr, log, file, { toolsCheckMs: 50 });
  b.start("127.0.0.1", 0);
  cleanups.push(() => b.stop());
  await until(() => b.link("telegram:1")?.streams === 1);
  await Bun.sleep(200);
  expect(cl.changed()).toBe(0);
  expect(b.toolsStaleSince("telegram:1")).toBeUndefined();
});

test("a settings change to a session's tool groups reaches the connected client without a reconnect", async () => {
  let policy: ToolPolicy | undefined;
  const mgr = () => ({ toolPolicy: () => policy }) as unknown as ChannelManager;
  const gw = new McpGateway(mgr, log, undefined, { toolsCheckMs: 50 });
  gw.start("127.0.0.1", 0);
  cleanups.push(() => gw.stop());
  const cl = await connect(gw.endpointFor("telegram:2")!.url);
  expect((await cl.c.listTools()).tools.map((t) => t.name)).toContain("worker_start");
  await until(() => gw.link("telegram:2")?.streams === 1);
  expect(cl.changed()).toBe(0);

  policy = { mode: "deny", groups: ["worker"] }; // settings reload: this chat loses the worker tools
  expect(gw.toolsStaleSince("telegram:2")).toBeNumber();
  await until(() => cl.changed() === 1);
  expect((await cl.c.listTools()).tools.map((t) => t.name)).not.toContain("worker_start");
  expect(gw.toolsStaleSince("telegram:2")).toBeUndefined();
  await Bun.sleep(200);
  expect(cl.changed()).toBe(1); // once per change, not on every check
});

test("a client without an event-stream (Claude Code doesn't reopen it after an outage) hears it on its next request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-gw-tools-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gateway.json");
  const mgr = () => ({ toolPolicy: () => undefined }) as unknown as ChannelManager;
  const a = new McpGateway(mgr, log, file);
  a.start("127.0.0.1", 0);
  const url = a.endpointFor("telegram:3")!.url;
  const post = (id: number, method: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(method === "initialize" ? { params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } } : {}) }) });
  await post(1, "initialize");
  await post(2, "tools/list");
  a.stop();

  const b = new McpGateway(mgr, log, file);
  b.addTools([agendaTool]);
  b.start("127.0.0.1", 0);
  cleanups.push(() => b.stop());
  const r = await post(3, "ping");
  const body = await r.text();
  expect(r.headers.get("content-type")).toContain("text/event-stream");
  expect(body).toContain("notifications/tools/list_changed");
  expect(body).toContain(`"id":3`); // the answer itself still arrives
  // Once per change: the next request is a plain answer again.
  const r2 = await post(4, "ping");
  expect(await r2.text()).not.toContain("list_changed");
  expect(b.toolsStaleSince("telegram:3")).toBeNumber(); // until it lists them again
});

test("a request whose answer can't carry the notification (a client notification → 202) doesn't use it up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-gw-tools-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "gateway.json");
  const mgr = () => ({ toolPolicy: () => undefined }) as unknown as ChannelManager;
  const a = new McpGateway(mgr, log, file);
  a.start("127.0.0.1", 0);
  const url = a.endpointFor("telegram:4")!.url;
  const post = (msg: Record<string, unknown>) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  a.stop();

  const b = new McpGateway(mgr, log, file);
  b.addTools([agendaTool]);
  b.start("127.0.0.1", 0);
  cleanups.push(() => b.stop());
  const n = await post({ method: "notifications/cancelled", params: { requestId: 9 } });
  expect(n.status).toBe(202);
  expect(await n.text()).not.toContain("list_changed");
  const r = await post({ id: 2, method: "ping" });
  expect(await r.text()).toContain("notifications/tools/list_changed");
});
