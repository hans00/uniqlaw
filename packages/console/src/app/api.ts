// Same-origin JSON API client. Auth rides on the HttpOnly device cookie.
import { signal } from "@preact/signals";
import type { AppEvent } from "./apps-state.ts";

/** True when this console is `uniqlaw hub` (docs §21): it manages instances and has no agent of its own. A daemon's
 *  console shows that daemon only. */
export const hubMode = signal(false);
/** The instance the pages show, on the hub ("" on a daemon's console: itself). Requests go to /i/<id>/api/*. */
export const instance = signal<string>((() => { try { return localStorage.getItem("uq.instance") ?? ""; } catch { return ""; } })());
export function selectInstance(id: string) {
  instance.value = id;
  try { if (id) localStorage.setItem("uq.instance", id); else localStorage.removeItem("uq.instance"); } catch { /* private mode */ }
}
/** The hub's own routes (this browser's sign-in, its devices, the instance list); everything else is an instance's. */
const hubOnly = (path: string) => path.startsWith("/api/hub/") || /^\/api\/console\/(me|pair|logout|devices)(\/|$)/.test(path);
export const routed = (path: string) => (hubMode.value && instance.value && !hubOnly(path) ? `/i/${encodeURIComponent(instance.value)}${path}` : path);

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body?: Record<string, unknown>) { super(message); }
}

/** GET from a given instance (`base` = "" for this console's own, "/i/<id>" for another), whatever the pages show. */
export async function apiAt<T = Record<string, unknown>>(base: string, path: string): Promise<T> {
  const r = await fetch(`${base}${path}`, { credentials: "same-origin" });
  let data: Record<string, unknown> = {};
  try { data = await r.json(); } catch {}
  if (!r.ok || data.ok === false) throw new ApiError(r.status, String(data.error ?? `${path}: HTTP ${r.status}`), data);
  return data as T;
}

export async function api<T = Record<string, unknown>>(path: string, body?: unknown, method?: string): Promise<T> {
  const m = method ?? (body === undefined ? "GET" : "POST");
  const init: RequestInit = { credentials: "same-origin", method: m };
  // Every browser write is JSON (the API refuses anything else from a browser, against cross-site requests), so a
  // DELETE without a body still sends "{}".
  if (body !== undefined || (m !== "GET" && m !== "HEAD")) { init.headers = { "content-type": "application/json" }; init.body = JSON.stringify(body ?? {}); }
  const r = await fetch(routed(path), init);
  let data: Record<string, unknown> = {};
  try { data = await r.json(); } catch {}
  if (!r.ok || data.ok === false) throw new ApiError(r.status, String(data.error ?? `${path}: HTTP ${r.status}`), data);
  return data as T;
}

export type RuntimeEvent =
  | { type: "hello"; at: number }
  | { type: "state"; channelKey: string; state: string; at: number }
  | { type: "turn_start"; channelKey: string; at: number }
  | { type: "turn_end"; channelKey: string; reason: string; error?: string; at: number }
  | { type: "transcript"; channelKey: string; entry: { kind: string; text: string; at: number } }
  | { type: "console"; op: "send" | "edit" | "delete" | "typing" | "choice" | "choice_done"; deviceId: string; channelKey: string; id: string;
      text?: string; title?: string; options?: string[]; index?: number; expiresAt?: number; at: number }
  | { type: "bus"; from: string; to: string; mode: "ask" | "trigger" | "notify" | "result" | "worker" | "a2a"; taskId?: string; ok?: boolean; at: number }
  | { type: "tool"; channelKey: string; op: "start" | "end"; id: string; name: string; title?: string; label?: string; ok?: boolean; summary?: string; at: number }
  | { type: "permission"; channelKey: string; op: "ask" | "done"; id: string; tool: string; at: number }
  | { type: "computer"; op: "start" | "end" | "control"; desktop?: string; channelKey?: string; at: number }
  | { type: "message"; dir: "in" | "out"; platform: string; chat: string; at: number }
  | AppEvent;

/** Live event stream; reconnects on its own (EventSource). Returns a close function. */
export function subscribe(on: (ev: RuntimeEvent) => void, onLive: (live: boolean) => void): () => void {
  return subscribeAt(routed("/api/events"), on, onLive);
}
interface Listener { on: (ev: RuntimeEvent) => void; onLive: (live: boolean) => void }
interface Stream { es: EventSource; live?: boolean; listeners: Set<Listener> }
const streams = new Map<string, Stream>();
/** The same for a given URL (another instance's stream through the hub: /i/<id>/api/events). One connection per URL,
 *  however many listen: over HTTP/1.1 a browser opens six to a server, and calls wait behind them. */
export function subscribeAt(url: string, on: (ev: RuntimeEvent) => void, onLive: (live: boolean) => void = () => {}): () => void {
  const me: Listener = { on, onLive };
  let s = streams.get(url);
  if (s) { s.listeners.add(me); if (s.live !== undefined) onLive(s.live); } else {
    const es = new EventSource(url), fresh: Stream = s = { es, listeners: new Set([me]) };
    streams.set(url, fresh);
    const handle = (m: MessageEvent) => {
      let ev: RuntimeEvent;
      try { ev = JSON.parse(m.data) as RuntimeEvent; } catch { return; }
      for (const l of [...fresh.listeners]) try { l.on(ev); } catch (e) { console.error(e); }
    };
    const live = (v: boolean) => { fresh.live = v; for (const l of [...fresh.listeners]) l.onLive(v); };
    for (const t of ["state", "turn_start", "turn_end", "transcript", "console", "bus", "tool", "permission", "message", "computer", "app"]) es.addEventListener(t, handle as EventListener);
    es.addEventListener("hello", () => live(true));
    es.onerror = () => live(false);
  }
  const mine = s;
  return () => {
    if (!mine.listeners.delete(me) || mine.listeners.size) return;
    mine.es.close();
    if (streams.get(url) === mine) streams.delete(url);
  };
}

/** Line diff (LCS) for small texts: each line marked " " (same), "-" (only in a) or "+" (only in b). */
export function lineDiff(a: string, b: string): { op: " " | "-" | "+"; line: string }[] {
  const x = a.split("\n"), y = b.split("\n");
  if (x.length * y.length > 4_000_000) return [...x.map((line) => ({ op: "-" as const, line })), ...y.map((line) => ({ op: "+" as const, line }))];
  const n = x.length, m = y.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = x[i] === y[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: " ", line: x[i]! }); i++; j++; }
    else if (L[i + 1]![j]! >= L[i]![j + 1]!) out.push({ op: "-", line: x[i++]! });
    else out.push({ op: "+", line: y[j++]! });
  }
  while (i < n) out.push({ op: "-", line: x[i++]! });
  while (j < m) out.push({ op: "+", line: y[j++]! });
  return out;
}

export const fmtTime = (ms?: number | null) => (ms ? new Date(ms).toLocaleString(document.documentElement.lang || undefined) : "—");
export const prettyCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
