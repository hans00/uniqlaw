// Network graph (docs §17 M5): sessions, workers, remote agents and callers as a d3-force layout. Busy nodes pulse;
// every bus message (ask, trigger, notify, worker task, A2A, result) travels its edge as a packet coloured by mode;
// Claude's Task / Agent tool calls appear as subagent nodes beside their session while they run.
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, fmtTime, type RuntimeEvent } from "../api.ts";
import { onEvent, openSession } from "../shell.tsx";

type Kind = "chat" | "internal" | "a2a" | "remote" | "worker" | "external" | "subagent";
interface Agent { name: string; kind: Exclude<Kind, "external" | "subagent">; state: string; profile: string; provider: string; owner?: string; queue?: number; lastActivityAt?: number }
interface GNode extends SimulationNodeDatum {
  id: string; kind: Kind; label: string; state: string; parent?: string;
  profile?: string; provider?: string; queue?: number; bornAt: number; leavingAt?: number; tool?: string; toolAt?: number;
}
type LinkKind = "owner" | "sub" | "bus";
interface GLink extends SimulationLinkDatum<GNode> { id: string; kind: LinkKind; lastAt: number; source: string | GNode; target: string | GNode }
type BusMode = "ask" | "trigger" | "notify" | "result" | "worker" | "a2a";
interface Packet { from: string; to: string; mode: BusMode; start: number; ok?: boolean }
interface Seen { from: string; to: string; mode: BusMode; at: number; ok?: boolean }

const PACKET_MS = 1100;
const LEAVE_MS = 600;
const BUS_LINK_TTL = 10 * 60_000;
export const MODE_COLOUR: Record<BusMode, string> = { ask: "#3b82f6", trigger: "#f59e0b", notify: "#94a3b8", result: "#22c55e", worker: "#a855f7", a2a: "#06b6d4" };
const RADIUS: Record<Kind, number> = { chat: 17, worker: 15, internal: 13, a2a: 13, remote: 15, external: 10, subagent: 9 };
const GLYPH: Record<Kind, string> = { chat: "💬", worker: "🛠", internal: "⏱", a2a: "↯", remote: "🌐", external: "⌨", subagent: "✦" };
const BUSY = new Set(["running", "interrupting", "opening"]);

const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const short = (s: string, n = 24) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const idOf = (x: string | GNode) => (typeof x === "string" ? x : x.id);

export function Graph() {
  const nodes = useRef(new Map<string, GNode>());
  const links = useRef(new Map<string, GLink>());
  const packets = useRef<Packet[]>([]);
  const seen = useRef<Seen[]>([]);
  const sim = useRef<Simulation<GNode, GLink>>();
  const [, setFrame] = useState(0);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 900, h: 560 });
  const svgRef = useRef<SVGSVGElement>(null);
  const raf = useRef(0);

  // One render per animation frame while anything moves.
  const kick = () => { if (!raf.current) raf.current = requestAnimationFrame(loop); };
  /** Fit once the first layout settles, unless the user has panned or zoomed already. */
  const autoFit = useRef(true);
  const loop = () => {
    raf.current = 0;
    if (autoFit.current && nodes.current.size && (sim.current?.alpha() ?? 1) < 0.15) { autoFit.current = false; fitRef.current(); }
    const now = performance.now();
    packets.current = packets.current.filter((p) => now - p.start < PACKET_MS);
    let structural = false;
    for (const [id, n] of nodes.current) if (n.leavingAt && Date.now() - n.leavingAt > LEAVE_MS) { nodes.current.delete(id); structural = true; }
    if (structural) rebuild(0.1);
    setFrame((f) => (f + 1) % 1_000_000);
    if (packets.current.length || (sim.current?.alpha() ?? 0) > 0.01 || [...nodes.current.values()].some((n) => n.leavingAt || Date.now() - n.bornAt < 500)) kick();
  };

  const rebuild = (alpha = 0.6) => {
    const s = sim.current!;
    // Links only between nodes that exist.
    for (const [id, l] of links.current) if (!nodes.current.has(idOf(l.source)) || !nodes.current.has(idOf(l.target))) links.current.delete(id);
    s.nodes([...nodes.current.values()]);
    (s.force("link") as ReturnType<typeof forceLink<GNode, GLink>>).links([...links.current.values()]);
    s.alpha(Math.max(s.alpha(), alpha)).restart();
    kick();
  };

  /** A node near `near` (so it grows out of what it belongs to), or at the edge for strangers. */
  const place = (n: GNode, near?: string) => {
    const p = near ? nodes.current.get(near) : undefined;
    const a = Math.random() * Math.PI * 2;
    if (p?.x !== undefined) { n.x = p.x + Math.cos(a) * 30; n.y = p.y! + Math.sin(a) * 30; }
    else { n.x = Math.cos(a) * 200; n.y = Math.sin(a) * 200; }
  };
  const ensure = (id: string, kind: Kind, near?: string): GNode => {
    let n = nodes.current.get(id);
    if (n) { if (n.leavingAt) n.leavingAt = undefined; return n; }
    n = { id, kind, label: id, state: kind === "external" ? "external" : "closed", bornAt: Date.now() };
    place(n, near);
    nodes.current.set(id, n);
    return n;
  };
  const link = (a: string, b: string, kind: LinkKind) => {
    const id = kind === "bus" ? [a, b].sort().join("⇄") : `${a}→${b}`;
    const l = links.current.get(id);
    if (l) { l.lastAt = Date.now(); return false; }
    links.current.set(id, { id, source: a, target: b, kind, lastAt: Date.now() });
    return true;
  };

  const load = async () => {
    const r = await api<{ agents: Agent[] }>("/api/agents");
    let changed = false;
    const ids = new Set(r.agents.map((a) => a.name));
    for (const a of r.agents) {
      const fresh = !nodes.current.has(a.name);
      const n = ensure(a.name, a.kind, a.owner);
      Object.assign(n, { kind: a.kind, state: a.state, profile: a.profile, provider: a.provider, queue: a.queue, label: a.name });
      if (a.owner) changed = link(a.owner, a.name, "owner") || changed;
      changed ||= fresh;
    }
    // Sessions gone from the list (forgotten workers) leave; callers and subagents are ours to manage.
    for (const n of nodes.current.values()) if (!ids.has(n.id) && n.kind !== "external" && n.kind !== "subagent" && !n.leavingAt) { n.leavingAt = Date.now(); changed = true; }
    if (changed) rebuild(); else kick();
  };

  useEffect(() => {
    const s = forceSimulation<GNode, GLink>()
      .force("link", forceLink<GNode, GLink>().id((d) => d.id).distance((l) => (l.kind === "sub" ? 46 : l.kind === "owner" ? 90 : 130)).strength((l) => (l.kind === "bus" ? 0.25 : 0.8)))
      .force("charge", forceManyBody<GNode>().strength((d) => (d.kind === "subagent" ? -60 : -320)))
      .force("collide", forceCollide<GNode>((d) => RADIUS[d.kind] + 14))
      .force("center", forceCenter(0, 0))
      .force("x", forceX(0).strength(0.04)).force("y", forceY(0).strength(0.06))
      .alphaDecay(0.03)
      .on("tick", kick);
    sim.current = s;
    // Start with the edges of the last few minutes' tasks (no packets for them).
    void load().then(() => api<{ routes: { fromSession: string; toSession: string; updatedAt: number }[] }>("/api/bus/recent?minutes=10")).then((r) => {
      for (const t of r.routes.reverse()) {
        for (const id of [t.fromSession, t.toSession]) if (!nodes.current.has(id)) ensure(id, id.startsWith("a2a:") ? "remote" : "external");
        link(t.fromSession, t.toSession, "bus");
        const l = links.current.get([t.fromSession, t.toSession].sort().join("⇄"));
        if (l) l.lastAt = Math.max(t.updatedAt, Date.now() - 110_000);
      }
      rebuild();
    }).catch(() => {});
    const t = setInterval(() => { void load().catch(() => {}); }, 15_000);
    const prune = setInterval(() => {
      let changed = false;
      for (const [id, l] of links.current) if (l.kind === "bus" && Date.now() - l.lastAt > BUS_LINK_TTL) { links.current.delete(id); changed = true; }
      for (const n of nodes.current.values()) if (n.kind === "external" && !n.leavingAt && ![...links.current.values()].some((l) => idOf(l.source) === n.id || idOf(l.target) === n.id)) { n.leavingAt = Date.now(); changed = true; }
      if (changed) rebuild(0.2);
    }, 30_000);
    const off = onEvent((ev: RuntimeEvent) => {
      if (ev.type === "state") {
        const n = nodes.current.get(ev.channelKey);
        if (n) { n.state = ev.state; kick(); } else void load().catch(() => {});
        return;
      }
      if (ev.type === "turn_end") {
        // Subagents of a finished turn are done.
        for (const n of nodes.current.values()) if (n.parent === ev.channelKey && !n.leavingAt) n.leavingAt = Date.now();
        kick();
        return;
      }
      if (ev.type === "bus") {
        const known = (id: string) => nodes.current.has(id);
        const ext = (id: string) => (id.startsWith("a2a:") ? "remote" : "external") as Kind;
        let fresh = false;
        if (!known(ev.from)) { ensure(ev.from, ext(ev.from), ev.to); fresh = true; }
        if (!known(ev.to)) { ensure(ev.to, ext(ev.to), ev.from); fresh = true; }
        if (link(ev.from, ev.to, "bus")) fresh = true;
        packets.current.push({ from: ev.from, to: ev.to, mode: ev.mode, start: performance.now(), ...(ev.ok !== undefined ? { ok: ev.ok } : {}) });
        seen.current = [{ from: ev.from, to: ev.to, mode: ev.mode, at: ev.at, ...(ev.ok !== undefined ? { ok: ev.ok } : {}) }, ...seen.current].slice(0, 200);
        if (fresh) { rebuild(0.4); void load().catch(() => {}); } else kick();
        return;
      }
      if (ev.type === "tool") {
        const parent = nodes.current.get(ev.channelKey);
        if (!parent) return;
        if (ev.op === "start") { parent.tool = ev.name; parent.toolAt = Date.now(); }
        else if (parent.tool) parent.tool = undefined;
        if (ev.label !== undefined || nodes.current.has(`${ev.channelKey}#${ev.id}`)) {
          const id = `${ev.channelKey}#${ev.id}`;
          if (ev.op === "start") {
            const n = ensure(id, "subagent", ev.channelKey);
            Object.assign(n, { label: ev.label ?? ev.name, state: "running", parent: ev.channelKey, provider: ev.name });
            link(ev.channelKey, id, "sub");
            rebuild(0.3);
          } else {
            const n = nodes.current.get(id);
            if (n) { n.state = ev.ok === false ? "failed" : "done"; n.leavingAt = Date.now() + 400; }
          }
        }
        kick();
      }
    });
    return () => { off(); clearInterval(t); clearInterval(prune); s.stop(); cancelAnimationFrame(raf.current); raf.current = 0; };
  }, []);

  // Fill the card.
  useEffect(() => {
    const el = svgRef.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: Math.max(420, Math.min(innerHeight - 190, 900)) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── pan, zoom, drag ──
  const toWorld = (cx: number, cy: number) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (cx - r.left - size.w / 2 - view.x) / view.k, y: (cy - r.top - size.h / 2 - view.y) / view.k };
  };
  const drag = useRef<{ node?: GNode; panFrom?: { x: number; y: number; vx: number; vy: number }; moved: boolean } | null>(null);
  const down = (e: PointerEvent, node?: GNode) => {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    if (node) { drag.current = { node, moved: false }; node.fx = node.x; node.fy = node.y; sim.current!.alphaTarget(0.25).restart(); }
    else drag.current = { panFrom: { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y }, moved: false };
    autoFit.current = false;
  };
  const move = (e: PointerEvent) => {
    const d = drag.current; if (!d) return;
    d.moved = true;
    if (d.node) { const p = toWorld(e.clientX, e.clientY); d.node.fx = p.x; d.node.fy = p.y; kick(); }
    else if (d.panFrom) setView({ ...view, x: d.panFrom.vx + e.clientX - d.panFrom.x, y: d.panFrom.vy + e.clientY - d.panFrom.y });
  };
  const up = () => {
    const d = drag.current; drag.current = null;
    if (!d) return;
    if (d.node) { d.node.fx = null; d.node.fy = null; sim.current!.alphaTarget(0); if (!d.moved) setSel(d.node.id); }
    else if (!d.moved) setSel(null);
  };
  const wheel = (e: WheelEvent) => {
    e.preventDefault();
    autoFit.current = false;
    const k = Math.min(3, Math.max(0.3, view.k * Math.exp(-e.deltaY * 0.0015)));
    const r = svgRef.current!.getBoundingClientRect();
    const cx = e.clientX - r.left - size.w / 2, cy = e.clientY - r.top - size.h / 2;
    setView({ k, x: cx - ((cx - view.x) * k) / view.k, y: cy - ((cy - view.y) * k) / view.k });
  };
  const fitRef = useRef(() => {});
  const fit = () => {
    const ns = [...nodes.current.values()];
    if (!ns.length) return setView({ x: 0, y: 0, k: 1 });
    const xs = ns.map((n) => n.x ?? 0), ys = ns.map((n) => n.y ?? 0);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = Math.min(1.8, Math.max(0.3, Math.min(size.w / (x1 - x0 + 160), size.h / (y1 - y0 + 160))));
    setView({ k, x: (-(x0 + x1) / 2) * k, y: (-(y0 + y1) / 2) * k });
  };
  fitRef.current = fit;

  const all = [...nodes.current.values()];
  const now = performance.now();
  const sNode = sel ? nodes.current.get(sel) : undefined;
  const activeLinks = useMemo(() => new Set<string>(), []);
  activeLinks.clear();
  for (const p of packets.current) activeLinks.add([p.from, p.to].sort().join("⇄"));
  const counts = { busy: all.filter((n) => BUSY.has(n.state)).length, total: all.filter((n) => n.kind !== "external").length };

  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">Graph</h1>
        <span class="muted small">{counts.total} agents · {counts.busy} working</span>
        <span class="spacer" />
        <span class="legend">{(Object.keys(MODE_COLOUR) as BusMode[]).map((m) => <span><i style={`background:${MODE_COLOUR[m]}`} />{m}</span>)}</span>
        <button onClick={fit}>Fit</button>
      </div>
      <div class="graph-wrap">
        <section class="card graph-card">
          <svg ref={svgRef} class="graph" width={size.w} height={size.h} viewBox={`${-size.w / 2} ${-size.h / 2} ${size.w} ${size.h}`}
            onPointerDown={(e) => down(e as unknown as PointerEvent)} onPointerMove={(e) => move(e as unknown as PointerEvent)} onPointerUp={up} onPointerCancel={up}
            onWheel={(e) => wheel(e as unknown as WheelEvent)}>
            <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
              {[...links.current.values()].map((l) => {
                const a = typeof l.source === "object" ? l.source : nodes.current.get(l.source), b = typeof l.target === "object" ? l.target : nodes.current.get(l.target);
                if (a?.x === undefined || b?.x === undefined) return null;
                const age = Date.now() - l.lastAt;
                const op = l.kind === "bus" ? Math.max(0.18, 1 - age / 120_000) : 0.7;
                const leaving = a.leavingAt || b.leavingAt;
                return <line key={l.id} class={`edge ${l.kind} ${activeLinks.has(l.id) ? "active" : ""}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} style={`opacity:${leaving ? 0 : op}`} />;
              })}
              {all.map((n) => {
                const r = RADIUS[n.kind];
                const busy = BUSY.has(n.state);
                const cls = `node k-${n.kind} s-${n.state} ${busy ? "busy" : ""} ${n.leavingAt ? "leaving" : ""} ${sel === n.id ? "sel" : ""}`;
                return (
                  <g key={n.id} class={cls} transform={`translate(${n.x ?? 0},${n.y ?? 0})`} onPointerDown={(e) => down(e as unknown as PointerEvent, n)}>
                    <g class="pop">
                      {busy && <circle class="pulse" r={r} />}
                      <circle class="body" r={r} />
                      <text class="glyph" y={r * 0.36} font-size={r * 0.95}>{GLYPH[n.kind]}</text>
                      {n.tool && busy && n.kind !== "subagent" && <text class="tool" y={-r - 6}>{short(n.tool, 18)}</text>}
                      <text class="label" y={r + 14}>{short(n.kind === "subagent" ? n.label : n.label, n.kind === "subagent" ? 28 : 24)}</text>
                    </g>
                  </g>
                );
              })}
              {packets.current.map((p) => {
                const a = nodes.current.get(p.from), b = nodes.current.get(p.to);
                if (a?.x === undefined || b?.x === undefined) return null;
                const t = ease(Math.min(1, (now - p.start) / PACKET_MS));
                const x = a.x + (b.x - a.x) * t, y = a.y! + (b.y! - a.y!) * t;
                const tx = a.x + (b.x - a.x) * Math.max(0, t - 0.12), ty = a.y! + (b.y! - a.y!) * Math.max(0, t - 0.12);
                const c = p.ok === false ? "var(--danger)" : MODE_COLOUR[p.mode];
                return <g class="packet"><line x1={tx} y1={ty} x2={x} y2={y} stroke={c} /><circle cx={x} cy={y} r={5} fill={c} /></g>;
              })}
            </g>
          </svg>
          {all.length === 0 && <p class="muted graph-empty">No sessions yet.</p>}
        </section>
        {sNode && (
          <aside class="card pad graph-side">
            <div class="toolbar"><h2 style="margin:0;overflow-wrap:anywhere">{sNode.label}</h2><span class="spacer" /><button class="ghost" onClick={() => setSel(null)} aria-label="Close">✕</button></div>
            <p class="small" style="margin:4px 0 8px"><span class="state">{sNode.state}</span> <span class="muted">{sNode.kind}{sNode.profile ? ` · ${sNode.profile}` : ""}{sNode.provider ? ` · ${sNode.provider}` : ""}{sNode.queue ? ` · ${sNode.queue} queued` : ""}</span></p>
            {sNode.kind === "subagent" && <p class="small muted">Subagent of {sNode.parent} ({sNode.provider} tool call)</p>}
            {sNode.tool && <p class="small">Running <code>{sNode.tool}</code></p>}
            {!["external", "subagent", "remote"].includes(sNode.kind) && (
              <button class="primary" onClick={() => { openSession.value = sNode.id; location.hash = "#sessions"; }}>Open session</button>
            )}
            <h2 style="margin-top:14px">Recent messages</h2>
            <ul class="bus-log">
              {seen.current.filter((s) => s.from === sNode.id || s.to === sNode.id).slice(0, 30).map((s) => (
                <li><i style={`background:${s.ok === false ? "var(--danger)" : MODE_COLOUR[s.mode]}`} />{s.from === sNode.id ? `→ ${s.to}` : `← ${s.from}`} <span class="muted">{s.mode}{s.ok === false ? " (failed)" : ""} · {fmtTime(s.at)}</span></li>
              ))}
              {!seen.current.some((s) => s.from === sNode.id || s.to === sNode.id) && <li class="muted">None since this page opened.</li>}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
}
