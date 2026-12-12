// A2A front door for the UniQlaw instances on this machine (docs §20.3): one URL, one agent per path. `uniqlaw hub`
// runs it as its own process. Each instance stays a separate A2A server with its own tokens, sessions and MCP
// gateway; the hub only forwards JSON-RPC and REST under `/<name>/…` to that instance's A2A port (looked up in its
// runtime.json on every request, so a restarted instance with a new port is found) and rewrites the instance's
// Agent Card so its URLs point back through the hub. With `grpcPort`, gRPC too: one gRPC server for every instance,
// the request's `tenant` naming it (the rewritten card's GRPC interface carries `tenant = <name>`).
//
// It adds no identity: `Authorization` is forwarded and checked by the instance. Beyond loopback it serves only
// instances whose card asks for a token, so an instance running in anonymous mode (loopback trust, docs §9) is never
// opened to the network by the hub.
import { resolve } from "node:path";
import type { Logger } from "@uniqlaw/core";
import { startGrpcHub } from "@uniqlaw/transport-a2a";
import { listInstances, type RuntimeInfo } from "./instance.ts";
import { isLoopback } from "./api.ts";

export interface A2AHubOptions {
  host?: string;
  port?: number;
  /** Externally reachable base URL (behind a TLS proxy); default http://host:port. */
  publicUrl?: string;
  /** Public name → instance id or project directory. Default: every local instance that serves A2A, by instance id. */
  names?: Record<string, string>;
  /** The instance whose card the hub serves at its own root `/.well-known/agent-card.json`. */
  defaultName?: string;
  /** Also proxy gRPC on this port (0 = any free port); off when unset. */
  grpcPort?: number;
  /** Host in the card's GRPC URL (default: `host`, or publicUrl's host). */
  grpcPublicHost?: string;
  log?: Logger;
  /** Tests: the instances to route to. */
  list?: () => RuntimeInfo[];
  fetcher?: typeof fetch;
}

const FORWARD_REQUEST = ["authorization", "content-type", "accept", "a2a-version", "a2a-extensions", "last-event-id"];
const FORWARD_RESPONSE = ["content-type", "cache-control", "www-authenticate", "a2a-version", "a2a-extensions"];
const NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;

export async function startA2AHub(o: A2AHubOptions = {}): Promise<{ port: number; url: string; grpcPort?: number; stop(): void }> {
  const host = o.host ?? "127.0.0.1";
  const open = !isLoopback(host);
  const list = o.list ?? listInstances;
  const fetcher = o.fetcher ?? fetch;
  for (const n of Object.keys(o.names ?? {})) if (!NAME.test(n)) throw new Error(`hub: "${n}" is not a valid name (letters, digits, . _ -)`);

  /** name → the instance serving A2A, now. */
  const instances = (): Map<string, RuntimeInfo> => {
    const live = list().filter((r) => r.transportPorts?.a2a);
    if (!o.names) return new Map(live.map((r) => [r.instanceId, r]));
    const out = new Map<string, RuntimeInfo>();
    for (const [name, ref] of Object.entries(o.names)) {
      const r = live.find((x) => x.instanceId === ref || resolve(x.projectDir) === resolve(ref));
      if (r) out.set(name, r);
    }
    return out;
  };
  /** name → the instance's A2A base URL, now. */
  const routes = () => new Map([...instances()].map(([n, r]) => [n, `http://127.0.0.1:${r.transportPorts!.a2a}`]));
  let grpc: { port: number; stop(): void } | undefined;

  let server: ReturnType<typeof Bun.serve>;
  const base = () => (o.publicUrl ?? `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`).replace(/\/+$/, "");

  /** The instance's card with its URLs pointing at the hub; undefined when it can't be served here. */
  const cardOf = async (name: string, target: string): Promise<Record<string, unknown> | undefined> => {
    let card: Record<string, unknown>;
    try {
      const r = await fetcher(`${target}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return undefined;
      card = await r.json() as Record<string, unknown>;
    } catch { return undefined; }
    const tokens = Array.isArray(card.securityRequirements) && card.securityRequirements.length > 0;
    if (open && !tokens) return undefined;
    const pub = `${base()}/${encodeURIComponent(name)}`;
    const ifaces = (Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : []) as Record<string, unknown>[];
    // An instance's own GRPC interface points past the hub: replaced by the hub's (tenant = name), or left out.
    const out = ifaces.filter((i) => i.protocolBinding === "JSONRPC" || i.protocolBinding === "HTTP+JSON")
      .map((i) => ({ ...i, url: i.protocolBinding === "JSONRPC" ? pub : `${pub}/rest`, tenant: "" }));
    const g = ifaces.find((i) => i.protocolBinding === "GRPC");
    if (g && grpc) out.push({ ...g, url: `${grpcHost()}:${grpc.port}`, tenant: name });
    card.supportedInterfaces = out;
    return card;
  };

  /** Whether an instance may be reached through this hub (beyond loopback: only with tokens). */
  const allowed = async (name: string, target: string) => !open || !!(await cardOf(name, target));

  const handle = async (req: Request, from: string): Promise<Response> => {
    const url = new URL(req.url);
    const r = routes();
    if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") {
      const t = o.defaultName ? r.get(o.defaultName) : undefined;
      const card = t ? await cardOf(o.defaultName!, t) : undefined;
      return card ? Response.json(card, { headers: { "Cache-Control": "no-cache" } }) : new Response("not found", { status: 404 });
    }
    const m = url.pathname.match(/^\/([^/]+)(\/.*)?$/);
    const name = m ? decodeURIComponent(m[1]!) : undefined;
    const target = name ? r.get(name) : undefined;
    if (!name || !target) return new Response("not found", { status: 404 });
    const rest = m![2] ?? "/";
    if (req.method === "GET" && rest === "/.well-known/agent-card.json") {
      const card = await cardOf(name, target);
      return card ? Response.json(card, { headers: { "Cache-Control": "no-cache" } }) : new Response("not found", { status: 404 });
    }
    if (!(await allowed(name, target))) return new Response("not found", { status: 404 });
    const headers = new Headers();
    for (const h of FORWARD_REQUEST) { const v = req.headers.get(h); if (v !== null) headers.set(h, v); }
    // The instance sees the hub's loopback address: this says the caller is not on this machine (docs §20.5 trustLocal).
    headers.set("forwarded", `for="${from}"`);
    let res: Response;
    try {
      res = await fetcher(`${target}${rest}${url.search}`, {
        method: req.method, headers, signal: req.signal, redirect: "manual",
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: req.body, duplex: "half" }),
      } as RequestInit);
    } catch (e) {
      o.log?.warn("hub: instance unreachable", { name, e: String(e) });
      return new Response("bad gateway", { status: 502 });
    }
    const out = new Headers();
    for (const h of FORWARD_RESPONSE) { const v = res.headers.get(h); if (v !== null) out.set(h, v); }
    if (out.get("content-type")?.includes("text/event-stream")) out.set("X-Accel-Buffering", "no");
    return new Response(res.body, { status: res.status, headers: out });
  };

  const grpcHost = () => {
    const h = o.grpcPublicHost ?? (o.publicUrl ? new URL(o.publicUrl).hostname : host);
    return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  };

  server = Bun.serve({ hostname: host, port: o.port ?? 0, idleTimeout: 255, fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? "unknown") });
  if (o.grpcPort !== undefined) {
    try {
      grpc = await startGrpcHub({ host, port: o.grpcPort, route: async (name) => {
        const r = instances().get(name);
        const g = r?.transportPorts?.["a2a-grpc"];
        if (!r || !g) return undefined;
        // Same rule as HTTP: beyond loopback only instances that ask for a token.
        if (open && !(await allowed(name, `http://127.0.0.1:${r.transportPorts!.a2a}`))) return undefined;
        return `127.0.0.1:${g}`;
      } });
    } catch (e) { server.stop(true); throw e; }
  }
  o.log?.info("a2a hub listening", { url: base(), grpcPort: grpc?.port, open, names: o.names ? Object.keys(o.names) : "all local instances" });
  return { port: server.port!, url: base(), ...(grpc ? { grpcPort: grpc.port } : {}), stop: () => { server.stop(true); grpc?.stop(); } };
}
