// The Agent Card follows the agent's identity; agents discover and connect to A2A agents (docs §20.4).
import { afterEach, expect, test } from "bun:test";
import { silentLogger, type TransportApi } from "@uniqlaw/core";
import { A2ATransport, a2aConfigSchema, readAgentCard } from "../src/index.ts";

const stops: (() => void)[] = [];
process.env.UQ_DIR_TOKEN = "t";
afterEach(() => { for (const s of stops.splice(0)) s(); });

function kvStore() {
  const m = new Map<string, string>();
  return { m, kv: { get: (k: string) => m.get(k), set: (k: string, v: string) => { m.set(k, v); } } };
}

function apiOf(o: Partial<TransportApi> = {}): TransportApi {
  return { runInbound: async (r) => ({ ok: true, text: `hi ${r.text}` }), profiles: () => [{ name: "main", provider: "fake", isolation: true }],
    inboundProfile: () => "main", maxHops: 4, ...o };
}

async function start(cfg: Record<string, unknown>, api: TransportApi = apiOf()) {
  const t = new A2ATransport(a2aConfigSchema.parse(cfg), silentLogger);
  await t.start(api);
  stops.push(() => t.stop());
  return t;
}

const cardOf = async (t: A2ATransport) => (await fetch(`${t.baseUrl}/.well-known/agent-card.json`)).json() as Promise<{ name: string; description: string; iconUrl?: string }>;

test("the card's name, description and icon come from the agent's identity, read on each request; a2a.card overrides", async () => {
  let id: { name?: string; description?: string; avatar?: string } = { name: "Mochi", description: "Hans's home assistant.", avatar: "https://example.com/m.png" };
  const t = await start({ serve: true }, apiOf({ identity: () => id }));
  expect(await cardOf(t)).toMatchObject({ name: "Mochi", description: "Hans's home assistant.", iconUrl: "https://example.com/m.png" });
  id = { name: "Mochi 2", avatar: "prompts/me.png" }; // a project file is not an icon URL
  const c = await cardOf(t);
  expect(c).toMatchObject({ name: "Mochi 2", description: "" });
  expect(c.iconUrl).toBeUndefined();
  const o = await start({ serve: true, card: { name: "Public Mochi", description: "Ask me about the weather." } }, apiOf({ identity: () => ({ name: "Mochi", description: "private" }) }));
  expect(await cardOf(o)).toMatchObject({ name: "Public Mochi", description: "Ask me about the weather." });
  const none = await start({ serve: true });
  expect((await cardOf(none)).name).toBe("UniQlaw agent");
});

test("readAgentCard: base URL or card URL; clipped text; auth and bindings; not-a-card errors", async () => {
  const a = await start({ serve: true, card: { name: "A", description: "x".repeat(900), skills: [{ id: "s1", name: "Search", description: "finds" }] },
    transports: ["JSONRPC", "HTTP+JSON"], auth: { bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } }, apiOf());
  const info = await readAgentCard(a.baseUrl);
  expect(info).toMatchObject({ url: a.baseUrl, name: "A", auth: "bearer", bindings: ["JSONRPC", "HTTP+JSON"], skills: [{ name: "Search", description: "finds" }] });
  expect(info.description.length).toBe(500);
  expect((await readAgentCard(`${a.baseUrl}/.well-known/agent-card.json`)).url).toBe(a.baseUrl);
  await expect(readAgentCard("file:///etc/passwd")).rejects.toThrow(/http/);
  await expect(readAgentCard(`${a.baseUrl}/nope`)).rejects.toThrow(/no Agent Card/);
});

test("connect: a local agent becomes a2a:<name from its card>, kept in kv and restored on the next start; disconnect forgets it", async () => {
  const peer = await start({ serve: true, card: { name: "Research Claw" } });
  const { kv, m } = kvStore();
  const localA2A = () => [{ instance: "peer", url: peer.baseUrl }];
  const me = await start({}, apiOf({ kv, localA2A }));
  const dir = me.directory();
  expect(await dir.isLocal(peer.baseUrl.replace("127.0.0.1", "localhost") + "/")).toBe(true);
  expect(await dir.isLocal("https://example.com")).toBe(false);
  expect((await dir.localAgents()).map((a) => [a.instance, a.name])).toEqual([["peer", "Research Claw"]]);

  const r = await dir.connect({ url: peer.baseUrl });
  expect(r.name).toBe("a2a:research-claw");
  expect(await r.ask({ from: "tg:1", message: "ping", hop: 1 })).toEqual({ ok: true, text: "hi ping" });
  expect(await dir.connect({ url: `${peer.baseUrl}/` })).toBe(r); // same URL: the same remote
  expect(dir.connected()).toEqual([{ name: "a2a:research-claw", url: peer.baseUrl, source: "agent" }]);
  expect(JSON.parse(m.get("a2a-connected")!)).toEqual([{ name: "research-claw", url: peer.baseUrl }]);

  const again = await start({}, apiOf({ kv, localA2A }));
  expect(again.remoteAgents().map((x) => x.name)).toEqual(["a2a:research-claw"]);
  expect(again.directory().disconnect("a2a:research-claw")).toBe(true);
  expect(again.remoteAgents()).toEqual([]);
  expect(JSON.parse(m.get("a2a-connected")!)).toEqual([]);
});

test("connect: a card that asks for a token is refused (only the operator sets tokens); names don't collide with settings remotes", async () => {
  const locked = await start({ serve: true, card: { name: "Locked" }, auth: { bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } });
  const open = await start({ serve: true, card: { name: "Alpha" } });
  const me = await start({ remotes: { alpha: { url: "http://127.0.0.1:9" } } }, apiOf({ kv: kvStore().kv }));
  await expect(me.directory().connect({ url: locked.baseUrl })).rejects.toThrow(/asks for a token/);
  expect((await me.directory().connect({ url: open.baseUrl })).name).toBe("a2a:alpha-2");
  expect(me.directory().disconnect("a2a:alpha")).toBe(false); // settings remotes stay
});
