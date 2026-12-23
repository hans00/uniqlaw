// A GUI driver's tools through the gateway (docs §18.5): rules see them as the driver's MCP server, results pass
// unchanged, and UniQlaw's own permission requests go the way of a provider's.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, ChannelManager, McpGateway, StateStore, decide, mcpToolAllowed, parsePermissionsFile, parseRules, parseSettings, ruleRequest, silentLogger, toolPolicyOf, type ForwardedTool, type Profile } from "../src/index.ts";
import { FakePlatform, FakeProvider } from "./fakes.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const seen: { args: unknown; caller: string }[] = [];
const tool = (name: string): ForwardedTool => ({ name: `agent-desktop__${name}`, description: `the driver's ${name}`,
  jsonSchema: { type: "object", additionalProperties: false, required: ["ref_id"], properties: { ref_id: { type: "string", description: "a ref" }, timeout_ms: { type: "integer", default: 5000 }, mode: { type: "string", enum: ["a", "b"] } } },
  handler: async (args, caller) => { seen.push({ args, caller }); return { content: [{ type: "text", text: "raw" }, { type: "image", data: "aGk=", mimeType: "image/png" }] }; } });

function setup(rules: { rule: string; action: "allow" | "deny" | "default" }[] = []) {
  seen.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "uq-drv-"));
  const store = new StateStore(join(dir, "state.db"));
  const platform = new FakePlatform();
  const profile: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  let mgr!: ChannelManager;
  const provider = new FakeProvider(() => undefined);
  const gw = new McpGateway(() => mgr, silentLogger);
  gw.start("127.0.0.1", 0);
  mgr = new ChannelManager({ log: silentLogger, settings: parseSettings({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 } }), store, projectDir: dir, instanceId: "t",
    permissions: parsePermissionsFile({ ...DEFAULT_PERMISSIONS_FILE, rules: [...DEFAULT_PERMISSIONS_FILE.rules, ...rules] }),
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", profile]]),
    gatewayFor: (k) => gw.endpointFor(k), systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => gw.stop(), () => mgr.stop());
  return { gw, mgr, platform };
}
async function client(gw: McpGateway, key: string) {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(gw.endpointFor(key)!.url)));
  cleanups.push(() => c.close());
  return c;
}

test("rules name a driver's tools as its MCP server's", () => {
  const r = ruleRequest("mcp__uniqlaw__agent-desktop__desktop_click", {});
  expect(r).toEqual({ tool: "Mcp", name: "agent-desktop/desktop_click" });
  expect(ruleRequest("mcp__agent-desktop__desktop_click", {})).toEqual(r);
  const d = (rules: Parameters<typeof parseRules>[0]) => decide(parseRules(rules), r, { cwd: "/" }).action;
  expect(d([{ rule: "Mcp(agent-desktop/desktop_*)", action: "allow" }])).toBe("allow");
  expect(d([{ rule: "UniQlaw", action: "allow" }])).toBe("default"); // not one of UniQlaw's own
  expect(d([{ rule: "*", action: "deny" }, { rule: "Mcp(agent-desktop)", action: "default" }])).toBe("default");
  // Whole-tool policies (what providers and the gateway switch off): on exactly when MCP servers are.
  expect(mcpToolAllowed(toolPolicyOf(parseRules([{ rule: "Mcp", action: "deny" }])), "agent-desktop__desktop_click")).toBe(false);
  expect(mcpToolAllowed(toolPolicyOf(parseRules([{ rule: "Bash", action: "deny" }])), "agent-desktop__desktop_click")).toBe(true);
});

test("listed with the driver's schema, called with checked arguments, answered with its own content", async () => {
  const { gw } = setup();
  gw.setForwarded("agent-desktop", [tool("desktop_click")]);
  const c = await client(gw, "tg:1");
  const t = (await c.listTools()).tools.find((x) => x.name === "agent-desktop__desktop_click")!;
  expect(t.inputSchema as unknown).toEqual(tool("desktop_click").jsonSchema);
  const r = await c.callTool({ name: t.name, arguments: { ref_id: "@s:e1" } });
  expect(r.content).toEqual([{ type: "text", text: "raw" }, { type: "image", data: "aGk=", mimeType: "image/png" }]);
  expect(seen).toEqual([{ args: { ref_id: "@s:e1" }, caller: "tg:1" }]);
  expect((await c.callTool({ name: t.name, arguments: { ref_id: 3 } })).isError).toBe(true);
  expect(seen).toHaveLength(1);
});

test("a tool the rules deny isn't there, also not for an A2A caller by default", async () => {
  const { gw } = setup([{ rule: "Mcp(agent-desktop/desktop_launch)", action: "deny" }]);
  gw.setForwarded("agent-desktop", [tool("desktop_click"), tool("desktop_launch")]);
  const names = async (k: string) => (await (await client(gw, k)).listTools()).tools.map((t) => t.name).filter((n) => n.includes("__"));
  expect(await names("tg:1")).toEqual(["agent-desktop__desktop_click"]);
  expect(gw.toolNames("a2a:someone:c1").filter((n) => n.includes("__"))).toEqual([]);
  expect((await (await client(gw, "tg:1")).callTool({ name: "agent-desktop__desktop_launch", arguments: { ref_id: "x" } })).isError).toBe(true);
  expect(seen).toEqual([]);
});

test("tools that come up later make open sessions' lists stale", async () => {
  const { gw } = setup();
  const c = await client(gw, "tg:1");
  await c.listTools();
  expect(gw.toolsStaleSince("tg:1")).toBeUndefined();
  gw.setForwarded("agent-desktop", [tool("desktop_click")]);
  expect(gw.toolsStaleSince("tg:1")).toBeNumber();
});

test("own permission requests: rules first, then the operator; a withdrawn one is a refusal", async () => {
  const { mgr, platform } = setup([{ rule: "Mcp(agent-desktop/desktop_snapshot)", action: "allow" }, { rule: "Mcp(agent-desktop/desktop_launch)", action: "deny" }]);
  const ask = (t: string, signal?: AbortSignal) => mgr.requestPermission("tg:100", { tool: `mcp__agent-desktop__${t}`, input: { target: { element: "Save" } } }, signal);
  expect(await ask("desktop_snapshot")).toMatchObject({ behavior: "deny" }); // no such session is running
  mgr.runtime("tg:100");
  expect(await ask("desktop_snapshot")).toMatchObject({ behavior: "allow" });
  expect(await ask("desktop_launch")).toMatchObject({ behavior: "deny", message: expect.stringContaining("Mcp(agent-desktop/desktop_launch)") });
  platform.holdChoices = true;
  const until = async (n: number) => { for (let i = 0; i < 200 && platform.held.length < n; i++) await Bun.sleep(5); expect(platform.held).toHaveLength(n); };
  const yes = ask("desktop_click"); await until(1); platform.held[0]!(0);
  expect(await yes).toMatchObject({ behavior: "allow" });
  expect(platform.choices[0]!.body).toContain("mcp__agent-desktop__desktop_click");
  expect(platform.choices[0]!.body).toContain("Save");
  const no = ask("desktop_click"); await until(2); platform.held[1]!(1);
  expect(await no).toMatchObject({ behavior: "deny" });
  const ac = new AbortController();
  const gone = ask("desktop_click", ac.signal); await until(3); ac.abort();
  expect(await gone).toMatchObject({ behavior: "deny" });
  // Nothing is left waiting: the next one is asked.
  const next = ask("desktop_click"); await until(4); platform.held[3]!(0);
  expect(await next).toMatchObject({ behavior: "allow" });
});
