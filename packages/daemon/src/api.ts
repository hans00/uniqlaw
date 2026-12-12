// Local HTTP API + web console. 127.0.0.1 by default. Who may call it (docs §17):
//  - admin: web.token (Bearer or `uq_token` cookie);
//  - device: a paired browser (`uq_dev` cookie, or Bearer uqd_…);
//  - local: without web.token, a non-browser caller on loopback (the CLI, curl) — web.localTrust.
// Browser requests from another origin are refused before auth (CSRF). /api/send and /api/trigger stay v2-compatible.
import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync, openSync, readSync, closeSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseWhen, themeSchema, type ChannelManager, type ConsoleDevice, type Logger, type RestartCoordinator, type RestartKind, type RuntimeEvent, type StateStore } from "@uniqlaw/core";
import { defaultJobTarget, deleteJob, isValidCron, isValidJobName, loadJobs, nextMatch, saveJob, type Job } from "@uniqlaw/scheduler";
import { consoleAssets } from "@uniqlaw/console";
import { avatarImage, loadIdentity, type IdentityFields } from "./identity.ts";
import { HUB_HEADER, VIA_ID_HEADER, VIA_NAME_HEADER, isHubSecret, type Hub } from "./hub.ts";
import type { NodeHub, NodeSocketData } from "./nodes.ts";
import type { NodeUplink } from "./node-uplink.ts";
import type { NodePairing } from "./node-pair.ts";
import { MASK, maskSettings, readSettingsFile, readSettingsHistory, riskyChanges, settingsHistory, unmaskSettings, validateSettings, writeSettingsFile, type SchemaCheck } from "./settings-file.ts";

export interface ApiOptions {
  manager: ChannelManager;
  /** This instance's id (sent with /api/console/me; the hub keys instances by it). */
  instanceId?: string;
  /** Console hub (docs §17 M4): proxies /i/<instanceId>/api/* to other instances. */
  hub?: Hub;
  /** Paired computers (docs §18): their link (`/api/nodes/link`, a WebSocket) and pairing. */
  nodes?: NodeHub;
  /** This instance as a computer node: its Connect / Disconnect switch, kill switch and local approvals
   *  (`/api/node`, operators only: the CLI on this machine, a paired console, later the tray). */
  uplink?: () => NodeUplink | undefined;
  /** First run of a computer (the desktop app): pairing it from here (`/api/node` action "pair"). */
  pairing?: NodePairing;
  /** A paired computer's model calls (docs §18.5): `/api/nodes/model/<api>/…`, node token required. */
  modelProxy?: (req: Request, rest: string, deviceId: string) => Promise<Response>;
  /** Graceful restart / reload (POST /api/restart, /api/reload). */
  restart?: RestartCoordinator;
  /** Gateway token → session (lets a caller prove it speaks for a session without web.token). */
  sessionForToken?: (token: string) => string | undefined;
  store: StateStore;
  host: string;
  port: number;
  log: Logger;
  version: string;
  /** Resolved web.token (admin secret; optional). */
  token?: string;
  /** web.localTrust: without a token, trust non-browser loopback callers (default true). */
  localTrust?: boolean;
  logFile: string;
  /** Absolute cron jobs dir. */
  jobsDir: string;
  timezone: string;
  /** Run a cron job now (POST /api/jobs/<name>/run) and when each last ran. */
  runJob?: (name: string) => Promise<void>;
  jobLastRun?: (name: string) => number | undefined;
  /** Dreaming schedule, last sweep and what the next one would look at (Dreams page). Never runs a sweep. */
  dreamStatus?: () => unknown;
  /** Project directory (identity file and avatar). */
  projectDir?: string;
  /** `.uniqlaw` (settings.json and its .history/): enables the settings editor. */
  stateDir?: string;
  /** URLs other agents reach this instance at (A2A), sent with /api/identity. */
  endpoints?: () => string[];
  /** JSON Schema of settings.json (settings form) and of one plugin's config (loaded on demand). */
  settingsSchema?: () => unknown;
  pluginSchema?: (name: string, cfg: Record<string, unknown>) => Promise<unknown>;
  /** Built-in plugin names (the settings form offers them). */
  builtinPlugins?: string[];
  /** Validate one plugin's config with its own schema (settings editor). */
  checkPlugin?: SchemaCheck;
  /** Absolute memory dir (DREAMS.md, MEMORY.md, .history/): enables the dreams view. */
  memoryDir?: string;
  /** The dreaming plugin is loaded (a real sweep can run; dry runs work without it). */
  dreamingEnabled?: boolean;
}

/** The agent's identity as saved now (settings.json `identity` over the identity prompt file). */
export function identityFrom(projectDir: string | undefined, stateDir: string | undefined) {
  let raw: { identity?: IdentityFields & { file?: string }; prompts?: { files?: string[] } } = {};
  try { if (stateDir) raw = readSettingsFile(stateDir).raw as typeof raw; } catch { /* no settings file */ }
  const files = Array.isArray(raw.prompts?.files) ? raw.prompts.files : ["prompts/IDENTITY.md"];
  return projectDir ? loadIdentity(projectDir, files, raw.identity) : { source: {} };
}

/** Internal sessions UniQlaw runs itself (the dreaming sweep): hidden from the console, no messages from it. */
export const SYSTEM_SESSIONS = new Set(["dream"]);

/** web.theme as saved in settings.json (so a new default shows without a reload); defaults when unreadable. */
function themeFrom(stateDir: string | undefined) {
  try {
    const web = stateDir ? (readSettingsFile(stateDir).raw.web as { theme?: unknown } | undefined) : undefined;
    const t = themeSchema.safeParse(web?.theme ?? {});
    if (t.success) return t.data;
  } catch { /* no settings file */ }
  return themeSchema.parse({});
}

function readTail(path: string, max = 256 * 1024): string {
  if (!existsSync(path)) return "";
  const t = readFileSync(path, "utf8");
  return t.length > max ? t.slice(-max) : t;
}

const PAGE_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
};

export function isLoopback(host: string) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.") || host === "::ffff:127.0.0.1" || host.startsWith("::ffff:127.");
}

/** "hub": another local instance's console, proving itself with the machine's hub secret; `via` names who it acts
 *  for there (a label, not a credential). */
export type Principal = { kind: "admin" } | { kind: "device"; device: ConsoleDevice } | { kind: "local" } | { kind: "hub"; via: { id: string; name: string } };

/** Hostname of a Host header value ("[::1]:80" → "::1"). */
export function hostnameOf(host: string): string {
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (m) return m[1]!;
  const i = host.lastIndexOf(":");
  return (i > -1 && host.indexOf(":") === i ? host.slice(0, i) : host).toLowerCase();
}

/** Signs that a browser sent the request (they always add these to fetch / form / navigation requests). */
export function fromBrowser(req: Request) {
  return req.headers.has("origin") || req.headers.has("sec-fetch-site") || req.headers.has("sec-fetch-mode");
}

/** Refuse browser requests from another site (CSRF): Origin must match Host, and Sec-Fetch-Site must not be
 *  cross-site. Writes from a browser must be JSON (a form post can't set that without a CORS preflight). */
export function crossSiteRefusal(req: Request): string | undefined {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (origin) {
    let o: URL;
    try { o = new URL(origin); } catch { return "bad Origin"; }
    if (!host || o.host !== host) return "cross-origin request refused";
  }
  if (req.headers.get("sec-fetch-site") === "cross-site") return "cross-site request refused";
  if (req.method !== "GET" && req.method !== "HEAD" && fromBrowser(req) && !(req.headers.get("content-type") ?? "").startsWith("application/json")) {
    return "browser writes must be application/json";
  }
  return undefined;
}

const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

/** A non-browser caller on this machine, talking to us directly (not through a proxy, not via a rebound name). */
export function isLocalCaller(req: Request, peer: string | undefined) {
  if (!peer || !isLoopback(peer)) return false;
  if (fromBrowser(req)) return false;
  if (PROXY_HEADERS.some((h) => req.headers.has(h))) return false;
  const host = req.headers.get("host");
  return !host || isLoopback(hostnameOf(host));
}

function cookieOf(req: Request, name: string): string | undefined {
  for (const c of (req.headers.get("cookie") ?? "").split(/;\s*/)) {
    const i = c.indexOf("=");
    if (i > 0 && c.slice(0, i) === name) { try { return decodeURIComponent(c.slice(i + 1)); } catch { return undefined; } }
  }
  return undefined;
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const isHttps = (req: Request) => new URL(req.url).protocol === "https:";
const DEVICE_COOKIE_AGE = 400 * 24 * 3600; // browsers cap cookie lifetime at 400 days

/** Last `n` lines of a file without reading it all. */
export function tailFile(path: string, n: number): string[] {
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  const chunk = Math.min(size, Math.max(64 * 1024, n * 400));
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(chunk);
    readSync(fd, buf, 0, chunk, size - chunk);
    const lines = buf.toString("utf8").split("\n");
    if (chunk < size) lines.shift(); // partial first line
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-n);
  } finally { closeSync(fd); }
}

export function startApi(o: ApiOptions) {
  const { manager, store, log } = o;
  const devices = manager.consoleDevices;
  const localTrust = o.localTrust ?? true;
  if (!isLoopback(o.host)) {
    log.warn("web.host is not loopback: browsers must pair (or use web.token); put TLS in front of it, cookies and tokens travel in plain HTTP otherwise", { host: o.host });
  }
  const json = (v: unknown, status = 200, headers?: Record<string, string>) => Response.json(v, { status, ...(headers ? { headers } : {}) });

  let server: ReturnType<typeof Bun.serve>;
  const peerOf = (req: Request) => server?.requestIP(req)?.address;

  /** Who is calling, or undefined. */
  const identify = (req: Request): Principal | undefined => {
    const h = req.headers.get("authorization");
    const bearer = h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
    if (o.token && ((bearer && safeEqual(bearer, o.token)) || safeEqual(cookieOf(req, "uq_token") ?? "", o.token))) return { kind: "admin" };
    if (isHubSecret(req.headers.get(HUB_HEADER))) {
      const label = (v: string | null, max: number) => (v ?? "").replace(/[^\w .:@()-]/g, "").slice(0, max) || "unknown";
      let name = req.headers.get(VIA_NAME_HEADER);
      try { name = name ? decodeURIComponent(name) : name; } catch { /* keep raw */ }
      return { kind: "hub", via: { id: label(req.headers.get(VIA_ID_HEADER), 64), name: label(name, 64) } };
    }
    for (const t of [bearer, cookieOf(req, "uq_dev")]) {
      if (!t?.startsWith("uqd_")) continue;
      const ip = peerOf(req);
      const device = devices.verify(t, ip ? { ip } : undefined);
      if (device) return { kind: "device", device };
    }
    if (!o.token && localTrust && isLocalCaller(req, peerOf(req))) return { kind: "local" };
    return undefined;
  };
  const approver = (p: Principal, label?: string) => p.kind === "device" ? `device:${p.device.id}` : p.kind === "admin" ? "admin" : p.kind === "hub" ? `hub:${p.via.id}` : (label && /^[\w.:@-]{1,64}$/.test(label) ? label : "local");

  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();
  const pictures = new Map<string, { at: number; img: { body: Uint8Array; type: string } | null }>();
  /** Merged streams (/api/hub/events) that include this instance: its events, tagged with its id. */
  const fleetClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const onEvent = (ev: RuntimeEvent) => {
    const frame = enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    for (const c of sseClients) { try { c.enqueue(frame); } catch { sseClients.delete(c); } }
    if (fleetClients.size) {
      const tagged = enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify({ ...ev, instance: o.instanceId ?? "self" })}\n\n`);
      for (const c of fleetClients) { try { c.enqueue(tagged); } catch { fleetClients.delete(c); } }
    }
  };
  manager.events.on("event", onEvent);
  const keepAlive = setInterval(() => { for (const set of [sseClients, fleetClients]) for (const c of set) { try { c.enqueue(enc.encode(": ping\n\n")); } catch { set.delete(c); } } }, 20_000);

  /** Who asked for a restart. Naming a session (it gets the notice turn, routed to its chat) needs proof: web.token
   *  was presented, or the session's own gateway token (0600 in .uniqlaw/gateway.json, which the CLI reads). Any
   *  other caller of a tokenless loopback API is just "api". Labels that aren't sessions (cli, …) are kept. */
  const requesterOf = (who: Principal, b: { from?: string; fromLabel?: string; fromToken?: string }): string => {
    const name = (b.from || b.fromLabel || "").trim();
    if (!name) return "api";
    const isSession = !!store.getSession(name) || manager.runtimes.has(name);
    if (!isSession) return /^[\w.:@-]{1,64}$/.test(name) && name !== "api" ? name : "api";
    if (who.kind !== "local") return name; // web.token or a paired device: an operator
    return b.fromToken && o.sessionForToken?.(b.fromToken) === name ? name : "api";
  };

  // role: what the console groups sessions by. channel = a chat; job = cron jobs / heartbeat (no chat of its own).
  // System sessions (the dreaming sweep's) are not listed and take no console messages.
  const agentsDetail = () => {
    const chats = new Map(store.listChats().map((c) => [c.channelKey, c]));
    return manager.listAgents().filter((a) => !SYSTEM_SESSIONS.has(a.name)).map((a) => {
      const row = store.getSession(a.name);
      const lastTarget = row?.lastTarget ? JSON.parse(row.lastTarget) as { platform: string; chatId: string } : null;
      const role = a.kind === "chat" ? "channel" : a.kind === "internal" ? "job" : a.kind;
      const chat = chats.get(a.name) ?? (lastTarget ? [...chats.values()].find((c) => c.platform === lastTarget.platform && c.chatId === lastTarget.chatId) : undefined);
      return { ...a, role, ...(chat ? { chat } : {}), providerSessionId: row?.providerSessionId ?? null, lastTarget,
        pending: row ? store.countPending(a.name) : 0, createdAt: row?.createdAt ?? null };
    });
  };

  try {
    server = Bun.serve<NodeSocketData>({
      hostname: o.host, port: o.port, idleTimeout: 0,
      // Only computer nodes use WebSockets (docs §18.1); a socket exists only after the token check below.
      websocket: { idleTimeout: 120, sendPings: true, maxPayloadLength: 8 * 1024 * 1024,
        open: (ws) => o.nodes?.websocket.open(ws), message: (ws, m) => o.nodes?.websocket.message(ws, m), close: (ws) => o.nodes?.websocket.close(ws) },
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        try {
          // The app shell is public (it holds no data; without a device it shows the pairing screen).
          if ((req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/") && !path.startsWith("/i/")) {
            // Admin login: /?token=<web.token> sets the cookie.
            const qt = url.searchParams.get("token");
            if (path === "/" && o.token && qt && safeEqual(qt, o.token)) {
              return new Response(null, { status: 302, headers: { location: "/", "set-cookie": `uq_token=${encodeURIComponent(o.token)}; HttpOnly; SameSite=Strict; Path=/${isHttps(req) ? "; Secure" : ""}` } });
            }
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
          // ── computer nodes (docs §18): pairing is open like the console's; the link needs a node token, checked
          // before the upgrade. No browser ever gets here (Origin refused): tokenless local trust does not apply. ──
          if (path.startsWith("/api/nodes/model/")) {
            if (!o.nodes || !o.modelProxy) return json({ ok: false, error: "computer nodes are not available in this daemon" }, 404);
            if (fromBrowser(req)) return json({ ok: false, error: "not from a browser" }, 403);
            const h = req.headers.get("authorization");
            const dev = h?.startsWith("Bearer ") ? o.nodes.verify(h.slice(7).trim(), peerOf(req)) : undefined;
            if (!dev) return json({ type: "error", error: { type: "authentication_error", message: "unknown computer: pair it again (`uniqlaw node pair <url>`)" } }, 401);
            return o.modelProxy(req, path.slice("/api/nodes/model/".length), dev.id);
          }
          if (path.startsWith("/api/nodes/") && (path === "/api/nodes/link" || path.startsWith("/api/nodes/pair"))) {
            if (!o.nodes) return json({ ok: false, error: "computer nodes are not available in this daemon" }, 404);
            if (fromBrowser(req)) return json({ ok: false, error: "computers pair with `uniqlaw node pair`, not from a browser" }, 403);
            const ip = peerOf(req);
            if (path === "/api/nodes/link") {
              const h = req.headers.get("authorization");
              const dev = h?.startsWith("Bearer ") ? o.nodes.verify(h.slice(7).trim(), ip) : undefined;
              if (!dev) return json({ ok: false, error: "unauthorized: pair this computer again (`uniqlaw node pair <url>`)" }, 401);
              if (server.upgrade(req, { data: { kind: "node", deviceId: dev.id } })) return undefined as unknown as Response;
              return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
            }
            if (req.method === "POST" && path === "/api/nodes/pair") {
              const b = (await req.json().catch(() => ({}))) as { name?: string };
              try {
                const r = manager.nodeDevices.request({ ...(typeof b.name === "string" ? { name: b.name } : {}), ...(ip ? { ip } : {}), ...(req.headers.get("user-agent") ? { userAgent: req.headers.get("user-agent")! } : {}) });
                return json({ ok: true, requestId: r.request.id, code: r.request.code, expiresAt: r.request.expiresAt, pollToken: r.pollToken });
              } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 429); }
            }
            if (req.method === "POST" && path === "/api/nodes/pair/poll") {
              const b = (await req.json().catch(() => ({}))) as { requestId?: string; pollToken?: string };
              if (typeof b.requestId !== "string" || typeof b.pollToken !== "string") return json({ ok: false, error: "requestId and pollToken are required" }, 400);
              const r = manager.nodeDevices.poll(b.requestId, b.pollToken);
              if (r.status !== "approved") return json({ ok: true, ...r });
              const computer = o.nodes.list().find((n) => n.id === r.device.id)?.computer;
              return json({ ok: true, status: "approved", device: r.device, token: r.token, ...(computer ? { computer } : {}) });
            }
            return json({ ok: false, error: "not found" }, 404);
          }
          if (proxied) {
            const who = identify(req);
            if (!who) return json({ ok: false, error: "unauthorized", pair: true }, 401);
            if (!o.hub) return json({ ok: false, error: "the console hub is not available in this daemon" }, 404);
            if (who.kind === "hub") return json({ ok: false, error: "a hub does not proxy for another hub" }, 403);
            const via = who.kind === "device" ? { id: who.device.id, name: who.device.name } : { id: who.kind, name: who.kind === "admin" ? "Console (admin)" : "Console (local)" };
            return o.hub.proxy(req, proxied[1]!, `${proxied[2]}${url.search}`, via);
          }

          // Pairing a new browser: the only routes open without credentials.
          if (req.method === "POST" && path === "/api/console/pair") {
            const b = (await req.json().catch(() => ({}))) as { name?: string };
            const ip = peerOf(req);
            try {
              const r = devices.request({ ...(typeof b.name === "string" ? { name: b.name } : {}), ...(ip ? { ip } : {}), ...(req.headers.get("user-agent") ? { userAgent: req.headers.get("user-agent")! } : {}) });
              return json({ ok: true, requestId: r.request.id, code: r.request.code, expiresAt: r.request.expiresAt, pollToken: r.pollToken });
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 429); }
          }
          if (req.method === "POST" && path === "/api/console/pair/poll") {
            const b = (await req.json().catch(() => ({}))) as { requestId?: string; pollToken?: string };
            if (typeof b.requestId !== "string" || typeof b.pollToken !== "string") return json({ ok: false, error: "requestId and pollToken are required" }, 400);
            const r = devices.poll(b.requestId, b.pollToken);
            if (r.status !== "approved") return json({ ok: true, ...r });
            // The token goes into an HttpOnly cookie for browsers; a non-browser client (hub, script) gets it in the body.
            const cookie = `uq_dev=${encodeURIComponent(r.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_AGE}${isHttps(req) ? "; Secure" : ""}`;
            return json({ ok: true, status: "approved", device: r.device, ...(fromBrowser(req) ? {} : { token: r.token }) }, 200, { "set-cookie": cookie });
          }

          const who = identify(req);
          if (!who) return json({ ok: false, error: "unauthorized", pair: true }, 401);

          if (req.method === "GET" && path === "/api/status") return json({ ok: true, version: o.version, agents: manager.listAgents(), restart: o.restart?.status() ?? { pending: false },
            channels: manager.channelHealth(), orphans: manager.sessionHealth().filter((h) => h.orphan) });
          // Health (docs §11.4): channels and every session's process / MCP link. ?refresh=1 inspects now.
          if (req.method === "GET" && path === "/api/health") {
            if (url.searchParams.get("refresh") === "1") await manager.health?.refresh();
            return json({ ok: true, channels: manager.channelHealth(), sessions: manager.sessionHealth() });
          }
          // The agent's name, emoji and avatar (favicon, header, chat avatars).
          if (req.method === "GET" && path === "/api/identity") {
            const id = identityFrom(o.projectDir, o.stateDir);
            const avatar = id.avatar && o.projectDir ? await avatarImage(o.projectDir, id.avatar) : undefined;
            const name = id.name ?? (o.projectDir ? basename(resolve(o.projectDir)) : "UniQlaw");
            return json({ ok: true, identity: { name, ...(id.emoji ? { emoji: id.emoji } : {}), source: id.source,
              ...(id.file && o.projectDir ? { file: relative(o.projectDir, id.file) || id.file } : {}),
              ...(o.endpoints?.().length ? { endpoints: o.endpoints() } : {}),
              ...(avatar && "body" in avatar ? { avatar: `v=${Bun.hash(avatar.body).toString(36)}` } : {}),
              ...(avatar && "error" in avatar ? { avatarError: avatar.error } : {}) } });
          }
          if (req.method === "GET" && path === "/api/identity/avatar") {
            const id = identityFrom(o.projectDir, o.stateDir);
            const img = id.avatar && o.projectDir ? await avatarImage(o.projectDir, id.avatar) : undefined;
            if (!img || "error" in img) return json({ ok: false, error: img?.error ?? "no avatar" }, 404);
            // An SVG opened on its own must not run script in this origin.
            return new Response(img.body as Uint8Array<ArrayBuffer>, { headers: { "content-type": img.type, "cache-control": "private, max-age=300",
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "x-content-type-options": "nosniff" } });
          }
          if (req.method === "GET" && path === "/api/agents") return json({ ok: true, agents: agentsDetail() });
          // Profile pictures of chat users and groups, fetched from the platform by the daemon (a Telegram file URL
          // carries the bot token) and kept for a while.
          const pic = path.match(/^\/api\/pictures\/([\w.-]+)\/(user|chat)\/([^/]+)$/);
          if (req.method === "GET" && pic) {
            const key = `${pic[1]}|${pic[2]}|${decodeURIComponent(pic[3]!)}`;
            let hit = pictures.get(key);
            if (!hit || Date.now() - hit.at > (hit.img ? 6 * 3600_000 : 30 * 60_000)) {
              const id = decodeURIComponent(pic[3]!);
              const img = await manager.platformPicture(pic[1]!, pic[2] === "user" ? { userId: id } : { chatId: id });
              hit = { at: Date.now(), img: img ?? null };
              pictures.set(key, hit);
              if (pictures.size > 500) pictures.delete(pictures.keys().next().value!);
            }
            if (!hit.img) return json({ ok: false, error: "no picture" }, 404);
            return new Response(hit.img.body as Uint8Array<ArrayBuffer>, { headers: { "content-type": hit.img.type, "cache-control": "private, max-age=3600",
              "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" } });
          }
          // Known chats with their display names (session labels, job target pickers).
          if (req.method === "GET" && path === "/api/chats") return json({ ok: true, chats: store.listChats() });
          // Recent bus routes (no text) so the graph starts with its edges (docs §17 M5).
          if (req.method === "GET" && path === "/api/bus/recent") {
            const minutes = Math.min(Math.max(Number(url.searchParams.get("minutes") ?? 10) || 10, 1), 24 * 60);
            return json({ ok: true, routes: store.recentTaskRoutes(Date.now() - minutes * 60_000) });
          }
          // ── jobs (docs §17 M9): list, create / edit / pause, delete, run now, preview a schedule ──
          if (path === "/api/jobs" || path.startsWith("/api/jobs/")) {
            const jobView = (j: Job) => ({ name: j.name, schedule: j.schedule, recurring: j.recurring, target: j.target, ownSession: j.target === defaultJobTarget(j.name),
              replyTo: j.replyTo ?? null, timezone: j.timezone ?? null, profile: j.profile ?? null, model: j.model ?? null, paused: !!j.paused,
              next: j.paused ? null : nextMatch(j.schedule, new Date(), j.timezone ?? o.timezone)?.toISOString() ?? null,
              lastRun: o.jobLastRun?.(j.name) ?? null, prompt: j.body });
            if (req.method === "GET" && path === "/api/jobs") {
              const bad: { file: string; error: string }[] = [];
              const jobs = loadJobs(o.jobsDir, (file, error) => bad.push({ file, error })).sort((a, b) => a.name.localeCompare(b.name)).map(jobView);
              return json({ ok: true, jobs, invalid: bad, timezone: o.timezone, canRun: !!o.runJob });
            }
            if (req.method === "POST" && path === "/api/jobs/preview") {
              const b = (await req.json()) as { schedule?: string; timezone?: string };
              const schedule = String(b.schedule ?? "").trim();
              if (!isValidCron(schedule)) return json({ ok: false, error: `invalid schedule "${schedule}" (5 fields: minute hour day month weekday)` }, 400);
              const runs: string[] = [];
              let at = new Date();
              for (let i = 0; i < 3; i++) { const n = nextMatch(schedule, at, b.timezone || o.timezone); if (!n) break; runs.push(n.toISOString()); at = new Date(n.getTime() + 60_000); }
              return json({ ok: true, runs });
            }
            const jm = path.match(/^\/api\/jobs\/([^/]+)(\/run)?$/);
            const name = jm ? decodeURIComponent(jm[1]!) : "";
            if (!jm || !isValidJobName(name)) return json({ ok: false, error: "invalid job name (letters, digits, . _ -)" }, 400);
            const existing = () => loadJobs(o.jobsDir).find((j) => j.name === name);
            if (req.method === "POST" && jm[2]) {
              if (!o.runJob) return json({ ok: false, error: "the cron plugin is not loaded" }, 400);
              if (!existing()) return json({ ok: false, error: `unknown job "${name}"` }, 404);
              void o.runJob(name).catch((e) => log.warn("job run failed", { job: name, e: String(e) }));
              log.info("job run by hand from the console", { job: name, by: approver(who) });
              return json({ ok: true, started: true });
            }
            if (req.method === "DELETE" && !jm[2]) {
              if (!deleteJob(o.jobsDir, name)) return json({ ok: false, error: `unknown job "${name}"` }, 404);
              log.info("job deleted from the console", { job: name, by: approver(who) });
              return json({ ok: true });
            }
            if (req.method === "PUT" && !jm[2]) {
              const b = (await req.json()) as { schedule?: string; prompt?: string; recurring?: boolean; target?: string; replyTo?: string; timezone?: string;
                profile?: string; model?: string; paused?: boolean; renameFrom?: string; create?: boolean };
              const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
              const schedule = str(b.schedule) ?? "";
              if (!isValidCron(schedule)) return json({ ok: false, error: `invalid schedule "${schedule}" (5 fields: minute hour day month weekday)` }, 400);
              if (!str(b.prompt)) return json({ ok: false, error: "the prompt is empty" }, 400);
              const from = str(b.renameFrom);
              if (from && !isValidJobName(from)) return json({ ok: false, error: "invalid job name" }, 400);
              if ((b.create || (from && from !== name)) && existing()) return json({ ok: false, error: `a job named "${name}" already exists` }, 409);
              const target = str(b.target);
              saveJob(o.jobsDir, name, { schedule, body: b.prompt!, recurring: b.recurring !== false,
                target: !target || target === "own" ? defaultJobTarget(name) : target, replyTo: str(b.replyTo), timezone: str(b.timezone),
                profile: str(b.profile), model: str(b.model), ...(b.paused ? { paused: true } : {}) });
              if (from && from !== name) deleteJob(o.jobsDir, from);
              log.info("job saved from the console", { job: name, by: approver(who) });
              return json({ ok: true, job: jobView(existing()!) });
            }
            return json({ ok: false, error: "not found" }, 404);
          }
          if (req.method === "GET" && path === "/api/logs") {
            const n = Math.min(Math.max(Number(url.searchParams.get("lines") ?? 200) || 200, 1), 5000);
            return json({ ok: true, lines: tailFile(o.logFile, n) });
          }
          if (req.method === "GET" && path === "/api/events") {
            let ctl!: ReadableStreamDefaultController<Uint8Array>;
            const stream = new ReadableStream<Uint8Array>({
              start(c) { ctl = c; sseClients.add(c); c.enqueue(enc.encode(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`)); },
              cancel() { sseClients.delete(ctl); },
            });
            req.signal.addEventListener("abort", () => { sseClients.delete(ctl); try { ctl.close(); } catch {} });
            return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
          }
          const m = path.match(/^\/api\/sessions\/([^/]+)\/(transcript|stop|reset|send|choices|profile)$/);
          if (m) {
            const key = decodeURIComponent(m[1]!);
            if (SYSTEM_SESSIONS.has(key)) return json({ ok: false, error: "not a session you can open" }, 404);
            if (req.method === "GET" && m[2] === "transcript") {
              const limit = Math.min(Number(url.searchParams.get("limit") ?? 200) || 200, 500);
              const after = Number(url.searchParams.get("after") ?? 0) || 0;
              return json({ ok: true, key, entries: manager.transcript?.list(key, limit, after) ?? [] });
            }
            if (req.method === "POST" && m[2] === "stop") {
              const rt = manager.runtimes.get(key);
              return json({ ok: true, stopped: rt ? await rt.stop() : false });
            }
            // Web console chat (docs §17 M2): the reply and permission prompts come back as "console" events only.
            if (req.method === "POST" && m[2] === "send") {
              const b = (await req.json()) as { text?: string };
              if (typeof b.text !== "string" || !b.text.trim()) return json({ ok: false, error: "text is required" }, 400);
              const sender = who.kind === "device" ? { deviceId: who.device.id, deviceName: who.device.name } : who.kind === "hub" ? { deviceId: who.via.id, deviceName: `${who.via.name} (via hub)` } : { deviceId: who.kind, deviceName: who.kind === "admin" ? "Console (admin)" : "Console (local)" };
              await manager.consoleSend({ channelKey: key, text: b.text.slice(0, 100_000), ...sender });
              return json({ ok: true });
            }
            if (req.method === "GET" && m[2] === "choices") return json({ ok: true, choices: manager.console.openChoices(key) });
            // The operator's /profile for any channel, inbound A2A included (docs §20): GET shows, POST {name|"reset"} switches.
            if (m[2] === "profile" && (req.method === "GET" || req.method === "POST")) {
              const b = req.method === "POST" ? (await req.json().catch(() => ({}))) as { name?: string } : {};
              if (req.method === "POST" && (typeof b.name !== "string" || !b.name.trim())) return json({ ok: false, error: "name is required" }, 400);
              const text = await manager.profileCommand(key, b.name?.trim());
              return json({ ok: true, text, ...manager.profileChoices(key) });
            }
            if (req.method === "POST" && m[2] === "reset") {
              if (!store.getSession(key) && !manager.runtimes.has(key)) return json({ ok: false, error: "unknown session" }, 404);
              await manager.runtime(key).reset();
              return json({ ok: true });
            }
          }
          if (req.method === "GET" && path === "/api/restart") return json({ ok: true, ...(o.restart?.status() ?? { pending: false }) });
          if (req.method === "POST" && (path === "/api/reload" || path === "/api/restart")) {
            // Graceful: returns at once; running turns finish (restart.drainTimeoutSec), new input waits and is
            // replayed, then runForever reloads in-process (reload) or starts a new process (restart).
            if (!o.restart) return json({ ok: false, error: "restart is not available in this daemon" }, 400);
            const b = (await req.json().catch(() => ({}))) as { kind?: RestartKind; reason?: string; in?: string; at?: string; now?: boolean;
              cancel?: boolean; from?: string; fromLabel?: string; fromToken?: string; drainTimeoutSec?: number };
            if (b.cancel) return json({ ok: true, ...(await o.restart.cancel()) });
            const kind: RestartKind = path === "/api/reload" ? "reload" : b.kind === "reload" ? "reload" : "restart";
            let st;
            try {
              const at = parseWhen({ in: b.in, at: b.at }, o.timezone);
              st = o.restart.request({ kind, requestedBy: requesterOf(who, b), ...(b.reason ? { reason: b.reason } : {}), now: !!b.now,
                ...(at ? { at } : {}), ...(typeof b.drainTimeoutSec === "number" ? { drainTimeoutSec: b.drainTimeoutSec } : {}) });
            } catch (e) {
              return json({ ok: false, error: `${kind} rejected, keeping the running daemon: ${e instanceof Error ? e.message : String(e)}` }, 400);
            }
            return json({ ok: true, ...(kind === "reload" ? { reloading: true } : { restarting: true }), ...st });
          }
          if (req.method === "POST" && path === "/api/send") {
            const b = (await req.json()) as { target?: string; text?: string; fromLabel?: string };
            if (!b.target || !b.text) return json({ ok: false, error: "target and text are required" }, 400);
            const r = await manager.notify(b.fromLabel ?? "api", b.target, b.text);
            return json({ ok: true, target: r.target, inboxOwner: r.owner });
          }
          if (req.method === "POST" && path === "/api/trigger") {
            const b = (await req.json()) as { target?: string; prompt?: string; fromLabel?: string; replyTo?: { platform: string; chatId: string | number; threadId?: string } };
            if (!b.target || !b.prompt) return json({ ok: false, error: "target and prompt are required" }, 400);
            const replyTo = b.replyTo ? { platform: b.replyTo.platform, chatId: String(b.replyTo.chatId), threadId: b.replyTo.threadId } : undefined;
            const r = await manager.trigger(b.fromLabel ?? "api", b.target, b.prompt, replyTo);
            return json({ ok: true, dispatched: true, target: b.target, taskId: r.taskId });
          }
          // ── console devices ──
          if (req.method === "GET" && path === "/api/console/me") {
            return json({ ok: true, auth: who.kind, ...(who.kind === "device" ? { device: who.device } : {}), version: o.version, theme: themeFrom(o.stateDir), ...(o.instanceId ? { instanceId: o.instanceId } : {}) });
          }
          // ── console hub (docs §17 M4) ──
          if (path.startsWith("/api/hub/")) {
            if (!o.hub) return json({ ok: false, error: "the console hub is not available in this daemon" }, 404);
            if (who.kind === "hub") return json({ ok: false, error: "a hub does not manage another hub" }, 403);
            if (req.method === "GET" && path === "/api/hub/instances") return json({ ok: true, instances: await o.hub.instances() });
            // Every instance's live events in one stream (docs §17 M11), each tagged with `instance`, so the graph and
            // the office can show all of them without a connection per instance (browsers allow ~6 per host).
            // `link` events say when an instance's stream comes and goes.
            if (req.method === "GET" && path === "/api/hub/events") {
              const ids = (url.searchParams.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 32);
              const hub = o.hub;
              const abort = new AbortController();
              req.signal.addEventListener("abort", () => abort.abort());
              let ctl!: ReadableStreamDefaultController<Uint8Array>;
              const send = (type: string, data: unknown) => { try { ctl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { abort.abort(); } };
              const relay = async (id: string) => {
                while (!abort.signal.aborted) {
                  try {
                    const up = await hub.forward(id, "/api/events", { method: "GET", headers: { accept: "text/event-stream" }, signal: abort.signal });
                    if (!up.ok || !up.body) throw new Error(`HTTP ${up.status}`);
                    send("link", { instance: id, live: true });
                    const reader = up.body.pipeThrough(new TextDecoderStream()).getReader();
                    let buf = "";
                    for (;;) {
                      const { value, done } = await reader.read();
                      if (done) break;
                      buf += value;
                      let cut: number;
                      while ((cut = buf.indexOf("\n\n")) >= 0) {
                        const frame = buf.slice(0, cut); buf = buf.slice(cut + 2);
                        const type = frame.match(/^event: (.+)$/m)?.[1];
                        const data = frame.match(/^data: (.*)$/m)?.[1];
                        if (!type || !data || type === "hello") continue;
                        try { send(type, { ...JSON.parse(data), instance: id }); } catch { /* not JSON */ }
                      }
                    }
                  } catch { /* unreachable or dropped: retry below */ }
                  if (abort.signal.aborted) break;
                  send("link", { instance: id, live: false });
                  await Bun.sleep(3000);
                }
              };
              const stream = new ReadableStream<Uint8Array>({
                start(c) {
                  ctl = c;
                  c.enqueue(enc.encode(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`));
                  for (const id of ids) {
                    if (id === o.instanceId || id === "self") { fleetClients.add(c); send("link", { instance: id, live: true }); }
                    else void relay(id);
                  }
                },
                cancel() { fleetClients.delete(ctl); abort.abort(); },
              });
              abort.signal.addEventListener("abort", () => { fleetClients.delete(ctl); try { ctl.close(); } catch {} });
              return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
            }
            if (req.method === "POST" && path === "/api/hub/remotes") {
              const b = (await req.json()) as { url?: string; name?: string };
              if (typeof b.url !== "string") return json({ ok: false, error: "url is required" }, 400);
              try { return json({ ok: true, ...await o.hub.startPairing(b.url, typeof b.name === "string" ? b.name : undefined) }); }
              catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
            }
            if (req.method === "POST" && path === "/api/hub/remotes/poll") {
              const b = (await req.json()) as { requestId?: string };
              if (typeof b.requestId !== "string") return json({ ok: false, error: "requestId is required" }, 400);
              try {
                const r = await o.hub.pollPairing(b.requestId);
                if (r.status === "approved") log.info("remote instance added to the hub", { by: approver(who), id: r.instance?.id });
                return json({ ok: true, ...r });
              } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
            }
            const rm = path.match(/^\/api\/hub\/remotes\/([\w-]{1,64})(\/rename)?$/);
            if (rm && req.method === "DELETE" && !rm[2]) {
              if (!await o.hub.removeRemote(rm[1]!)) return json({ ok: false, error: "no such remote" }, 404);
              log.info("remote instance removed from the hub", { by: approver(who), id: rm[1] });
              return json({ ok: true });
            }
            if (rm && req.method === "POST" && rm[2]) {
              const b = (await req.json()) as { name?: string };
              if (typeof b.name !== "string" || !o.hub.renameRemote(rm[1]!, b.name)) return json({ ok: false, error: "no such remote, or an empty name" }, 400);
              return json({ ok: true });
            }
            return json({ ok: false, error: "not found" }, 404);
          }
          // The server-wide default theme (docs §17 M3): only web.theme is written, so it needs no etag or confirm.
          if (req.method === "PUT" && path === "/api/console/theme") {
            if (!o.stateDir) return json({ ok: false, error: "settings editing is not available in this daemon" }, 400);
            const b = (await req.json()) as { theme?: unknown };
            const t = themeSchema.safeParse(b.theme ?? {});
            if (!t.success) return json({ ok: false, error: t.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
            const cur = readSettingsFile(o.stateDir).raw;
            const web = cur.web && typeof cur.web === "object" && !Array.isArray(cur.web) ? cur.web as Record<string, unknown> : {};
            writeSettingsFile(o.stateDir, { ...cur, web: { ...web, theme: t.data } });
            log.info("console theme default saved", { by: approver(who), theme: t.data });
            return json({ ok: true, theme: t.data });
          }
          if (req.method === "POST" && path === "/api/console/logout") {
            if (who.kind === "device") devices.revoke(who.device.id);
            const clear = (n: string) => `${n}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
            return new Response(JSON.stringify({ ok: true }), { headers: [["content-type", "application/json"], ["set-cookie", clear("uq_dev")], ["set-cookie", clear("uq_token")]] });
          }
          if (req.method === "GET" && path === "/api/console/devices") {
            return json({ ok: true, pending: devices.pending(), devices: devices.list(), self: who.kind === "device" ? who.device.id : null });
          }
          if (req.method === "POST" && path === "/api/console/devices") {
            const b = (await req.json()) as { action?: "approve" | "deny" | "revoke" | "rename"; code?: string; id?: string; name?: string; fromLabel?: string };
            try {
              switch (b.action) {
                case "approve": if (!b.code) break; return json({ ok: true, device: devices.approve(b.code, approver(who, b.fromLabel)) });
                case "deny": if (!b.code) break; return json({ ok: true, request: devices.deny(b.code) });
                case "revoke": if (!b.id) break; return json({ ok: devices.revoke(b.id) });
                case "rename": { if (!b.id || !b.name) break; const d = devices.rename(b.id, b.name); return d ? json({ ok: true, device: d }) : json({ ok: false, error: "unknown device" }, 404); }
              }
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
            return json({ ok: false, error: "action approve|deny (code) or revoke|rename (id[, name]) is required" }, 400);
          }
          if (path === "/api/nodes" && o.nodes) {
            if (req.method === "GET") return json({ ok: true, pending: manager.nodeDevices.pending(), computers: o.nodes.list() });
            if (req.method === "POST") {
              const b = (await req.json()) as { action?: "approve" | "deny" | "revoke"; code?: string; id?: string; fromLabel?: string };
              try {
                if (b.action === "approve" && b.code) { const d = manager.nodeDevices.approve(b.code, approver(who, b.fromLabel)); return json({ ok: true, device: d, computer: o.nodes.list().find((n) => n.id === d.id)?.computer }); }
                if (b.action === "deny" && b.code) return json({ ok: true, request: manager.nodeDevices.deny(b.code) });
                if (b.action === "revoke" && b.id) return json({ ok: o.nodes.revoke(b.id) });
              } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
              return json({ ok: false, error: "action approve|deny (code) or revoke (id) is required" }, 400);
            }
          }
          const uplink = o.uplink?.();
          if (path.startsWith("/api/node/chat") && uplink) {
            // Chat with the main agent from this computer (docs §18.6d); output streams on /api/events (console events).
            try {
              if (req.method === "GET" && path === "/api/node/chat") {
                return json({ ok: true, ...(await uplink.chatHistory(Number(url.searchParams.get("after") ?? 0) || 0, Number(url.searchParams.get("limit") ?? 200) || 200)) });
              }
              if (req.method === "POST" && path === "/api/node/chat") {
                const b = (await req.json()) as { text?: string };
                if (typeof b.text !== "string" || !b.text.trim()) return json({ ok: false, error: "text is required" }, 400);
                const sender = who.kind === "device" ? who.device.name : "this computer";
                return json({ ok: true, ...(await uplink.chatSend(b.text, sender)) });
              }
              if (req.method === "POST" && path === "/api/node/chat/choice") {
                const b = (await req.json()) as { id?: string; index?: number };
                if (typeof b.id !== "string" || typeof b.index !== "number") return json({ ok: false, error: "id and index are required" }, 400);
                return json(await uplink.chatChoice(b.id, b.index));
              }
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 503); }
          }
          if (path === "/api/node") {
            // Not paired yet: the desktop app's first run pairs it from here.
            if (!uplink) {
              if (!o.pairing) return json({ ok: false, error: "this instance is not a computer node (`uniqlaw node pair <main-url>`)" }, 404);
              if (req.method === "GET") return json({ ok: true, paired: false, pairing: o.pairing.status() });
              const b = (await req.json().catch(() => ({}))) as { action?: string; main?: string; name?: string; allowInsecure?: boolean };
              if (b.action === "pair" && typeof b.main === "string") {
                return json({ ok: true, paired: false, pairing: await o.pairing.start(b.main, { ...(typeof b.name === "string" ? { name: b.name } : {}), allowInsecure: b.allowInsecure === true }) });
              }
              if (b.action === "cancel-pair") { o.pairing.cancel(); return json({ ok: true, paired: false, pairing: o.pairing.status() }); }
              return json({ ok: false, error: "this computer is not paired yet: action pair (main, name) first" }, 409);
            }
            if (req.method === "GET") return json({ ok: true, paired: true, ...uplink.status() });
            if (req.method === "POST") {
              const b = (await req.json()) as { action?: string; id?: string; choice?: number };
              if (b.action === "connect") { uplink.connect(); return json({ ok: true, ...uplink.status() }); }
              if (b.action === "disconnect") { uplink.disconnect(); return json({ ok: true, ...uplink.status() }); }
              if (b.action === "kill") { await uplink.kill(); return json({ ok: true, ...uplink.status() }); }
              if (b.action === "answer" && typeof b.id === "string" && typeof b.choice === "number") {
                return uplink.answer(b.id, b.choice) ? json({ ok: true }) : json({ ok: false, error: "no such open approval, or no such option" }, 404);
              }
              return json({ ok: false, error: "action connect|disconnect|kill, or answer (id, choice), is required" }, 400);
            }
          }
          if (req.method === "POST" && path === "/api/console/choice") {
            const b = (await req.json()) as { id?: string; index?: number };
            if (typeof b.id !== "string" || typeof b.index !== "number") return json({ ok: false, error: "id and index are required" }, 400);
            return manager.console.answer(b.id, b.index) ? json({ ok: true }) : json({ ok: false, error: "that question is no longer open" }, 404);
          }
          // ── settings editor (docs §17 M2) ──
          if (path === "/api/settings" || path === "/api/settings/validate" || path.startsWith("/api/settings/history") || path.startsWith("/api/settings/schema")) {
            if (!o.stateDir) return json({ ok: false, error: "settings editing is not available in this daemon" }, 400);
            const stateDir = o.stateDir;
            if (req.method === "GET" && path === "/api/settings") {
              const f = readSettingsFile(stateDir);
              const reveal = url.searchParams.get("reveal") === "1";
              const v = reveal ? { settings: f.raw, masked: [] } : maskSettings(f.raw);
              return json({ ok: true, ...v, mask: MASK, etag: f.etag, path: f.path, mtime: f.mtime });
            }
            if (req.method === "GET" && path === "/api/settings/history") return json({ ok: true, entries: settingsHistory(stateDir) });
            if (req.method === "GET" && path === "/api/settings/schema") {
              return json({ ok: true, schema: o.settingsSchema?.() ?? null, builtinPlugins: o.builtinPlugins ?? [], mask: MASK });
            }
            const ps = path.match(/^\/api\/settings\/schema\/plugin\/([\w.-]+)$/);
            if (req.method === "GET" && ps) {
              const name = ps[1]!;
              const raw = (readSettingsFile(stateDir).raw.plugins as Record<string, Record<string, unknown>> | undefined)?.[name] ?? {};
              try { return json({ ok: true, schema: await o.pluginSchema?.(name, raw) ?? null }); }
              catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
            }
            const hm = path.match(/^\/api\/settings\/history\/([^/]+)$/);
            if (req.method === "GET" && hm) return json({ ok: true, ...maskSettings(readSettingsHistory(stateDir, decodeURIComponent(hm[1]!))), mask: MASK });
            if ((req.method === "PUT" && path === "/api/settings") || (req.method === "POST" && path === "/api/settings/validate")) {
              const b = (await req.json()) as { settings?: unknown; etag?: string; confirm?: boolean };
              const cur = readSettingsFile(stateDir);
              if (!b.settings || typeof b.settings !== "object" || Array.isArray(b.settings)) return json({ ok: false, errors: ["settings must be a JSON object"] }, 400);
              let next: Record<string, unknown>;
              try { next = unmaskSettings(b.settings as Record<string, unknown>, cur.raw); }
              catch (e) { return json({ ok: false, errors: [e instanceof Error ? e.message : String(e)] }, 400); }
              const errors = await validateSettings(next, o.checkPlugin);
              const risky = riskyChanges(cur.raw, next);
              if (path === "/api/settings/validate") return json({ ok: errors.length === 0, errors, risky });
              if (errors.length) return json({ ok: false, errors }, 400);
              if (b.etag !== cur.etag) return json({ ok: false, conflict: true, error: "settings.json changed since you loaded it; reload it and apply your edit again" }, 409);
              if (risky.length && !b.confirm) return json({ ok: false, needsConfirm: risky, error: `this changes ${risky.join(", ")}, which can lock this console out` }, 409);
              const etag = writeSettingsFile(stateDir, next);
              log.info("settings.json saved from the console", { by: approver(who), risky });
              return json({ ok: true, etag });
            }
          }
          // ── dreams (docs §17 M2) ──
          if (req.method === "GET" && path === "/api/dreams") {
            if (!o.memoryDir) return json({ ok: false, error: "UniQlaw memory is disabled (settings.memory.enabled)" }, 400);
            const h = join(o.memoryDir, ".history");
            const history = existsSync(h) ? readdirSync(h).filter((f) => /^MEMORY-.*\.md$/.test(f)).sort().reverse() : [];
            let status: unknown;
            try { status = o.dreamStatus?.(); } catch (e) { log.warn("dream status failed", { e: String(e) }); }
            return json({ ok: true, diary: readTail(join(o.memoryDir, "DREAMS.md")), memory: readTail(join(o.memoryDir, "MEMORY.md")), history, dreaming: !!o.dreamingEnabled,
              ...(status && typeof status === "object" ? status : {}) });
          }
          const dh = path.match(/^\/api\/dreams\/history\/(MEMORY-[\w-]+\.md)$/);
          if (req.method === "GET" && dh && o.memoryDir) return json({ ok: true, name: dh[1], text: readTail(join(o.memoryDir, ".history", dh[1]!)) });
          if (req.method === "GET" && path === "/api/pairing") {
            return json({ ok: true, pending: manager.pairing.pending(), paired: manager.pairing.paired() });
          }
          if (req.method === "POST" && path === "/api/pairing") {
            const b = (await req.json()) as { action?: "approve" | "deny" | "revoke"; code?: string; platform?: string; userId?: string };
            if (b.action === "revoke") {
              if (!b.platform || !b.userId) return json({ ok: false, error: "platform and userId are required" }, 400);
              return json({ ok: manager.pairing.revoke(b.platform, String(b.userId)) });
            }
            if (!b.code || (b.action !== "approve" && b.action !== "deny")) return json({ ok: false, error: "action (approve|deny|revoke) and code are required" }, 400);
            try {
              return json({ ok: true, ...(b.action === "approve" ? { user: await manager.pairing.approve(b.code) } : { request: manager.pairing.deny(b.code) }) });
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
          }
          // A2A callers by key (docs §20.5): list, and the operator's allow / block / forget.
          if (req.method === "GET" && path === "/api/a2a/peers") return json({ ok: true, peers: manager.a2aPeers() });
          if (req.method === "POST" && path === "/api/a2a/peers") {
            const b = (await req.json()) as { id?: string; status?: string };
            if (!b.id || !["allowed", "blocked", "forget"].includes(String(b.status))) return json({ ok: false, error: "id and status (allowed|blocked|forget) are required" }, 400);
            try {
              const p = manager.a2aSetPeer(b.id, b.status as "allowed" | "blocked" | "forget");
              return p ? json({ ok: true, peer: p }) : json({ ok: false, error: `no A2A caller "${b.id}"` }, 404);
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400); }
          }
          if (req.method === "GET" && path === "/api/workers") {
            return json({ ok: true, workers: manager.listAgents().filter((a) => a.kind === "worker") });
          }
          if (req.method === "POST" && path === "/api/workers") {
            const b = (await req.json()) as { action?: "start" | "stop"; name?: string; profile?: string; cwd?: string; task?: string; forget?: boolean; fromLabel?: string; computer?: string };
            if (!b.name) return json({ ok: false, error: "name is required" }, 400);
            if (b.action === "stop") return json({ ok: true, ...(await manager.stopWorker(b.computer ? `${b.name}@${b.computer}` : b.name, !!b.forget)) });
            const r = await manager.startWorker(b.fromLabel ?? "api", { name: b.name, profile: b.profile, cwd: b.cwd, task: b.task, wait: false, ...(b.computer ? { computer: b.computer } : {}) });
            return json({ ok: true, ...r });
          }
          if (req.method === "POST" && path === "/api/takeover") {
            const b = (await req.json()) as { key?: string };
            if (!b.key) return json({ ok: false, error: "key is required" }, 400);
            return json({ ok: true, ...(await manager.takeover(b.key)) });
          }
          if (req.method === "POST" && path === "/api/release") {
            const b = (await req.json()) as { key?: string };
            if (!b.key) return json({ ok: false, error: "key is required" }, 400);
            return json({ ok: true, released: manager.release(b.key) });
          }
          return json({ ok: false, error: "not found" }, 404);
        } catch (e) {
          log.warn("api error", { path, e: String(e) });
          return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
        }
      },
    });
  } catch (e) {
    manager.events.off("event", onEvent);
    clearInterval(keepAlive);
    if ((e as { code?: string }).code === "EADDRINUSE") {
      throw new Error(`web.port ${o.port} is already in use${o.port === 4632 ? " — is ClaudeClaw v2 still running? Stop it first, or set web.port to 0 (auto)" : ""}`);
    }
    throw e;
  }
  log.info("api listening", { url: `http://${o.host}:${server.port}`, auth: !!o.token });
  return {
    port: server.port,
    stop: () => {
      manager.events.off("event", onEvent);
      clearInterval(keepAlive);
      for (const c of [...sseClients, ...fleetClients]) { try { c.close(); } catch {} }
      sseClients.clear(); fleetClients.clear();
      server.stop(true);
    },
  };
}
