// Network graph (docs §17 M5, M11). An agent is a UniQlaw instance: one large node with its avatar, pulsing while
// any of its chats is working. Its workers and Claude's Task / Agent subagents hang off it as small nodes. Chat
// platforms (Telegram, Discord, the console, …) sit on an outer ring: every message that comes in or goes out
// travels between the platform and the instance, and agent messages (ask, trigger, notify, worker task, A2A,
// result) travel between the nodes involved. Sessions idle longer than the chosen window are left out.
import { forceCollide, forceLink, forceManyBody, forceRadial, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { useEffect, useRef, useState } from "preact/hooks";
import { selectInstance } from "../api.ts";
import { activeSessions, avatarOf, isBusy, isWorker, loadWindow, nameOf, peerMap, saveWindow, useFleet, WINDOWS, type FleetEvent, type FleetInstance } from "../fleet.ts";
import { N, t } from "../i18n.ts";
import { ago, keyLabel, platformName, sessionTitle } from "../labels.ts";
import { openSession } from "../shell.tsx";
import { PLATFORM_LOGO } from "../platform-logos.ts";

type Kind = "instance" | "worker" | "subagent" | "platform" | "caller";
interface GNode extends SimulationNodeDatum {
  id: string; kind: Kind; inst?: string; key?: string; label: string; busy: boolean; tool?: string; avatar?: string; emoji?: string;
  bornAt: number; leavingAt?: number; offline?: boolean; sub?: string; state?: string;
}
type LinkKind = "owner" | "sub" | "chat" | "bus";
interface GLink extends SimulationLinkDatum<GNode> { id: string; kind: LinkKind; lastAt: number; source: string | GNode; target: string | GNode }
interface Packet { from: string; to: string; colour: string; start: number }
interface Seen { node: string; text: string; colour: string; at: number }

const PACKET_MS = 1100;
const LEAVE_MS = 600;
const BUS_LINK_TTL = 10 * 60_000;
export const MODE_COLOUR: Record<string, string> = { ask: "#3b82f6", trigger: "#f59e0b", notify: "#94a3b8", result: "#22c55e", worker: "#a855f7", a2a: "#06b6d4" };
export const PLATFORM_COLOUR: Record<string, string> = { telegram: "#229ed9", tg: "#229ed9", discord: "#5865f2", slack: "#e01e5a", line: "#06c755", console: "#64748b" };
// Without a logo (Slack's is not available, the console is ours): a plain mark.
const PLATFORM_GLYPH: Record<string, string> = { slack: "#", console: "🖥" };
export const platColour = (p: string) => PLATFORM_COLOUR[p] ?? "#0ea5e9";
const RADIUS: Record<Kind, number> = { instance: 30, worker: 14, subagent: 8, platform: 17, caller: 10 };
const MODES = ["ask", "trigger", "notify", "result", "worker", "a2a"] as const;
const MODE_LABEL: Record<string, string> = { ask: N("ask"), trigger: N("trigger"), notify: N("notify"), result: N("result"), worker: N("worker task"), a2a: N("A2A") };

const ease = (x: number) => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);
const short = (s: string, n = 24) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const idOf = (x: string | GNode) => (typeof x === "string" ? x : x.id);

export function Graph() {
  const nodes = useRef(new Map<string, GNode>());
  const links = useRef(new Map<string, GLink>());
  const packets = useRef<Packet[]>([]);
  const seen = useRef<Seen[]>([]);
  const sim = useRef<Simulation<GNode, GLink>>();
  const fleetRef = useRef<FleetInstance[]>([]);
  const peersRef = useRef<Record<string, Record<string, string>>>({});
  const a2aSeen = useRef(new Map<string, number>());          // instance → when an A2A hop to it was last drawn
  const tools = useRef(new Map<string, string>());          // "<inst>|<session>" → running tool
  const [, setFrame] = useState(0);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 900, h: 560 });
  const [windowMs, setWindowMs] = useState(loadWindow);
  const windowRef = useRef(windowMs);
  windowRef.current = windowMs;
  const svgRef = useRef<SVGSVGElement>(null);
  const raf = useRef(0);

  const kick = () => { if (!raf.current) raf.current = requestAnimationFrame(loop); };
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
    const s = sim.current;
    if (!s) return;
    for (const [id, l] of links.current) if (!nodes.current.has(idOf(l.source)) || !nodes.current.has(idOf(l.target))) links.current.delete(id);
    s.nodes([...nodes.current.values()]);
    (s.force("link") as ReturnType<typeof forceLink<GNode, GLink>>).links([...links.current.values()]);
    s.alpha(Math.max(s.alpha(), alpha)).restart();
    kick();
  };
  const ensure = (id: string, kind: Kind, label: string, near?: string): GNode => {
    let n = nodes.current.get(id);
    if (n) { n.leavingAt = undefined; return n; }
    n = { id, kind, label, busy: false, bornAt: Date.now() };
    const p = near ? nodes.current.get(near) : undefined;
    const a = Math.random() * Math.PI * 2, r = kind === "platform" ? 320 : kind === "instance" ? 80 : 30;
    n.x = (p?.x ?? 0) + Math.cos(a) * r; n.y = (p?.y ?? 0) + Math.sin(a) * r;
    nodes.current.set(id, n);
    return n;
  };
  const link = (a: string, b: string, kind: LinkKind) => {
    const id = kind === "bus" || kind === "chat" ? `${kind}:${[a, b].sort().join("⇄")}` : `${a}→${b}`;
    const l = links.current.get(id);
    if (l) { l.lastAt = Date.now(); return false; }
    links.current.set(id, { id, source: a, target: b, kind, lastAt: Date.now() });
    return true;
  };
  const nodeLabel = (id: string) => nodes.current.get(id)?.label ?? id;

  /** The node a session of an instance is drawn as: its worker node, or the instance itself; a caller (cli, api)
   *  or a remote agent gets a small node of its own. */
  const nodeFor = (inst: string, key: string): string => {
    // A remote agent that is another instance here: that instance's node.
    const peer = peersRef.current[inst]?.[key];
    if (peer) return `i:${peer}`;
    const w = `w:${inst}:${key}`;
    if (nodes.current.has(w)) return w;
    const f = fleetRef.current.find((i) => i.id === inst);
    if (!f || f.agents.some((a) => a.name === key) || key.startsWith("worker:") || /^[a-z]+:/.test(key) && !key.startsWith("a2a:")) return `i:${inst}`;
    const id = `x:${inst}:${key}`;
    if (!nodes.current.has(id)) { const n = ensure(id, "caller", key.startsWith("a2a:") ? key.slice(4) : key, `i:${inst}`); n.inst = inst; n.sub = key.startsWith("a2a:") ? t("remote agent") : t("caller"); }
    return id;
  };

  /** Instances, their workers and the chat platforms they use, from the latest lists. */
  const sync = (fleet: FleetInstance[]) => {
    let changed = false;
    const keep = new Set<string>();
    for (const f of fleet) {
      const iid = `i:${f.id}`;
      keep.add(iid);
      const fresh = !nodes.current.has(iid);
      const n = ensure(iid, "instance", nameOf(f));
      const sessions = activeSessions(f.agents, windowRef.current);
      const main = sessions.filter((a) => !isWorker(a));
      Object.assign(n, { inst: f.id, label: nameOf(f), avatar: avatarOf(f), emoji: f.identity?.emoji, offline: !f.online,
        busy: main.some((a) => isBusy(a.state)), sub: f.online ? t("{n} active chats", { n: main.length }) : t("offline"),
        tool: main.map((a) => tools.current.get(`${f.id}|${a.name}`)).find(Boolean) });
      changed ||= fresh;
      for (const a of sessions.filter(isWorker)) {
        const wid = `w:${f.id}:${a.name}`;
        keep.add(wid);
        const wf = !nodes.current.has(wid);
        const w = ensure(wid, "worker", sessionTitle(a), iid);
        Object.assign(w, { inst: f.id, key: a.name, label: sessionTitle(a), busy: isBusy(a.state), state: a.state, sub: a.profile, tool: tools.current.get(`${f.id}|${a.name}`) });
        changed = link(iid, wid, "owner") || wf || changed;
      }
      for (const a of main) {
        const plat = a.chat?.platform ?? (a.role === "channel" ? a.name.split(":")[0] : undefined);
        if (!plat) continue;
        const pid = `p:${plat}`;
        keep.add(pid);
        const pf = !nodes.current.has(pid);
        ensure(pid, "platform", platformName(plat));
        changed = link(pid, iid, "chat") || pf || changed;
      }
    }
    for (const n of nodes.current.values()) {
      if (n.leavingAt || keep.has(n.id)) continue;
      if (n.kind === "instance" || n.kind === "worker") { n.leavingAt = Date.now(); changed = true; }
    }
    if (changed) rebuild(); else kick();
  };

  const note = (node: string, text: string, colour: string, at: number) => { seen.current = [{ node, text, colour, at }, ...seen.current].slice(0, 300); };
  const fly = (from: string, to: string, colour: string) => { packets.current.push({ from, to, colour, start: performance.now() }); };

  const handle = (ev: FleetEvent) => {
    const inst = ev.instance;
    const iid = `i:${inst}`;
    if (ev.type === "tool") {
      const k = `${inst}|${ev.channelKey}`;
      if (ev.op === "start") tools.current.set(k, ev.title ?? ev.name); else tools.current.delete(k);
      const owner = nodeFor(inst, ev.channelKey);
      const on = nodes.current.get(owner);
      if (on) on.tool = ev.op === "start" ? ev.title ?? ev.name : undefined;
      const sid = `t:${inst}:${ev.channelKey}#${ev.id}`;
      if (ev.op === "start" && ev.label !== undefined) {
        const n = ensure(sid, "subagent", ev.label || ev.name, owner);
        Object.assign(n, { inst, busy: true, sub: ev.name, label: ev.label || ev.name });
        link(owner, sid, "sub");
        rebuild(0.3);
      } else if (ev.op === "end") { const n = nodes.current.get(sid); if (n) { n.state = ev.ok === false ? "failed" : "done"; n.busy = false; n.leavingAt = Date.now() + 400; } }
      kick();
      return;
    }
    if (ev.type === "turn_end") {
      tools.current.delete(`${inst}|${ev.channelKey}`);
      for (const n of nodes.current.values()) if (n.kind === "subagent" && n.id.startsWith(`t:${inst}:${ev.channelKey}#`) && !n.leavingAt) n.leavingAt = Date.now();
      kick();
      return;
    }
    if (ev.type === "message") {
      const pid = `p:${ev.platform}`;
      const fresh = !nodes.current.has(pid);
      ensure(pid, "platform", platformName(ev.platform));
      const lf = link(pid, iid, "chat");
      const colour = platColour(ev.platform);
      if (ev.dir === "in") fly(pid, iid, colour); else fly(iid, pid, colour);
      const chats = fleetRef.current.find((i) => i.id === inst)?.agents.flatMap((a) => (a.chat ? [a.chat] : []));
      const chat = keyLabel(ev.chat, chats);
      note(iid, `${ev.dir === "in" ? "⬇" : "⬆"} ${chat}`, colour, ev.at);
      note(pid, `${ev.dir === "in" ? "→" : "←"} ${nodeLabel(iid)} · ${chat}`, colour, ev.at);
      if (fresh || lf) rebuild(0.3); else kick();
      return;
    }
    if (ev.type === "bus") {
      // The receiving end of an A2A hop between two instances here was already drawn from the sending end.
      const mapped = !!(peersRef.current[inst]?.[ev.to] ?? peersRef.current[inst]?.[ev.from]);
      if (mapped) a2aSeen.current.set(peersRef.current[inst]?.[ev.to] ?? peersRef.current[inst]?.[ev.from] ?? "", Date.now());
      else if ((ev.from.startsWith("a2a:") || ev.to.startsWith("a2a:")) && Date.now() - (a2aSeen.current.get(inst) ?? 0) < 10_000) return;
      const a = nodeFor(inst, ev.from), b = nodeFor(inst, ev.to);
      const colour = ev.ok === false ? "#ef4444" : MODE_COLOUR[ev.mode] ?? "#888";
      const what = `${t(MODE_LABEL[ev.mode] ?? ev.mode)}${ev.ok === false ? ` (${t("failed")})` : ""}`;
      if (b !== a) {
        note(a, `→ ${keyLabel(ev.to)} · ${what}`, colour, ev.at);
        note(b, `← ${keyLabel(ev.from)} · ${what}`, colour, ev.at);
        const f = link(a, b, "bus"); fly(a, b, colour); if (f) rebuild(0.3);
      } else note(a, `${keyLabel(ev.from)} → ${keyLabel(ev.to)} · ${what}`, colour, ev.at);
      kick();
    }
  };

  const fleet = useFleet(handle);
  fleetRef.current = fleet;
  peersRef.current = peerMap(fleet);

  useEffect(() => {
    const s = forceSimulation<GNode, GLink>()
      .force("link", forceLink<GNode, GLink>().id((d) => d.id).distance((l) => (l.kind === "sub" ? 44 : l.kind === "owner" ? 80 : l.kind === "chat" ? 200 : 150)).strength((l) => (l.kind === "bus" ? 0.15 : l.kind === "chat" ? 0.05 : 0.8)))
      .force("charge", forceManyBody<GNode>().strength((d) => (d.kind === "instance" ? -900 : d.kind === "subagent" ? -60 : -260)))
      .force("collide", forceCollide<GNode>((d) => RADIUS[d.kind] + 16))
      .force("ring", forceRadial<GNode>((d) => (d.kind === "platform" ? 300 : 0), 0, 0).strength((d) => (d.kind === "platform" ? 0.3 : d.kind === "instance" ? 0.04 : 0)))
      .force("x", forceX(0).strength(0.02)).force("y", forceY(0).strength(0.03))
      .alphaDecay(0.03)
      .on("tick", kick);
    sim.current = s;
    const prune = setInterval(() => {
      let changed = false;
      for (const [id, l] of links.current) if (l.kind === "bus" && Date.now() - l.lastAt > BUS_LINK_TTL) { links.current.delete(id); changed = true; }
      for (const n of nodes.current.values()) if (n.kind === "caller" && !n.leavingAt && ![...links.current.values()].some((l) => idOf(l.source) === n.id || idOf(l.target) === n.id)) { n.leavingAt = Date.now(); changed = true; }
      if (changed) rebuild(0.2);
    }, 30_000);
    return () => { clearInterval(prune); s.stop(); cancelAnimationFrame(raf.current); raf.current = 0; };
  }, []);
  useEffect(() => { sync(fleet); }, [fleet, windowMs]);

  useEffect(() => {
    const el = svgRef.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: Math.max(420, Math.min(innerHeight - 220, 900)) }));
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
    const k = Math.min(1.6, Math.max(0.3, Math.min(size.w / (x1 - x0 + 180), size.h / (y1 - y0 + 180))));
    setView({ k, x: (-(x0 + x1) / 2) * k, y: (-(y0 + y1) / 2) * k });
  };
  fitRef.current = fit;

  const open = (inst: string, key: string) => {
    const f = fleetRef.current.find((i) => i.id === inst);
    selectInstance(!f || f.kind === "self" ? "" : inst);
    openSession.value = key;
    location.hash = "#sessions";
  };

  const all = [...nodes.current.values()];
  const now = performance.now();
  const sNode = sel ? nodes.current.get(sel) : undefined;
  const active = new Set(packets.current.flatMap((p) => [`bus:${[p.from, p.to].sort().join("⇄")}`, `chat:${[p.from, p.to].sort().join("⇄")}`]));
  const insts = fleet.filter((f) => f.online);
  const working = all.filter((n) => (n.kind === "instance" || n.kind === "worker") && n.busy).length;
  const sInst = sNode?.inst ? fleet.find((f) => f.id === sNode.inst) : undefined;
  const sChats = sInst ? activeSessions(sInst.agents, windowMs).filter((a) => !isWorker(a)).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)) : [];

  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">{t("Graph")}</h1>
        <span class="muted small">{t("{n} agents · {m} working", { n: insts.length, m: working })}</span>
        <span class="spacer" />
        <label class="small muted inline">{t("Active within")}
          <select value={windowMs} onChange={(e) => { const v = Number((e.target as HTMLSelectElement).value); setWindowMs(v); saveWindow(v); }}>
            {WINDOWS.map((w) => <option value={w.ms}>{w.ms ? w.label : t("all time")}</option>)}
          </select></label>
        <button onClick={fit}>{t("Fit")}</button>
      </div>
      <div class="legend">
        {MODES.map((m) => <span><i style={`background:${MODE_COLOUR[m]}`} />{t(MODE_LABEL[m]!)}</span>)}
        <span><i style={`background:${platColour("telegram")}`} />{t("chat message")}</span>
      </div>
      <div class="graph-wrap">
        <section class="card graph-card">
          <svg ref={svgRef} class="graph" width={size.w} height={size.h} viewBox={`${-size.w / 2} ${-size.h / 2} ${size.w} ${size.h}`}
            onPointerDown={(e) => down(e as unknown as PointerEvent)} onPointerMove={(e) => move(e as unknown as PointerEvent)} onPointerUp={up} onPointerCancel={up}
            onWheel={(e) => wheel(e as unknown as WheelEvent)}>
            <defs><clipPath id="avatar-clip"><circle r={RADIUS.instance - 3} /></clipPath></defs>
            <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
              {[...links.current.values()].map((l) => {
                const a = typeof l.source === "object" ? l.source : nodes.current.get(l.source), b = typeof l.target === "object" ? l.target : nodes.current.get(l.target);
                if (a?.x === undefined || b?.x === undefined) return null;
                const age = Date.now() - l.lastAt;
                const op = l.kind === "bus" ? Math.max(0.18, 1 - age / 120_000) : l.kind === "chat" ? 0.35 : 0.7;
                return <line key={l.id} class={`edge ${l.kind} ${active.has(l.id) ? "active" : ""}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} style={`opacity:${a.leavingAt || b.leavingAt ? 0 : op}`} />;
              })}
              {all.map((n) => {
                const r = RADIUS[n.kind];
                const cls = `node k-${n.kind} ${n.busy ? "busy" : ""} ${n.offline ? "s-closed" : ""} ${n.state === "done" ? "s-done" : n.state === "failed" ? "s-failed" : ""} ${n.leavingAt ? "leaving" : ""} ${sel === n.id ? "sel" : ""}`;
                const glyph = n.kind === "instance" ? (n.emoji ?? [...n.label][0]?.toUpperCase()) : n.kind === "platform" ? (PLATFORM_GLYPH[n.id.slice(2)] ?? "◎") : n.kind === "worker" ? "🛠" : n.kind === "subagent" ? "✦" : "⌨";
                return (
                  <g key={n.id} class={cls} transform={`translate(${n.x ?? 0},${n.y ?? 0})`} onPointerDown={(e) => down(e as unknown as PointerEvent, n)}>
                    <g class="pop">
                      {n.busy && <circle class="pulse" r={r} />}
                      <circle class="body" r={r} style={n.kind === "platform" ? `stroke:${platColour(n.id.slice(2))}` : undefined} />
                      {n.kind === "instance" && n.avatar
                        ? <image href={n.avatar} x={-r + 3} y={-r + 3} width={(r - 3) * 2} height={(r - 3) * 2} clip-path="url(#avatar-clip)" preserveAspectRatio="xMidYMid slice" />
                        : n.kind === "platform" && PLATFORM_LOGO[n.id.slice(2)]
                          ? <svg x={-r * 0.58} y={-r * 0.58} width={r * 1.16} height={r * 1.16} viewBox="0 0 24 24" class="logo"><path d={PLATFORM_LOGO[n.id.slice(2)]!.path} fill={PLATFORM_LOGO[n.id.slice(2)]!.colour} /></svg>
                          : <text class="glyph" y={r * 0.36} font-size={r * 0.9}>{glyph}</text>}
                      {n.tool && n.busy && n.kind !== "subagent" && <text class="tool" y={-r - 6}>{short(n.tool, 18)}</text>}
                      <text class={`label ${n.kind === "instance" ? "big" : ""}`} y={r + 14}>{short(n.label, n.kind === "subagent" ? 28 : 24)}</text>
                      {n.kind === "instance" && n.sub && <text class="label sub" y={r + 28}>{n.sub}</text>}
                    </g>
                  </g>
                );
              })}
              {packets.current.map((p) => {
                const a = nodes.current.get(p.from), b = nodes.current.get(p.to);
                if (a?.x === undefined || b?.x === undefined) return null;
                const k = ease(Math.min(1, (now - p.start) / PACKET_MS));
                const x = a.x + (b.x - a.x) * k, y = a.y! + (b.y! - a.y!) * k;
                const tx = a.x + (b.x - a.x) * Math.max(0, k - 0.12), ty = a.y! + (b.y! - a.y!) * Math.max(0, k - 0.12);
                return <g class="packet"><line x1={tx} y1={ty} x2={x} y2={y} stroke={p.colour} /><circle cx={x} cy={y} r={5} fill={p.colour} /></g>;
              })}
            </g>
          </svg>
          {all.length === 0 && <p class="muted graph-empty">{t("Loading…")}</p>}
        </section>
        {sNode && (
          <aside class="card pad graph-side">
            <div class="toolbar">
              {sNode.kind === "instance" && sNode.avatar && <img class="avatar sm" src={sNode.avatar} alt="" />}
              <h2 style="margin:0;overflow-wrap:anywhere">{sNode.label}</h2><span class="spacer" /><button class="ghost" onClick={() => setSel(null)} aria-label={t("Close")}>✕</button>
            </div>
            <p class="small muted" style="margin:4px 0 8px">
              {sNode.kind === "instance" ? (sInst ? `${sInst.kind === "self" ? t("this console") : sInst.kind === "local" ? t("on this machine") : t("remote")} · ${sInst.live ? t("live") : t("offline")}` : "")
                : sNode.kind === "worker" ? `${t("Worker")} · ${sNode.sub ?? ""}` : sNode.kind === "subagent" ? `${t("Subagent")} · ${sNode.sub ?? ""}` : sNode.kind === "platform" ? t("Chat platform") : sNode.sub ?? ""}
            </p>
            {sNode.tool && sNode.busy && <p class="small">{t("Running {tool}", { tool: sNode.tool })}</p>}
            {sNode.kind === "worker" && sNode.inst && sNode.key && <button class="primary" onClick={() => open(sNode.inst!, sNode.key!)}>{t("Open session")}</button>}
            {sNode.kind === "instance" && sInst && (
              <>
                <h3 class="side-h">{t("Active chats")}</h3>
                <ul class="side-list">
                  {sChats.map((a) => (
                    <li><button class="linkish" onClick={() => open(sInst.id, a.name)}><span class={`dot s-${a.state}`} />{sessionTitle(a)}</button><span class="muted small">{isBusy(a.state) ? t("working") : ago(a.lastActivityAt)}</span></li>
                  ))}
                  {!sChats.length && <li class="muted small">{t("None in this window.")}</li>}
                </ul>
              </>
            )}
            <h3 class="side-h">{t("Recent traffic")}</h3>
            <ul class="bus-log">
              {seen.current.filter((s) => s.node === sNode.id).slice(0, 30).map((s) => <li><i style={`background:${s.colour}`} />{s.text} <span class="muted">· {new Date(s.at).toLocaleTimeString(document.documentElement.lang || undefined)}</span></li>)}
              {!seen.current.some((s) => s.node === sNode.id) && <li class="muted">{t("None since this page opened.")}</li>}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
}
