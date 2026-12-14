// Two UniQlaw daemons talking A2A: B's agent_ask("a2a:alpha") reaches A, which picks the profile like a chat's.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRuntime, startDaemon, type Daemon } from "../src/index.ts";
import { lastSpecs } from "./fixtures/fake-provider.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-a2a-xdg-"));

function project(token: string, a2a: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-a2a-proj-"));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") }, tg: { module: join(FIX, "fake-platform.ts"), token }, a2a: { discovery: { lan: false }, ...a2a } }, ...extra,
  }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(dir: string): Promise<Daemon> {
  const d = await startDaemon(dir);
  cleanups.push(() => d.stop());
  return d;
}

test("daemon B asks daemon A over A2A and gets A's agent answer; ports come from runtime.json", async () => {
  process.env.UQ_A2A_TOKEN = "tok-123";
  const dirA = project("tok-a", { port: 0, serve: true, card: { description: "alpha agent" }, auth: { bearerTokens: [{ env: "UQ_A2A_TOKEN" }] } });
  const a = await start(dirA);
  const aPort = readRuntime(dirA)!.transportPorts!.a2a!;
  expect(aPort).toBeGreaterThan(0);
  const card = await (await fetch(`http://127.0.0.1:${aPort}/.well-known/agent-card.json`)).json() as { description: string };
  expect(card.description).toBe("alpha agent");
  const b = await start(project("tok-b", { remotes: { alpha: { url: `http://127.0.0.1:${aPort}`, bearer: { env: "UQ_A2A_TOKEN" }, description: "alpha" } } }));
  expect(b.manager.listAgents().map((x) => x.name)).toContain("a2a:alpha");
  const r = await b.manager.ask("global", "a2a:alpha", "ping over a2a", true);
  // fake provider echoes the last line of the prompt it received
  expect(r.result).toEqual({ ok: true, text: "echo: ping over a2a" });
  // A ran it in an isolated A2A channel (a2a:<caller>:<contextId>) on its default profile
  const key = a.manager.listAgents().find((x) => x.name.startsWith("a2a:token%230:"))!.name;
  expect(a.manager.profileFor(key).name).toBe("main");
});

test("daemon-to-daemon over gRPC (remote prefers GRPC); gRPC port published", async () => {
  process.env.UQ_A2A_TOKEN = "tok-123";
  const dirA = project("tok-ga", { serve: true, transports: ["JSONRPC", "GRPC"], auth: { bearerTokens: [{ env: "UQ_A2A_TOKEN" }] } });
  await start(dirA);
  const ports = readRuntime(dirA)!.transportPorts!;
  expect(ports["a2a-grpc"]).toBeGreaterThan(0);
  const b = await start(project("tok-gb", { remotes: { alpha: { url: `http://127.0.0.1:${ports.a2a}`, bearer: { env: "UQ_A2A_TOKEN" }, preferredTransports: ["GRPC"] } } }));
  const r = await b.manager.ask("global", "a2a:alpha", "ping over grpc", true);
  expect(r.result).toEqual({ ok: true, text: "echo: ping over grpc" });
});

test("the remote caller's session gets the A2A prompt only (no persona files, brand or memory), the project dir and the read-only policy", async () => {
  process.env.UQ_A2A_TOKEN = "tok-123";
  lastSpecs.length = 0;
  const dirA = project("tok-pa", { serve: true, prompt: "You are the public helper.", promptFiles: ["public.md"], auth: { bearerTokens: [{ env: "UQ_A2A_TOKEN" }] } });
  mkdirSync(join(dirA, "prompts"), { recursive: true });
  writeFileSync(join(dirA, "prompts", "USER.md"), "OPERATOR-PRIVATE: lives in Taipei");
  writeFileSync(join(dirA, "public.md"), "Answer briefly.");
  const a = await start(dirA);
  const port = readRuntime(dirA)!.transportPorts!.a2a!;
  const b = await start(project("tok-pb", { remotes: { alpha: { url: `http://127.0.0.1:${port}`, bearer: { env: "UQ_A2A_TOKEN" } } } }));
  expect((await b.manager.ask("global", "a2a:alpha", "hello", true)).result?.ok).toBe(true);
  const spec = lastSpecs.find((s) => (s as { sessionId: string }).sessionId.startsWith("a2a:")) as
    { cwd: string; toolPolicy?: unknown; systemPrompt: { fragments: { id: string; text: string }[] } };
  const text = spec.systemPrompt.fragments.map((f) => f.text).join("\n");
  // anonymous on this machine is trusted by default (a2a.auth.trustedBy), so it may also talk to other agents
  expect(spec.toolPolicy).toEqual({ mode: "allow", groups: ["web", "files.read", "xsession"], mcp: false });
  expect(text).toContain("You are the public helper.");
  expect(text).toContain("Answer briefly.");
  expect(text).not.toContain("OPERATOR-PRIVATE");
  expect(text).not.toContain("UniQlaw, a multi-channel agent daemon"); // brand prompt
  expect(spec.systemPrompt.fragments.map((f) => f.id)).not.toContain("memory");
  expect(spec.cwd).toBe(dirA); // like a chat
  void a;
});

test("A2A conversations land on bindings.channels[\"a2a\"], and the operator switches one with the profile API", async () => {
  process.env.UQ_A2A_TOKEN = "tok-123";
  const dirA = project("tok-sa", { serve: true, auth: { bearerTokens: [{ name: "beta", token: { env: "UQ_A2A_TOKEN" } }] } },
    { profiles: { main: { provider: "fake" }, helper: { provider: "fake" } }, bindings: { default: "main", channels: { a2a: "helper" } } });
  const a = await start(dirA);
  const rt = readRuntime(dirA)!;
  const b = await start(project("tok-sb", { remotes: { alpha: { url: `http://127.0.0.1:${rt.transportPorts!.a2a}`, bearer: { env: "UQ_A2A_TOKEN" } } } }));
  expect((await b.manager.ask("global", "a2a:alpha", "first", true)).result?.ok).toBe(true);
  const key = a.manager.listAgents().find((x) => x.name.startsWith("a2a:beta:"))!.name;
  expect(a.manager.profileFor(key).name).toBe("helper");
  const api = `http://127.0.0.1:${rt.webPort}/api/sessions/${encodeURIComponent(key)}/profile`;
  const sw = await (await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "main" }) })).json() as { ok: boolean; profile: string };
  expect(sw).toMatchObject({ ok: true, profile: "main" });
  expect((await b.manager.ask("global", "a2a:alpha", "second", true)).result).toEqual({ ok: true, text: "echo: second" });
  expect(a.manager.profileFor(key).name).toBe("main"); // same conversation (contextId), still on the switched profile
});

test("an agent finds another instance on this machine by itself (card from its identity) and asks it, signed and accepted as local", async () => {
  const dirA = project("tok-da", { serve: true }, { identity: { name: "Alpha Claw", description: "Knows everything about alpha." } });
  const a = await start(dirA);
  const b = await start(project("tok-db", {}));
  const found = await b.manager.a2aDiscover() as { agents: { name: string; description: string; source: string }[] };
  expect(found.agents.find((x) => x.name === "a2a:alpha-claw")).toMatchObject({ description: "Knows everything about alpha.", source: "local" });
  expect(b.manager.listAgents().map((x) => x.name)).toContain("a2a:alpha-claw");
  expect((await b.manager.ask("global", "a2a:alpha-claw", "hello alpha", true)).result).toEqual({ ok: true, text: "echo: hello alpha" });
  // A recorded B by its key: allowed because it is on this machine; it survives in A's state.
  expect(a.manager.a2aPeers()).toEqual([expect.objectContaining({ status: "allowed", by: "local" })]);
});
