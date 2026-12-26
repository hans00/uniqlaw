// `uniqlaw hub` (docs §21): one place to manage and configure every UniQlaw instance. It serves the web console for
// all of them, with its own sign-in (device pairing, approved with `uniqlaw hub approve <code>` or from a browser
// already paired here; the CLI proves itself with the token in the hub's runtime.json, readable by this user only), and proxies `/i/<instanceId>/api/*` to each: local instances with the machine's hub secret,
// remote ones with the device token they gave it when paired. It holds no agent and no session.
// Optionally (`a2a`) it is also an A2A front door, `/a2a/<name>/…` (docs §20.3), for instances whose A2A port should
// not be reachable directly. One hub per machine and user: its state is `<XDG_STATE_HOME>/uniqlaw/hub/`.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { ConsoleDevices, DEFAULT_TRUSTED_PROXIES, StateStore, clientAddress, trustedProxyMatcher, type ConsoleDevice, type Logger } from "@uniqlaw/core";
import { consoleAssets } from "@uniqlaw/console";
import { isAlive, type RuntimeInfo } from "./instance.ts";
import { Hub, hubApi, hubStateDir } from "./hub.ts";
import { startA2AProxy, type A2AHubOptions, type A2AProxy } from "./a2a-hub.ts";
import { viewPath } from "@uniqlaw/apps";
import { DEVICE_COOKIE_AGE, PAGE_HEADERS, cookieOf, crossSiteRefusal, fromBrowser, isHttps, isLoopback } from "./api.ts";

/** Not `uq_dev`: cookies are per host, not per port, so a daemon's console on the same host would share it. */
const COOKIE = "uq_hub";
export const HUB_DEFAULT_PORT = 4180;

/** runtime.json (0600): where the hub is, and `token`, the CLI's credential (whoever can read the file is its user). */
export interface HubRuntime { pid: number; host: string; port: number; url: string; version: string; startedAt: number; token: string }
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
  /** Reverse proxies whose Forwarded / X-Forwarded-For / X-Real-IP name the caller (default: loopback). */
  trustedProxies?: string[];
  /** A2A through the hub; off when unset. */
  a2a?: Omit<A2AHubOptions, "host" | "base" | "log" | "list" | "fetcher">;
  /** Tests. */
  stateDir?: string;
  list?: () => RuntimeInfo[];
}

/** A WebSocket relayed to an instance (a computer's link, docs §18; a viewer of a desktop's screen, §18.6): the
 *  caller's socket and the one to the instance. */
interface LinkPipe { up: WebSocket; client?: ServerWebSocket<LinkPipe>; early: (string | ArrayBuffer)[]; upClosed?: { code: number; reason: string } }
/** Paths a computer uses on its instance (docs §18): open here without the hub's sign-in, since the instance checks
 *  them (pairing needs its operator's approval; the link and model calls its `uqn_` token). */
const NODE_PATH = /^\/api\/nodes\/(pair|pair\/poll|link|screen\/[\w-]{32,64}|model\/.+)$/;
/** close() accepts 1000 and 3000–4999 only; anything else (1001, 1006 …) goes on as a plain close. */
const closeCode = (c: number) => (c === 1000 || (c >= 3000 && c <= 4999) ? c : 1000);
const LINK_OPEN_MS = 10_000;

/** A paired browser (or script), or the CLI (runtime.json's token). */
type Who = { kind: "device"; device: ConsoleDevice } | { kind: "cli" };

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
  const trusted = trustedProxyMatcher(o.trustedProxies ?? DEFAULT_TRUSTED_PROXIES);
  /** The caller's address (behind a trusted proxy: the one it reports). */
  const peerOf = (req: Request) => clientAddress(server.requestIP(req)?.address, (h) => req.headers.get(h), trusted);
  // Being on this machine proves nothing (other users' processes are too): the CLI reads this from runtime.json.
  const cliToken = `uqh_${randomBytes(32).toString("base64url")}`;
  const isCli = (t: string | undefined) => {
    if (!t) return false;
    const a = Buffer.from(t), b = Buffer.from(cliToken);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const identify = (req: Request): Who | undefined => {
    const h = req.headers.get("authorization");
    const bearer = h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
    if (isCli(bearer)) return { kind: "cli" };
    for (const t of [bearer, cookieOf(req, COOKIE)]) {
      if (!t?.startsWith("uqd_")) continue;
      const ip = peerOf(req);
      const device = devices.verify(t, ip ? { ip } : undefined);
      if (device) return { kind: "device", device };
    }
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
    // An HTML app's own files (docs §23): the ticket in the address is the right to read them, the page asks from an
    // origin of its own and sends no cookie. So: before the cross-site check, and without signing in.
    if (proxied && (req.method === "GET" || req.method === "HEAD") && viewPath(proxied[2]!)) {
      const host = req.headers.get("host");
      if (!host) return new Response("not found", { status: 404 });
      return hub.view(req, proxied[1]!, proxied[2]!, `${host}/i/${proxied[1]}`);
    }
    const refused = crossSiteRefusal(req);
    if (refused) return json({ ok: false, error: refused }, 403);

    // A computer pairing with, linking to or calling models through an instance (docs §18): its own credentials.
    if (proxied && NODE_PATH.test(proxied[2]!)) {
      if (proxied[2] === "/api/nodes/link" || proxied[2]!.startsWith("/api/nodes/screen/")) {
        const ip = peerOf(req);
        return linkThrough(req, proxied[1]!, () => ({ url: `${hub.nodeBase(proxied[1]!)}${proxied[2]}`, headers: { authorization: req.headers.get("authorization") ?? "", ...(ip ? { "x-forwarded-for": ip } : {}) } }),
          "the link or can't be reached (pair this computer again if it keeps failing)");
      }
      return hub.nodeForward(req, proxied[1]!, `${proxied[2]}${url.search}`, peerOf(req));
    }
    // A computer given the hub's own address: it pairs with an instance, whose address the Computers page shows.
    // The list of instances is not open here (it would show their names to anyone who reaches the hub).
    if (NODE_PATH.test(path)) {
      return json({ ok: false, hub: true, error: "this address is a UniQlaw hub, not an instance: open the hub in a browser, pick the instance on its Computers page and use the address shown there (…/i/<instance>)" }, 404);
    }

    // Pairing a new browser: the only routes open without credentials.
    if (req.method === "POST" && path === "/api/console/pair") {
      const b = (await req.json().catch(() => ({}))) as { name?: string; phone?: boolean };
      const ip = peerOf(req);
      try {
        const r = devices.request({ ...(b.phone === true ? { phone: true } : {}), ...(typeof b.name === "string" ? { name: b.name } : {}), ...(ip ? { ip } : {}), ...(req.headers.get("user-agent") ? { userAgent: req.headers.get("user-agent")! } : {}) });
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
    const via = who.kind === "device" ? { id: who.device.id, name: who.device.name } : { id: "cli", name: "Hub (local)" };

    if (proxied) {
      if (proxied[2] === "/api/computer/screen") return linkThrough(req, proxied[1]!, () => hub.socketTo(proxied[1]!, `${proxied[2]}${url.search}`, via), "to show the screen, or can't be reached");
      return hub.proxy(req, proxied[1]!, `${proxied[2]}${url.search}`, via);
    }
    if (req.method === "GET" && path === "/api/console/me") {
      return json({ ok: true, auth: who.kind === "cli" ? "local" : who.kind, ...(who.kind === "device" ? { device: who.device } : {}), version: o.version, hub: true });
    }
    if (req.method === "POST" && path === "/api/console/logout") {
      if (who.kind === "device") { devices.revoke(who.device.id); void hub.forgetPhone(who.device.id); }
      return new Response(JSON.stringify({ ok: true }), { headers: [["content-type", "application/json"], ["set-cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`]] });
    }
    if (req.method === "POST" && path === "/api/console/cookie") {
      const token = req.headers.get("authorization")?.slice(7).trim();
      if (who.kind !== "device" || !token?.startsWith("uqd_")) return json({ ok: false, error: "only a paired device, with its token" }, 403);
      return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_AGE}${isHttps(req) ? "; Secure" : ""}` });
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
          case "revoke": if (!b.id) break; void hub.forgetPhone(b.id); return json({ ok: devices.revoke(b.id) });
          case "rename": { if (!b.id || !b.name) break; const d = devices.rename(b.id, b.name); return d ? json({ ok: true, device: d }) : json({ ok: false, error: "unknown device" }, 404); }
        }
      } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
      return json({ ok: false, error: "action approve|deny (code) or revoke|rename (id[, name]) is required" }, 400);
    }
    const h = await hubApi(req, url, hub, o.log, by(who), via);
    if (h) return h;
    // The hub has no agent of its own: every other page talks to a picked instance (/i/<id>/api/…).
    return json({ ok: false, error: "this is the hub: pick an instance (/i/<id>/api/…)", hub: true }, 404);
  };

  /** The socket to the instance opens first (with the computer's token, or the hub's for a browser signed in here), so a refusal is an
   *  HTTP error here as it would be there; then frames go both ways untouched, and either side's close closes the
   *  other with its code (4003, "pair again", included). */
  const linkThrough = async (req: Request, id: string, target: () => { url: string; headers: Record<string, string> }, refused: string): Promise<Response> => {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
    let to: ReturnType<typeof target>;
    try { to = target(); } catch { return json({ ok: false, error: `unknown instance ${id}` }, 404); }
    const u = new URL(to.url);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    const up = new WebSocket(u.toString(), { headers: to.headers } as unknown as string[]);
    up.binaryType = "arraybuffer";
    const pipe: LinkPipe = { up, early: [] };
    const opened = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), LINK_OPEN_MS);
      up.onopen = () => { clearTimeout(t); resolve(true); };
      up.onerror = () => { clearTimeout(t); resolve(false); };
      up.onclose = () => { clearTimeout(t); resolve(false); };
    });
    if (!opened) {
      try { up.close(); } catch { /* never opened */ }
      return json({ ok: false, error: `instance ${id} refused ${refused}` }, 502);
    }
    up.onmessage = (e) => { const d = e.data as string | ArrayBuffer; if (pipe.client) pipe.client.send(d); else pipe.early.push(d); };
    up.onclose = (e) => { pipe.upClosed = { code: e.code, reason: e.reason }; pipe.client?.close(closeCode(e.code), e.reason); };
    if (server.upgrade(req, { data: pipe })) return undefined as unknown as Response;
    up.close();
    return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
  };

  server = Bun.serve<LinkPipe, never>({ hostname: host, port: o.port ?? HUB_DEFAULT_PORT, idleTimeout: 0, fetch: handle,
    // As the instance's own link endpoint: frames up to 8 MB (send_file chunks), pings keep idle links open.
    websocket: { maxPayloadLength: 8 * 1024 * 1024, idleTimeout: 120, sendPings: true,
      open(ws) {
        ws.data.client = ws;
        for (const d of ws.data.early.splice(0)) ws.send(d);
        if (ws.data.upClosed) ws.close(closeCode(ws.data.upClosed.code), ws.data.upClosed.reason);
      },
      message(ws, m) { if (ws.data.up.readyState === WebSocket.OPEN) ws.data.up.send(m); },
      close(ws, code, reason) { try { ws.data.up.close(closeCode(code), reason); } catch { /* already closed */ } },
    } });
  try {
    if (o.a2a) a2a = await startA2AProxy({ ...o.a2a, host, base, log: o.log.child("a2a"), ...(o.list ? { list: o.list } : {}) });
  } catch (e) { server.stop(true); store.close(); throw e; }
  const rt: HubRuntime = { pid: process.pid, host, port: server.port!, url: base(), version: o.version, startedAt: Date.now(), token: cliToken };
  const rtFile = join(dir, "runtime.json");
  rmSync(rtFile, { force: true }); // created anew, so it is 0600 whatever an old one was
  writeFileSync(rtFile, JSON.stringify(rt, null, 2), { mode: 0o600, flag: "wx" });
  chmodSync(dir, 0o700);
  o.log.info("hub listening", { url: base(), a2a: !!a2a, grpcPort: a2a?.grpcPort });
  return { port: server.port!, url: base(), ...(a2a?.grpcPort ? { grpcPort: a2a.grpcPort } : {}), stop: () => {
    server.stop(true); a2a?.stop(); store.close();
    const f = join(dir, "runtime.json");
    if (existsSync(f) && readHubRuntime(dir)?.pid === process.pid) rmSync(f, { force: true });
  } };
}
