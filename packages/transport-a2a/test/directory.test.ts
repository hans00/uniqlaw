// The Agent Card follows the agent's identity; agents discover and connect to A2A agents (docs §20.4).
import { afterEach, expect, test } from "bun:test";
import { silentLogger, type TransportApi } from "@uniqlaw/core";
import { A2ATransport, a2aConfigSchema, readAgentCard } from "../src/index.ts";

const stops: (() => void)[] = [];
process.env.UQ_DIR_TOKEN = "t";
afterEach(() => { for (const s of stops.splice(0)) s(); });

/** settings.json's plugins.a2a.remotes, as saveRemote writes it. */
function settingsStore() {
  const remotes: Record<string, Record<string, unknown>> = {};
  return { remotes, saveRemote: (n: string, c: Record<string, unknown> | undefined) => { if (c) remotes[n] = c; else delete remotes[n]; } };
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

test("connect: a remote named from its card, saved in settings (plugins.a2a.remotes) like any remote; disconnect removes it", async () => {
  const peer = await start({ serve: true, card: { name: "Research Claw" } });
  const st = settingsStore();
  const localA2A = () => [{ instance: "peer", url: peer.baseUrl }];
  const me = await start({}, apiOf({ saveRemote: st.saveRemote, localA2A }));
  const dir = me.directory();
  expect((await dir.localAgents()).map((a) => [a.instance, a.name])).toEqual([["peer", "Research Claw"]]);

  const r = await dir.connect({ url: peer.baseUrl });
  expect(r.name).toBe("a2a:research-claw");
  expect(await r.ask({ from: "tg:1", message: "ping", hop: 1 })).toEqual({ ok: true, text: "hi ping" });
  expect(await dir.connect({ url: `${peer.baseUrl}/` })).toBe(r); // same URL: the same remote
  expect(dir.connected()).toEqual([{ name: "a2a:research-claw", url: peer.baseUrl }]);
  expect(st.remotes).toEqual({ "research-claw": { url: peer.baseUrl } });

  // The next start reads it from settings, as the daemon would.
  const again = await start({ remotes: st.remotes }, apiOf({ saveRemote: st.saveRemote, localA2A }));
  expect(again.remoteAgents().map((x) => x.name)).toEqual(["a2a:research-claw"]);
  expect(again.directory().disconnect("a2a:research-claw")).toBe(true);
  expect(again.remoteAgents()).toEqual([]);
  expect(st.remotes).toEqual({});
});

test("connect: a card that asks for a token needs a bearer reference; names don't collide", async () => {
  const locked = await start({ serve: true, card: { name: "Locked" }, auth: { bearerTokens: [{ env: "UQ_DIR_TOKEN" }] } });
  const open = await start({ serve: true, card: { name: "Alpha" } });
  const st = settingsStore();
  const me = await start({ remotes: { alpha: { url: "http://127.0.0.1:9" } } }, apiOf({ saveRemote: st.saveRemote }));
  await expect(me.directory().connect({ url: locked.baseUrl })).rejects.toThrow(/asks for a token/);
  const l = await me.directory().connect({ url: locked.baseUrl, bearer: { env: "UQ_DIR_TOKEN" } });
  expect(await l.ask({ from: "tg:1", message: "ping", hop: 1 })).toEqual({ ok: true, text: "hi ping" });
  expect(st.remotes.locked).toEqual({ url: locked.baseUrl, bearer: { env: "UQ_DIR_TOKEN" } });
  expect((await me.directory().connect({ url: open.baseUrl })).name).toBe("a2a:alpha-2");
});

test("a2a.connect works like DM access: deny wins, then allow (local, URL prefix, host, *.host), else pairing or refused", async () => {
  const peer = await start({ serve: true });
  const localA2A = () => [{ instance: "peer", url: peer.baseUrl }];
  const access = async (connect: Record<string, unknown>, url: string) =>
    (await start({ connect }, apiOf({ localA2A }))).directory().access(url);
  expect(await access({}, peer.baseUrl)).toBe("allow"); // default allow: ["local"]
  expect(await access({}, "https://far.example")).toBe("pair");
  expect(await access({ pairing: false }, "https://far.example")).toBe("deny");
  expect(await access({ allow: ["far.example"] }, "https://far.example/a2a")).toBe("allow");
  expect(await access({ allow: ["*.example.com"] }, "https://a.b.example.com")).toBe("allow");
  expect(await access({ allow: ["*.example.com"] }, "https://example.com.evil.net")).toBe("pair");
  expect(await access({ allow: ["https://agents.example.com/team/"] }, "https://agents.example.com/team/x")).toBe("allow");
  expect(await access({ allow: ["https://agents.example.com/team/"] }, "https://agents.example.com/other")).toBe("pair");
  expect(await access({ deny: ["local"] }, peer.baseUrl)).toBe("deny");
  expect(await access({ allow: ["*"], deny: ["bad.example"] }, "https://bad.example")).toBe("deny");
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
});
