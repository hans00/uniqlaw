// Local HTTP API + web console. 127.0.0.1 by default. Who may call it (docs §17):
//  - admin: web.token (Bearer or `uq_token` cookie);
//  - device: a paired browser (`uq_dev` cookie, or Bearer uqd_…);
//  - local: without web.token, a non-browser caller on this machine (the CLI, curl) — web.localTrust. Behind a
//    reverse proxy the caller is the address the proxy reports, if it is one of web.trustedProxies.
// Browser requests from another origin are refused before auth (CSRF). /api/send and /api/trigger stay v2-compatible.
import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync, openSync, readSync, closeSync, readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { CHAT_FILES_MAX, DEFAULT_TRUSTED_PROXIES, PHONE_CHAT_PREFIX, clientAddress, parseWhen, themeSchema, trustedProxyMatcher, type ChannelManager, type ConsoleDevice, type Logger, type RestartCoordinator, type RestartKind, type RuntimeEvent, type StateStore } from "@uniqlaw/core";
import { defaultJobTarget, deleteJob, isValidCron, isValidJobName, loadJobs, nextMatch, saveJob, type Job } from "@uniqlaw/scheduler";
import { consoleAssets } from "@uniqlaw/console";
import { avatarImage, loadIdentity, type IdentityFields } from "./identity.ts";
import { HUB_HEADER, VIA_ID_HEADER, VIA_NAME_HEADER, isHubSecret } from "./hub.ts";
import type { ServerWebSocket } from "bun";
import type { ComputerUse, ScreenSocketData } from "./computer.ts";
import { mainScreen, type MainScreenData, type NodeScreenData, type RemoteViewerData } from "./remote-screens.ts";
import type { NodeHub, NodeSocketData } from "./nodes.ts";
import type { NodeLinks } from "./node-links.ts";
import { viewHeaders } from "@uniqlaw/apps";
import { nodeViewFolders, nodeViewPath, type ChatReply, type NodeLinkConfig, type NodeUplink } from "./node-uplink.ts";
import type { NodePairing } from "./node-pair.ts";
import { deliveryOf, type PhoneAlerts, type PhoneUploads, type FcmSender } from "./phone.ts";
import { checkPermissions, isPermissionLevel, PERMISSION_LEVELS, readPermissionLevel, readPermissionsDoc, writePermissionLevel, writePermissionsDoc } from "./permissions-file.ts";
import { appsRoute, viewRoute, type AppsApi } from "./apps-api.ts";
import { MASK, maskSettings, readSettingsFile, readSettingsHistory, riskyChanges, settingsHistory, unmaskSettings, validateSettings, writeSettingsFile, type SchemaCheck } from "./settings-file.ts";

export interface ApiOptions {
  manager: ChannelManager;
  /** This instance's id (sent with /api/console/me; the hub keys instances by it). */
  instanceId?: string;
  /** Computer use of this instance: its stop switch, the container desktop's screen, what was done (docs §18.6). */
  computer?: ComputerUse;
  /** Paired computers (docs §18): their link (`/api/nodes/link`, a WebSocket) and pairing. */
  nodes?: NodeHub;
  /** This instance as a computer node: its Connect / Disconnect switch, kill switch and local approvals
   *  (`/api/node`, operators only: the CLI on this machine, a paired console, later the tray). */
  links?: () => NodeLinks | undefined;
  /** Forget a paired main daemon (by link id, URL or computer name): `/api/node` action "unpair". */
  unpair?: (which: string) => Promise<NodeLinkConfig | undefined>;
  /** First run of a computer (the desktop app): pairing it from here (`/api/node` action "pair"). */
  pairing?: NodePairing;
  /** A paired computer's model calls (docs §18.5): `/api/nodes/model/<api>/…`, node token required. */
  /** Phones (docs §22): their alerts, files on their way in, and the push sender when one is set up. */
  phone?: { alerts: PhoneAlerts; uploads: PhoneUploads; push?: FcmSender };
  modelProxy?: (req: Request, rest: string, deviceId: string) => Promise<Response>;
  /** Apps (docs/design/apps.md): the routes under /api/apps. */
  apps?: AppsApi;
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
  /** web.trustedProxies (default: loopback). */
  trustedProxies?: string[];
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
  /** The level of permissions.json this daemon started with (the file may say another one since). */
  permissionLevel?: string;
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
/** Raster images a browser may show inline; anything else (SVG, HTML, …) is only ever a download. */
const INLINE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** A file an agent sent (send_file), as a download: it must not run in this origin, whatever is in it. `inline`:
 *  a raster image shown in the page. */
function sentFile(body: Uint8Array, name: string, inline: boolean): Response {
  const ext = name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  const type = INLINE_TYPES[ext];
  const show = inline && !!type;
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return new Response(new Uint8Array(body), { headers: { "content-type": show ? type! : "application/octet-stream",
    "content-disposition": `${show ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "private, max-age=3600", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "x-content-type-options": "nosniff" } });
}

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

/** The origin a map's tiles come from, as a CSP source: `https://{s}.tile.example/{z}/…` → `https://*.tile.example`. */
export function tileSource(template: string): string | undefined {
  const m = /^https:\/\/((?:\{s\}\.)?)([A-Za-z0-9.-]+(?::\d+)?)\//.exec(template);
  return m ? `https://${m[1] ? "*." : ""}${m[2]}` : undefined;
}
export const DEFAULT_MAP_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
/** The console page's headers. The one other origin a page may load pictures from is where an app's Map gets its
 *  tiles (docs §23): each screen fetches them itself, as the tile servers' policies ask. */
export function pageHeaders(mapTiles: string = DEFAULT_MAP_TILES) {
  const tiles = tileSource(mapTiles);
  return {
    "content-security-policy": `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:${tiles ? ` ${tiles}` : ""}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  };
}
export const PAGE_HEADERS = pageHeaders();

export function isLoopback(host: string) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.") || host === "::ffff:127.0.0.1" || host.startsWith("::ffff:127.");
}

/** "hub": `uniqlaw hub` on this machine, proving itself with the machine's hub secret; `via` names who it acts for
 *  there (a label, not a credential). A daemon's own console shows this instance only (docs §21). */
export type Principal = { kind: "admin" } | { kind: "device"; device: ConsoleDevice } | { kind: "local" } | { kind: "hub"; via: { id: string; name: string } };

/** Hostname of a Host header value ("[::1]:80" → "::1"). */
export function hostnameOf(host: string): string {
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (m) return m[1]!;
  const i = host.lastIndexOf(":");
  return (i > -1 && host.indexOf(":") === i ? host.slice(0, i) : host).toLowerCase();
}

/** A viewer of the desktop's screen: made up by its page, known to it alone. */
const VIEWER_ID = /^[\w-]{16,64}$/;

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

/** A non-browser caller on this machine (not via a rebound name). `client` is the caller's address: the connection's,
 *  or the one a trusted proxy reports (clientAddress). */
export function isLocalCaller(req: Request, client: string | undefined) {
  if (!client || !isLoopback(client)) return false;
  if (fromBrowser(req)) return false;
  const host = req.headers.get("host");
  return !host || isLoopback(hostnameOf(host));
}

export function cookieOf(req: Request, name: string): string | undefined {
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

/** An alert stream is pinged every 12th time (4 minutes). */
const ALERT_PING_EVERY = 12;
export const isHttps = (req: Request) => new URL(req.url).protocol === "https:";
export const DEVICE_COOKIE_AGE = 400 * 24 * 3600; // browsers cap cookie lifetime at 400 days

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
  const trusted = trustedProxyMatcher(o.trustedProxies ?? DEFAULT_TRUSTED_PROXIES);
  /** The caller's address (behind a trusted proxy: the one it reports). */
  const peerOf = (req: Request) => clientAddress(server?.requestIP(req)?.address, (h) => req.headers.get(h), trusted);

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

  /** Who a message, a phone or a file belongs to: the device, or whoever the hub acts for. A hub on another machine is
   *  a device here, so the people behind it are told apart by its label, under its own id. */
  const callerOf = (who: Principal, req: Request): { id: string; name: string; device?: string } => {
    if (who.kind === "hub") return { id: who.via.id, name: `${who.via.name} (via hub)` };
    if (who.kind !== "device") return { id: who.kind, name: who.kind === "admin" ? "Console (admin)" : "Console (local)" };
    const via = req.headers.get(VIA_ID_HEADER);
    if (!via || !/^[\w-]{1,64}$/.test(via)) return { id: who.device.id, name: who.device.name, device: who.device.id };
    let name = via;
    try { name = decodeURIComponent(req.headers.get(VIA_NAME_HEADER) ?? via).replace(/[\u0000-\u001f]/g, "").slice(0, 64) || via; } catch { /* the id then */ }
    return { id: `${who.device.id}.${via}`, name: `${name} (via hub)`, device: who.device.id };
  };

  /** Open event streams → `alertsOf`: only the alerts for this phone, and few pings (each one wakes its radio). */
  const sseClients = new Map<ReadableStreamDefaultController<Uint8Array>, { alertsOf?: string }>();
  const enc = new TextEncoder();
  const pictures = new Map<string, { at: number; img: { body: Uint8Array; type: string } | null }>();
  const onEvent = (ev: RuntimeEvent) => {
    const frame = enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    for (const [c, { alertsOf }] of sseClients) { if (alertsOf !== undefined && (ev.type !== "alert" || (ev.phone && ev.phone !== alertsOf))) continue; try { c.enqueue(frame); } catch { sseClients.delete(c); } }
  };
  manager.events.on("event", onEvent);
  let pings = 0;
  const keepAlive = setInterval(() => { const slow = ++pings % ALERT_PING_EVERY === 0; for (const [c, { alertsOf }] of sseClients) { if (alertsOf !== undefined && !slow) continue; try { c.enqueue(enc.encode(": ping\n\n")); } catch { sseClients.delete(c); } } }, 20_000);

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
      const phone = a.name.startsWith(PHONE_CHAT_PREFIX) ? manager.phones.get(a.name.slice(PHONE_CHAT_PREFIX.length)) : undefined;
      const phoneChat = phone && { channelKey: a.name, platform: "phone", chatId: phone.id, dm: true, sender: { id: phone.id, name: phone.name }, updatedAt: phone.seenAt };
      return { ...a, role, ...(phoneChat ? { chat: phoneChat } : chat ? { chat } : {}), providerSessionId: row?.providerSessionId ?? null, lastTarget,
        pending: row ? store.countPending(a.name) : 0, createdAt: row?.createdAt ?? null };
    });
  };

  const socketOf = (d: NodeSocketData | ScreenSocketData | RemoteViewerData | NodeScreenData | MainScreenData) =>
    d.kind === "screen" ? o.computer?.screen : d.kind === "remote-viewer" ? o.nodes?.screens.viewer : d.kind === "node-screen" ? o.nodes?.screens.node : d.kind === "main-screen" ? mainScreen : o.nodes?.websocket;

  try {
    server = Bun.serve<NodeSocketData | ScreenSocketData | RemoteViewerData | NodeScreenData | MainScreenData>({
      hostname: o.host, port: o.port, idleTimeout: 0,
      // Computer nodes (docs §18.1) and viewers of the agent's desktop (§18.6); a socket exists only after the checks below.
      websocket: { idleTimeout: 120, sendPings: true, maxPayloadLength: 8 * 1024 * 1024,
        open: (ws) => socketOf(ws.data)?.open(ws as never),
        message: (ws, m) => socketOf(ws.data)?.message(ws as never, m),
        close: (ws) => socketOf(ws.data)?.close(ws as never) },
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        try {
          // The app shell is public (it holds no data; without a device it shows the pairing screen).
          if ((req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/")) {
            // Admin login: /?token=<web.token> sets the cookie.
            const qt = url.searchParams.get("token");
            if (path === "/" && o.token && qt && safeEqual(qt, o.token)) {
              return new Response(null, { status: 302, headers: { location: "/", "set-cookie": `uq_token=${encodeURIComponent(o.token)}; HttpOnly; SameSite=Strict; Path=/${isHttps(req) ? "; Secure" : ""}` } });
            }
            const asset = (await consoleAssets()).get(path === "/index.html" ? "/" : path);
            if (!asset) return new Response("not found", { status: 404 });
            const page = o.apps?.tiles ? pageHeaders(o.apps.tiles.url) : PAGE_HEADERS;
            return new Response(req.method === "HEAD" ? null : asset.body, { headers: { "content-type": asset.type,
              "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-store", ...page,
              ...(asset.scriptHashes?.length ? { "content-security-policy": page["content-security-policy"].replace("script-src 'self'", `script-src 'self' ${asset.scriptHashes.join(" ")}`) } : {}) } });
          }
          if (!path.startsWith("/api/")) return json({ ok: false, error: "not found" }, 404);
          // An HTML app's own files (docs §23): the ticket in the address is the whole right to read them. No cookie
          // is looked at, and the page asks from an origin of its own, so this comes before the cross-site check.
          // Only a hub may say which host the browser used.
          if (o.apps) {
            const view = viewRoute(o.apps, req, path, () => { const who = identify(req); return who?.kind === "hub" || (who?.kind === "device" && req.headers.has(VIA_ID_HEADER)); });
            if (view) return view;
          }
          // The same at a computer, for its desktop app's webview (docs §23): the files come over the link, by the
          // ticket alone; the policy names this route's own folder on this host. Anything else is "not found".
          if (path.startsWith("/api/node/apps/view/")) {
            const none = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
            const v = nodeViewPath(path), folders = v && nodeViewFolders(req.headers.get("host") ?? "", v.link, v.id, v.ticket);
            if (!v || !folders || (req.method !== "GET" && req.method !== "HEAD")) return none();
            let link: NodeUplink | undefined;
            try { link = o.links?.()?.pick(v.link); } catch { /* no such link */ }
            const f = await link?.appView(v.id, v.ticket, v.rel);
            if (!f) return none();
            return new Response(req.method === "HEAD" ? null : new Uint8Array(f.body), { headers: viewHeaders(folders, f.type) });
          }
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
          if (path.startsWith("/api/nodes/") && (path === "/api/nodes/link" || path.startsWith("/api/nodes/screen/") || path.startsWith("/api/nodes/pair"))) {
            if (!o.nodes) return json({ ok: false, error: "computer nodes are not available in this daemon" }, 404);
            if (fromBrowser(req)) return json({ ok: false, error: "computers pair with `uniqlaw node pair`, not from a browser" }, 403);
            const ip = peerOf(req);
            if (path === "/api/nodes/link" || path.startsWith("/api/nodes/screen/")) {
              const h = req.headers.get("authorization");
              const dev = h?.startsWith("Bearer ") ? o.nodes.verify(h.slice(7).trim(), ip) : undefined;
              if (!dev) return json({ ok: false, error: "unauthorized: pair this computer again (`uniqlaw node pair <url>`)" }, 401);
              const stream = path.slice("/api/nodes/screen/".length);
              const screen = path === "/api/nodes/link" ? undefined : o.nodes.screenSocket(stream, dev.id);
              if (path !== "/api/nodes/link" && !screen) return json({ ok: false, error: "nobody is watching this computer" }, 404);
              if (server.upgrade(req, { data: path === "/api/nodes/link" ? { kind: "node", deviceId: dev.id } : screen! })) return undefined as unknown as Response;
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

          // Pairing a new browser: the only routes open without credentials.
          if (req.method === "POST" && path === "/api/console/pair") {
            const b = (await req.json().catch(() => ({}))) as { name?: string; phone?: boolean };
            const ip = peerOf(req);
            try {
              const r = devices.request({ ...(b.phone === true ? { phone: true } : {}), ...(typeof b.name === "string" ? { name: b.name } : {}), ...(ip ? { ip } : {}), ...(req.headers.get("user-agent") ? { userAgent: req.headers.get("user-agent")! } : {}) });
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
          // A file an agent sent into a console chat (send_file): by its id, never by path.
          const fm = req.method === "GET" ? path.match(/^\/api\/files\/([\w-]{8,64})$/) : null;
          if (fm) {
            const f = manager.chatFile(fm[1]!);
            if (!f || !existsSync(f.path)) return json({ ok: false, error: "no such file (it was removed)" }, 404);
            return sentFile(readFileSync(f.path), f.name, url.searchParams.get("inline") === "1");
          }
          // ── computer use (docs §18.6): the stop switch, the agent's own desktop, what was done ──
          if (path === "/api/computer" || path.startsWith("/api/computer/")) {
            const viewer = url.searchParams.get("viewer") ?? undefined;
            if (viewer !== undefined && !VIEWER_ID.test(viewer)) return json({ ok: false, error: "invalid viewer id" }, 400);
            const name = who.kind === "device" ? who.device.name : who.kind === "hub" ? who.via.name : who.kind;
            // A paired computer's: asked over its link (docs §18.6j). Its log and pictures stay there.
            const there = url.searchParams.get("computer"), desktop = url.searchParams.get("desktop") ?? undefined;
            const deskOf = (b: { desktop?: unknown }) => (typeof b.desktop === "string" ? { desktop: b.desktop } : {});
            if (there !== null) {
              const l = o.nodes?.linkOf(there);
              if (!l) return json({ ok: false, error: `no paired computer "${there}"` }, 404);
              try {
                if (req.method === "GET" && path === "/api/computer") return json({ ok: true, ...await l.computerState(viewer) });
                if (req.method === "GET" && path === "/api/computer/screen") {
                  if (!viewer) return json({ ok: false, error: "viewer is required" }, 400);
                  if (server.upgrade(req, { data: o.nodes!.screens.viewerData(there, viewer, name, desktop) })) return undefined as unknown as Response;
                  return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
                }
                if (req.method === "POST" && path === "/api/computer/control") {
                  const b = (await req.json().catch(() => ({}))) as { action?: string; viewer?: string; desktop?: string; fromLabel?: string };
                  const s = await l.computerControl(b.action ?? "", { by: who.kind === "local" && b.fromLabel ? requesterOf(who, { fromLabel: b.fromLabel }) : name, ...(typeof b.viewer === "string" && VIEWER_ID.test(b.viewer) ? { viewer: b.viewer } : {}), ...deskOf(b) });
                  log.info("computer use: control", { computer: there, action: b.action, by: approver(who) });
                  return json({ ok: true, ...s });
                }
              } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 409); }
              return json({ ok: false, error: "not available for a paired computer" }, 404);
            }
            const c = o.computer;
            if (!c) return json({ ok: false, error: "computer use is not available in this daemon" }, 404);
            if (req.method === "GET" && path === "/api/computer") return json({ ok: true, ...await c.state(viewer) });
            if (req.method === "GET" && path === "/api/computer/frame") {
              let png: Buffer | undefined;
              try { png = await c.frame(desktop ?? ""); } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
              if (!png) return json({ ok: false, error: "no picture right now" }, 503);
              return new Response(png as Uint8Array<ArrayBuffer>, { headers: { "content-type": "image/png", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
            }
            if (req.method === "GET" && path === "/api/computer/actions") return json({ ok: true, actions: c.recent(Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 200)) });
            const shot = path.match(/^\/api\/computer\/shots\/([\w.-]{1,100})$/);
            if (req.method === "GET" && shot) {
              const png = c.shot(shot[1]!);
              if (!png) return json({ ok: false, error: "no such screenshot (they are kept for a week)" }, 404);
              return new Response(png as Uint8Array<ArrayBuffer>, { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" } });
            }
            if (req.method === "GET" && path === "/api/computer/screen") {
              if (!viewer) return json({ ok: false, error: "viewer is required" }, 400);
              if (!c.hasScreen(desktop)) return json({ ok: false, error: desktop ? `there is no desktop "${desktop}" now` : "no desktop to show (computers.desktop is not set)" }, 404);
              if (server.upgrade(req, { data: c.socketData(viewer, name, desktop) })) return undefined as unknown as Response;
              return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
            }
            if (req.method === "POST" && path === "/api/computer/control") {
              const b = (await req.json().catch(() => ({}))) as { action?: string; viewer?: string; desktop?: string; fromLabel?: string };
              const by = who.kind === "local" && b.fromLabel ? requesterOf(who, { fromLabel: b.fromLabel }) : name;
              try { c.control(b.action ?? "", { by, ...(typeof b.viewer === "string" && VIEWER_ID.test(b.viewer) ? { viewer: b.viewer } : {}), ...deskOf(b) }); }
              catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 409); }
              log.info("computer use: control", { action: b.action, by: approver(who) });
              return json({ ok: true, ...await c.state(typeof b.viewer === "string" ? b.viewer : undefined) });
            }
            return json({ ok: false, error: "not found" }, 404);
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
          // ── apps (docs/design/apps.md §4.7) ──
          if (path === "/api/apps" || path.startsWith("/api/apps/")) {
            if (!o.apps) return json({ ok: false, error: "apps are not available in this daemon" }, 404);
            const c = callerOf(who, req);
            return (await appsRoute(o.apps, req, path, { id: c.id, name: c.name }, json))!;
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
              start(c) { ctl = c; sseClients.set(c, url.searchParams.get("only") === "alert" ? { alertsOf: callerOf(who, req).id } : {}); c.enqueue(enc.encode(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`)); },
              cancel() { sseClients.delete(ctl); },
            });
            req.signal.addEventListener("abort", () => { sseClients.delete(ctl); try { ctl.close(); } catch {} });
            return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
          }
          const m = path.match(/^\/api\/sessions\/([^/]+)\/(transcript|stop|reset|send|files|choices|profile)$/);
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
              const b = (await req.json()) as { text?: string; files?: unknown };
              const files = Array.isArray(b.files) ? b.files : [];
              if (files.length > CHAT_FILES_MAX || files.some((f) => typeof f !== "string")) return json({ ok: false, error: `files: at most ${CHAT_FILES_MAX} upload ids` }, 400);
              if ((typeof b.text !== "string" || !b.text.trim()) && !files.length) return json({ ok: false, error: "text is required" }, 400);
              const c = callerOf(who, req);
              // Another phone's own chat is not this one's to write in as if it were its owner.
              if (key.startsWith(PHONE_CHAT_PREFIX) && !store.getSession(key) && key !== `${PHONE_CHAT_PREFIX}${c.id}`) return json({ ok: false, error: `unknown session ${key}` }, 404);
              if (files.length && !o.phone) return json({ ok: false, error: "files can't be sent to this daemon" }, 404);
              const attachments = files.length ? o.phone!.uploads.take(c.id, files as string[]) : [];
              await manager.consoleSend({ channelKey: key, text: typeof b.text === "string" ? b.text.slice(0, 100_000) : "", deviceId: c.id, deviceName: c.name, attachments });
              return json({ ok: true });
            }
            // A file for the next message (docs §22): its bytes as the body; the id goes into `files` of /send.
            if (req.method === "POST" && m[2] === "files") {
              if (!o.phone) return json({ ok: false, error: "files can't be sent to this daemon" }, 404);
              return json({ ok: true, id: await o.phone.uploads.keep(callerOf(who, req).id, url.searchParams.get("name") ?? "file", req.body) });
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
          // The phone app opens this console in a web view (docs §22), which signs in with a cookie like any browser.
          if (req.method === "POST" && path === "/api/console/cookie") {
            const token = req.headers.get("authorization")?.slice(7).trim();
            if (who.kind !== "device" || !token?.startsWith("uqd_")) return json({ ok: false, error: "only a paired device, with its token" }, 403);
            return json({ ok: true }, 200, { "set-cookie": `uq_dev=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_AGE}${isHttps(req) ? "; Secure" : ""}` });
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
          // ── this instance as a computer (docs §18.6d, §18.8): its links to main daemons, one or several ──
          const links = o.links?.();
          const live = links && links.size ? links : undefined;
          if (req.method === "GET" && path === "/api/node/identity/avatar" && live) {
            let a: { type: string; body: Buffer } | undefined;
            try { a = live.pick(url.searchParams.get("link"))?.avatar(); } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
            if (!a) return json({ ok: false, error: "the main agent has no avatar" }, 404);
            return new Response(new Uint8Array(a.body), { headers: { "content-type": a.type, "cache-control": "no-store",
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "x-content-type-options": "nosniff" } });
          }
          if (path.startsWith("/api/node/chat") && live) {
            // Chat with a main agent from this computer (docs §18.6d): `link` picks which (default: the first);
            // output streams on /api/events (console events, tagged with the link).
            try {
              if (req.method === "GET" && path === "/api/node/chat/file") {
                const id = url.searchParams.get("id") ?? "";
                if (!/^[\w-]{8,64}$/.test(id)) return json({ ok: false, error: "id is required" }, 400);
                const f = await live.pick(url.searchParams.get("link"))!.chatFile(id);
                return sentFile(f.body, f.name, url.searchParams.get("inline") === "1");
              }
              if (req.method === "GET" && path === "/api/node/chat") {
                const u = live.pick(url.searchParams.get("link"))!;
                return json({ ok: true, link: u.id, ...(await u.chatHistory(Number(url.searchParams.get("after") ?? 0) || 0, Number(url.searchParams.get("limit") ?? 200) || 200)) });
              }
              if (req.method === "POST" && path === "/api/node/chat") {
                const b = (await req.json()) as { text?: string; link?: string; files?: unknown; reply?: unknown };
                // Files: paths on this computer, so only from its own app or CLI (a paired device elsewhere can't
                // name files here).
                const raw = Array.isArray(b.files) ? b.files : [];
                if (raw.length && who.kind !== "local" && who.kind !== "admin") return json({ ok: false, error: "files can only be sent from this computer's own app" }, 403);
                if (raw.length > CHAT_FILES_MAX) return json({ ok: false, error: `at most ${CHAT_FILES_MAX} files per message` }, 400);
                const files: { path: string; name: string }[] = [];
                for (const f of raw as { path?: unknown; name?: unknown }[]) {
                  const p = typeof f?.path === "string" ? f.path : "";
                  if (!isAbsolute(p) || !existsSync(p) || !statSync(p).isFile()) return json({ ok: false, error: `not a file: ${p || "(no path)"}` }, 400);
                  files.push({ path: p, name: typeof f.name === "string" && f.name.trim() ? f.name.trim() : basename(p) });
                }
                if ((typeof b.text !== "string" || !b.text.trim()) && !files.length) return json({ ok: false, error: "text is required" }, 400);
                // What it replies to (a message of this chat, quoted by the app).
                let reply: ChatReply | undefined;
                if (b.reply !== undefined && b.reply !== null) {
                  const r = b.reply as { snippet?: unknown; author?: unknown; fromBot?: unknown; messageId?: unknown };
                  const snippet = typeof r.snippet === "string" ? r.snippet.trim() : "";
                  if (typeof r !== "object" || !snippet || snippet.length > 1000 || typeof r.author !== "string" || r.author.length > 64 || typeof r.fromBot !== "boolean"
                    || (r.messageId !== undefined && (typeof r.messageId !== "string" || r.messageId.length > 64))) {
                    return json({ ok: false, error: "reply: snippet (1-1000 chars), author (at most 64), fromBot (boolean), messageId (optional string)" }, 400);
                  }
                  reply = { snippet, author: r.author, fromBot: r.fromBot, ...(typeof r.messageId === "string" ? { messageId: r.messageId } : {}) };
                }
                const sender = who.kind === "device" ? who.device.name : "this computer";
                return json({ ok: true, ...(await live.pick(b.link)!.chatSend(typeof b.text === "string" ? b.text : "", sender, files, reply)) });
              }
              if (req.method === "POST" && path === "/api/node/chat/choice") {
                const b = (await req.json()) as { id?: string; index?: number; link?: string };
                if (typeof b.id !== "string" || typeof b.index !== "number") return json({ ok: false, error: "id and index are required" }, 400);
                return json(await live.pick(b.link)!.chatChoice(b.id, b.index));
              }
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 503); }
          }
          // ── a main agent's apps, for the person here (docs §23): `link` picks which main agent; their events
          // stream on /api/events, tagged with the link ──
          if (path === "/api/node/apps" || path.startsWith("/api/node/apps/")) {
            if (!live) return json({ ok: false, error: "this computer is not paired" }, 404);
            try {
              if (req.method === "GET" && path === "/api/node/apps") { const u = live.pick(url.searchParams.get("link"))!; return json({ ok: true, link: u.id, ...await u.apps("list") }); }
              if (req.method === "GET" && path === "/api/node/apps/image") {
                const r = await live.pick(url.searchParams.get("link"))!.appImage(url.searchParams.get("id") ?? "", url.searchParams.get("url") ?? "");
                return new Response(new Uint8Array(r.body), { headers: { "content-type": r.type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
              }
              if (req.method === "POST" && path === "/api/node/apps/file") {
                // A path on this computer: only from its own app or CLI.
                const b = (await req.json()) as { id?: unknown; path?: unknown; name?: unknown; link?: string };
                if (who.kind !== "local" && who.kind !== "admin") return json({ ok: false, error: "files can only be sent from this computer's own app" }, 403);
                const p = typeof b.path === "string" ? b.path : "";
                if (!isAbsolute(p) || !existsSync(p) || !statSync(p).isFile()) return json({ ok: false, error: `not a file: ${p || "(no path)"}` }, 400);
                return json({ ok: true, file: await live.pick(b.link)!.appFile(String(b.id ?? ""), { path: p, name: typeof b.name === "string" && b.name.trim() ? b.name.trim() : basename(p) }) });
              }
              if (req.method === "POST" && path === "/api/node/apps") {
                const b = (await req.json()) as Record<string, unknown> & { do?: unknown; link?: string };
                const what = String(b.do ?? "");
                if (!["ask", "get", "open", "close", "action", "say", "message", "state", "pin", "delete"].includes(what)) return json({ ok: false, error: "do: ask, get, open, close, action, say, message, state, pin or delete" }, 400);
                const { do: _do, link, ...args } = b;
                return json({ ok: true, ...await live.pick(link)!.apps(what, args) });
              }
              return json({ ok: false, error: "not found" }, 404);
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 503); }
          }
          // ── the main agents' own desktop, for the person here (docs §18.6p) ──
          if (path === "/api/node/desktop" || path === "/api/node/desktop/screen") {
            if (!live) return json({ ok: false, error: "this computer is not paired" }, 404);
            const id = (v: unknown) => { if (v === undefined || v === null) return undefined; if (typeof v !== "string" || !VIEWER_ID.test(v)) throw new Error("invalid viewer id"); return v; };
            try {
              if (req.method === "GET") {
                const u = live.pick(url.searchParams.get("link"))!, viewer = id(url.searchParams.get("viewer")), desktop = url.searchParams.get("desktop") ?? undefined;
                if (path === "/api/node/desktop") return json({ ok: true, link: u.id, ...await u.mainDesktop(viewer) });
                if (!viewer) return json({ ok: false, error: "viewer is required" }, 400);
                if (server.upgrade(req, { data: { kind: "main-screen", link: u, viewer, ...(desktop ? { desktop } : {}), early: [] } })) return undefined as unknown as Response;
                return json({ ok: false, error: "expected a WebSocket upgrade" }, 426);
              }
              if (req.method === "POST" && path === "/api/node/desktop") {
                const b = (await req.json().catch(() => ({}))) as { action?: string; viewer?: string; desktop?: string; link?: string };
                const viewer = id(b.viewer), u = live.pick(b.link)!;
                return json({ ok: true, link: u.id, ...await u.mainDesktopControl(String(b.action), { ...(viewer ? { viewer } : {}), ...(typeof b.desktop === "string" ? { desktop: b.desktop } : {}) }) });
              }
            } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 409); }
          }
          if (path === "/api/node") {
            if (!live && !o.pairing) return json({ ok: false, error: "this instance is not a computer node (`uniqlaw node pair <main-url>`)" }, 404);
            const state = () => {
              const pairing = o.pairing ? { pairing: o.pairing.status() } : {};
              const now = o.links?.();
              return now && now.size ? { paired: true, ...now.status(), ...pairing } : { paired: false, ...pairing };
            };
            if (req.method === "GET") return json({ ok: true, ...state() });
            if (req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as { action?: string; main?: string; name?: string; allowInsecure?: boolean; id?: string; choice?: number; link?: string };
              // Pairing (the first main daemon, or one more): the desktop app's or `uniqlaw node pair`'s.
              if (b.action === "pair" && typeof b.main === "string" && o.pairing) {
                await o.pairing.start(b.main, { ...(typeof b.name === "string" ? { name: b.name } : {}), allowInsecure: b.allowInsecure === true });
                return json({ ok: true, ...state() });
              }
              if (b.action === "cancel-pair" && o.pairing) { o.pairing.cancel(); return json({ ok: true, ...state() }); }
              if (b.action === "unpair" && typeof b.link === "string" && o.unpair) {
                const gone = await o.unpair(b.link);
                if (!gone) return json({ ok: false, error: `this computer is not paired with "${b.link}"` }, 404);
                const after = o.links?.();
                return json({ ok: true, removed: { id: gone.id, main: gone.main }, ...(after && after.size ? { paired: true, ...after.status() } : { paired: false }) });
              }
              if (!live) return json({ ok: false, error: "this computer is not paired yet: action pair (main, name) first" }, 409);
              // `link`: one main daemon; without it, all of them.
              if (b.action === "connect" || b.action === "disconnect") {
                try { if (b.action === "connect") live.connect(b.link); else live.disconnect(b.link); }
                catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 404); }
                return json({ ok: true, ...state() });
              }
              if (b.action === "kill") { await live.kill(); return json({ ok: true, ...state() }); }
              if (b.action === "answer" && typeof b.id === "string" && typeof b.choice === "number") {
                return live.answer(b.id, b.choice) ? json({ ok: true }) : json({ ok: false, error: "no such open approval, or no such option" }, 404);
              }
              return json({ ok: false, error: "action pair (main), cancel-pair, unpair (link), connect, disconnect, kill, or answer (id, choice) is required" }, 400);
            }
          }
          // Every open question, whichever chat it belongs to.
          if (req.method === "GET" && path === "/api/console/choices") return json({ ok: true, choices: manager.console.openChoices() });
          // ── phones (docs §22) ──
          if (path === "/api/phone" || path === "/api/alerts") {
            if (!o.phone) return json({ ok: false, error: "phones are not available in this daemon" }, 404);
            if (who.kind !== "device" && who.kind !== "hub") return json({ ok: false, error: "only a paired phone" }, 403);
            const c = callerOf(who, req);
            if (req.method === "GET" && path === "/api/alerts") return json({ ok: true, id: c.id, alerts: o.phone.alerts.since(c.id, Number(url.searchParams.get("after")) || 0) });
            if (req.method === "PUT" && path === "/api/phone") {
              const b = (await req.json().catch(() => ({}))) as { name?: unknown; os?: unknown; pushToken?: unknown };
              if (b.os !== "android" && b.os !== "ios") return json({ ok: false, error: "os (android|ios) is required" }, 400);
              if (b.pushToken !== undefined && (typeof b.pushToken !== "string" || !/^[\w:.-]{1,4096}$/.test(b.pushToken))) return json({ ok: false, error: "invalid pushToken" }, 400);
              const push = b.pushToken && o.phone.push ? { push: { kind: "fcm" as const, token: b.pushToken as string } } : {};
              const p = manager.phones.register({ id: c.id, name: typeof b.name === "string" ? b.name : c.name, os: b.os, ...(c.device ? { device: c.device } : {}), ...push });
              return json({ ok: true, id: p.id, chat: `${PHONE_CHAT_PREFIX}${p.id}`, delivery: deliveryOf(o.phone.push, p.os), pushing: !!p.push });
            }
            if (req.method === "DELETE" && path === "/api/phone") return json({ ok: true, removed: manager.phones.remove(c.id) });
            return json({ ok: false, error: "not found" }, 404);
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
          // ── this instance's permission level (docs §10.5), for a place that shows one setting, not the rule table: the
          //    desktop app of a computer (§18.6b). Saving sets the file's top-level `level` only and then reloads the
          //    daemon by itself (the file is read at start): turns that run finish first, sessions reopen with it.
          if (path === "/api/permissions/level") {
            if (!o.projectDir) return json({ ok: false, error: "permissions editing is not available in this daemon" }, 400);
            const projectDir = o.projectDir;
            const state = (level: string) => ({ level, running: o.permissionLevel ?? level, levels: PERMISSION_LEVELS });
            if (req.method === "GET") {
              try { return json({ ok: true, ...state(readPermissionLevel(projectDir)) }); }
              catch (e) { return json({ ok: false, error: `permissions.json is not readable: ${e instanceof Error ? e.message : String(e)}` }, 500); }
            }
            if (req.method === "POST") {
              const b = (await req.json().catch(() => ({}))) as { level?: unknown; fromLabel?: string };
              if (!isPermissionLevel(b.level)) return json({ ok: false, error: `level must be one of ${PERMISSION_LEVELS.join(", ")}` }, 400);
              try { if (readPermissionLevel(projectDir) !== b.level) writePermissionLevel(projectDir, b.level); }
              catch (e) { return json({ ok: false, error: `permissions.json was not changed: ${e instanceof Error ? e.message : String(e)}` }, 400); }
              log.info("permission level saved", { level: b.level, by: approver(who) });
              // Applied by a reload; where this daemon can't do one itself (started without a restart handler), the
              // answer says so and it applies at its next start.
              let reload: "requested" | "unneeded" | "unavailable" = "unneeded";
              let reloadError: string | undefined;
              if (state(b.level).running !== b.level) {
                reload = "unavailable";
                if (o.restart) {
                  try { o.restart.request({ kind: "reload", requestedBy: requesterOf(who, b), reason: `permission level: ${b.level}` }); reload = "requested"; }
                  catch (e) { reloadError = e instanceof Error ? e.message : String(e); }
                }
              }
              return json({ ok: true, ...state(b.level), reload, ...(reloadError ? { reloadError } : {}) });
            }
          }
          // ── permissions editor (docs §10.5): .uniqlaw/permissions.json; the daemon reads it at start, so a save applies on reload ──
          if (path === "/api/permissions" || path === "/api/permissions/validate") {
            if (!o.projectDir) return json({ ok: false, error: "permissions editing is not available in this daemon" }, 400);
            const projectDir = o.projectDir;
            if (req.method === "GET" && path === "/api/permissions") {
              try { return json({ ok: true, ...readPermissionsDoc(projectDir), profiles: o.stateDir ? Object.keys((readSettingsFile(o.stateDir).raw.profiles as object | undefined) ?? {}) : [] }); }
              catch (e) { return json({ ok: false, error: `permissions.json is not readable: ${e instanceof Error ? e.message : String(e)}` }, 500); }
            }
            if ((req.method === "PUT" && path === "/api/permissions") || (req.method === "POST" && path === "/api/permissions/validate")) {
              const b = (await req.json()) as { permissions?: unknown; etag?: string };
              if (!b.permissions || typeof b.permissions !== "object" || Array.isArray(b.permissions)) return json({ ok: false, errors: ["permissions must be a JSON object"] }, 400);
              const profiles = o.stateDir ? Object.keys((readSettingsFile(o.stateDir).raw.profiles as object | undefined) ?? {}) : [];
              const { errors, warnings } = checkPermissions(b.permissions, profiles);
              if (path === "/api/permissions/validate") return json({ ok: errors.length === 0, errors, warnings });
              if (errors.length) return json({ ok: false, errors }, 400);
              let cur;
              try { cur = readPermissionsDoc(projectDir); } catch (e) { return json({ ok: false, errors: [`permissions.json is not readable: ${e instanceof Error ? e.message : String(e)}`] }, 500); }
              if (b.etag !== cur.etag) return json({ ok: false, conflict: true, error: "permissions.json changed since you loaded it; reload it and apply your edit again" }, 409);
              const etag = writePermissionsDoc(projectDir, b.permissions as Record<string, unknown>);
              log.info("permissions.json saved from the console", { by: approver(who) });
              return json({ ok: true, etag, warnings });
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
      for (const c of sseClients.keys()) { try { c.close(); } catch {} }
      sseClients.clear();
      server.stop(true);
    },
  };
}
