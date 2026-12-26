// Console hub (docs §17 M4, §21): `uniqlaw hub` serves the console for every UniQlaw instance it manages and proxies
// `/i/<instanceId>/api/*` (SSE included) to them, so the browser holds one credential (the hub's own) and needs no
// CORS. A daemon's own console shows that daemon only.
// - Local instances (same machine, same user) come from listInstances(). They authenticate the hub with a
//   machine-local secret (`<state>/uniqlaw/hub.secret`, 0600), sent as `x-uniqlaw-hub`.
// - Remote instances are added by URL and paired once like any non-browser client (docs §17 M1); their device
//   token stays here (`<XDG_STATE_HOME>/uniqlaw/hub/hub-remotes.json`, 0600) and never reaches the browser.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Logger } from "@uniqlaw/core";
import { VIEW_BASE_HEADER, VIEW_HEADERS } from "@uniqlaw/apps";
import { claimsDir, listInstances, type RuntimeInfo } from "./instance.ts";

export const HUB_HEADER = "x-uniqlaw-hub";
/** Who the hub is acting for (a label for logs and console chat; not a credential). */
export const VIA_ID_HEADER = "x-uniqlaw-via-id";
export const VIA_NAME_HEADER = "x-uniqlaw-via-name";

const secretPath = () => join(claimsDir(), "..", "hub.secret");
/** `uniqlaw hub`'s own state: runtime.json, state.db (its paired browsers), hub-remotes.json. */
export const hubStateDir = () => join(claimsDir(), "..", "hub");

/** The machine-local hub secret, created on first use. */
export function hubSecret(create = true): string | undefined {
  const p = secretPath();
  try { const s = readFileSync(p, "utf8").trim(); if (s.length >= 32) return s; } catch { /* not there yet */ }
  if (!create) return undefined;
  mkdirSync(join(claimsDir(), ".."), { recursive: true, mode: 0o700 });
  // "wx": if another instance creates it first, keep theirs.
  try { writeFileSync(p, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" }); } catch { /* exists */ }
  return hubSecret(false);
}

/** True when `presented` is this machine's hub secret. Never creates the file. */
export function isHubSecret(presented: string | null): boolean {
  if (!presented) return false;
  const s = hubSecret(false);
  if (!s) return false;
  const a = createHash("sha256").update(presented).digest(), b = createHash("sha256").update(s).digest();
  return timingSafeEqual(a, b);
}

export interface Remote { id: string; url: string; name: string; token: string; addedAt: number }
export interface HubInstance {
  id: string; name: string; kind: "local" | "remote";
  url?: string; projectDir?: string; version?: string; online: boolean; error?: string;
}
interface Pairing { url: string; name: string; requestId: string; pollToken: string; code: string; expiresAt: number }

const WILDCARD = new Set(["", "0.0.0.0", "::", "[::]"]);
const baseOf = (r: RuntimeInfo) => {
  const h = r.webHost && !WILDCARD.has(r.webHost) ? r.webHost : "127.0.0.1";
  return `http://${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${r.webPort}`;
};
/** Request headers passed through to the instance. Cookies, Origin, Sec-Fetch-* and the browser's auth are not. */
// `range` and its answers: a video or a sound an app plays is fetched in parts (seeking).
const PASS_REQ = ["content-type", "accept", "last-event-id", "range"];
const PASS_RES = ["content-type", "cache-control", "content-range", "accept-ranges"];
/** A computer's request is passed on whole but for these (hop-by-hop, cookies, and who-is-calling headers, which
 *  only this hub may set). */
const NODE_DROP_REQ = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "cookie",
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);
/** fetch() has decoded the body already, so its encoding and length no longer apply. */
const NODE_DROP_RES = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"]);

export function normalizeUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error("not a URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http(s) URLs");
  if (u.username || u.password) throw new Error("put no credentials in the URL");
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/** Once, at a daemon's start: remote instances paired through its console when the hub lived in the daemon
 *  (`<project>/.uniqlaw/hub-remotes.json`) move to the hub's own list, so their device tokens keep working. */
export function migrateHubRemotes(daemonStateDir: string, log: Logger, hubDir = hubStateDir()): void {
  const old = join(daemonStateDir, "hub-remotes.json");
  if (!existsSync(old)) return;
  let moved: Remote[];
  try { moved = JSON.parse(readFileSync(old, "utf8")) as Remote[]; } catch (e) { log.warn("hub: old hub-remotes.json unreadable, left in place", { file: old, e: String(e) }); return; }
  const hub = new Hub({ stateDir: hubDir, name: "", log });
  const have = hub.remotes();
  const added = moved.filter((r) => r && typeof r.id === "string" && typeof r.token === "string" && !have.some((h) => h.id === r.id));
  mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  if (added.length) hub.save([...have, ...added]);
  rmSync(old, { force: true });
  log.info("hub: remote instances moved to `uniqlaw hub`", { count: added.length, to: join(hubDir, "hub-remotes.json") });
}

export class Hub {
  private pairings = new Map<string, Pairing>();
  private readonly file: string;

  constructor(private readonly o: { stateDir: string; name: string; log: Logger; fetch?: typeof fetch; list?: () => RuntimeInfo[] }) {
    this.file = join(o.stateDir, "hub-remotes.json");
  }
  private get fetch() { return this.o.fetch ?? fetch; }

  remotes(): Remote[] {
    try { return JSON.parse(readFileSync(this.file, "utf8")) as Remote[]; } catch { return []; }
  }
  /** Replace the remote list (0600). */
  save(list: Remote[]) { this.saveRemotes(list); }
  private saveRemotes(list: Remote[]) {
    mkdirSync(this.o.stateDir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 }); chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  private locals(): RuntimeInfo[] {
    return (this.o.list ?? listInstances)().filter((r) => r.webPort);
  }

  /** The instances on this machine and the paired remotes (each probed, 1.5 s). */
  async instances(): Promise<HubInstance[]> {
    const probe = async (inst: HubInstance): Promise<HubInstance> => {
      try {
        const r = await this.forward(inst.id, "/api/console/me", { method: "GET", signal: AbortSignal.timeout(1500) });
        if (r.status === 401) return { ...inst, online: false, error: "not authorized (pair again)" };
        if (!r.ok) return { ...inst, online: false, error: `HTTP ${r.status}` };
        const me = await r.json() as { version?: string };
        return { ...inst, online: true, ...(me.version ? { version: me.version } : {}) };
      } catch (e) { return { ...inst, online: false, error: e instanceof Error ? e.message : String(e) }; }
    };
    const localRows = this.locals();
    const locals = localRows.map((r) => probe({ id: r.instanceId, name: r.projectDir.split("/").filter(Boolean).at(-1) ?? r.instanceId,
      kind: "local", projectDir: r.projectDir, version: r.version, online: true }));
    // A remote that is also running on this machine is reached as a local one (its row shows once).
    const remotes = this.remotes().filter((r) => !localRows.some((l) => l.instanceId === r.id)).map((r) => probe({ id: r.id, name: r.name, kind: "remote", url: r.url, online: true }));
    return Promise.all([...locals, ...remotes]);
  }

  /** Where instance `id` serves, and what proves this hub to it. */
  private credentials(id: string): { base: string; headers: Record<string, string> } {
    const local = this.locals().find((r) => r.instanceId === id);
    if (local) return { base: baseOf(local), headers: { [HUB_HEADER]: hubSecret()! } };
    const remote = this.remotes().find((r) => r.id === id);
    if (!remote) throw new UnknownInstance(id);
    return { base: remote.url, headers: { authorization: `Bearer ${remote.token}` } };
  }

  /** For a WebSocket to instance `id` on behalf of a browser signed in here. */
  socketTo(id: string, apiPath: string, via: { id: string; name: string }): { url: string; headers: Record<string, string> } {
    const { base, headers } = this.credentials(id);
    return { url: `${base}${apiPath}`, headers: { ...headers, [VIA_ID_HEADER]: via.id, [VIA_NAME_HEADER]: encodeURIComponent(via.name) } };
  }

  /** Send `apiPath` (with its query) to an instance with the hub's credentials. */
  async forward(id: string, apiPath: string, init: { method: string; body?: BodyInit | null; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
    const { base, headers: own } = this.credentials(id);
    const headers: Record<string, string> = { ...init.headers, ...own };
    return this.fetch(`${base}${apiPath}`, { method: init.method, headers, redirect: "manual",
      ...(init.body != null ? { body: init.body, duplex: "half" } as RequestInit : {}), ...(init.signal ? { signal: init.signal } : {}) });
  }

  /** A phone signed out of this hub (docs §22): the instances stop counting it as one, best effort. */
  async forgetPhone(via: string): Promise<void> {
    await Promise.all([...this.locals().map((l) => l.instanceId), ...this.remotes().map((r) => r.id)].map((id) =>
      this.forward(id, "/api/phone", { method: "DELETE", headers: { [VIA_ID_HEADER]: via, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) }).catch(() => undefined)));
  }

  /** Where instance `id` serves, with no credential: for computers, which bring their own (docs §18, §21). */
  nodeBase(id: string): string {
    const local = this.locals().find((r) => r.instanceId === id);
    if (local) return baseOf(local);
    const remote = this.remotes().find((r) => r.id === id);
    if (!remote) throw new UnknownInstance(id);
    return remote.url;
  }

  /** A computer's pairing or model call to instance `id`: passed on as it came (its own token, if any), never with
   *  this hub's credentials, so the instance decides alone. `client` is the computer's address, for the instance's
   *  log and pairing list (a local instance trusts this hub, on loopback, to say so). */
  async nodeForward(req: Request, id: string, apiPath: string, client: string | undefined): Promise<Response> {
    let base: string;
    try { base = this.nodeBase(id); } catch { return Response.json({ ok: false, error: `unknown instance ${id}` }, { status: 404 }); }
    const headers = new Headers();
    req.headers.forEach((v, k) => { if (!NODE_DROP_REQ.has(k) && !k.startsWith("x-uniqlaw-")) headers.set(k, v); });
    if (client) headers.set("x-forwarded-for", client);
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let up: Response;
    try {
      up = await this.fetch(`${base}${apiPath}`, { method: req.method, headers, redirect: "manual", signal: req.signal,
        ...(hasBody ? { body: req.body, duplex: "half" } as RequestInit : {}) });
    } catch (e) {
      return Response.json({ ok: false, error: `instance ${id} unreachable: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 });
    }
    const out = new Headers();
    up.headers.forEach((v, k) => { if (!NODE_DROP_RES.has(k)) out.set(k, v); });
    return new Response(up.body, { status: up.status, headers: out });
  }

  /** A file of an HTML app (docs §23): asked without a credential, since the ticket in its address is one. The
   *  instance is told which host the browser used, and its policy headers go back as they are: they are what keeps
   *  the page in its box. */
  async view(req: Request, id: string, apiPath: string, base: string): Promise<Response> {
    let up: Response;
    try { up = await this.forward(id, apiPath, { method: req.method, headers: { [VIEW_BASE_HEADER]: base, [VIA_ID_HEADER]: "view" }, signal: req.signal }); }
    catch { return new Response("not found", { status: 404 }); }
    const out = new Headers({ "cache-control": "no-store" });
    for (const h of ["content-type", ...VIEW_HEADERS]) { const v = up.headers.get(h); if (v) out.set(h, v); }
    // Whatever the instance said, nothing of this route is ever served without a policy.
    if (!out.has("content-security-policy")) return new Response("not found", { status: 404, headers: { "x-content-type-options": "nosniff" } });
    return new Response(up.status === 200 ? up.body : "not found", { status: up.status === 200 ? 200 : 404, headers: out });
  }

  /** Proxy a browser request (already authenticated by this hub) to instance `id`. */
  async proxy(req: Request, id: string, apiPath: string, via: { id: string; name: string }): Promise<Response> {
    const headers: Record<string, string> = { [VIA_ID_HEADER]: via.id, [VIA_NAME_HEADER]: encodeURIComponent(via.name) };
    for (const h of PASS_REQ) { const v = req.headers.get(h); if (v) headers[h] = v; }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let up: Response;
    try {
      up = await this.forward(id, apiPath, { method: req.method, headers, body: hasBody ? await req.arrayBuffer() : null, signal: req.signal });
    } catch (e) {
      if (e instanceof UnknownInstance) return Response.json({ ok: false, error: `unknown instance ${id}` }, { status: 404 });
      return Response.json({ ok: false, error: `instance ${id} unreachable: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 });
    }
    const out = new Headers();
    for (const h of PASS_RES) { const v = up.headers.get(h); if (v) out.set(h, v); }
    // A 401 from the instance is the hub's credential failing, not the browser's: don't send the browser to pairing.
    if (up.status === 401) return Response.json({ ok: false, error: `instance ${id} refused this hub (pair it again)` }, { status: 502 });
    return new Response(up.body, { status: up.status, headers: out });
  }

  // ── pairing a remote instance (the M1 flow, as a non-browser client) ──

  async startPairing(rawUrl: string, name?: string): Promise<{ requestId: string; code: string; expiresAt: number; url: string }> {
    const url = normalizeUrl(rawUrl);
    for (const [k, p] of this.pairings) if (p.expiresAt < Date.now()) this.pairings.delete(k);
    const r = await this.fetch(`${url}/api/console/pair`, { method: "POST", headers: { "content-type": "application/json" }, redirect: "manual",
      body: JSON.stringify({ name: `UniQlaw hub ${this.o.name} on ${hostname()}` }), signal: AbortSignal.timeout(5000) });
    const b = await r.json().catch(() => ({})) as { ok?: boolean; error?: string; requestId?: string; code?: string; pollToken?: string; expiresAt?: number };
    if (!r.ok || !b.requestId || !b.code || !b.pollToken) throw new Error(b.error ?? `${url}: HTTP ${r.status} (is it a UniQlaw console?)`);
    this.pairings.set(b.requestId, { url, name: name?.trim() || new URL(url).host, requestId: b.requestId, pollToken: b.pollToken, code: b.code, expiresAt: b.expiresAt ?? Date.now() + 600_000 });
    return { requestId: b.requestId, code: b.code, expiresAt: b.expiresAt ?? Date.now() + 600_000, url };
  }

  async pollPairing(requestId: string): Promise<{ status: string; instance?: { id: string; name: string } }> {
    const p = this.pairings.get(requestId);
    if (!p) return { status: "unknown" };
    const r = await this.fetch(`${p.url}/api/console/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, redirect: "manual",
      body: JSON.stringify({ requestId, pollToken: p.pollToken }), signal: AbortSignal.timeout(5000) });
    const b = await r.json().catch(() => ({})) as { status?: string; token?: string; error?: string };
    if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
    if (b.status !== "approved") { if (b.status !== "pending") this.pairings.delete(requestId); return { status: b.status ?? "unknown" }; }
    this.pairings.delete(requestId);
    if (!b.token) throw new Error("approved, but the instance sent no token");
    const me = await this.fetch(`${p.url}/api/console/me`, { headers: { authorization: `Bearer ${b.token}` }, signal: AbortSignal.timeout(5000) })
      .then((x) => x.json() as Promise<{ instanceId?: string }>).catch(() => ({} as { instanceId?: string }));
    const id = me.instanceId && /^[\w-]{1,64}$/.test(me.instanceId) ? me.instanceId : createHash("sha256").update(p.url).digest("hex").slice(0, 8);
    this.saveRemotes([...this.remotes().filter((x) => x.id !== id && x.url !== p.url), { id, url: p.url, name: p.name, token: b.token, addedAt: Date.now() }]);
    this.o.log.info("remote instance paired", { id, url: p.url });
    return { status: "approved", instance: { id, name: p.name } };
  }

  /** Forget a remote (and sign the hub out there, best effort). */
  async removeRemote(id: string): Promise<boolean> {
    const list = this.remotes();
    const r = list.find((x) => x.id === id);
    if (!r) return false;
    await this.fetch(`${r.url}/api/console/logout`, { method: "POST", headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json" }, body: "{}",
      signal: AbortSignal.timeout(3000) }).catch(() => undefined);
    this.saveRemotes(list.filter((x) => x.id !== id));
    return true;
  }

  renameRemote(id: string, name: string): boolean {
    const list = this.remotes();
    const r = list.find((x) => x.id === id);
    if (!r || !name.trim()) return false;
    r.name = name.trim().slice(0, 64);
    this.saveRemotes(list);
    return true;
  }
}

class UnknownInstance extends Error {}

const enc = new TextEncoder();
const json = (v: unknown, status = 200) => Response.json(v, { status });

/** `/api/hub/*` for a signed-in hub user (`by`: who, for the log; `via`: who, for the instances). Undefined: not a hub route. */
export async function hubApi(req: Request, url: URL, hub: Hub, log: Logger, by: string, via: { id: string; name: string }): Promise<Response | undefined> {
  const path = url.pathname;
  if (!path.startsWith("/api/hub/")) return undefined;
  if (req.method === "GET" && path === "/api/hub/instances") return json({ ok: true, instances: await hub.instances() });
  // Every instance's live events in one stream (docs §17 M11), each tagged with `instance`, so the graph and the
  // office can show all of them without a connection per instance (browsers allow ~6 per host). `link` events say
  // when an instance's stream comes and goes.
  if (req.method === "GET" && path === "/api/hub/events") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 32);
    // A phone's own connection (docs §22): its alerts only, and few pings.
    const only = url.searchParams.get("only") === "alert" ? "?only=alert" : "";
    const abort = new AbortController();
    req.signal.addEventListener("abort", () => abort.abort());
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const send = (type: string, data: unknown) => { try { ctl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { abort.abort(); } };
    const relay = async (id: string) => {
      while (!abort.signal.aborted) {
        try {
          const up = await hub.forward(id, `/api/events${only}`, { method: "GET", headers: { accept: "text/event-stream", [VIA_ID_HEADER]: via.id, [VIA_NAME_HEADER]: encodeURIComponent(via.name) }, signal: abort.signal });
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
    const keep = setInterval(() => { try { ctl.enqueue(enc.encode(": ping\n\n")); } catch { abort.abort(); } }, only ? 240_000 : 20_000);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c;
        c.enqueue(enc.encode(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`));
        for (const id of ids) void relay(id);
      },
      cancel() { abort.abort(); },
    });
    abort.signal.addEventListener("abort", () => { clearInterval(keep); try { ctl.close(); } catch {} });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
  }
  if (req.method === "POST" && path === "/api/hub/remotes") {
    const b = (await req.json()) as { url?: string; name?: string };
    if (typeof b.url !== "string") return json({ ok: false, error: "url is required" }, 400);
    try { return json({ ok: true, ...await hub.startPairing(b.url, typeof b.name === "string" ? b.name : undefined) }); }
    catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
  }
  if (req.method === "POST" && path === "/api/hub/remotes/poll") {
    const b = (await req.json()) as { requestId?: string };
    if (typeof b.requestId !== "string") return json({ ok: false, error: "requestId is required" }, 400);
    try {
      const r = await hub.pollPairing(b.requestId);
      if (r.status === "approved") log.info("remote instance added to the hub", { by, id: r.instance?.id });
      return json({ ok: true, ...r });
    } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
  }
  const rm = path.match(/^\/api\/hub\/remotes\/([\w-]{1,64})(\/rename)?$/);
  if (rm && req.method === "DELETE" && !rm[2]) {
    if (!await hub.removeRemote(rm[1]!)) return json({ ok: false, error: "no such remote" }, 404);
    log.info("remote instance removed from the hub", { by, id: rm[1] });
    return json({ ok: true });
  }
  if (rm && req.method === "POST" && rm[2]) {
    const b = (await req.json()) as { name?: string };
    if (typeof b.name !== "string" || !hub.renameRemote(rm[1]!, b.name)) return json({ ok: false, error: "no such remote, or an empty name" }, 400);
    return json({ ok: true });
  }
  return json({ ok: false, error: "not found" }, 404);
}

