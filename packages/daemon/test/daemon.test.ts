import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listInstances, readRuntime, startDaemon, type Daemon } from "../src/index.ts";
import { instances } from "./fixtures/fake-platform.ts";
import { lastSpecs } from "./fixtures/fake-provider.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-xdg-"));

function project(token = "bot-token-1") {
  const dir = mkdtempSync(join(tmpdir(), "uq-proj-"));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "IDENTITY.md"), "You are Testy.");
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "fake" } },
    queue: { debounceMs: 0 },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") }, tg: { module: join(FIX, "fake-platform.ts"), token } },
  }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(dir: string): Promise<Daemon> {
  const d = await startDaemon(dir);
  cleanups.push(() => d.stop());
  // Platforms connect in the background (channel supervisor).
  for (let i = 0; i < 200 && d.channels.health().some((c) => c.state !== "connected"); i++) await Bun.sleep(5);
  return d;
}

test("boots, writes runtime.json, routes a message end-to-end, serves the API", async () => {
  const dir = project();
  const d = await start(dir);
  const rt = readRuntime(dir)!;
  expect(rt.pid).toBe(process.pid);
  expect(rt.webPort).toBeGreaterThan(0);
  expect(listInstances().some((i) => i.projectDir === dir)).toBe(true);

  const tg = instances.at(-1)!;
  tg.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hello", attachments: [], receivedAt: Date.now() });
  for (let i = 0; i < 100 && !tg.sent.some((m) => m.text === "echo: Message: hello"); i++) await Bun.sleep(10);
  expect(tg.sent.map((m) => m.text)).toContain("echo: Message: hello");

  // system prompt: brand + prompt file + dir scope + bus tools; MCP endpoint issued
  const spec = lastSpecs.at(-1) as { systemPrompt: { fragments: { id: string; text: string }[] }; mcp: { url: string; toolNames: string[] }; env: Record<string, string> };
  expect(spec.systemPrompt.fragments.map((f) => f.id)).toEqual(["brand", "file:prompts/IDENTITY.md", "dir-scope", "reactions", "bus-tools", "memory", "workers", "apps"]);
  expect(spec.mcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/);
  expect(spec.env.UNIQLAW_INSTANCE).toBe(rt.instanceId);
  // UniQlaw memory is on by default: memory tools offered, provider-native memory turned off
  expect(spec.mcp.toolNames).toEqual(expect.arrayContaining(["memory_write", "memory_search", "memory_get"]));
  expect((spec as unknown as { nativeMemory?: boolean }).nativeMemory).toBe(false);
  expect(Object.keys(spec.env).some((k) => k.includes("TOKEN") || k.includes("KEY"))).toBe(false);

  const status = await (await fetch(`http://127.0.0.1:${d.webPort}/api/status`)).json() as { agents: { name: string }[] };
  expect(status.agents.map((a) => a.name)).toContain("tg:100");
  const send = await (await fetch(`http://127.0.0.1:${d.webPort}/api/send`, { method: "POST", body: JSON.stringify({ target: "tg:100", text: "from api" }) })).json() as { ok: boolean; inboxOwner: string };
  expect(send).toMatchObject({ ok: true, inboxOwner: "tg:100" });
});

test("a second daemon for the same project is refused", async () => {
  const dir = project("bot-token-2");
  // Another live process (our parent) holds the lock.
  writeFileSync(join(dir, ".uniqlaw", "daemon.lock"), String(process.ppid));
  await expect(startDaemon(dir)).rejects.toThrow(/already running/);
  // A stale lock (dead pid) is taken over.
  writeFileSync(join(dir, ".uniqlaw", "daemon.lock"), "999999");
  const d = await start(dir);
  expect(d.webPort).toBeGreaterThan(0);
});

test("two projects cannot share one bot token; different tokens run side by side", async () => {
  const a = project("shared-token");
  await start(a);
  // Pretend another live process (our parent) owns "shared-token" for a different project.
  const { claimsDir } = await import("../src/instance.ts");
  const { createHash } = await import("node:crypto");
  const { readdirSync, readFileSync } = await import("node:fs");
  const file = readdirSync(claimsDir()).map((f) => join(claimsDir(), f)).find((f) => JSON.parse(readFileSync(f, "utf8")).projectDir === a)!;
  writeFileSync(file, JSON.stringify({ pid: process.ppid, projectDir: "/somewhere/else", what: "tg bot token", at: Date.now() }));
  void createHash;
  const b = project("shared-token");
  await expect(startDaemon(b)).rejects.toThrow(/already used by the UniQlaw instance at \/somewhere\/else/);
  const c = project("other-token");
  const dc = await start(c);
  expect(dc.webPort).toBeGreaterThan(0);
});

test("cron is on by default and its MCP tools manage job files", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { existsSync, readFileSync } = await import("node:fs");
  const dir = project("bot-token-cron");
  await start(dir);
  lastSpecs.length = 0;
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hi", attachments: [], receivedAt: Date.now() });
  for (let i = 0; i < 100 && !lastSpecs.length; i++) await Bun.sleep(10);
  const spec = lastSpecs.at(-1) as { mcp: { url: string; toolNames: string[] } };
  expect(spec.mcp.toolNames).toContain("cron_save");
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(spec.mcp.url)));
  const r = await c.callTool({ name: "cron_save", arguments: { name: "standup", schedule: "0 9 * * 1-5", prompt: "Summarise yesterday." } }) as { content: { text: string }[] };
  expect(r.content[0]!.text).toContain("standup");
  const file = join(dir, ".uniqlaw", "jobs", "standup.md");
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file, "utf8")).toContain("schedule: \"0 9 * * 1-5\"");
  const bad = await c.callTool({ name: "cron_save", arguments: { name: "x", schedule: "every day", prompt: "?" } }) as { isError?: boolean };
  expect(bad.isError).toBe(true);
  const list = await c.callTool({ name: "cron_list", arguments: {} }) as { content: { text: string }[] };
  expect(JSON.parse(list.content[0]!.text)[0]).toMatchObject({ name: "standup", target: "tg:100" });
  await c.close();
});

test("an approval judge that can't be built still boots (its requests go to the operator)", async () => {
  const dir = project();
  writeFileSync(join(dir, ".uniqlaw", "permissions.json"), JSON.stringify({ judge: { provider: "no-such-judge" } }));
  const d = await start(dir);
  expect(d.manager.permissionsFor("tg:100").judge).toMatchObject({ provider: "no-such-judge", mode: "enforce" });
});

test("settings with the old permission fields are refused with a pointer to permissions.json", async () => {
  const dir = project();
  const p = join(dir, ".uniqlaw", "settings.json");
  const s = JSON.parse(await Bun.file(p).text());
  s.profiles.main.permissions = { level: "strict" };
  writeFileSync(p, JSON.stringify(s));
  await expect(start(dir)).rejects.toThrow(/permissions\.json/);
});

test("heartbeat agenda mode: tools, prompt guidance and /heartbeat are wired; legacy (default) adds none", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { readFileSync } = await import("node:fs");
  const msg = (text: string, id: string) => ({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: id },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });

  // legacy (default): no agenda tools, no guidance
  const legacy = project("bot-token-hb-legacy");
  await start(legacy);
  lastSpecs.length = 0;
  instances.at(-1)!.sink!.message(msg("hi", "1"));
  for (let i = 0; i < 100 && !lastSpecs.length; i++) await Bun.sleep(10);
  const ls = lastSpecs.at(-1) as { mcp: { toolNames: string[] }; systemPrompt: { fragments: { id: string }[] } };
  expect(ls.mcp.toolNames).not.toContain("agenda_add");
  expect(ls.systemPrompt.fragments.map((f) => f.id)).not.toContain("plugin:heartbeat");

  const dir = project("bot-token-hb-agenda");
  const sp = join(dir, ".uniqlaw", "settings.json");
  const s = JSON.parse(readFileSync(sp, "utf8"));
  s.plugins.heartbeat = { mode: "agenda" };
  writeFileSync(sp, JSON.stringify(s));
  await start(dir);
  const plat = instances.at(-1)!;
  lastSpecs.length = 0;
  plat.sink!.message(msg("hi", "1"));
  for (let i = 0; i < 100 && !lastSpecs.length; i++) await Bun.sleep(10);
  const spec = lastSpecs.at(-1) as { mcp: { url: string; toolNames: string[] }; systemPrompt: { fragments: { id: string; text: string }[] } };
  expect(spec.mcp.toolNames).toEqual(expect.arrayContaining(["agenda_add", "agenda_update", "agenda_done", "agenda_list", "heartbeat_next"]));
  expect(spec.systemPrompt.fragments.find((f) => f.id === "plugin:heartbeat")!.text).toContain("run: self");
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(spec.mcp.url)));
  const r = await c.callTool({ name: "agenda_add", arguments: { what: "Ask how the interview went", look: "in 2d" } }) as { content: { text: string }[] };
  expect(JSON.parse(r.content[0]!.text)).toMatchObject({ id: "a1", run: "tg:100" });
  expect(readFileSync(join(dir, "heartbeat", "AGENDA.md"), "utf8")).toContain("## a1 · Ask how the interview went");
  await c.close();
  const before = plat.sent.length;
  plat.sink!.message(msg("/heartbeat list", "2"));
  for (let i = 0; i < 100 && plat.sent.length === before; i++) await Bun.sleep(10);
  expect(plat.sent.at(-1)!.text).toContain("a1 · Ask how the interview went");
});
