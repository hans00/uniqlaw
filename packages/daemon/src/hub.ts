// Console hub (docs §17 M4): the console a browser loaded proxies `/i/<instanceId>/api/*` (SSE included) to the
// other UniQlaw instances, so the browser holds one credential and needs no CORS.
// - Local instances (same machine, same user) come from listInstances(). They authenticate the hub with a
//   machine-local secret (`<state>/uniqlaw/hub.secret`, 0600), sent as `x-uniqlaw-hub`.
// - Remote instances are added by URL and paired once like any non-browser client (docs §17 M1); their device
//   token stays here (`.uniqlaw/hub-remotes.json`, 0600) and never reaches the browser.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Logger } from "@uniqlaw/core";
import { claimsDir, listInstances, type RuntimeInfo } from "./instance.ts";

export const HUB_HEADER = "x-uniqlaw-hub";
/** Who the hub is acting for (a label for logs and console chat; not a credential). */
export const VIA_ID_HEADER = "x-uniqlaw-via-id";
export const VIA_NAME_HEADER = "x-uniqlaw-via-name";

const secretPath = () => join(claimsDir(), "..", "hub.secret");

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
  id: string; name: string; kind: "self" | "local" | "remote";
  url?: string; projectDir?: string; version?: string; online: boolean; error?: string;
}
interface Pairing { url: string; name: string; requestId: string; pollToken: string; code: string; expiresAt: number }

const WILDCARD = new Set(["", "0.0.0.0", "::", "[::]"]);
const baseOf = (r: RuntimeInfo) => {
  const h = r.webHost && !WILDCARD.has(r.webHost) ? r.webHost : "127.0.0.1";
  return `http://${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${r.webPort}`;
};
/** Request headers passed through to the instance. Cookies, Origin, Sec-Fetch-* and the browser's auth are not. */
const PASS_REQ = ["content-type", "accept", "last-event-id"];
const PASS_RES = ["content-type", "cache-control"];

export function normalizeUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error("not a URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http(s) URLs");
  if (u.username || u.password) throw new Error("put no credentials in the URL");
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

export class Hub {
  private pairings = new Map<string, Pairing>();
  private readonly file: string;

  constructor(private readonly o: { stateDir: string; selfId: string; selfName: string; version: string; log: Logger; fetch?: typeof fetch }) {
    this.file = join(o.stateDir, "hub-remotes.json");
  }
  private get fetch() { return this.o.fetch ?? fetch; }

  remotes(): Remote[] {
    try { return JSON.parse(readFileSync(this.file, "utf8")) as Remote[]; } catch { return []; }
  }
  private saveRemotes(list: Remote[]) {
    mkdirSync(this.o.stateDir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 }); chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  private locals(): RuntimeInfo[] {
    return listInstances().filter((r) => r.instanceId !== this.o.selfId && r.webPort);
  }

  /** This instance, the other local ones, and the paired remotes (each probed, 1.5 s). */
  async instances(): Promise<HubInstance[]> {
    const self: HubInstance = { id: this.o.selfId, name: this.o.selfName, kind: "self", version: this.o.version, online: true };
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
    const remotes = this.remotes().filter((r) => r.id !== this.o.selfId && !localRows.some((l) => l.instanceId === r.id)).map((r) => probe({ id: r.id, name: r.name, kind: "remote", url: r.url, online: true }));
    return [self, ...await Promise.all([...locals, ...remotes])];
  }

  /** Send `apiPath` (with its query) to an instance with the hub's credentials. */
  async forward(id: string, apiPath: string, init: { method: string; body?: BodyInit | null; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
    const local = this.locals().find((r) => r.instanceId === id);
    const remote = local ? undefined : this.remotes().find((r) => r.id === id);
    if (!local && !remote) throw new UnknownInstance(id);
    const headers: Record<string, string> = { ...init.headers };
    let base: string;
    if (local) { base = baseOf(local); headers[HUB_HEADER] = hubSecret()!; }
    else { base = remote!.url; headers.authorization = `Bearer ${remote!.token}`; }
    return this.fetch(`${base}${apiPath}`, { method: init.method, headers, redirect: "manual",
      ...(init.body != null ? { body: init.body, duplex: "half" } as RequestInit : {}), ...(init.signal ? { signal: init.signal } : {}) });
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
      body: JSON.stringify({ name: `UniQlaw hub ${this.o.selfName} on ${hostname()}` }), signal: AbortSignal.timeout(5000) });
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

