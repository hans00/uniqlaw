// `uniqlaw hub` (docs §21): one place to manage and configure every UniQlaw instance. It serves the web console for
// all of them, with its own sign-in (device pairing, approved with `uniqlaw hub approve <code>` or from a browser
// already paired here), and proxies `/i/<instanceId>/api/*` to each: local instances with the machine's hub secret,
// remote ones with the device token they gave it when paired. It holds no agent and no session.
// Optionally (`a2a`) it is also an A2A front door, `/a2a/<name>/…` (docs §20.3), for instances whose A2A port should
// not be reachable directly. One hub per machine and user: its state is `<XDG_STATE_HOME>/uniqlaw/hub/`.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { ConsoleDevices, StateStore, type ConsoleDevice, type Logger } from "@uniqlaw/core";
import { consoleAssets } from "@uniqlaw/console";
import { claimsDir, isAlive, type RuntimeInfo } from "./instance.ts";
import { Hub, hubApi } from "./hub.ts";
import { startA2AProxy, type A2AHubOptions, type A2AProxy } from "./a2a-hub.ts";
import { DEVICE_COOKIE_AGE, PAGE_HEADERS, cookieOf, crossSiteRefusal, fromBrowser, isHttps, isLocalCaller, isLoopback } from "./api.ts";

/** Not `uq_dev`: cookies are per host, not per port, so a daemon's console on the same host would share it. */
const COOKIE = "uq_hub";
export const HUB_DEFAULT_PORT = 4180;

export const hubStateDir = () => join(claimsDir(), "..", "hub");
interface HubRuntime { pid: number; host: string; port: number; url: string; version: string; startedAt: number }
export function readHubRuntime(dir = hubStateDir()): HubRuntime | undefined {
  try { const r = JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")) as HubRuntime; return isAlive(r.pid) ? r : undefined; } catch { return undefined; }
}

export interface HubServerOptions {
  host?: string;
  port?: number;
  /** Base URL as browsers and A2A callers see it (behind a TLS proxy); default http://host:port. */
  publicUrl?: string;
  version: string;
  log: Logger;
  /** A2A through the hub; off when unset. */
  a2a?: Omit<A2AHubOptions, "host" | "base" | "log" | "list" | "fetcher">;
  /** Tests. */
  stateDir?: string;
  list?: () => RuntimeInfo[];
}

type Who = { kind: "device"; device: ConsoleDevice } | { kind: "local" };

export async function startHubServer(o: HubServerOptions): Promise<{ port: number; url: string; grpcPort?: number; stop(): void }> {
  const host = o.host ?? "127.0.0.1";
  const dir = o.stateDir ?? hubStateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const running = readHubRuntime(dir);
  if (running && running.pid !== process.pid) throw new Error(`a hub is already running (pid ${running.pid}, ${running.url})`);
  const store = new StateStore(join(dir, "state.db"));
  const devices = new ConsoleDevices({ store, log: o.log.child("devices") });
  const hub = new Hub({ stateDir: dir, name: hostname(), log: o.log.child("hub"), ...(o.list ? { list: o.list } : {}) });
  if (!isLoopback(host)) o.log.warn("hub: host is not loopback: put TLS in front of it, cookies and tokens travel in plain HTTP otherwise", { host });

  let server: ReturnType<typeof Bun.serve>;
  const base = () => (o.publicUrl ?? `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`).replace(/\/+$/, "");
  const json = (v: unknown, status = 200, headers?: Record<string, string>) => Response.json(v, { status, ...(headers ? { headers } : {}) });
  const peerOf = (req: Request) => server.requestIP(req)?.address;

  /** A paired browser (or script), or a non-browser caller on this machine (the CLI). */
  const identify = (req: Request): Who | undefined => {
    const h = req.headers.get("authorization");
    const bearer = h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
    for (const t of [bearer, cookieOf(req, COOKIE)]) {
      if (!t?.startsWith("uqd_")) continue;
      const ip = peerOf(req);
      const device = devices.verify(t, ip ? { ip } : undefined);
      if (device) return { kind: "device", device };
    }
    if (isLocalCaller(req, peerOf(req))) return { kind: "local" };
    return undefined;
  };
  const by = (w: Who) => (w.kind === "device" ? `device:${w.device.id}` : "cli");

  let a2a: A2AProxy | undefined;

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    // A2A: the instances check their callers themselves.
    const viaA2A = a2a ? await a2a.handle(req, peerOf(req) ?? "unknown") : undefined;
    if (viaA2A) return viaA2A;
    if ((req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/") && !path.startsWith("/i/")) {
      const asset = (await consoleAssets()).get(path === "/index.html" ? "/" : path);
      if (!asset) return new Response("not found", { status: 404 });
      return new Response(req.method === "HEAD" ? null : asset.body, { headers: { "content-type": asset.type,
        "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-store", ...PAGE_HEADERS,
        ...(asset.scriptHashes?.length ? { "content-security-policy": PAGE_HEADERS["content-security-policy"].replace("script-src 'self'", `script-src 'self' ${asset.scriptHashes.join(" ")}`) } : {}) } });
    }
    const proxied = path.match(/^\/i\/([\w-]{1,64})(\/api\/.*)$/);
    if (!path.startsWith("/api/") && !proxied) return json({ ok: false, error: "not found" }, 404);
    const refused = crossSiteRefusal(req);
    if (refused) return json({ ok: false, error: refused }, 403);

    // Pairing a new browser: the only routes open without credentials.
    if (req.method === "POST" && path === "/api/console/pair") {
      const b = (await req.json().catch(() => ({}))) as { name?: string };
      const ip = peerOf(req);
      try {
        const r = devices.request({ ...(typeof b.name === "string" ? { name: b.name } : {}), ...(ip ? { ip } : {}), ...(req.headers.get("user-agent") ? { userAgent: req.headers.get("user-agent")! } : {}) });
        o.log.info("hub: a browser asks to pair", { code: r.request.code, ip });
        return json({ ok: true, requestId: r.request.id, code: r.request.code, expiresAt: r.request.expiresAt, pollToken: r.pollToken });
      } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 429); }
    }
    if (req.method === "POST" && path === "/api/console/pair/poll") {
      const b = (await req.json().catch(() => ({}))) as { requestId?: string; pollToken?: string };
      if (typeof b.requestId !== "string" || typeof b.pollToken !== "string") return json({ ok: false, error: "requestId and pollToken are required" }, 400);
      const r = devices.poll(b.requestId, b.pollToken);
      if (r.status !== "approved") return json({ ok: true, ...r });
      const cookie = `${COOKIE}=${encodeURIComponent(r.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_AGE}${isHttps(req) ? "; Secure" : ""}`;
      return json({ ok: true, status: "approved", device: r.device, ...(fromBrowser(req) ? {} : { token: r.token }) }, 200, { "set-cookie": cookie });
    }

    const who = identify(req);
    if (!who) return json({ ok: false, error: "unauthorized", pair: true, hub: true }, 401);

    if (proxied) {
      const via = who.kind === "device" ? { id: who.device.id, name: who.device.name } : { id: "cli", name: "Hub (local)" };
      return hub.proxy(req, proxied[1]!, `${proxied[2]}${url.search}`, via);
    }
    if (req.method === "GET" && path === "/api/console/me") {
      return json({ ok: true, auth: who.kind, ...(who.kind === "device" ? { device: who.device } : {}), version: o.version, hub: true });
    }
    if (req.method === "POST" && path === "/api/console/logout") {
      if (who.kind === "device") devices.revoke(who.device.id);
      return new Response(JSON.stringify({ ok: true }), { headers: [["content-type", "application/json"], ["set-cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`]] });
    }
    if (req.method === "GET" && path === "/api/console/devices") {
      return json({ ok: true, pending: devices.pending(), devices: devices.list(), self: who.kind === "device" ? who.device.id : null });
    }
    if (req.method === "POST" && path === "/api/console/devices") {
      const b = (await req.json()) as { action?: "approve" | "deny" | "revoke" | "rename"; code?: string; id?: string; name?: string };
      try {
        switch (b.action) {
          case "approve": if (!b.code) break; { const d = devices.approve(b.code, by(who)); o.log.info("hub: browser paired", { id: d.id, by: by(who) }); return json({ ok: true, device: d }); }
          case "deny": if (!b.code) break; return json({ ok: true, request: devices.deny(b.code) });
          case "revoke": if (!b.id) break; return json({ ok: devices.revoke(b.id) });
          case "rename": { if (!b.id || !b.name) break; const d = devices.rename(b.id, b.name); return d ? json({ ok: true, device: d }) : json({ ok: false, error: "unknown device" }, 404); }
        }
      } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
      return json({ ok: false, error: "action approve|deny (code) or revoke|rename (id[, name]) is required" }, 400);
    }
    const h = await hubApi(req, url, hub, o.log, by(who));
    if (h) return h;
    // The hub has no agent of its own: every other page talks to a picked instance (/i/<id>/api/…).
    return json({ ok: false, error: "this is the hub: pick an instance (/i/<id>/api/…)", hub: true }, 404);
  };

  server = Bun.serve({ hostname: host, port: o.port ?? HUB_DEFAULT_PORT, idleTimeout: 0, fetch: handle });
  try {
    if (o.a2a) a2a = await startA2AProxy({ ...o.a2a, host, base, log: o.log.child("a2a"), ...(o.list ? { list: o.list } : {}) });
  } catch (e) { server.stop(true); store.close(); throw e; }
  const rt: HubRuntime = { pid: process.pid, host, port: server.port!, url: base(), version: o.version, startedAt: Date.now() };
  writeFileSync(join(dir, "runtime.json"), JSON.stringify(rt, null, 2), { mode: 0o600 });
  o.log.info("hub listening", { url: base(), a2a: !!a2a, grpcPort: a2a?.grpcPort });
  return { port: server.port!, url: base(), ...(a2a?.grpcPort ? { grpcPort: a2a.grpcPort } : {}), stop: () => {
    server.stop(true); a2a?.stop(); store.close();
    const f = join(dir, "runtime.json");
    if (existsSync(f) && readHubRuntime(dir)?.pid === process.pid) rmSync(f, { force: true });
  } };
}
