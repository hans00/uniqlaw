// Pixel office (docs §17 M6): one room with a desk per agent and a workshop row for workers. Everything is drawn
// in code at a small logical resolution and scaled up by an integer factor (no image assets, no third-party art).
// Characters follow runtime events: typing (a turn without a tool), at the screen (a tool runs), hand raised (a
// permission is pending), relaxed then asleep (idle), away (no open session). A bus message makes the sender walk
// a sheet of paper to the receiver's desk; Task / Agent subagents walk in as interns, help at the desk, and leave.
import type { RuntimeEvent } from "../api.ts";

export interface OfficeAgent { name: string; kind: string; state: string; profile?: string; provider?: string }
export interface Palette { floor: string; wall: string; window: string; desk: string; screen: string; glow: string; shade: string; text: string }
type Scheme = "light" | "dark";

const T = 16;                 // tile
const CELL_W = 64, CELL_H = 64;
const WALL_H = 44;
const MARGIN_X = 24;          // left corridor + door
const CORRIDOR_X = 10;
const WALK_SPEED = 70;        // logical px / s
const MAX_WALKERS = 10;
const SLEEP_AFTER_MS = 90_000;
const MODE: Record<string, string> = { ask: "#3b82f6", trigger: "#f59e0b", notify: "#94a3b8", result: "#22c55e", worker: "#a855f7", a2a: "#06b6d4" };
const DESKLESS = new Set(["remote"]);

interface Look { skin: string; hair: string; shirt: string; hairStyle: number; mug: number }
interface Desk {
  id: string; kind: string; label: string; ox: number; oy: number; look: Look;
  state: string; tool?: string; permission: boolean; asks: Set<string>; idleSince: number; walking: boolean; leaving?: number; bornAt: number;
}
interface Intern { id: string; parent: string; label: string; look: Look; slot: number; x: number; y: number; path: Pt[]; leaving: boolean; arrived: boolean }
interface Pt { x: number; y: number }
interface Walker { look: Look; x: number; y: number; path: Pt[]; carry?: string; then?: () => void; owner?: string; back?: Pt[] }
interface Plane { from: Pt; to: Pt; start: number; colour: string }
interface Drop { desk: string; colour: string; until: number }

const SKIN = ["#f2d3b1", "#e0ac7e", "#b9825a", "#8d5a3b", "#f6dcc4"];
const HAIR = ["#2b2118", "#5b3a20", "#c08a3e", "#a33b2b", "#3c3c46", "#e8e2d0", "#2f4a7a"];
const SHIRT = ["#3b82f6", "#ef4444", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b", "#84cc16"];

function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function lookOf(name: string): Look {
  const h = hash(name);
  return { skin: SKIN[h % SKIN.length]!, hair: HAIR[(h >>> 3) % HAIR.length]!, shirt: SHIRT[(h >>> 7) % SHIRT.length]!, hairStyle: (h >>> 11) % 3, mug: (h >>> 13) % 4 };
}
const shade = (hex: string, f: number) => {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f))));
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
};

export class OfficeEngine {
  private desks = new Map<string, Desk>();
  private interns = new Map<string, Intern>();
  private walkers: Walker[] = [];
  private planes: Plane[] = [];
  private drops: Drop[] = [];
  private buf = document.createElement("canvas");
  private bctx = this.buf.getContext("2d")!;
  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  private last = 0;
  private scale = 2;
  private W = 320; private H = 240;
  private cols = 4;
  private hover?: string;
  selected?: string;
  palette: Palette;
  scheme: Scheme;

  constructor(private canvas: HTMLCanvasElement, palette: Palette, scheme: Scheme) {
    this.ctx = canvas.getContext("2d")!;
    this.palette = palette; this.scheme = scheme;
  }

  // ── model ──

  setAgents(list: OfficeAgent[]) {
    const keep = new Set<string>();
    for (const a of list) {
      if (DESKLESS.has(a.kind)) continue;
      keep.add(a.name);
      const d = this.desks.get(a.name);
      if (d) { if (d.state !== a.state) this.setState(d, a.state); d.kind = a.kind; d.leaving = undefined; continue; }
      this.desks.set(a.name, { id: a.name, kind: a.kind, label: a.name, ox: 0, oy: 0, look: lookOf(a.name), state: a.state, permission: false, asks: new Set(),
        idleSince: Date.now() - (a.state === "idle" ? SLEEP_AFTER_MS / 2 : 0), walking: false, bornAt: performance.now() });
    }
    for (const d of this.desks.values()) if (!keep.has(d.id) && !d.leaving) d.leaving = performance.now();
    this.layout();
  }

  private setState(d: Desk, s: string) {
    if (s === "idle" && d.state !== "idle") d.idleSince = Date.now();
    if (s !== "running" && s !== "interrupting") { d.tool = undefined; d.permission = false; d.asks.clear(); }
    d.state = s;
  }

  event(ev: RuntimeEvent) {
    if (ev.type === "state") { const d = this.desks.get(ev.channelKey); if (d) this.setState(d, ev.state); return; }
    if (ev.type === "turn_end") {
      const d = this.desks.get(ev.channelKey);
      if (d) { d.tool = undefined; d.permission = false; d.asks.clear(); }
      for (const i of this.interns.values()) if (i.parent === ev.channelKey) this.internLeave(i);
      return;
    }
    if (ev.type === "permission") {
      const d = this.desks.get(ev.channelKey);
      if (d) { if (ev.op === "ask") d.asks.add(ev.id); else d.asks.delete(ev.id); d.permission = d.asks.size > 0; }
      return;
    }
    if (ev.type === "tool") {
      const d = this.desks.get(ev.channelKey);
      if (!d) return;
      if (ev.op === "start") d.tool = ev.name; else d.tool = undefined;
      const id = `${ev.channelKey}#${ev.id}`;
      if (ev.op === "start" && ev.label !== undefined) this.internArrive(id, d, ev.label);
      else if (ev.op === "end") { const i = this.interns.get(id); if (i) this.internLeave(i); }
      return;
    }
    if (ev.type === "bus") this.message(ev.from, ev.to, MODE[ev.mode] ?? "#888", ev.ok);
  }

  // ── layout ──

  private layout() {
    const main = [...this.desks.values()].filter((d) => d.kind !== "worker").sort((a, b) => a.id.localeCompare(b.id));
    const workers = [...this.desks.values()].filter((d) => d.kind === "worker").sort((a, b) => a.id.localeCompare(b.id));
    this.cols = this.bestCols(main.length, workers.length);
    const rowsMain = Math.max(1, Math.ceil(main.length / this.cols));
    const rowsWork = Math.ceil(workers.length / this.cols);
    main.forEach((d, i) => { d.ox = MARGIN_X + (i % this.cols) * CELL_W; d.oy = WALL_H + 4 + Math.floor(i / this.cols) * CELL_H; });
    const workTop = WALL_H + 4 + rowsMain * CELL_H + (rowsWork ? 14 : 0);
    workers.forEach((d, i) => { d.ox = MARGIN_X + (i % this.cols) * CELL_W; d.oy = workTop + Math.floor(i / this.cols) * CELL_H; });
    this.workTop = rowsWork ? workTop : 0;
    this.W = MARGIN_X + this.cols * CELL_W + 8;
    this.H = (rowsWork ? workTop + rowsWork * CELL_H : WALL_H + 4 + rowsMain * CELL_H) + 6;
    for (const i of this.interns.values()) { const d = this.desks.get(i.parent); if (d && i.arrived && !i.leaving) Object.assign(i, this.internRoute(d, i.slot).at(-1)!); }
    this.resize();
  }
  private workTop = 0;

  /** Room size for a column count. */
  private sizeFor(cols: number, nMain: number, nWork: number) {
    const rowsMain = Math.max(1, Math.ceil(nMain / cols)), rowsWork = Math.ceil(nWork / cols);
    const workTop = WALL_H + 4 + rowsMain * CELL_H + (rowsWork ? 14 : 0);
    return { W: MARGIN_X + cols * CELL_W + 8, H: (rowsWork ? workTop + rowsWork * CELL_H : WALL_H + 4 + rowsMain * CELL_H) + 6 };
  }
  private avail() {
    const el = this.canvas.parentElement;
    return { w: (el?.clientWidth || 900) - 16, h: Math.max(320, innerHeight - 230) };
  }
  /** The column count that shows the room largest in the space there is (at least 3 wide, so it reads as a room). */
  private bestCols(nMain: number, nWork: number) {
    const { w, h } = this.avail();
    const most = Math.max(3, nMain, nWork);
    let best = 3, bestScale = 0;
    for (let c = 3; c <= Math.min(8, most); c++) {
      const sz = this.sizeFor(c, nMain, nWork);
      const sc = Math.min(w / sz.W, h / sz.H);
      if (sc > bestScale + 0.01) { best = c; bestScale = sc; }
    }
    return best;
  }

  /** Container size changed: maybe another column count fits better. */
  refit() {
    const nMain = [...this.desks.values()].filter((d) => d.kind !== "worker").length, nWork = this.desks.size - nMain;
    if (this.bestCols(nMain, nWork) !== this.cols) this.layout(); else this.resize();
  }

  private resize() {
    if (!this.canvas.parentElement) return;
    const dpr = devicePixelRatio || 1;
    const { w: cssW, h: cssH } = this.avail();
    // Fit the width, and keep the room within the window's height.
    const raw = Math.min((cssW * dpr) / this.W, (cssH * dpr) / this.H);
    this.scale = raw >= 2 ? Math.floor(raw) : raw;
    this.canvas.width = Math.round(this.W * this.scale);
    this.canvas.height = Math.round(this.H * this.scale);
    this.canvas.style.width = `${this.canvas.width / dpr}px`;
    this.canvas.style.height = `${this.canvas.height / dpr}px`;
    this.buf.width = this.W; this.buf.height = this.H;
  }

  /** Agent under a CSS-pixel point on the canvas. */
  hit(cssX: number, cssY: number): string | undefined {
    const dpr = devicePixelRatio || 1;
    const x = (cssX * dpr) / this.scale, y = (cssY * dpr) / this.scale;
    for (const d of this.desks.values()) if (!d.leaving && x >= d.ox + 2 && x < d.ox + CELL_W - 2 && y >= d.oy && y < d.oy + 54) return d.id;
    return undefined;
  }
  setHover(id?: string) { this.hover = id; }

  // ── walking ──

  // Positions are feet points. People walk only on lanes that hold no furniture: behind a row's desks (where
  // the chairs are), the gaps between desks, the aisle in front of each row, and the corridor along the left wall.
  private behind(d: Desk) { return d.oy + 28; }
  private aisle(d: Desk) { return d.oy + 61; }
  private chair(d: Desk): Pt { return { x: d.ox + 34, y: this.behind(d) }; }
  private front(d: Desk): Pt { return { x: d.ox + 34, y: this.aisle(d) }; }
  private door(): Pt { return { x: CORRIDOR_X, y: WALL_H + 6 }; }
  /** From the chair, around the desk's left end, to the aisle. */
  private exit(d: Desk): Pt[] { return [{ x: d.ox, y: this.behind(d) }, { x: d.ox, y: this.aisle(d) }]; }
  /** Along aisles (through the corridor when the row changes) from `from` to `to`, both on an aisle. */
  private travel(from: Pt, to: Pt): Pt[] {
    if (Math.abs(from.y - to.y) < 0.5) return [to];
    return [{ x: CORRIDOR_X, y: from.y }, { x: CORRIDOR_X, y: to.y }, to];
  }

  private message(from: string, to: string, colour: string, ok?: boolean) {
    const a = this.desks.get(from), b = this.desks.get(to);
    const c = ok === false ? "#ef4444" : colour;
    const busy = this.walkers.length >= MAX_WALKERS;
    const drop = () => { if (b) this.drops.push({ desk: b.id, colour: c, until: performance.now() + 4000 }); };
    if (a && b && !a.walking && !busy && !a.leaving && a.state !== "closed") {
      // The sender gets up, walks the sheet to the front of the other desk, and comes back.
      a.walking = true;
      const out = this.exit(a), gapA = out.at(-1)!;
      const there = [...out, ...this.travel(gapA, this.front(b))];
      const back = [...this.travel(this.front(b), gapA), { x: a.ox, y: this.behind(a) }, this.chair(a)];
      const start = this.chair(a);
      this.walkers.push({ look: a.look, x: start.x, y: start.y, path: there, carry: c, owner: a.id, back, then: drop });
      return;
    }
    if (!a && b && !busy) {
      // A caller from outside (CLI, API, A2A) brings it in through the door.
      const dpt = this.door();
      this.walkers.push({ look: lookOf(from), x: dpt.x, y: dpt.y, path: [{ x: CORRIDOR_X, y: this.aisle(b) }, this.front(b)], carry: c, then: drop,
        back: [{ x: CORRIDOR_X, y: this.aisle(b) }, dpt] });
      return;
    }
    // Otherwise a paper plane.
    const p = (d?: Desk): Pt => (d ? { x: d.ox + 34, y: d.oy + 24 } : this.door());
    this.planes.push({ from: p(a), to: p(b), start: performance.now(), colour: c });
  }

  /** Where a helper stands (behind the desk, beside the chair or peeking past the monitor) and how it gets there
   *  from the door: corridor, aisle, the gap next to the desk, then behind the desk. */
  private internRoute(d: Desk, slot: number): Pt[] {
    const right = slot % 2 === 0;
    const gapX = right ? d.ox + CELL_W : d.ox;
    const spot = { x: right ? d.ox + 50 : d.ox + 14, y: this.behind(d) };
    return [{ x: CORRIDOR_X, y: this.aisle(d) }, { x: gapX, y: this.aisle(d) }, { x: gapX, y: this.behind(d) }, spot];
  }
  private internArrive(id: string, d: Desk, label: string) {
    if (this.interns.has(id)) return;
    const used = new Set([...this.interns.values()].filter((i) => i.parent === d.id && !i.leaving).map((i) => i.slot));
    let slot = 0; while (used.has(slot)) slot++;
    const dpt = this.door();
    this.interns.set(id, { id, parent: d.id, label, look: { ...lookOf(id), shirt: "#fbbf24" }, slot, x: dpt.x, y: dpt.y,
      path: this.internRoute(d, slot), leaving: false, arrived: false });
  }
  private internLeave(i: Intern) {
    if (i.leaving) return;
    i.leaving = true;
    const d = this.desks.get(i.parent);
    // The way it came, backwards (from wherever it is on it now), then out of the door.
    const route = d ? this.internRoute(d, i.slot).slice(0, -1).reverse() : [];
    i.path = i.arrived ? [...route, this.door()] : [{ x: CORRIDOR_X, y: i.y }, this.door()];
  }

  private step(pos: { x: number; y: number; path: Pt[] }, dt: number): boolean {
    let budget = WALK_SPEED * dt;
    while (budget > 0 && pos.path.length) {
      const t = pos.path[0]!;
      const dx = t.x - pos.x, dy = t.y - pos.y, dist = Math.hypot(dx, dy);
      if (dist <= budget) { pos.x = t.x; pos.y = t.y; pos.path.shift(); budget -= dist; }
      else { pos.x += (dx / dist) * budget; pos.y += (dy / dist) * budget; budget = 0; }
    }
    return pos.path.length === 0;
  }

  // ── loop ──

  start() {
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      const dt = Math.min(0.1, (now - (this.last || now)) / 1000);
      this.last = now;
      this.update(dt, now);
      this.draw(now);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stop() { cancelAnimationFrame(this.raf); }

  private update(dt: number, now: number) {
    for (const w of [...this.walkers]) {
      if (!this.step(w, dt)) continue;
      w.then?.(); w.then = undefined; w.carry = undefined;
      if (w.back) { w.path = w.back; w.back = undefined; continue; }
      this.walkers.splice(this.walkers.indexOf(w), 1);
      if (w.owner) { const d = this.desks.get(w.owner); if (d) d.walking = false; }
    }
    for (const i of [...this.interns.values()]) {
      if (this.step(i, dt)) { if (i.leaving) this.interns.delete(i.id); else i.arrived = true; }
    }
    this.planes = this.planes.filter((p) => now - p.start < 1400);
    this.drops = this.drops.filter((d) => d.until > now);
    let gone = false;
    for (const [id, d] of this.desks) if (d.leaving && now - d.leaving > 800) { this.desks.delete(id); gone = true; }
    if (gone) this.layout();
  }

  // ── drawing ──

  private draw(now: number) {
    const g = this.bctx, P = this.palette, night = this.scheme === "dark";
    g.imageSmoothingEnabled = false;
    const px = (x: number, y: number, w: number, h: number, c: string) => { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), w, h); };
    const frame = Math.floor(now / 160);

    // floor: wood planks
    for (let y = WALL_H; y < this.H; y += 8) for (let x = 0; x < this.W + T * 2; x += T * 2) {
      const off = ((y / 8) % 2) * T;
      px(x - off, y, T * 2, 8, ((x / (T * 2) + y / 8) % 3 === 0) ? shade(P.floor, -0.06) : P.floor);
      px(x - off, y + 7, T * 2, 1, shade(P.floor, -0.15));
    }
    if (this.workTop) {
      // the workshop: a rug
      px(MARGIN_X - 6, this.workTop - 8, this.W - MARGIN_X + 2, this.H - this.workTop + 4, shade(P.floor, night ? 0.06 : -0.1));
      px(MARGIN_X - 6, this.workTop - 8, this.W - MARGIN_X + 2, 2, shade(P.floor, -0.25));
    }
    // corridor runner
    px(CORRIDOR_X - 5, WALL_H, 10, this.H - WALL_H, shade(P.floor, night ? 0.1 : -0.12));

    // wall, baseboard, windows, door, clock
    px(0, 0, this.W, WALL_H, P.wall);
    px(0, WALL_H - 3, this.W, 3, shade(P.wall, -0.3));
    for (let x = MARGIN_X + 12; x + 40 < this.W - 4; x += 72) this.window(px, x, 8, now);
    px(2, 14, 16, WALL_H - 14, shade(P.desk, -0.2)); px(4, 16, 12, WALL_H - 17, P.desk); px(13, 30, 2, 2, "#e5c07b");
    const cx = this.W - 18, cy = 16;
    px(cx - 7, cy - 7, 14, 14, shade(P.wall, -0.45)); px(cx - 6, cy - 6, 12, 12, "#f8f4ea");
    const d = new Date(), ang = ((d.getHours() % 12) + d.getMinutes() / 60) / 12 * Math.PI * 2, angM = d.getMinutes() / 60 * Math.PI * 2;
    for (let r = 0; r < 4; r++) px(cx + Math.sin(ang) * r - 0.5, cy - Math.cos(ang) * r - 0.5, 1, 1, "#222");
    for (let r = 0; r < 5; r++) px(cx + Math.sin(angM) * r - 0.5, cy - Math.cos(angM) * r - 0.5, 1, 1, "#555");

    const desks = [...this.desks.values()];
    // hover / selection, on the floor under everything
    for (const k of desks) if (!k.leaving && (k.id === this.selected || k.id === this.hover)) px(k.ox + 1, k.oy + 2, CELL_W - 2, 52, k.id === this.selected ? shade(P.glow, 0.55) : shade(P.floor, 0.18));
    // Desks (with whoever sits there) and people on foot, back to front by where they stand, so a desk hides
    // whoever walks behind it and nobody is drawn across furniture in front of them.
    const items: { y: number; draw: () => void }[] = [];
    for (const k of desks) {
      // The chair stands behind whoever gets up from it; the desk (and whoever sits at it) in front.
      items.push({ y: k.oy + 20, draw: () => this.chairAt(px, k, now) });
      items.push({ y: k.oy + 48, draw: () => this.desk(px, k, now, frame) });
    }
    for (const i of this.interns.values()) items.push({ y: i.y, draw: () => this.person(px, i.x - 6, i.y - 21, i.look, i.arrived && !i.leaving ? "stand-work" : "walk", frame, true) });
    for (const w of this.walkers) items.push({ y: w.y, draw: () => {
      this.person(px, w.x - 6, w.y - 21, w.look, "walk", frame, false);
      if (w.carry) { px(w.x - 2, w.y - 15, 5, 6, "#ffffff"); px(w.x - 2, w.y - 15, 5, 1, w.carry); px(w.x - 1, w.y - 12, 3, 1, "#bbb"); }
    } });
    items.sort((a, b) => a.y - b.y);
    for (const it of items) it.draw();
    for (const p of this.planes) {
      const t = Math.min(1, (now - p.start) / 1400);
      const x = p.from.x + (p.to.x - p.from.x) * t, y = p.from.y + (p.to.y - p.from.y) * t - Math.sin(t * Math.PI) * 24;
      px(x - 3, y, 6, 1, "#fff"); px(x - 1, y - 1, 3, 1, "#fff"); px(x - 3, y + 1, 2, 1, p.colour);
    }

    // night: dim the room, light up screens
    if (night) {
      g.globalCompositeOperation = "multiply";
      px(0, 0, this.W, this.H, "#8a8fb5");
      g.globalCompositeOperation = "lighter";
      for (const k of desks) if (!k.leaving && k.state !== "closed") {
        const busy = k.state === "running" || k.state === "interrupting";
        const grd = g.createRadialGradient(k.ox + 18, k.oy + 20, 1, k.ox + 18, k.oy + 20, busy ? 30 : 18);
        grd.addColorStop(0, busy ? "rgba(120,170,255,0.38)" : "rgba(120,170,255,0.16)"); grd.addColorStop(1, "rgba(0,0,0,0)");
        g.fillStyle = grd; g.fillRect(k.ox - 14, k.oy - 12, 64, 64);
      }
      g.globalCompositeOperation = "source-over";
    }

    // scale up, then crisp text on top at screen resolution
    const c = this.ctx;
    c.imageSmoothingEnabled = false;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.drawImage(this.buf, 0, 0, this.W * this.scale, this.H * this.scale);
    this.overlay(now);
  }

  private window(px: (x: number, y: number, w: number, h: number, c: string) => void, x: number, y: number, now: number) {
    const P = this.palette, night = this.scheme === "dark";
    px(x - 2, y - 2, 44, 26, shade(P.wall, -0.4));
    px(x, y, 40, 22, P.window);
    if (night) {
      for (let i = 0; i < 6; i++) { const h = hash(`${x}:${i}`); if ((Math.floor(now / 700) + i) % 5) px(x + 2 + (h % 36), y + 2 + ((h >>> 5) % 18), 1, 1, "#e8ecff"); }
      if (x % 3 === 0) { px(x + 28, y + 4, 5, 5, "#f4f1c9"); px(x + 30, y + 4, 3, 3, P.window); }
    } else {
      px(x + 29, y + 3, 6, 6, "#ffe066");
      const drift = ((now / 400) + x) % 52 - 12;
      px(x + drift, y + 12, 10, 3, "#ffffff"); px(x + drift + 2, y + 10, 6, 2, "#ffffff");
    }
    px(x + 19, y, 2, 22, shade(P.wall, -0.4)); px(x, y + 10, 40, 2, shade(P.wall, -0.4));
  }

  private chairAt(px: (x: number, y: number, w: number, h: number, c: string) => void, k: Desk, now: number) {
    const appear = Math.min(1, (now - k.bornAt) / 400), vanish = k.leaving ? Math.max(0, 1 - (now - k.leaving) / 800) : 1;
    this.bctx.globalAlpha = Math.min(appear, vanish);
    px(k.ox + 26, k.oy + 14, 16, 16, "#3d3f4a"); px(k.ox + 27, k.oy + 15, 14, 13, "#545766");
    this.bctx.globalAlpha = 1;
  }

  private desk(px: (x: number, y: number, w: number, h: number, c: string) => void, k: Desk, now: number, frame: number) {
    const P = this.palette, ox = k.ox, oy = k.oy;
    const appear = Math.min(1, (now - k.bornAt) / 400), vanish = k.leaving ? Math.max(0, 1 - (now - k.leaving) / 800) : 1;
    const g = this.bctx;
    g.globalAlpha = Math.min(appear, vanish);
    const busy = k.state === "running" || k.state === "interrupting";
    const away = k.state === "closed" || k.walking;
    const asleep = !away && !busy && !k.permission && k.state === "idle" && Date.now() - k.idleSince > SLEEP_AFTER_MS;
    // person
    if (!away) this.person(px, ox + 28, oy + 10, k.look, k.permission ? "hand" : asleep ? "sleep" : busy ? (k.tool ? "screen" : "type") : "sit", frame, false);
    // desk
    px(ox + 6, oy + 26, 52, 8, P.desk); px(ox + 6, oy + 26, 52, 1, shade(P.desk, 0.25));
    px(ox + 6, oy + 34, 52, 10, shade(P.desk, -0.22)); px(ox + 8, oy + 44, 3, 4, shade(P.desk, -0.4)); px(ox + 53, oy + 44, 3, 4, shade(P.desk, -0.4));
    // monitor
    px(ox + 15, oy + 23, 4, 4, "#2a2c33"); px(ox + 12, oy + 26, 10, 1, "#2a2c33");
    px(ox + 8, oy + 11, 18, 13, "#2a2c33");
    const scr = { x: ox + 9, y: oy + 12, w: 16, h: 10 };
    if (k.state === "closed") px(scr.x, scr.y, scr.w, scr.h, "#0d0f14");
    else {
      px(scr.x, scr.y, scr.w, scr.h, P.screen);
      if (busy && k.tool) for (let l = 0; l < 4; l++) { const h = hash(`${frame >> 1}:${l}:${k.id}`); px(scr.x + 1 + (h % 3), scr.y + 1 + l * 2 + ((frame >> 1) % 2), 4 + (h % 9), 1, l % 2 ? "#7ee787" : "#79c0ff"); }
      else if (busy) for (let l = 0; l < 3; l++) px(scr.x + 2, scr.y + 2 + l * 3, l === 2 ? 4 + (frame % 8) : 12, 1, "#c9d1d9");
      else if (asleep) { const s = (frame >> 3) % 4; px(scr.x + 2 + s * 3, scr.y + 4, 2, 2, P.glow); }
      else px(scr.x + 2, scr.y + 2, 6, 1, "#8b949e");
    }
    // keyboard, mug, plant
    px(ox + 28, oy + 27, 13, 3, "#c7c9d1"); px(ox + 29, oy + 28, 11, 1, "#9a9ca6");
    if (!away && busy && !k.permission) {
      const a = k.tool ? 0 : frame % 2;
      px(ox + 29, oy + 25 + a, 3, 2, k.look.skin); px(ox + 37, oy + 26 - a, 3, 2, k.look.skin);
    }
    const m = k.look.mug;
    if (m === 0 || m === 2) { px(ox + 47, oy + 23, 4, 5, m ? "#e06c75" : "#f8f8f2"); px(ox + 51, oy + 24, 1, 2, m ? "#e06c75" : "#f8f8f2"); }
    if (m === 1 || m === 2) { px(ox + 52, oy + 18, 5, 6, "#3f8f4f"); px(ox + 53, oy + 16, 3, 3, "#58b36a"); px(ox + 52, oy + 24, 5, 3, "#9c6b3f"); }
    if (m === 3) { px(ox + 46, oy + 24, 8, 3, "#f5f0e1"); px(ox + 47, oy + 23, 6, 1, "#e9e2cf"); }
    // dropped paper
    for (const d of this.drops) if (d.desk === k.id) { px(ox + 42, oy + 26, 6, 4, "#ffffff"); px(ox + 42, oy + 26, 6, 1, d.colour); }
    // zzz
    if (asleep) {
      const t = (now / 900) % 3;
      for (let i = 0; i < 3; i++) if (t > i) { const zx = ox + 40 + i * 4, zy = oy + 8 - i * 4 - (t - i) * 2; px(zx, zy, 3, 1, P.text); px(zx + 1, zy + 1, 1, 1, P.text); px(zx, zy + 2, 3, 1, P.text); }
    }
    g.globalAlpha = 1;
  }

  /** A 12×18 person at (x, y). Sitting poses are cut off by the desk drawn after them. */
  private person(px: (x: number, y: number, w: number, h: number, c: string) => void, x: number, y: number, L: Look, pose: "sit" | "type" | "screen" | "hand" | "sleep" | "walk" | "stand-work", frame: number, small: boolean) {
    const headY = pose === "sleep" ? y + 8 : y;
    const bob = pose === "walk" ? (frame % 2) : 0;
    const hy = headY - bob;
    // body
    px(x + 1, hy + 8, 10, 9, L.shirt);
    px(x + 1, hy + 8, 10, 1, shade(L.shirt, 0.2));
    // head
    px(x + 2, hy + 1, 8, 7, L.skin);
    // hair
    px(x + 2, hy, 8, 2, L.hair);
    if (L.hairStyle === 1) { px(x + 1, hy + 1, 1, 4, L.hair); px(x + 10, hy + 1, 1, 4, L.hair); }
    if (L.hairStyle === 2) px(x + 3, hy - 1, 6, 1, L.hair);
    if (small) { px(x + 2, hy - 1, 8, 2, "#f59e0b"); px(x + 1, hy + 1, 10, 1, "#d97706"); }   // a hard hat: the intern
    // face
    const look = pose === "screen" ? -1 : 0;
    if (pose === "sleep") { px(x + 4, hy + 4, 2, 1, "#3a2a20"); px(x + 7, hy + 4, 2, 1, "#3a2a20"); }
    else { px(x + 4 + look, hy + 3, 1, 2, "#1f1a17"); px(x + 7 + look, hy + 3, 1, 2, "#1f1a17"); }
    if (pose === "type" || pose === "screen") px(x + 5, hy + 6, 2, 1, shade(L.skin, -0.25));
    // arms / hands
    if (pose === "hand") { const w = (frame >> 1) % 2; px(x + 11, hy + 1 - w, 2, 8, L.shirt); px(x + 11, hy - 2 - w, 2, 3, L.skin); }
    if (pose === "sleep") { px(x, y + 15, 12, 3, L.shirt); }
    if (pose === "walk" || pose === "stand-work") {
      const s = pose === "walk" ? frame % 2 : 0;
      px(x - 1, hy + 9 + s, 2, 6, L.shirt); px(x + 11, hy + 10 - s, 2, 6, L.shirt);
      px(x + 2, hy + 17, 3, 4 - s, "#2f3442"); px(x + 7, hy + 17, 3, 3 + s, "#2f3442");
      if (pose === "stand-work") px(x + 10, hy + 12 + (frame % 3 === 0 ? 1 : 0), 3, 3, "#d6d8de");   // a clipboard
    }
  }

  /** Names, bubbles and badges, drawn on the scaled canvas so text stays crisp. */
  private overlay(now: number) {
    const c = this.ctx, s = this.scale, P = this.palette;
    const fs = Math.max(10, Math.round(3.4 * s));
    c.font = `${fs}px system-ui, sans-serif`;
    c.textAlign = "center"; c.textBaseline = "middle";
    const pill = (text: string, x: number, y: number, bg: string, fg: string) => {
      const w = c.measureText(text).width + fs * 0.8, h = fs * 1.5;
      c.fillStyle = bg; c.beginPath(); c.roundRect(x - w / 2, y - h / 2, w, h, h / 2); c.fill();
      c.fillStyle = fg; c.fillText(text, x, y + 0.5);
    };
    const bg = this.scheme === "dark" ? "rgba(15,18,26,0.82)" : "rgba(255,255,255,0.88)";
    for (const k of this.desks.values()) {
      if (k.leaving) continue;
      const name = k.label.length > 20 ? `${k.label.slice(0, 19)}…` : k.label;
      pill(name, (k.ox + 32) * s, (k.oy + 51) * s, bg, P.text);
      if (k.state === "closed") continue;
      const bx = (k.ox + 34) * s, by = (k.oy + 3) * s;
      if (k.permission) pill("! permission", bx, by, "#f59e0b", "#1a1206");
      else if ((k.state === "running" || k.state === "interrupting") && k.tool) pill(k.tool.length > 14 ? `${k.tool.slice(0, 13)}…` : k.tool, (k.ox + 17) * s, (k.oy + 6) * s, "rgba(30,41,59,0.9)", "#7ee787");
      else if (k.state === "running" || k.state === "interrupting") pill("·".repeat(1 + (Math.floor(now / 350) % 3)), bx + 6 * s, by + 2 * s, bg, P.text);
    }
    for (const i of this.interns.values()) {
      if (!i.arrived || i.leaving) continue;
      const t = i.label.length > 22 ? `${i.label.slice(0, 21)}…` : i.label;
      pill(t, i.x * s, (i.y - 27) * s, "rgba(251,191,36,0.92)", "#1a1206");
    }
    if (this.workTop) { c.textAlign = "left"; c.fillStyle = P.text; c.globalAlpha = 0.7; c.fillText("Workshop", (MARGIN_X - 2) * s, (this.workTop - 4) * s); c.globalAlpha = 1; }
  }
}
