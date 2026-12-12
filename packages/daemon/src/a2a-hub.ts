// A2A front door for the UniQlaw instances on this machine (docs §20.3): one URL, one agent per path. `uniqlaw hub`
// runs it as its own process. Each instance stays a separate A2A server with its own tokens, sessions and MCP
// gateway; the hub only forwards JSON-RPC and REST under `/<name>/…` to that instance's A2A port (looked up in its
// runtime.json on every request, so a restarted instance with a new port is found) and rewrites the instance's
// Agent Card so its URLs point back through the hub.
//
// It adds no identity: `Authorization` is forwarded and checked by the instance. Beyond loopback it serves only
// instances whose card asks for a token, so an instance running in anonymous mode (loopback trust, docs §9) is never
// opened to the network by the hub.
import { resolve } from "node:path";
import type { Logger } from "@uniqlaw/core";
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
  log?: Logger;
  /** Tests: the instances to route to. */
  list?: () => RuntimeInfo[];
  fetcher?: typeof fetch;
}

const FORWARD_REQUEST = ["authorization", "content-type", "accept", "a2a-version", "a2a-extensions", "last-event-id"];
const FORWARD_RESPONSE = ["content-type", "cache-control", "www-authenticate", "a2a-version", "a2a-extensions"];
const NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;

export function startA2AHub(o: A2AHubOptions = {}): { port: number; url: string; stop(): void } {
  const host = o.host ?? "127.0.0.1";
  const open = !isLoopback(host);
  const list = o.list ?? listInstances;
  const fetcher = o.fetcher ?? fetch;
  for (const n of Object.keys(o.names ?? {})) if (!NAME.test(n)) throw new Error(`hub: "${n}" is not a valid name (letters, digits, . _ -)`);

  /** name → the instance's A2A base URL, now. */
  const routes = (): Map<string, string> => {
    const live = list().filter((r) => r.transportPorts?.a2a);
    const url = (r: RuntimeInfo) => `http://127.0.0.1:${r.transportPorts!.a2a}`;
    if (!o.names) return new Map(live.map((r) => [r.instanceId, url(r)]));
    const out = new Map<string, string>();
    for (const [name, ref] of Object.entries(o.names)) {
      const r = live.find((x) => x.instanceId === ref || resolve(x.projectDir) === resolve(ref));
      if (r) out.set(name, url(r));
    }
    return out;
  };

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
    // gRPC is not proxied: its interface is left out rather than pointing past the hub.
    card.supportedInterfaces = ifaces.filter((i) => i.protocolBinding === "JSONRPC" || i.protocolBinding === "HTTP+JSON")
      .map((i) => ({ ...i, url: i.protocolBinding === "JSONRPC" ? pub : `${pub}/rest`, tenant: "" }));
    return card;
  };

  /** Whether an instance may be reached through this hub (beyond loopback: only with tokens). */
  const allowed = async (name: string, target: string) => !open || !!(await cardOf(name, target));

  const handle = async (req: Request): Promise<Response> => {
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

  server = Bun.serve({ hostname: host, port: o.port ?? 0, idleTimeout: 255, fetch: handle });
  o.log?.info("a2a hub listening", { url: base(), open, names: o.names ? Object.keys(o.names) : "all local instances" });
  return { port: server.port!, url: base(), stop: () => server.stop(true) };
}
