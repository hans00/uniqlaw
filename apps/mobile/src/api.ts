// The server's JSON API (the web console's), with the phone's device token.
import { fetch as streamingFetch } from "expo/fetch";
import { ApiError, request } from "./http.ts";
import { sseParser } from "./sse.ts";

export { ApiError };

/** A daemon or a hub this phone is paired with. */
export interface Server { base: string; token: string; hub: boolean; device: { id: string; name: string } }
/** One UniQlaw instance on it. `prefix`: "" on a daemon, "/i/<id>" through a hub. */
export interface Instance { id: string; name: string; prefix: string; online: boolean }

export interface Identity { name: string; emoji?: string; avatar?: string }
export interface Choice { id: string; channelKey: string; title: string; body?: string; options: string[]; createdAt: number; expiresAt?: number }
export interface ChatInfo { channelKey: string; platform: string; chatId: string; dm: boolean; title?: string; sender?: { id: string; name: string; username?: string } }
export interface Agent { name: string; role: "channel" | "job" | "worker" | "a2a" | "remote"; profile: string; provider: string; state: string; lastActivityAt?: number; chat?: ChatInfo; owner?: string }
export interface PhoneState { id: string; chat: string; delivery: { kind: "direct" } | { kind: "fcm"; app: Record<string, string> }; pushing: boolean }
export type LiveEvent = { type: string; channelKey?: string } & Record<string, unknown>;

const listeners = new Set<() => void>();
/** The server no longer knows this phone. */
export const onSignedOut = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export async function call<T = Record<string, unknown>>(s: Server, path: string, body?: unknown, method?: string): Promise<T> {
  try { return await request<T>(s.base, path, { token: s.token, body, ...(method ? { method } : {}) }); }
  catch (e) { if (e instanceof ApiError && e.status === 401) for (const l of listeners) l(); throw e; }
}

export const sessionPath = (i: Instance, key: string, what: string) => `${i.prefix}/api/sessions/${encodeURIComponent(key)}/${what}`;
export const authHeaders = (s: Server) => ({ authorization: `Bearer ${s.token}` });

export async function instancesOf(s: Server): Promise<Instance[]> {
  if (!s.hub) {
    const me = await call<{ instanceId?: string }>(s, "/api/console/me");
    return [{ id: me.instanceId ?? "main", name: "", prefix: "", online: true }];
  }
  const r = await call<{ instances: { id: string; name: string; online: boolean }[] }>(s, "/api/hub/instances");
  return r.instances.map((i) => ({ id: i.id, name: i.name, online: i.online, prefix: `/i/${encodeURIComponent(i.id)}` }));
}

const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** Sent every 20 s: without any for this long, the connection is gone. */
const SILENCE_MS = 50_000;

/** An instance's live events while the app is open; reconnects by itself until closed. */
export function subscribe(s: Server, i: Instance, on: (ev: LiveEvent) => void, onLive: (live: boolean) => void): () => void {
  let closed = false, fails = 0;
  let ctl: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = async () => {
    const c = ctl = new AbortController();
    let watch: ReturnType<typeof setTimeout> | undefined;
    const alive = () => { clearTimeout(watch); watch = setTimeout(() => c.abort(), SILENCE_MS); };
    try {
      alive();
      const r = await streamingFetch(`${s.base}${i.prefix}/api/events`, { headers: { ...authHeaders(s), accept: "text/event-stream" }, signal: c.signal });
      if (r.status === 401) { for (const l of listeners) l(); return; }
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const reader = r.body.getReader(), dec = new TextDecoder();
      const feed = sseParser((f) => {
        if (closed) return;
        if (f.type === "hello") { fails = 0; onLive(true); return; }
        try { on({ ...JSON.parse(f.data) as object, type: f.type } as LiveEvent); } catch { /* not JSON */ }
      });
      for (;;) { const { value, done } = await reader.read(); if (done) break; alive(); feed(dec.decode(value, { stream: true })); }
    } catch { /* below */ } finally { clearTimeout(watch); }
    if (closed) return;
    onLive(false);
    timer = setTimeout(() => void connect(), RETRY_MS[Math.min(fails++, RETRY_MS.length - 1)]);
  };
  void connect();
  return () => { closed = true; clearTimeout(timer); ctl?.abort(); };
}
