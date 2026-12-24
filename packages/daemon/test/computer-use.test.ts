// computers.drivers (docs §18.5): a driver's tools reach a session, its calls go through permissions.json and are logged.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startDaemon } from "../src/index.ts";
import { instances } from "./fixtures/fake-platform.ts";
import { lastSpecs } from "./fixtures/fake-provider.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));

test("a session gets the driver's tools and guidance; rules decide per tool; the action log has the call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-proj-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".uniqlaw"));
  const calls = join(dir, "calls.jsonl");
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 },
    computers: { drivers: { "agent-desktop": { command: [process.execPath, join(import.meta.dir, "../../computer-use/test/fake-driver.ts")], headed: true, env: { FAKE_LOG: calls } } } },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") }, tg: { module: join(FIX, "fake-platform.ts"), token: "t-computer" } } }));
  writeFileSync(join(dir, ".uniqlaw", "permissions.json"), JSON.stringify({ rules: [{ rule: "Mcp(agent-desktop)", action: "allow" }, { rule: "Mcp(agent-desktop/desktop_type)", action: "deny" }] }));
  const d = await startDaemon(dir);
  cleanups.push(() => d.stop());
  for (let i = 0; i < 200 && d.channels.health().some((c) => c.state !== "connected"); i++) await Bun.sleep(5);
  const n = lastSpecs.length;
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hi", attachments: [], receivedAt: Date.now() });
  for (let i = 0; i < 200 && lastSpecs.length === n; i++) await Bun.sleep(5);
  const spec = lastSpecs.at(-1) as { systemPrompt: { fragments: { id: string }[] }; mcp: { url: string; toolNames: string[] } };
  expect(spec.mcp.toolNames).toContain("agent-desktop__desktop_click");
  expect(spec.mcp.toolNames).not.toContain("agent-desktop__desktop_type");
  expect(spec.systemPrompt.fragments.map((f) => f.id)).toContain("driver:agent-desktop");

  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(spec.mcp.url)));
  cleanups.push(() => c.close());
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await c.callTool({ name: `agent-desktop__${name}`, arguments: args })).content as { text: string }[])[0]!.text);
  await call("desktop_snapshot", { app: "Forms" });
  expect((await call("desktop_click", { ref_id: "@s1:popover" })).data.via).toBe("semantic");
  // A step of a batch is held to the rules of its own tool.
  const r = await c.callTool({ name: "agent-desktop__desktop_batch", arguments: { commands_json: JSON.stringify([{ command: "click", args: { ref_id: "@s1:ok" } }, { command: "type", args: { ref_id: "@s1:text", text: "x" } }]) } });
  expect((r.content as { text: string }[])[0]!.text).toContain("Step 2 (desktop_type): blocked by policy");
  expect(readFileSync(calls, "utf8")).not.toContain("desktop_batch");

  const log = join(dir, ".uniqlaw", "computer");
  expect(existsSync(log)).toBe(true);
  const recs = readFileSync(join(log, readdirSync(log)[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(recs.map((x) => [x.caller, x.tool, x.decision])).toEqual([["tg:100", "desktop_snapshot", "allow"], ["tg:100", "desktop_click", "allow"], ["tg:100", "desktop_batch", "deny"]]);
  expect(recs[1]).toMatchObject({ fallbacks: 1, steps: [{ element: "Delete all", app: "Forms" }] });
});
