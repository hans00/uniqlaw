// Every tool UniQlaw itself gives its agents, as a session's MCP client lists it: no schema may have a loop Gemini
// refuses (core's schema-loops.ts), since one such tool fails every request of a session on a Gemini model. A tool
// added later is in the list by itself.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DesktopContainer, playTool, taskTool } from "@uniqlaw/computer-use";
import { GATEWAY_TOOL_NAMES, requiredRefLoops } from "@uniqlaw/core";
import { startDaemon } from "../src/index.ts";
import { instances } from "./fixtures/fake-platform.ts";
import { lastSpecs } from "./fixtures/fake-provider.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));

test("no built-in tool has a schema Gemini refuses for a loop of required fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-schemas-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") }, tg: { module: join(FIX, "fake-platform.ts"), token: `schemas-${Math.random()}` },
      cron: {}, a2a: { port: 0, discovery: { lan: false } }, heartbeat: { enabled: true, mode: "agenda" } },
  }));
  const d = await startDaemon(dir, {});
  cleanups.push(() => d.stop());
  for (let i = 0; i < 200 && d.channels.health().some((c) => c.state !== "connected"); i++) await Bun.sleep(5);
  lastSpecs.length = 0;
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hi", attachments: [], receivedAt: Date.now() });
  for (let i = 0; i < 400 && !lastSpecs.length; i++) await Bun.sleep(10);
  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL((lastSpecs.at(-1) as { mcp: { url: string } }).mcp.url)));
  cleanups.push(() => mcp.close());
  const { tools } = await mcp.listTools();
  const names = tools.map((t) => t.name);
  // One of every group, so that a group that is not on here doesn't go unchecked.
  for (const n of [...GATEWAY_TOOL_NAMES, "memory_write", "cron_save", "agenda_add", "heartbeat_next", "app_save", "app_patch", "app_data", "daemon_restart"]) expect(names).toContain(n);
  // The desktop's own tools come through a driver's guard, which needs a desktop: their definitions are read here.
  const own = [taskTool("x", true), playTool({ watcher: { name: "x" } } as never).tool, DesktopContainer.prototype.tool.call({} as never).tool];
  expect([...tools, ...own].flatMap((t) => requiredRefLoops(t.inputSchema).map((at) => `${t.name}: ${at}`))).toEqual([]);
});
