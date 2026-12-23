// Every instance this console reaches, as one model for the graph and the office (docs §17 M11): who each one is
// (identity), its sessions that have been active lately, and its live events. On the hub (docs §21) that is every
// instance it manages, through one merged stream (/api/hub/events); a daemon's console has just itself.
// An "agent" here is an instance; its sessions are what it is busy with.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, apiAt, hubMode, subscribeAt, type RuntimeEvent } from "./api.ts";
import type { Identity } from "./identity.tsx";
import type { AgentRow } from "./labels.ts";

export interface FleetInstance { id: string; base: string; name: string; kind: "self" | "local" | "remote"; online: boolean; live: boolean;
  identity: Identity | null; agents: AgentRow[] }
export type FleetEvent = RuntimeEvent & { instance: string };

/** How long a session counts as active after its last turn. */
export const WINDOWS = [{ ms: 3600_000, label: "1 h" }, { ms: 6 * 3600_000, label: "6 h" }, { ms: 24 * 3600_000, label: "24 h" }, { ms: 7 * 86400_000, label: "7 d" }, { ms: 0, label: "all" }];
const WINDOW_KEY = "uq.fleet.window";
export const loadWindow = () => { try { const raw = localStorage.getItem(WINDOW_KEY); const v = Number(raw); return raw !== null && WINDOWS.some((w) => w.ms === v) ? v : 24 * 3600_000; } catch { return 24 * 3600_000; } };
export const saveWindow = (ms: number) => { try { localStorage.setItem(WINDOW_KEY, String(ms)); } catch { /* private mode */ } };

const BUSY = new Set(["running", "interrupting", "opening"]);
export const isBusy = (s: string) => BUSY.has(s);
/** Sessions worth showing: working now, or active within the window. Remote agents and inbound A2A are not desks. */
export function activeSessions(agents: AgentRow[], windowMs: number, now = Date.now()): AgentRow[] {
  return agents.filter((a) => a.role !== "remote" && a.kind !== "remote" && a.role !== "a2a" && a.kind !== "a2a")
    .filter((a) => isBusy(a.state) || !windowMs || (a.lastActivityAt ?? 0) >= now - windowMs);
}
export const isWorker = (a: { name: string; role?: string; kind?: string }) => a.role === "worker" || a.kind === "worker" || a.name.startsWith("worker:");

interface HubRow { id: string; name: string; kind: "self" | "local" | "remote"; online: boolean }

/** Loads the fleet and keeps it current; `onEvent` gets every instance's events (tagged). */
export function useFleet(onEvent: (ev: FleetEvent) => void) {
  const [list, setList] = useState<FleetInstance[]>([]);
  const ref = useRef<FleetInstance[]>([]);
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const put = (next: FleetInstance[]) => { ref.current = next; setList(next); };
  const patch = (id: string, p: Partial<FleetInstance>) => put(ref.current.map((i) => (i.id === id ? { ...i, ...p } : i)));

  const loadOne = async (i: FleetInstance) => {
    const [agents, identity] = await Promise.all([
      apiAt<{ agents: AgentRow[] }>(i.base, "/api/agents").then((r) => r.agents).catch(() => i.agents),
      apiAt<{ identity: Identity }>(i.base, "/api/identity").then((r) => r.identity).catch(() => i.identity),
    ]);
    patch(i.id, { agents, identity });
  };

  useEffect(() => {
    let es: EventSource | undefined;
    let close: (() => void) | undefined;
    let stop = false;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const refresh = (id: string, ms = 400) => {
      clearTimeout(timers.get(id));
      timers.set(id, setTimeout(() => { const i = ref.current.find((x) => x.id === id); if (i) void loadOne(i); }, ms));
    };
    const start = async () => {
      let rows: HubRow[];
      if (hubMode.value) {
        try { rows = (await api<{ instances: HubRow[] }>("/api/hub/instances")).instances; }
        catch { rows = []; }
      } else {
        let self = "";
        try { self = (await api<{ instanceId?: string }>("/api/console/me")).instanceId ?? ""; } catch { /* old daemon */ }
        rows = [{ id: self || "self", name: "UniQlaw", kind: "self", online: true }];
      }
      if (stop) return;
      const prev = new Map(ref.current.map((i) => [i.id, i]));
      put(rows.map((r) => ({ id: r.id, base: r.kind === "self" ? "" : `/i/${encodeURIComponent(r.id)}`, name: r.name, kind: r.kind, online: r.online,
        live: prev.get(r.id)?.live ?? false, identity: prev.get(r.id)?.identity ?? null, agents: prev.get(r.id)?.agents ?? [] })));
      await Promise.all(ref.current.filter((i) => i.online).map(loadOne));
      es?.close(); close?.();
      if (!hubMode.value) {
        const id = ref.current[0]!.id;
        close = subscribeAt("/api/events", (ev) => {
          if (ev.type === "state" || ev.type === "turn_start" || ev.type === "turn_end") refresh(id);
          cb.current({ ...ev, instance: id });
        }, (on) => patch(id, { live: on }));
        return;
      }
      const ids = ref.current.filter((i) => i.online).map((i) => i.id);
      es = new EventSource(`/api/hub/events?ids=${ids.map(encodeURIComponent).join(",")}`);
      const handle = (m: MessageEvent) => {
        let ev: FleetEvent;
        try { ev = JSON.parse(m.data) as FleetEvent; } catch { return; }
        if (!ev.instance) return;
        if (ev.type === "state" || ev.type === "turn_start" || ev.type === "turn_end") refresh(ev.instance);
        cb.current(ev);
      };
      for (const t of ["state", "turn_start", "turn_end", "bus", "tool", "permission", "message", "computer"]) es.addEventListener(t, handle as EventListener);
      es.addEventListener("link", ((m: MessageEvent) => { try { const l = JSON.parse(m.data) as { instance: string; live: boolean }; patch(l.instance, { live: l.live }); if (l.live) refresh(l.instance, 0); } catch {} }) as EventListener);
    };
    void start();
    const poll = setInterval(() => { for (const i of ref.current) if (i.online) void loadOne(i); }, 20_000);
    const relist = setInterval(() => void start(), 120_000);
    return () => { stop = true; es?.close(); close?.(); clearInterval(poll); clearInterval(relist); for (const t of timers.values()) clearTimeout(t); };
  }, []);

  return list;
}

/** The avatar URL of an instance, if it has one. */
export const avatarOf = (i: FleetInstance) => (i.identity?.avatar ? `${i.base}/api/identity/avatar?${i.identity.avatar}` : undefined);
export const nameOf = (i: FleetInstance) => i.identity?.name ?? i.name;

/** "http://localhost:4100/x" → "loop:4100": one key for every way the same host is written. */
function origin(u: string): string | undefined {
  try {
    const x = new URL(u);
    const loop = ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"].includes(x.hostname);
    return `${loop ? "loop" : x.hostname}:${x.port || (x.protocol === "https:" ? "443" : "80")}`;
  } catch { return undefined; }
}
/** Which of each instance's remote agents (A2A) are other instances of the fleet: their URL matches an endpoint
 *  that instance publishes. instance id → (remote agent name → instance id). */
export function peerMap(fleet: FleetInstance[]): Record<string, Record<string, string>> {
  const owner = new Map<string, string>();
  for (const f of fleet) for (const e of f.identity?.endpoints ?? []) { const o = origin(e); if (o) owner.set(o, f.id); }
  const out: Record<string, Record<string, string>> = {};
  for (const f of fleet) {
    for (const a of f.agents) {
      if ((a.kind !== "remote" && a.role !== "remote") || !a.url) continue;
      const o = origin(a.url), to = o ? owner.get(o) : undefined;
      if (to && to !== f.id) (out[f.id] ??= {})[a.name] = to;
    }
  }
  return out;
}
