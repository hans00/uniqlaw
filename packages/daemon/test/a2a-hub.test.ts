// A2A through the hub (docs §20.3): one address for this machine's instances, /a2a/<name>/… forwarded to each.
import { afterEach, expect, test } from "bun:test";
import { silentLogger, type TransportApi } from "@uniqlaw/core";
import { A2ATransport, a2aConfigSchema } from "@uniqlaw/transport-a2a";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHubServer, type HubServerOptions, type RuntimeInfo } from "../src/index.ts";

const stops: (() => void)[] = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });
process.env.UQ_HUB_TOKEN = "hub-secret";

async function instance(id: string, cfg: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const api: TransportApi = { runInbound: async (o) => { calls.push(o.text); return { ok: true, text: `${id}: ${o.text}` }; },
    profiles: () => [{ name: "main", provider: "fake", toolPolicy: true }], inboundProfile: () => "main", maxHops: 4,
    identity: () => ({ name: `Agent ${id}` }) };
  // Routing is what is tested here: signed callers (through the hub, never "local") are accepted.
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true, transports: ["JSONRPC", "HTTP+JSON", "GRPC"], discovery: { lan: false }, ...cfg, auth: { signed: "open", ...(cfg.auth as object ?? {}) } }), silentLogger);
  await t.start(api);
  stops.push(() => t.stop());
  const info = { pid: process.pid, instanceId: id, projectDir: `/p/${id}`, transportPorts: t.ports?.() ?? {}, transportHosts: t.hosts?.() ?? {}, version: "test" } as unknown as RuntimeInfo;
  return { t, calls, info };
}

async function hub(list: RuntimeInfo[], a2a: NonNullable<HubServerOptions["a2a"]> = {}, host?: string) {
  const h = await startHubServer({ list: () => list, a2a, port: 0, ...(host ? { host } : {}), version: "test", log: silentLogger,
    stateDir: mkdtempSync(join(tmpdir(), "uq-hub-")) });
  stops.push(() => h.stop());
  return h;
}

/** UniQlaw's own A2A client, reaching `url` with one binding. */
async function client(url: string, binding: "JSONRPC" | "HTTP+JSON" | "GRPC", bearer?: Record<string, string>) {
  const c = new A2ATransport(a2aConfigSchema.parse({ remotes: { x: { url, preferredTransports: [binding], ...(bearer ? { bearer } : {}) } } }), silentLogger);
  await c.start({ runInbound: async () => ({ ok: false, text: "" }), profiles: () => [], inboundProfile: () => "main", maxHops: 4 });
  stops.push(() => c.stop());
  return c.remoteAgents()[0] as unknown as { ask(o: { from: string; message: string; hop: number }): Promise<{ ok: boolean; text: string }>; protocol(): Promise<string> };
}

test("each instance is /a2a/<name>/ on the hub: its card points back through the hub (no gRPC unless the hub proxies it), JSON-RPC and REST reach it", async () => {
  const a = await instance("alpha");
  const b = await instance("beta");
  const h = await hub([a.info, b.info], { names: { alpha: "alpha", beta: "/p/beta" }, defaultName: "alpha" });
  const card = await (await fetch(`${h.url}/a2a/alpha/.well-known/agent-card.json`)).json() as { name: string; supportedInterfaces: { url: string; protocolBinding: string }[] };
  expect(card.name).toBe("Agent alpha");
  expect(card.supportedInterfaces).toEqual([
    expect.objectContaining({ url: `${h.url}/a2a/alpha`, protocolBinding: "JSONRPC" }),
    expect.objectContaining({ url: `${h.url}/a2a/alpha/rest`, protocolBinding: "HTTP+JSON" }),
  ]);
  expect(((await (await fetch(`${h.url}/.well-known/agent-card.json`)).json()) as { name: string }).name).toBe("Agent alpha");

  const viaRpc = await client(`${h.url}/a2a/alpha`, "JSONRPC");
  expect(await viaRpc.ask({ from: "tg:1", message: "hi alpha", hop: 1 })).toEqual({ ok: true, text: "alpha: hi alpha" });
  expect(await viaRpc.protocol()).toBe("JSONRPC");
  const viaRest = await client(`${h.url}/a2a/beta`, "HTTP+JSON");
  expect(await viaRest.ask({ from: "tg:1", message: "hi beta", hop: 1 })).toEqual({ ok: true, text: "beta: hi beta" });
  expect(await viaRest.protocol()).toBe("HTTP+JSON");
  expect(a.calls).toEqual(["hi alpha"]);
  expect(b.calls).toEqual(["hi beta"]);
  // SSE passes through the hub as a stream.
  const sse = await fetch(`${h.url}/a2a/beta/rest/message:stream`, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", accept: "text/event-stream" },
    body: JSON.stringify({ message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "stream beta" }] } }) });
  expect(sse.headers.get("content-type")).toContain("text/event-stream");
  expect(await sse.text()).toContain("beta: stream beta");

  expect((await fetch(`${h.url}/a2a/gamma/.well-known/agent-card.json`)).status).toBe(404);
  expect((await fetch(`${h.url}/a2a/alpha/main/.well-known/agent-card.json`)).status).toBe(404); // per-profile paths are gone
});

test("without --names every local instance that serves A2A is reachable by its instance id", async () => {
  const a = await instance("i-1");
  const h = await hub([a.info, { ...a.info, instanceId: "no-a2a", transportPorts: {} } as RuntimeInfo]);
  expect((await fetch(`${h.url}/a2a/i-1/.well-known/agent-card.json`)).status).toBe(200);
  expect((await fetch(`${h.url}/a2a/no-a2a/.well-known/agent-card.json`)).status).toBe(404);
  expect((await fetch(`${h.url}/.well-known/agent-card.json`)).status).toBe(404); // no default
});

test("to callers not on this machine the hub serves only instances with tokens, whatever it binds or fronts it; auth stays with the instance", async () => {
  const anon = await instance("anon");
  const locked = await instance("locked", { auth: { bearerTokens: [{ name: "peer", token: { env: "UQ_HUB_TOKEN" } }] } });
  // On loopback, behind a reverse proxy on this machine (a trusted proxy by default) that names the caller.
  const h = await hub([anon.info, locked.info]);
  const far = { "x-forwarded-for": "203.0.113.9" };
  const rpc = (name: string, headers: Record<string, string> = {}) => fetch(`${h.url}/a2a/${name}`, { method: "POST",
    headers: { "content-type": "application/json", "A2A-Version": "1.0", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "x" }] } } }) });
  expect((await fetch(`${h.url}/a2a/anon/.well-known/agent-card.json`, { headers: far })).status).toBe(404);
  expect((await rpc("anon", far)).status).toBe(404);
  expect((await rpc("anon", { forwarded: "for=unknown" })).status).toBe(404); // unknown is not here
  expect(anon.calls).toEqual([]);
  // A caller on this machine reaches it (the instance's own rule: unsigned callers here are let in).
  expect((await rpc("anon")).status).toBe(200);
  expect(anon.calls).toEqual(["x"]);
  expect((await fetch(`${h.url}/a2a/locked/.well-known/agent-card.json`, { headers: far })).status).toBe(200);
  const denied = await rpc("locked", far);
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toBe("Bearer");
  expect((await rpc("locked", { ...far, authorization: "Bearer hub-secret" })).status).toBe(200);
  expect(locked.calls).toEqual(["x"]);
  // Bound beyond loopback the rule is the same, and a caller's own X-Forwarded-For is not believed there.
  const open = await hub([anon.info], {}, "0.0.0.0");
  expect((await fetch(`${open.url.replace("0.0.0.0", "127.0.0.1")}/a2a/anon/.well-known/agent-card.json`)).status).toBe(200);
  expect((await fetch(`${open.url.replace("0.0.0.0", "127.0.0.1")}/a2a/anon/.well-known/agent-card.json`, { headers: far })).status).toBe(404);
});

test("an instance whose A2A port is bound to an address other than loopback is reached there", async () => {
  const a = await instance("bound", { host: "127.0.0.2", auth: { unsigned: "reject" } });
  expect(a.info.transportHosts).toEqual({ a2a: "127.0.0.2", "a2a-grpc": "127.0.0.2" });
  const h = await hub([a.info]);
  expect(await (await client(`${h.url}/a2a/bound`, "JSONRPC")).ask({ from: "tg:1", message: "there", hop: 1 })).toEqual({ ok: true, text: "bound: there" });
});

test("invalid names are refused", async () => {
  await expect(hub([], { names: { "a/b": "x" } })).rejects.toThrow(/not a valid name/);
});

test("gRPC through the hub: the card's GRPC interface is the hub's with tenant = name; the tenant routes; auth stays with the instance", async () => {
  const a = await instance("alpha");
  // trustLocal off: through the hub this test's client is on this machine, which beta does not take as a credential.
  const b = await instance("beta", { auth: { signed: "approve", trustLocal: false, bearerTokens: [{ name: "peer", token: { env: "UQ_HUB_TOKEN" } }] } });
  const h = await hub([a.info, b.info], { grpcPort: 0, grpcPublicHost: "127.0.0.1" });
  expect(h.grpcPort).toBeGreaterThan(0);
  const card = await (await fetch(`${h.url}/a2a/alpha/.well-known/agent-card.json`)).json() as { supportedInterfaces: { url: string; protocolBinding: string; tenant: string }[] };
  expect(card.supportedInterfaces.find((i) => i.protocolBinding === "GRPC")).toMatchObject({ url: `127.0.0.1:${h.grpcPort}`, tenant: "alpha" });

  // UniQlaw's own remote, preferring gRPC: it reads the hub's card and takes the tenant from its GRPC interface.
  const viaGrpc = await client(`${h.url}/a2a/alpha`, "GRPC");
  expect(await viaGrpc.ask({ from: "tg:1", message: "grpc alpha", hop: 1 })).toEqual({ ok: true, text: "alpha: grpc alpha" });
  expect(await viaGrpc.protocol()).toBe("GRPC");
  expect(a.calls).toEqual(["grpc alpha"]);
  expect((await (await client(`${h.url}/a2a/beta`, "GRPC")).ask({ from: "tg:1", message: "no token", hop: 1 })).ok).toBe(false);
  const withToken = await client(`${h.url}/a2a/beta`, "GRPC", { env: "UQ_HUB_TOKEN" });
  expect(await withToken.ask({ from: "tg:1", message: "with token", hop: 1 })).toEqual({ ok: true, text: "beta: with token" });
  expect(b.calls).toEqual(["with token"]);
});
