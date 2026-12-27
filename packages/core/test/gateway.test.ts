import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, ChannelManager, McpGateway, StateStore, parsePermissionsFile, parseSettings, silentLogger, type Profile } from "../src/index.ts";
import { FakePlatform, FakeProvider } from "./fakes.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function setup(extra: Record<string, unknown> = {}, rules: Record<string, unknown>[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "uq-gw-"));
  const store = new StateStore(join(dir, "state.db"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, ...extra });
  const provider = new FakeProvider((input, s) => {
    s.emit({ type: "text", segmentId: "a", final: `answer to: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  let mgr!: ChannelManager;
  const gw = new McpGateway(() => mgr, silentLogger);
  gw.start("127.0.0.1", 0);
  mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    permissions: parsePermissionsFile({ ...DEFAULT_PERMISSIONS_FILE, level: "unrestricted", rules: [...DEFAULT_PERMISSIONS_FILE.rules, ...rules] }),
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: (k) => gw.endpointFor(k), systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => gw.stop(), () => mgr.stop());
  return { gw, mgr, store, platform };
}

async function client(url: string) {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  cleanups.push(() => c.close());
  return c;
}
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

test("tools are listed and identity comes from the token", async () => {
  const { gw, store, platform } = setup();
  const a = await client(gw.endpointFor("tg:-1")!.url);
  expect((await a.listTools()).tools.map((t) => t.name).sort()).toEqual(["agent_ask", "agent_trigger", "agents_list", "ask_user", "chat_title", "notify", "send_file", "suggest_replies", "task_status", "worker_start", "worker_stop"]);
  // notify from tg:-1 to the DM → echo lands on the DM session "tg:100", attributed to tg:-1
  await a.callTool({ name: "notify", arguments: { target: "tg:100", text: "hello human" } });
  expect(platform.sent[0]!.text).toBe("hello human");
  const pending = store.drainPending("tg:100");
  expect(JSON.parse(pending[0]!.payload).label).toContain("tg:-1");
});

test("agent_ask round-trip through MCP", async () => {
  const { gw } = setup();
  const a = await client(gw.endpointFor("tg:-1")!.url);
  const r = await a.callTool({ name: "agent_ask", arguments: { to: "tg:-2", message: "ping?" } });
  expect(text(r)).toBe("answer to: ping?");
});

test("agent_ask / worker_start with interrupt through MCP: the chat that started the worker, and nobody else", async () => {
  const { gw, mgr } = setup({ workers: { roots: [] } });
  const owner = await client(gw.endpointFor("tg:-1")!.url);
  const peer = await client(gw.endpointFor("tg:-2")!.url);
  const started = JSON.parse(text(await owner.callTool({ name: "worker_start", arguments: { name: "w", profile: "main", task: "first", wait: true } }))) as { worker: string };
  expect(started.worker).toBe("worker:w");
  // Idle worker: nothing to interrupt, the answer says so next to the result.
  const r = JSON.parse(text(await owner.callTool({ name: "agent_ask", arguments: { to: "worker:w", message: "second", interrupt: true } }))) as { interrupt: string; result: string };
  expect(r.result).toBe("answer to: second");
  expect(r.interrupt).toContain("was not in a turn");
  const again = JSON.parse(text(await owner.callTool({ name: "worker_start", arguments: { name: "w", task: "third", wait: true, interrupt: true } }))) as { interrupt: string; result: string };
  expect(again).toMatchObject({ worker: "worker:w", result: "answer to: third" });
  expect(again.interrupt).toContain("was not in a turn");
  // Another chat's session, and a worker: an error, not a queued message.
  const no = await peer.callTool({ name: "agent_ask", arguments: { to: "worker:w", message: "mine now", interrupt: true } }) as { isError?: boolean };
  expect(no.isError).toBe(true);
  expect(text(no)).toContain("interrupt refused: worker:w is not yours");
  const w = await client(gw.endpointFor("worker:w")!.url);
  // (a worker may not even interrupt a worker it started itself: it is no chat's session)
  const up = await w.callTool({ name: "worker_start", arguments: { name: "sub", profile: "main", task: "go", interrupt: true } }) as { isError?: boolean };
  expect(up.isError).toBe(true);
  expect(text(up)).toContain("interrupt refused: \"worker:w\" is not a chat's session");
  expect(mgr.workerMeta("worker:sub")).toBeUndefined();
  expect(mgr.runtimes.get("worker:w")!.queueLength).toBe(0);
  // The option is described where the agent reads it.
  const tools = (await owner.listTools()).tools;
  for (const name of ["agent_ask", "worker_start"]) {
    const d = (tools.find((t) => t.name === name)!.inputSchema as { properties: Record<string, { description?: string }> }).properties.interrupt!.description!;
    expect(d).toContain("to correct its course without waiting for it to finish");
    expect(d).toContain("may already have had effects");
  }
  expect((tools.find((t) => t.name === "agent_trigger")!.inputSchema as { properties: Record<string, unknown> }).properties.interrupt).toBeUndefined();
});

test("unknown token is rejected", async () => {
  const { gw } = setup();
  gw.endpointFor("tg:-1");
  const bad = gw.endpointFor("tg:-1")!.url.replace(/[a-f0-9]+$/, "deadbeef");
  await expect(client(bad)).rejects.toThrow();
});

test("task_status is only visible to the two sessions involved", async () => {
  const { gw, mgr } = setup();
  const { taskId } = await mgr.ask("tg:-1", "tg:-2", "q", true);
  const outsider = await client(gw.endpointFor("tg:-3")!.url);
  const r = await outsider.callTool({ name: "task_status", arguments: { taskId } });
  expect(text(r)).toContain("unknown task");
});

test("inbound A2A sessions don't get bash/cron/worker/xsession/notify/memory tools from the gateway", async () => {
  const bob = { channels: ["a2a:bob"] };
  const { gw } = setup({}, [{ rule: "*", action: "default", scope: bob }, { rule: "Bash", action: "deny", scope: bob },
    ...["cron", "worker", "xsession", "notify", "memory", "chat", "config"].map((g) => ({ rule: `UniQlaw(${g})`, action: "deny", scope: bob }))]);
  gw.addTools([{ name: "memory_search", description: "m", inputSchema: {}, handler: async () => "MEMORY" },
    { name: "cron_save", description: "c", inputSchema: {}, handler: async () => "saved" },
    { name: "harmless", description: "h", inputSchema: {}, handler: async () => "fine" }]);
  // The read-only default is an allow list: a plugin tool no group names is off too, until a2a's entry grants it
  // (deny mode, below).
  expect(gw.endpointFor("a2a:alice:ctx")!.toolNames).toEqual([]);
  const ep = gw.endpointFor("a2a:bob:ctx")!;
  expect(ep.toolNames).toEqual(["harmless"]);
  const a = await client(ep.url);
  expect((await a.listTools()).tools.map((t) => t.name)).toEqual(["harmless"]);
  for (const name of ["notify", "send_file", "agent_ask", "agent_trigger", "agents_list", "task_status", "worker_start", "cron_save", "memory_search"]) {
    const r = await a.callTool({ name, arguments: {} }) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("not found");
  }
  expect(text(await a.callTool({ name: "harmless", arguments: {} }))).toBe("fine");
  // Chats still get everything.
  expect(gw.endpointFor("tg:-1")!.toolNames).toContain("cron_save");
});
test("inbound A2A sessions: rules scoped to chats never apply; an a2a-scoped rule decides", () => {
  const { gw, mgr } = setup({}, [{ rule: "*", action: "allow", scope: { kinds: ["chat"] } }, { rule: "*", action: "default", scope: { channels: ["a2a:bob"] } }]);
  expect(mgr.toolPolicy("a2a:alice:ctx")).toEqual({ mode: "allow", groups: ["web", "files.read"], mcp: false });
  for (const n of core_denied) expect(mgr.toolAllowed("a2a:alice:ctx", n)).toBe(false);
  const names = gw.endpointFor("a2a:alice:ctx")!.toolNames;
  for (const n of core_denied) expect(names).not.toContain(n);
  expect(mgr.toolPolicy("a2a:bob:ctx")).toBeUndefined(); // the operator opened everything to this caller
});
const core_denied = ["notify", "send_file", "agent_ask", "agent_trigger", "agents_list", "task_status", "worker_start", "worker_stop", "cron_list", "cron_save", "cron_delete", "memory_write", "memory_search", "memory_get"];
