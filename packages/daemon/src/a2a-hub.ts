// A2A through the hub (docs §20.3, §21): optional (`uniqlaw hub --a2a`), for instances whose A2A port should not
// be reachable directly. One agent per path. Each instance stays a separate A2A server with its own keys, callers,
// sessions and MCP gateway; the hub only forwards JSON-RPC and REST under `/a2a/<name>/…` to that instance's A2A
// port (looked up in its runtime.json on every request, so a restarted instance with a new port is found) and
// rewrites the instance's Agent Card so its URLs point back through the hub. The hub announces nothing on the LAN. With `grpcPort`, gRPC too: one gRPC server for every instance,
// the request's `tenant` naming it (the rewritten card's GRPC interface carries `tenant = <name>`).
//
// It adds no identity: `Authorization` is forwarded and checked by the instance, with `Forwarded: for=` naming the
// caller (as the hub's trustedProxies resolve it). To a caller not on this machine it serves only instances whose card
// asks for a token, so an instance running in anonymous mode (loopback trust, docs §9) is never opened to the network
// by the hub, whatever host the hub binds or whichever proxy is in front of it.
import { resolve } from "node:path";
import { isLoopbackAddr, type Logger } from "@uniqlaw/core";
import { startGrpcHub } from "@uniqlaw/transport-a2a";
import { listInstances, transportAddr, type RuntimeInfo } from "./instance.ts";

export interface A2AHubOptions {
  /** The hub's listening host (gRPC binds it too). */
  host?: string;
  /** The hub's base URL as callers see it; cards point at `<base>/a2a/<name>`. */
  base: () => string;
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

export const A2A_PREFIX = "/a2a";

export interface A2AProxy {
  /** A request under /a2a/ (or the root card): its response; undefined = not an A2A path. `from` is the caller's
   *  address (behind a trusted proxy, the one it reports), undefined when unknown. */
  handle(req: Request, from: string | undefined): Promise<Response | undefined>;
  grpcPort?: number;
  stop(): void;
}

export async function startA2AProxy(o: A2AHubOptions): Promise<A2AProxy> {
  const host = o.host ?? "127.0.0.1";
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
  const routes = () => new Map([...instances()].map(([n, r]) => [n, `http://${transportAddr(r, "a2a")}`]));
  let grpc: { port: number; stop(): void } | undefined;

  const base = () => o.base().replace(/\/+$/, "");

  /** The instance's card with its URLs pointing at the hub; undefined when it can't be served here (`open`: to a
   *  caller not on this machine, only an instance that asks for a token). */
  const cardOf = async (name: string, target: string, open: boolean): Promise<Record<string, unknown> | undefined> => {
    let card: Record<string, unknown>;
    try {
      const r = await fetcher(`${target}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return undefined;
      card = await r.json() as Record<string, unknown>;
    } catch { return undefined; }
    const tokens = Array.isArray(card.securityRequirements) && card.securityRequirements.length > 0;
    if (open && !tokens) return undefined;
    const pub = `${base()}${A2A_PREFIX}/${encodeURIComponent(name)}`;
    const ifaces = (Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : []) as Record<string, unknown>[];
    // An instance's own GRPC interface points past the hub: replaced by the hub's (tenant = name), or left out.
    const out = ifaces.filter((i) => i.protocolBinding === "JSONRPC" || i.protocolBinding === "HTTP+JSON")
      .map((i) => ({ ...i, url: i.protocolBinding === "JSONRPC" ? pub : `${pub}/rest`, tenant: "" }));
    const g = ifaces.find((i) => i.protocolBinding === "GRPC");
    if (g && grpc) out.push({ ...g, url: `${grpcHost()}:${grpc.port}`, tenant: name });
    card.supportedInterfaces = out;
    return card;
  };

  /** Whether an instance may be reached through this hub by this caller. */
  const allowed = async (name: string, target: string, open: boolean) => !open || !!(await cardOf(name, target, open));

  const handle = async (req: Request, from: string | undefined): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const open = !isLoopbackAddr(from);
    const atRoot = req.method === "GET" && url.pathname === "/.well-known/agent-card.json";
    if (!atRoot && url.pathname !== A2A_PREFIX && !url.pathname.startsWith(`${A2A_PREFIX}/`)) return undefined;
    const r = routes();
    if (atRoot) {
      const t = o.defaultName ? r.get(o.defaultName) : undefined;
      const card = t ? await cardOf(o.defaultName!, t, open) : undefined;
      return card ? Response.json(card, { headers: { "Cache-Control": "no-cache" } }) : new Response("not found", { status: 404 });
    }
    const m = url.pathname.slice(A2A_PREFIX.length).match(/^\/([^/]+)(\/.*)?$/);
    const name = m ? decodeURIComponent(m[1]!) : undefined;
    const target = name ? r.get(name) : undefined;
    if (!name || !target) return new Response("not found", { status: 404 });
    const rest = m![2] ?? "/";
    if (req.method === "GET" && rest === "/.well-known/agent-card.json") {
      const card = await cardOf(name, target, open);
      return card ? Response.json(card, { headers: { "Cache-Control": "no-cache" } }) : new Response("not found", { status: 404 });
    }
    if (!(await allowed(name, target, open))) return new Response("not found", { status: 404 });
    const headers = new Headers();
    for (const h of FORWARD_REQUEST) { const v = req.headers.get(h); if (v !== null) headers.set(h, v); }
    // The instance sees the hub's loopback address: this names the caller (docs §20.5 trustLocal); the hub is on
    // loopback, one of the instance's trusted proxies by default.
    headers.set("forwarded", `for="${from && from.includes(":") ? `[${from}]` : from ?? "unknown"}"`);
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
    const h = o.grpcPublicHost ?? new URL(base()).hostname;
    return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  };

  if (o.grpcPort !== undefined) {
    try {
      grpc = await startGrpcHub({ host, port: o.grpcPort, route: async (name, peer) => {
        const r = instances().get(name);
        const g = r ? transportAddr(r, "a2a-grpc") : undefined;
        if (!r || !g) return undefined;
        // Same rule as HTTP: to a caller not on this machine, only instances that ask for a token.
        if (!(await allowed(name, `http://${transportAddr(r, "a2a")}`, !isLoopbackAddr(peer)))) return undefined;
        return g;
      } });
    } catch (e) { throw new Error(`hub: gRPC: ${e instanceof Error ? e.message : String(e)}`); }
  }
  o.log?.info("A2A through the hub", { at: `${base()}${A2A_PREFIX}/<name>`, grpcPort: grpc?.port, names: o.names ? Object.keys(o.names) : "all local instances" });
  return { handle, ...(grpc ? { grpcPort: grpc.port } : {}), stop: () => { grpc?.stop(); } };
}
