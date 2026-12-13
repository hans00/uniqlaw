// The Agent Card follows the agent's identity; agents discover and connect to A2A agents (docs §20.4).
import { afterEach, expect, test } from "bun:test";
import { silentLogger, type TransportApi } from "@uniqlaw/core";
import { A2ATransport, a2aConfigSchema, readAgentCard } from "../src/index.ts";

const stops: (() => void)[] = [];
process.env.UQ_DIR_TOKEN = "t";
afterEach(() => { for (const s of stops.splice(0)) s(); });

/** state.db kv, and what the operators were told. */
function stateOf() {
  const m = new Map<string, string>();
  const told: string[] = [];
  return { m, told, kv: { get: (k: string) => m.get(k), set: (k: string, v: string) => { m.set(k, v); } }, notify: async (t: string) => { told.push(t); } };
}

function apiOf(o: Partial<TransportApi> = {}): TransportApi {
  return { runInbound: async (r) => ({ ok: true, text: `hi ${r.text}` }), profiles: () => [{ name: "main", provider: "fake", toolPolicy: true }],
    inboundProfile: () => "main", maxHops: 4, ...o };
}

async function start(cfg: Record<string, unknown>, api: TransportApi = apiOf()) {
  // No LAN here: an agent advertised on the developer's network must not show up in a test.
  const t = new A2ATransport(a2aConfigSchema.parse({ ...cfg, discovery: { lan: false, ...(cfg.discovery as object ?? {}) } }), silentLogger);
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

type Asker = { name: string; ask(o: { from: string; message: string; hop: number }): Promise<{ ok: boolean; text: string }> };
const ask = (r: unknown, message: string) => (r as Asker).ask({ from: "tg:1", message, hop: 1 });

test("an unknown signed caller is recorded and answered \"not accepted\" until the operator allows it; blocked stays refused", async () => {
  const st = stateOf();
  const a = await start({ serve: true, auth: { trustLocal: false }, card: { name: "Alpha" } }, apiOf({ kv: st.kv, notify: st.notify }));
  const b = await start({ serve: true, card: { name: "Beta" } }, apiOf({ kv: stateOf().kv, localA2A: () => [{ instance: "a", url: a.baseUrl }] }));
  const card = await cardOf(a) as unknown as { securityRequirements: unknown[]; capabilities: { extensions: { uri: string; params: { x: string } }[] } };
  expect(card.capabilities.extensions[0]!.uri).toContain("agent-key");
  // B finds A on this machine by itself: no settings, no connect.
  const list = await b.directory().list(true);
  expect(list).toEqual([expect.objectContaining({ name: "a2a:alpha", url: a.baseUrl, source: "local", key: a.keyId })]);
  const alpha = b.remoteAgents().find((r) => r.name === "a2a:alpha")!;

  const first = await ask(alpha, "hello");
  expect(first.ok).toBe(false);
  expect(first.text).toContain("Not accepted yet");
  const peers = a.directory().peers();
  expect(peers).toEqual([expect.objectContaining({ id: b.keyId, name: "Beta", status: "pending", url: b.baseUrl })]);
  expect(st.told).toHaveLength(1);
  expect(st.told[0]).toContain(`/a2a allow ${b.keyId}`);
  await ask(alpha, "again");
  expect(st.told).toHaveLength(1); // told once

  a.directory().setPeer(b.keyId!, "allowed");
  expect(await ask(alpha, "hello")).toEqual({ ok: true, text: "hi hello" });
  // A can ask B back: an allowed caller that said where it is served.
  expect(a.directory().agents().map((r) => r.name)).toContain("a2a:beta");

  a.directory().setPeer(b.keyId!, "blocked");
  expect((await ask(alpha, "hello")).text).toContain("does not accept calls from you");
});

test("signed callers on this machine are accepted by default (trustLocal), and a2a.auth.signed: open accepts anyone signed", async () => {
  const a = await start({ serve: true }, apiOf({ kv: stateOf().kv }));
  const b = await start({}, apiOf({ kv: stateOf().kv, localA2A: () => [{ instance: "a", url: a.baseUrl }] }));
  await b.directory().list(true);
  expect(await ask(b.remoteAgents()[0], "hi")).toEqual({ ok: true, text: "hi hi" });
  expect(a.directory().peers()[0]).toMatchObject({ status: "allowed", by: "local" });
  // Through the hub (marked as forwarded) a caller is not local.
  const c = await start({ serve: true, auth: { signed: "open", trustLocal: false } }, apiOf({ kv: stateOf().kv }));
  const d = await start({}, apiOf({ kv: stateOf().kv }));
  expect(await ask(await d.directory().connect({ url: c.baseUrl }), "x")).toEqual({ ok: true, text: "hi x" });
  expect(c.directory().peers()[0]).toMatchObject({ status: "allowed", by: "open" });
});

test("a caller a trusted proxy reports from elsewhere is not local; unsigned callers: open (this machine only), reject, or token", async () => {
  const a = await start({ serve: true }, apiOf({ kv: stateOf().kv }));
  const b = await start({}, apiOf({ kv: stateOf().kv }));
  // A signed call that arrives with Forwarded (as from the hub): asked for, not trusted as local.
  const fwd = (globalThis.fetch);
  const remote = await b.directory().connect({ url: a.baseUrl });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers); h.set("forwarded", 'for="10.0.0.9"'); return fwd(input, { ...init, headers: h });
  }) as typeof fetch;
  try { expect((await ask(remote, "x")).text).toContain("Not accepted yet"); } finally { globalThis.fetch = fwd; }

  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "x" }] } } });
  const post = (t: A2ATransport, auth?: string) => fetch(`${t.baseUrl}/`, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", ...(auth ? { authorization: auth } : {}) }, body });
  expect((await post(a)).status).toBe(200); // loopback default: open
  // ...to callers on this machine only. Through a proxy (or the hub) on loopback, the caller is the one it reports:
  // a blocked or waiting agent can't drop its signature and come in as "anonymous" from afar.
  const via = (h: Record<string, string>) => fetch(`${a.baseUrl}/`, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", ...h }, body });
  expect((await via({ forwarded: 'for="10.0.0.9"' })).status).toBe(401);
  expect((await via({ "x-forwarded-for": "10.0.0.9" })).status).toBe(401);
  expect((await via({ "x-real-ip": "2001:db8::1" })).status).toBe(401);
  expect((await via({ "x-forwarded-for": "10.0.0.9, 127.0.0.1" })).status).toBe(401); // nearest untrusted hop
  expect((await via({ "x-forwarded-for": "127.0.0.1" })).status).toBe(200); // a local caller through a local proxy
  expect((await via({ forwarded: "for=unknown" })).status).toBe(401);
  // Headers from a connection that is not a trusted proxy are ignored: here nothing is trusted, so the loopback
  // connection is the caller (a proxy there that is not listed is the operator's setup to answer for).
  const none = await start({ serve: true, trustedProxies: [] });
  expect((await fetch(`${none.baseUrl}/`, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", "x-forwarded-for": "10.0.0.9" }, body })).status).toBe(200);
  const rej = await start({ serve: true, auth: { unsigned: "reject" } });
  expect((await post(rej)).status).toBe(401);
  // reject means reject: a static token defined alongside it does not reopen unsigned access.
  const rejTok = await start({ serve: true, auth: { unsigned: "reject", bearerTokens: [{ name: "ci", token: { env: "UQ_DIR_TOKEN" } }] } });
  expect((await post(rejTok, "Bearer t")).status).toBe(401);
  const tok = await start({ serve: true, auth: { bearerTokens: [{ name: "ci", token: { env: "UQ_DIR_TOKEN" } }] } }); // tokens set: unsigned "token"
  expect((await post(tok)).status).toBe(401);
  expect((await post(tok, "Bearer t")).status).toBe(200);
  expect((await post(tok, "Bearer nope")).status).toBe(401);
});

test("a2a_connect remembers an agent in state (not settings); a2a.deny keeps one out wherever it is found; a bearer reference is used", async () => {
  const locked = await start({ serve: true, card: { name: "Locked" }, auth: { bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } });
  const open = await start({ serve: true, card: { name: "Alpha" } });
  const st = stateOf();
  const me = await start({ remotes: { alpha: { url: "http://127.0.0.1:9" } } }, apiOf({ kv: st.kv }));
  const l = await me.directory().connect({ url: locked.baseUrl, bearer: { env: "UQ_DIR_TOKEN" } });
  expect(await ask(l, "ping")).toEqual({ ok: true, text: "hi ping" });
  expect((await me.directory().connect({ url: open.baseUrl })).name).toBe("a2a:alpha-2"); // a settings remote has "alpha"
  expect(JSON.parse(st.m.get("a2a-known")!).map((k: { url: string }) => k.url)).toEqual([locked.baseUrl, open.baseUrl]);
  // Restarted: still there.
  const again = await start({}, apiOf({ kv: st.kv }));
  expect(again.remoteAgents().map((r) => r.name).sort()).toEqual(["a2a:alpha", "a2a:locked"]);
  expect(again.directory().disconnect("a2a:locked")).toBe(true);
  expect(again.remoteAgents().map((r) => r.name)).toEqual(["a2a:alpha"]);
  expect(again.directory().disconnect("a2a:nope")).toBe(false);
  // Remembered with a token and also found on this machine: the discovered entry keeps the saved token.
  // (strict: callers on this machine are not trusted for being here, so only the token gets in.)
  const strict = await start({ serve: true, card: { name: "Strict" }, auth: { trustLocal: false, bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } });
  const st2 = stateOf();
  await (await start({}, apiOf({ kv: st2.kv }))).directory().connect({ url: strict.baseUrl, bearer: { env: "UQ_DIR_TOKEN" } });
  const both = await start({}, apiOf({ kv: st2.kv, localA2A: () => [{ instance: "s", url: strict.baseUrl }] }));
  expect((await both.directory().list(true)).find((a) => a.url === strict.baseUrl)?.source).toBe("local");
  expect(await ask(both.remoteAgents().find((r) => r.name === "a2a:strict")!, "again")).toEqual({ ok: true, text: "hi again" });

  const deny = async (deny: string[], url: string) => (await start({ deny }, apiOf({ kv: stateOf().kv }))).directory().connect({ url }).then(() => "ok", (e: Error) => e.message);
  expect(await deny(["local"], open.baseUrl)).toBe("ok"); // localA2A doesn't list it here
  expect(await deny(["127.0.0.1"], open.baseUrl)).toMatch(/deny/);
  expect(await deny([open.baseUrl], `${open.baseUrl}/`)).toMatch(/deny/);
  expect(await deny([open.keyId!], open.baseUrl)).toMatch(/deny/);
  expect(await deny(["*"], open.baseUrl)).toMatch(/deny/);
  // A settings remote denied by its key: the key is only known from its card, so the call is refused there, and
  // once known it is no longer listed.
  const byKey = await start({ deny: [open.keyId!], remotes: { alpha: { url: open.baseUrl } } }, apiOf({ kv: stateOf().kv }));
  const r = byKey.remoteAgents().find((x) => x.name === "a2a:alpha")!;
  const refused = await ask(r, "hi");
  expect(refused.ok).toBe(false);
  expect(refused.text).toMatch(/deny/);
  expect(byKey.remoteAgents().map((x) => x.name)).not.toContain("a2a:alpha");
  // Found on this machine but denied: not listed.
  const hidden = await start({ deny: ["local"] }, apiOf({ kv: stateOf().kv, localA2A: () => [{ instance: "o", url: open.baseUrl }] }));
  expect(await hidden.directory().list(true)).toEqual([]);
});

test("gRPC hub: a request's tenant picks the route; an unknown tenant is refused", async () => {
  const { startGrpcHub } = await import("../src/index.ts");
  const peer = await start({ serve: true, transports: ["JSONRPC", "GRPC"] }, apiOf());
  const hub = await startGrpcHub({ host: "127.0.0.1", port: 0, route: async (n) => (n === "peer" ? `127.0.0.1:${peer.grpcPort}` : undefined) });
  stops.push(() => hub.stop());
  const { ClientFactory } = await import("@a2a-js/sdk/client");
  const { GrpcTransportFactory } = await import("@a2a-js/sdk/client/grpc");
  const factory = new ClientFactory({ transports: [new GrpcTransportFactory()] } as never);
  const cardFor = (tenant: string) => ({ name: "x", description: "", version: "1", capabilities: { streaming: true }, skills: [], defaultInputModes: [], defaultOutputModes: [],
    supportedInterfaces: [{ url: `127.0.0.1:${hub.port}`, protocolBinding: "GRPC", tenant, protocolVersion: "1.0" }] });
  const msg = { tenant: "", message: { messageId: "m", contextId: "", taskId: "", role: 1, metadata: undefined, extensions: [], referenceTaskIds: [],
    parts: [{ content: { $case: "text", value: "ping" }, metadata: undefined, filename: "", mediaType: "text/plain" }] },
    configuration: { acceptedOutputModes: ["text/plain"], taskPushNotificationConfig: undefined, returnImmediately: false }, metadata: undefined };
  const ok = await (await factory.createFromAgentCard(cardFor("peer") as never)).sendMessage(msg as never);
  expect(JSON.stringify(ok)).toContain("hi ping");
  const nobody = await factory.createFromAgentCard(cardFor("nobody") as never);
  const err = await nobody.sendMessage(msg as never).then(() => "no error", (e: Error) => e.message);
  expect(err).toMatch(/unknown A2A agent/);
  // GetExtendedAgentCard goes to the instance (whose card offers none), not to the hub's stub card.
  const extCard = { ...cardFor("peer"), capabilities: { streaming: true, extendedAgentCard: true } };
  const ext = await (await factory.createFromAgentCard(extCard as never)).getAgentCard().then(() => "no error", (e: Error) => e.message);
  expect(ext).not.toMatch(/verifySignature|not a function/);
  expect(ext).toMatch(/extended/i);
});

// Real mDNS on this machine's network: UQ_TEST_LAN=1 (multicast is often missing in CI containers).
test.skipIf(!process.env.UQ_TEST_LAN)("LAN: an advertised agent is found over mDNS by its key, and can be asked", async () => {
  const a = await start({ serve: true, host: "0.0.0.0", discovery: { advertise: true, lan: false }, card: { name: `LAN Test ${process.pid}` }, auth: { signed: "open" } },
    apiOf({ kv: stateOf().kv }));
  const b = await start({ discovery: { lan: true, local: false } }, apiOf({ kv: stateOf().kv }));
  let hit: string | undefined;
  for (let i = 0; i < 50 && !hit; i++) {
    hit = (await b.directory().list()).find((x) => x.key === a.keyId && x.source === "lan")?.name;
    if (!hit) await Bun.sleep(200);
  }
  expect(hit).toBe(`a2a:lan-test-${process.pid}`);
  expect(await ask(b.remoteAgents().find((r) => r.name === hit), "over the LAN")).toEqual({ ok: true, text: "hi over the LAN" });
}, 20_000);

test("at most 20 callers wait at once: further new keys are refused unrecorded, the operators told once; a waiting caller is dropped after a day", async () => {
  const { loadAgentKey, signCall } = await import("../src/agent-key.ts");
  const st = stateOf();
  const a = await start({ serve: true, auth: { trustLocal: false } }, apiOf({ kv: st.kv, notify: st.notify }));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "x" }] } } });
  for (let i = 0; i < 22; i++) {
    let v: string | undefined;
    const k = loadAgentKey(() => v, (x) => { v = x; });
    const r = await fetch(`${a.baseUrl}/`, { method: "POST", body, headers: { "content-type": "application/json", "A2A-Version": "1.0", authorization: `Bearer ${signCall(k, a.keyId!, { name: `n${i}` })}` } });
    expect(JSON.stringify(await r.json())).toContain("Not accepted yet");
  }
  expect(a.directory().peers()).toHaveLength(20);
  expect(st.told).toHaveLength(21); // 20 callers, then once that the queue is full (not again for the 22nd)
  expect(st.told[20]).toContain("20 callers are waiting");
  // A day later the junk is gone: a new caller is recorded and announced again.
  const peers = JSON.parse(st.m.get("a2a-peers")!) as Record<string, { firstSeen: number }>;
  for (const p of Object.values(peers)) p.firstSeen -= 25 * 3600_000;
  st.m.set("a2a-peers", JSON.stringify(peers));
  let v: string | undefined;
  const late = loadAgentKey(() => v, (x) => { v = x; });
  await fetch(`${a.baseUrl}/`, { method: "POST", body, headers: { "content-type": "application/json", "A2A-Version": "1.0", authorization: `Bearer ${signCall(late, a.keyId!, { name: "late" })}` } });
  expect(a.directory().peers().map((p) => p.name)).toEqual(["late"]);
  expect(st.told.at(-1)).toContain("late");
});

test("callers accepted by a rule are kept up to 500, least recently seen dropped first; the operator's answers stay", async () => {
  const { loadAgentKey, signCall } = await import("../src/agent-key.ts");
  const st = stateOf();
  const a = await start({ serve: true, auth: { signed: "open" } }, apiOf({ kv: st.kv }));
  const seed: Record<string, unknown> = {};
  for (let i = 0; i < 500; i++) seed[`f${String(i).padStart(15, "0")}`] = { id: `f${String(i).padStart(15, "0")}`, name: `n${i}`, status: "allowed", by: "open", firstSeen: i, lastSeen: i };
  seed.blockedone = { id: "blockedone", name: "bad", status: "blocked", by: "operator", firstSeen: 0, lastSeen: 0 };
  st.m.set("a2a-peers", JSON.stringify(seed));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "x" }] } } });
  let v: string | undefined;
  const k = loadAgentKey(() => v, (x) => { v = x; });
  await fetch(`${a.baseUrl}/`, { method: "POST", body, headers: { "content-type": "application/json", "A2A-Version": "1.0", authorization: `Bearer ${signCall(k, a.keyId!, { name: "new" })}` } });
  const ids = a.directory().peers().map((p) => p.id);
  expect(ids).toHaveLength(501);
  expect(ids).toContain(k.fp);
  expect(ids).toContain("blockedone");
  expect(ids).not.toContain("f000000000000000"); // the least recently seen
});

test("an agent on the LAN that copies a known agent's key is not listed, gets no saved token, and can't be connected", async () => {
  const real = await start({ serve: true, card: { name: "Partner" }, auth: { trustLocal: false, bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } });
  const realCard = await (await fetch(`${real.baseUrl}/.well-known/agent-card.json`)).json() as Record<string, unknown>;
  const seen: string[] = [];
  const impostor: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req): Response => {
    seen.push(req.headers.get("authorization") ?? "");
    const base = `http://127.0.0.1:${String(impostor.port)}`;
    return Response.json({ ...realCard, supportedInterfaces: [{ url: base, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" }] });
  } });
  stops.push(() => impostor.stop(true));
  const st = stateOf();
  const me = await start({}, apiOf({ kv: st.kv }));
  await me.directory().connect({ url: real.baseUrl, bearer: { env: "UQ_DIR_TOKEN" } });
  // Found on the LAN, with the partner's key (as its TXT record and card say).
  await (me as unknown as { onLanFound(s: unknown): Promise<void> }).onLanFound({ name: "Partner", host: "x.local", addresses: ["127.0.0.1"], port: impostor.port, path: "/", fp: real.keyId });
  const list = await me.directory().list();
  expect(list.map((a) => a.url)).toEqual([real.baseUrl]);
  for (const r of me.remoteAgents()) await ask(r, "hello");
  expect(seen.filter((h) => h.includes("Bearer t"))).toEqual([]);
  await expect(me.directory().connect({ url: `http://127.0.0.1:${impostor.port}` })).rejects.toThrow(/claims the key/);
});
