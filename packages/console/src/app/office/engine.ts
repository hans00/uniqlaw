// Pixel office (docs §17 M6, M11): a building with a floor per agent (a UniQlaw instance) and a stairwell along
// its left side, down to the street. On each floor the agent's chats share one main desk under its portrait; while
// more than one chat works at once, a double sits at a hot desk for each extra one. Workers have desks in the
// floor's workshop. The agent (and its doubles) dress in the colours of its avatar or emoji, which is pinned to
// their desks as a badge. Couriers come up from the
// street with messages from chat platforms for the mailbox and take replies from the outbox; an agent message
// between desks is walked over as a sheet of paper; an A2A request to another agent in the building is carried
// up or down the stairs to that agent's desk, where the asker waits for the answer; Task / Agent subagents come in
// as hard-hatted helpers. Everything is drawn in code at a small logical resolution and scaled up (no image
// assets, no third-party art).
import type { RuntimeEvent } from "../api.ts";

export interface OfficeSession { key: string; label: string; state: string; worker: boolean; lastActivityAt?: number }
export interface OfficeRoomInput { id: string; name: string; avatar?: string; emoji?: string; online: boolean; sessions: OfficeSession[] }
export interface Palette { floor: string; wall: string; window: string; desk: string; screen: string; glow: string; shade: string; text: string }
export type DeskKind = "main" | "clone" | "worker";
/** A desk, or a floor's wall (`kind: "room"`). */
export interface Hit { room: string; kind: DeskKind | "room"; desk?: string; session?: string }
type Scheme = "light" | "dark";
type Px = (x: number, y: number, w: number, h: number, c: string) => void;

const T = 16;
const CELL_W = 64, CELL_H = 64;
const WALL_H = 44;
const STAIR_W = 22;           // the stairwell along the building's left side
const CORRIDOR_X = 11;        // where people walk in it
const MARGIN_X = 54;          // stairwell, mailbox and outbox, then the desks
const LOBBY_H = 24;           // the street under the building
const WALK_SPEED = 70;        // logical px / s
const MAX_WALKERS = 14;
const SLEEP_AFTER_MS = 90_000;
const CLONE_LINGER_MS = 4000;
const VISIT_MAX_MS = 120_000;
const MODE: Record<string, string> = { ask: "#3b82f6", trigger: "#f59e0b", notify: "#94a3b8", result: "#22c55e", worker: "#a855f7", a2a: "#06b6d4" };
const PLATFORM: Record<string, string> = { telegram: "#229ed9", tg: "#229ed9", discord: "#5865f2", slack: "#e01e5a", line: "#06c755", console: "#64748b" };
const BUSY = new Set(["running", "interrupting", "opening"]);

interface Look { skin: string; hair: string; shirt: string; hairStyle: number; mug: number }
interface Tint { shirt: string; hair: string }
interface Room { id: string; name: string; avatar?: HTMLImageElement; avatarUrl?: string; emoji?: string; tint?: Tint; tintOf?: string; online: boolean;
  rx: number; ry: number; w: number; h: number; workTop: number; inbox: string[]; outbox: string[]; flagUntil: number; leaving?: number; bornAt: number; visitedAt: number }
/** A desk's screen, in the office's pixels. */
export const DESK_SCREEN = { w: 16, h: 10 };

interface Desk {
  id: string; room: string; kind: DeskKind; session?: string; label: string; ox: number; oy: number; look: Look;
  state: string; tool?: string; permission: boolean; asks: Set<string>; idleSince: number; walking: boolean; leaving?: number; bornAt: number; quietSince?: number;
}
interface Intern { id: string; parent: string; label: string; look: Look; slot: number; x: number; y: number; path: Pt[]; leaving: boolean; arrived: boolean }
interface Pt { x: number; y: number }
interface Walker { look: Look; x: number; y: number; path: Pt[]; carry?: string; then?: () => void; owner?: string; back?: Pt[]; courier?: "in" | "out"; room?: string;
  /** An A2A visit: waits at the other agent's desk until the answer comes (or VISIT_MAX_MS). */ visit?: { key: string; until: number; home: Pt[] } }
interface Plane { from: Pt; to: Pt; start: number; colour: string }
interface Drop { desk: string; colour: string; until: number }

const SKIN = ["#f2d3b1", "#e0ac7e", "#b9825a", "#8d5a3b", "#f6dcc4"];
const HAIR = ["#2b2118", "#5b3a20", "#c08a3e", "#a33b2b", "#3c3c46", "#e8e2d0", "#2f4a7a"];
const SHIRT = ["#3b82f6", "#ef4444", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b", "#84cc16"];
const COURIER: Look = { skin: "#e0ac7e", hair: "#2b2118", shirt: "#8b5a2b", hairStyle: 0, mug: 0 };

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
const platColour = (p: string) => PLATFORM[p] ?? "#0ea5e9";
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

/** Colours for the agent's character from its avatar or emoji: the shirt in its most colourful tone, the hair in its
 *  darkest. The character stays drawn; the picture itself is shown as a badge (see overlay). */
function paletteOf(src: HTMLImageElement | string): Tint | undefined {
  try {
    const c = document.createElement("canvas"); c.width = c.height = 16;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    if (typeof src === "string") {
      g.font = "14px system-ui, 'Apple Color Emoji', 'Noto Color Emoji', sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(src, 8, 9);
    } else g.drawImage(src, 0, 0, 16, 16);
    const d = g.getImageData(0, 0, 16, 16).data;
    let r = 0, gg = 0, b = 0, w = 0, dark: [number, number, number] | undefined, darkL = 999;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3]! < 128) continue;
      const mx = Math.max(d[i]!, d[i + 1]!, d[i + 2]!), mn = Math.min(d[i]!, d[i + 1]!, d[i + 2]!);
      const sat = (mx - mn) / 255, light = (mx + mn) / 2;
      const weight = sat * sat + 0.02;                               // colourful pixels decide the shirt
      r += d[i]! * weight; gg += d[i + 1]! * weight; b += d[i + 2]! * weight; w += weight;
      if (light < darkL && light > 12) { darkL = light; dark = [d[i]!, d[i + 1]!, d[i + 2]!]; }
    }
    if (!w) return undefined;
    return { shirt: hex(r / w, gg / w, b / w), hair: dark ? shade(hex(...dark), -0.1) : "#2b2118" };
  } catch { return undefined; }   // a cross-origin image taints the canvas: keep the default look
}

export class OfficeEngine {
  private rooms = new Map<string, Room>();
  private desks = new Map<string, Desk>();
  /** Per floor, its sessions as last listed or reported, to seat chats at the main desk or a hot desk. */
  private sessions = new Map<string, Map<string, OfficeSession>>();
  /** Per floor, its remote agents that are other floors of this building (remote name → floor). */
  private peers = new Map<string, Map<string, string>>();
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
  private hover?: string;
  /** A desk id, or `room:<id>` for a floor's portrait. */
  selected?: string;
  palette: Palette;
  scheme: Scheme;

  constructor(private canvas: HTMLCanvasElement, palette: Palette, scheme: Scheme) {
    this.ctx = canvas.getContext("2d")!;
    this.palette = palette; this.scheme = scheme;
  }

  // ── model ──

  setRooms(list: OfficeRoomInput[]) {
    const keep = new Set<string>();
    for (const r of list) {
      keep.add(r.id);
      let room = this.rooms.get(r.id);
      if (!room) {
        room = { id: r.id, name: r.name, online: r.online, rx: 0, ry: 0, w: 0, h: 0, workTop: 0, inbox: [], outbox: [], flagUntil: 0, bornAt: performance.now(), visitedAt: 0 };
        this.rooms.set(r.id, room);
      }
      const rm = room;
      Object.assign(rm, { name: r.name, emoji: r.emoji, online: r.online, leaving: undefined });
      if (r.avatar !== rm.avatarUrl) {
        rm.avatarUrl = r.avatar; rm.avatar = undefined; rm.tint = undefined; rm.tintOf = undefined;
        if (r.avatar && typeof Image !== "undefined") {
          const img = new Image();
          img.onload = () => { if (rm.avatarUrl !== r.avatar) return; rm.avatar = img; rm.tint = paletteOf(img); rm.tintOf = r.avatar; };
          img.src = r.avatar;
        }
      }
      if (!rm.avatarUrl && rm.emoji && rm.tintOf !== rm.emoji) { rm.tint = paletteOf(rm.emoji); rm.tintOf = rm.emoji; }
      if (!rm.avatarUrl && !rm.emoji) { rm.tint = undefined; rm.tintOf = undefined; }
      this.sessions.set(r.id, new Map(r.sessions.map((s) => [s.key, s])));
      this.seat(r.id);
    }
    for (const room of this.rooms.values()) if (!keep.has(room.id) && !room.leaving) {
      room.leaving = performance.now();
      for (const d of this.desks.values()) if (d.room === room.id) d.leaving = performance.now();
    }
    this.layout();
  }

  /** Which of a floor's remote agents are other floors (remote name → floor id). */
  setPeers(peers: Record<string, Record<string, string>>) {
    this.peers = new Map(Object.entries(peers).map(([k, v]) => [k, new Map(Object.entries(v))]));
  }

  /** Desks of a floor from its sessions: the main desk, a hot desk per extra working chat, a desk per worker. */
  private seat(roomId: string) {
    const room = this.rooms.get(roomId)!;
    const ss = [...(this.sessions.get(roomId)?.values() ?? [])];
    const chats = ss.filter((s) => !s.worker);
    const keep = new Set<string>();
    const main = this.ensureDesk(`${roomId}::main`, roomId, "main", room.name);
    keep.add(main.id);
    // Whoever works stays at the main desk (the chat already there, else the latest); the other working chats get doubles.
    const busy = chats.filter((s) => BUSY.has(s.state));
    const atMain = busy.find((s) => s.key === main.session) ?? [...busy].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
    if (atMain) {
      if (main.session !== atMain.key) { main.tool = undefined; main.asks.clear(); main.permission = false; }
      main.session = atMain.key; this.setState(main, atMain.state);
    } else if (!main.walking) { main.session = undefined; this.setState(main, chats.some((s) => s.state === "idle") ? "idle" : "closed"); }
    main.label = room.name;
    for (const s of busy) {
      if (s === atMain) continue;
      const d = this.ensureDesk(`${roomId}::clone:${s.key}`, roomId, "clone", s.label, s.key);
      d.label = s.label; d.quietSince = undefined; this.setState(d, s.state);
      keep.add(d.id);
    }
    // A double whose chat went quiet stays a moment (and while away on an errand), then leaves.
    const now = Date.now();
    for (const d of this.desks.values()) {
      if (d.room !== roomId || d.kind !== "clone" || keep.has(d.id) || d.leaving) continue;
      d.quietSince ??= now;
      if (d.walking || now - d.quietSince < CLONE_LINGER_MS) { keep.add(d.id); this.setState(d, "idle"); }
    }
    for (const s of ss.filter((x) => x.worker)) {
      const d = this.ensureDesk(`${roomId}::w:${s.key}`, roomId, "worker", s.label, s.key);
      d.label = s.label; this.setState(d, s.state);
      keep.add(d.id);
    }
    for (const d of this.desks.values()) if (d.room === roomId && !keep.has(d.id) && !d.leaving) d.leaving = performance.now();
  }

  private ensureDesk(id: string, room: string, kind: DeskKind, label: string, session?: string): Desk {
    const d = this.desks.get(id);
    if (d) { d.leaving = undefined; return d; }
    // A double looks like the agent at the main desk.
    const look = lookOf(kind === "worker" ? id : `${room}::main`);
    const fresh: Desk = { id, room, kind, label, ox: 0, oy: 0, look, state: "closed", permission: false, asks: new Set(), idleSince: Date.now() - SLEEP_AFTER_MS / 2,
      walking: false, bornAt: performance.now(), ...(session ? { session } : {}) };
    this.desks.set(id, fresh);
    return fresh;
  }
  /** The agent and its doubles dress in the colours of its avatar or emoji. */
  private lookFor(d: Desk): Look {
    const tint = d.kind !== "worker" ? this.rooms.get(d.room)?.tint : undefined;
    return tint ? { ...d.look, ...tint } : d.look;
  }

  private setState(d: Desk, s: string) {
    if (s === "idle" && d.state !== "idle") d.idleSince = Date.now();
    if (!BUSY.has(s)) { d.tool = undefined; d.permission = false; d.asks.clear(); }
    d.state = s;
  }

  /** The desk a session's events land on. */
  private deskOf(room: string, key: string): Desk | undefined {
    return this.desks.get(`${room}::w:${key}`) ?? this.desks.get(`${room}::clone:${key}`) ?? this.desks.get(`${room}::main`);
  }

  /** What a session's computer shows while it uses one: a picture as small as the desk's screen. */
  private readonly computers = new Map<string, ImageBitmap>();
  setComputer(room: string, session: string, picture: ImageBitmap | undefined) {
    const k = `${room}::${session}`;
    this.computers.get(k)?.close();
    if (picture) this.computers.set(k, picture); else this.computers.delete(k);
  }

  event(room: string, ev: RuntimeEvent) {
    if (!this.rooms.has(room)) return;
    if (ev.type === "state") {
      const ss = this.sessions.get(room)!;
      const cur = ss.get(ev.channelKey);
      ss.set(ev.channelKey, { key: ev.channelKey, label: cur?.label ?? ev.channelKey, worker: cur?.worker ?? ev.channelKey.startsWith("worker:"), state: ev.state, lastActivityAt: Date.now() });
      this.seat(room); this.layout();
      return;
    }
    if (ev.type === "turn_end") {
      const d = this.deskOf(room, ev.channelKey);
      if (d && (d.session === ev.channelKey || d.kind === "main")) { d.tool = undefined; d.permission = false; d.asks.clear(); }
      for (const i of this.interns.values()) if (i.id.startsWith(`${room}::${ev.channelKey}#`)) this.internLeave(i);
      return;
    }
    if (ev.type === "permission") {
      const d = this.deskOf(room, ev.channelKey);
      if (d) { if (ev.op === "ask") d.asks.add(ev.id); else d.asks.delete(ev.id); d.permission = d.asks.size > 0; }
      return;
    }
    if (ev.type === "tool") {
      const d = this.deskOf(room, ev.channelKey);
      if (!d) return;
      d.tool = ev.op === "start" ? ev.title ?? ev.name : undefined;
      const id = `${room}::${ev.channelKey}#${ev.id}`;
      if (ev.op === "start" && ev.label !== undefined) this.internArrive(id, d, ev.label);
      else if (ev.op === "end") { const i = this.interns.get(id); if (i) this.internLeave(i); }
      return;
    }
    if (ev.type === "bus") { this.busMessage(room, ev.from, ev.to, ev.mode, ev.ok); return; }
    if (ev.type === "message") this.mail(room, ev.dir, platColour(ev.platform));
  }

  // ── layout ──

  private layout() {
    let y = 0, width = MARGIN_X + 3 * CELL_W + 8;
    const rooms = [...this.rooms.values()];   // in the order the fleet lists them (this console first)
    for (const room of rooms) {
      const desks = [...this.desks.values()].filter((d) => d.room === room.id);
      const front = [...desks.filter((d) => d.kind === "main"), ...desks.filter((d) => d.kind === "clone").sort((a, b) => a.id.localeCompare(b.id))];
      const workers = desks.filter((d) => d.kind === "worker").sort((a, b) => a.id.localeCompare(b.id));
      const cols = Math.max(3, Math.min(6, Math.max(front.length, workers.length)));
      const rowsFront = Math.max(1, Math.ceil(front.length / cols)), rowsWork = Math.ceil(workers.length / cols);
      room.rx = 0; room.ry = y;
      front.forEach((d, i) => { d.ox = MARGIN_X + (i % cols) * CELL_W; d.oy = room.ry + WALL_H + 4 + Math.floor(i / cols) * CELL_H; });
      const workTop = room.ry + WALL_H + 4 + rowsFront * CELL_H + (rowsWork ? 14 : 0);
      workers.forEach((d, i) => { d.ox = MARGIN_X + (i % cols) * CELL_W; d.oy = workTop + Math.floor(i / cols) * CELL_H; });
      room.workTop = rowsWork ? workTop : 0;
      room.h = (rowsWork ? workTop - room.ry + rowsWork * CELL_H : WALL_H + 4 + rowsFront * CELL_H) + 6;
      y += room.h;
      width = Math.max(width, MARGIN_X + cols * CELL_W + 8);
    }
    for (const room of rooms) room.w = width;   // every floor as wide as the widest
    this.W = width;
    this.H = Math.max(y, WALL_H + 4 + CELL_H + 6) + LOBBY_H;
    for (const i of this.interns.values()) { const d = this.desks.get(i.parent); if (d && i.arrived && !i.leaving) Object.assign(i, this.internRoute(d, i.slot).at(-1)!); }
    this.resize();
  }

  private avail() {
    const el = this.canvas.parentElement;
    return { w: (el?.clientWidth || 900) - 16, h: Math.max(320, innerHeight - 230) };
  }
  refit() { this.resize(); }

  private resize() {
    if (!this.canvas.parentElement) return;
    const dpr = devicePixelRatio || 1;
    const { w: cssW, h: cssH } = this.avail();
    // Fit the width, and keep each floor within the window's height (several floors scroll).
    const tallest = Math.max(WALL_H + CELL_H, ...[...this.rooms.values()].map((r) => r.h)) + (this.rooms.size > 1 ? 0 : LOBBY_H);
    const raw = Math.min((cssW * dpr) / this.W, (cssH * dpr) / tallest);
    this.scale = Math.min(raw >= 2 ? Math.floor(raw) : raw, 4 * dpr);
    this.canvas.width = Math.round(this.W * this.scale);
    this.canvas.height = Math.round(this.H * this.scale);
    this.canvas.style.width = `${this.canvas.width / dpr}px`;
    this.canvas.style.height = `${this.canvas.height / dpr}px`;
    this.buf.width = this.W; this.buf.height = this.H;
  }

  /** What is under a CSS-pixel point on the canvas: a desk, or a floor's wall (the floor itself). */
  hit(cssX: number, cssY: number): Hit | undefined {
    const dpr = devicePixelRatio || 1;
    const x = (cssX * dpr) / this.scale, y = (cssY * dpr) / this.scale;
    for (const d of this.desks.values()) if (!d.leaving && x >= d.ox + 2 && x < d.ox + CELL_W - 2 && y >= d.oy && y < d.oy + 54) return { room: d.room, kind: d.kind, desk: d.id, ...(d.session ? { session: d.session } : {}) };
    for (const r of this.rooms.values()) if (!r.leaving && x >= STAIR_W && y >= r.ry && y < r.ry + WALL_H) return { room: r.id, kind: "room" };
    return undefined;
  }
  /** A desk id, or `room:<id>` for a floor. */
  setHover(id?: string) { this.hover = id; }

  // ── walking ──
  // Positions are feet points. People walk only where there is no furniture: behind a row's desks (where the chairs
  // are), the gaps between desks, the aisle in front of each row, and the stairwell, which joins every floor and
  // the street.

  private behind(d: Desk) { return d.oy + 28; }
  private aisle(d: Desk) { return d.oy + 61; }
  private chair(d: Desk): Pt { return { x: d.ox + 34, y: this.behind(d) }; }
  private front(d: Desk): Pt { return { x: d.ox + 34, y: this.aisle(d) }; }
  /** A floor's landing in the stairwell. */
  door(r: Room): Pt { return { x: CORRIDOR_X, y: r.ry + WALL_H + 6 }; }
  /** Where people come from: the street at the foot of the stairwell. */
  street(): Pt { return { x: CORRIDOR_X, y: this.H - 8 }; }
  private mailbox(r: Room): Pt { return { x: STAIR_W + 14, y: r.ry + WALL_H + 4 }; }
  private outbox(r: Room): Pt { return { x: STAIR_W + 14, y: r.ry + WALL_H + 26 }; }
  /** From the chair, around the desk's left end, to the aisle. */
  private exit(d: Desk): Pt[] { return [{ x: d.ox, y: this.behind(d) }, { x: d.ox, y: this.aisle(d) }]; }
  /** Along aisles (through the stairwell when the row or floor changes) from `from` to `to`, both on an aisle. */
  private travel(from: Pt, to: Pt): Pt[] {
    if (Math.abs(from.y - to.y) < 0.5) return [to];
    return [{ x: CORRIDOR_X, y: from.y }, { x: CORRIDOR_X, y: to.y }, to];
  }

  /** A session's desk, but only for this floor's own sessions (a caller such as "cli" or a remote agent has none). */
  private knownDesk(room: string, key: string): Desk | undefined {
    if (key.startsWith("a2a:")) return undefined;
    if (!this.sessions.get(room)?.has(key) && !/^[a-z]+:/.test(key)) return undefined;
    return this.deskOf(room, key);
  }

  private busMessage(room: string, from: string, to: string, mode: string, ok?: boolean) {
    const peers = this.peers.get(room);
    // An A2A request to another floor: the asker takes it there and waits; the answer brings them back.
    if (mode === "a2a" && peers?.has(to)) { this.visit(room, from, peers.get(to)!, ok === false ? "#ef4444" : MODE.a2a!); return; }
    if (mode === "result" && peers?.has(from)) { this.comeBack(`${room}|${to}`); return; }
    // The other side of such a visit is already on screen (the visitor at the desk).
    if (from.startsWith("a2a:") || to.startsWith("a2a:")) { if (performance.now() - (this.rooms.get(room)?.visitedAt ?? 0) < 10_000) return; }
    this.message(room, from, to, ok === false ? "#ef4444" : MODE[mode] ?? "#888");
  }

  private message(room: string, from: string, to: string, c: string) {
    const r = this.rooms.get(room)!;
    const a = this.knownDesk(room, from), b = this.knownDesk(room, to);
    const busy = this.walkers.length >= MAX_WALKERS;
    const drop = () => { if (b) this.drops.push({ desk: b.id, colour: c, until: performance.now() + 4000 }); };
    if (a && b && a !== b && !a.walking && !busy && !a.leaving && a.state !== "closed") {
      // The sender gets up, walks the sheet to the front of the other desk, and comes back.
      a.walking = true;
      const out = this.exit(a), gapA = out.at(-1)!;
      const there = [...out, ...this.travel(gapA, this.front(b))];
      const back = [...this.travel(this.front(b), gapA), { x: a.ox, y: this.behind(a) }, this.chair(a)];
      const start = this.chair(a);
      this.walkers.push({ look: this.lookFor(a), x: start.x, y: start.y, path: there, carry: c, owner: a.id, back, then: drop });
      return;
    }
    if (!a && b && !busy) {
      // A caller from outside (CLI, API, another agent) comes up from the street.
      const st = this.street();
      this.walkers.push({ look: lookOf(from), x: st.x, y: st.y, path: [{ x: CORRIDOR_X, y: this.aisle(b) }, this.front(b)], carry: c, then: drop,
        back: [{ x: CORRIDOR_X, y: this.aisle(b) }, st] });
      return;
    }
    if (a && a === b) { this.drops.push({ desk: a.id, colour: c, until: performance.now() + 2500 }); return; }
    const p = (d?: Desk): Pt => (d ? { x: d.ox + 34, y: d.oy + 24 } : this.door(r));
    this.planes.push({ from: p(a), to: p(b), start: performance.now(), colour: c });
  }

  /** The asker walks to the other floor's main desk and waits there. */
  private visit(room: string, from: string, toRoom: string, colour: string) {
    const a = this.knownDesk(room, from), target = this.desks.get(`${toRoom}::main`);
    if (!target) return;
    const dest = this.rooms.get(toRoom)!;
    dest.visitedAt = performance.now();
    if (!a || a.walking || a.leaving || this.walkers.length >= MAX_WALKERS) {
      // Nobody free to go: the request flies up or down as a paper plane.
      const p = a ? { x: a.ox + 34, y: a.oy + 24 } : this.door(this.rooms.get(room)!);
      this.planes.push({ from: p, to: { x: target.ox + 34, y: target.oy + 24 }, start: performance.now(), colour });
      return;
    }
    a.walking = true;
    const out = this.exit(a), gap = out.at(-1)!;
    // Stand beside the other desk's front, out of the way of whoever brings that agent paper.
    const spot = { x: target.ox + 18, y: this.aisle(target) };
    const there = [...out, ...this.travel(gap, spot)];
    const home = [...this.travel(spot, gap), { x: a.ox, y: this.behind(a) }, this.chair(a)];
    const start = this.chair(a);
    this.walkers.push({ look: this.lookFor(a), x: start.x, y: start.y, path: there, carry: colour, owner: a.id, room,
      visit: { key: `${room}|${from}`, until: performance.now() + VISIT_MAX_MS, home },
      then: () => this.drops.push({ desk: target.id, colour, until: performance.now() + 4000 }) });
  }
  private comeBack(key: string) {
    const w = this.walkers.find((x) => x.visit?.key === key);
    if (!w?.visit) return;
    const home = w.visit.home;
    w.visit = undefined;
    // Still on the way there: turn around wherever they are.
    w.path = w.path.length ? [{ x: CORRIDOR_X, y: w.y }, ...home.slice(1)] : home;
    w.carry = MODE.result;
  }

  /** A chat message: a courier brings it up to the mailbox, or collects replies from the outbox. One courier per
   *  direction per floor at a time; mail in the meantime waits in the box. */
  private mail(room: string, dir: "in" | "out", colour: string) {
    const r = this.rooms.get(room)!;
    if (dir === "out") { r.outbox.push(colour); if (r.outbox.length > 8) r.outbox.shift(); }
    if (this.walkers.some((w) => w.room === room && w.courier === dir) || this.walkers.length >= MAX_WALKERS) {
      if (dir === "in") this.deliver(r, colour);
      return;
    }
    const st = this.street(), landing = this.door(r);
    const stop = { x: CORRIDOR_X, y: (dir === "in" ? this.mailbox(r) : this.outbox(r)).y + 4 };
    const w: Walker = { look: { ...COURIER, shirt: shade(colour, -0.35) }, x: st.x, y: st.y, path: [landing, stop], courier: dir, room, back: [st] };
    if (dir === "in") { w.carry = colour; w.then = () => { this.deliver(r, colour); w.carry = undefined; }; }
    else w.then = () => { const taken = r.outbox.splice(0); w.carry = taken[0] ?? colour; };
    this.walkers.push(w);
  }
  private deliver(r: Room, colour: string) { r.inbox.push(colour); if (r.inbox.length > 6) r.inbox.shift(); r.flagUntil = performance.now() + 5000; }

  /** Where a helper stands (behind the desk, beside the chair) and how it gets there from the stairwell. */
  internRoute(d: Desk, slot: number): Pt[] {
    const right = slot % 2 === 0;
    const gapX = right ? d.ox + CELL_W : d.ox;
    const spot = { x: right ? d.ox + 50 : d.ox + 14, y: this.behind(d) };
    return [{ x: CORRIDOR_X, y: this.aisle(d) }, { x: gapX, y: this.aisle(d) }, { x: gapX, y: this.behind(d) }, spot];
  }
  private internArrive(id: string, d: Desk, label: string) {
    if (this.interns.has(id)) return;
    const used = new Set([...this.interns.values()].filter((i) => i.parent === d.id && !i.leaving).map((i) => i.slot));
    let slot = 0; while (used.has(slot)) slot++;
    const st = this.street();
    this.interns.set(id, { id, parent: d.id, label, look: { ...lookOf(id), shirt: "#fbbf24" }, slot, x: st.x, y: st.y, path: this.internRoute(d, slot), leaving: false, arrived: false });
  }
  private internLeave(i: Intern) {
    if (i.leaving) return;
    i.leaving = true;
    const d = this.desks.get(i.parent);
    const route = d ? this.internRoute(d, i.slot).slice(0, -1).reverse() : [];
    i.path = i.arrived ? [...route, this.street()] : [{ x: CORRIDOR_X, y: i.y }, this.street()];
  }

  private step(pos: { x: number; y: number; path: Pt[] }, dt: number): boolean {
    let budget = WALK_SPEED * dt * (pos.x === CORRIDOR_X ? 1.6 : 1);   // brisk on the stairs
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
      if (w.then) {
        // End of the first leg: hand the sheet over (couriers and visitors handle their own load).
        const then = w.then; w.then = undefined;
        if (!w.courier && !w.visit) w.carry = undefined;
        then();
      }
      if (w.visit) { if (now > w.visit.until) this.comeBack(w.visit.key); continue; }    // waiting for the answer
      if (w.back) { w.path = w.back; w.back = undefined; continue; }
      this.walkers.splice(this.walkers.indexOf(w), 1);
      if (w.owner) { const d = this.desks.get(w.owner); if (d) d.walking = false; }
      // Replies that piled up while the courier was out go on the next round.
      if (w.courier === "out" && w.room) { const r = this.rooms.get(w.room); if (r?.outbox.length) this.mail(w.room, "out", r.outbox.pop()!); }
    }
    for (const i of [...this.interns.values()]) if (this.step(i, dt)) { if (i.leaving) this.interns.delete(i.id); else i.arrived = true; }
    this.planes = this.planes.filter((p) => now - p.start < 1400);
    this.drops = this.drops.filter((d) => d.until > now);
    let gone = false;
    for (const [id, d] of this.desks) if (d.leaving && now - d.leaving > 800) { this.desks.delete(id); gone = true; }
    for (const [id, r] of this.rooms) if (r.leaving && now - r.leaving > 800) { this.rooms.delete(id); this.sessions.delete(id); gone = true; }
    for (const room of this.rooms.keys()) {
      if ([...this.desks.values()].some((d) => d.room === room && d.kind === "clone" && d.quietSince && !d.leaving && !d.walking && Date.now() - d.quietSince >= CLONE_LINGER_MS)) { this.seat(room); gone = true; }
    }
    for (const r of this.rooms.values()) if (r.inbox.length && now > r.flagUntil + 20_000) { r.inbox.shift(); r.flagUntil = now - 15_000; }
    if (gone) this.layout();
  }

  // ── drawing ──

  private draw(now: number) {
    const g = this.bctx, P = this.palette, night = this.scheme === "dark";
    g.imageSmoothingEnabled = false;
    const px: Px = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), w, h); };
    const frame = Math.floor(now / 160);
    g.clearRect(0, 0, this.W, this.H);
    for (const room of this.rooms.values()) this.roomShell(px, room, now);
    this.stairwell(px);

    const desks = [...this.desks.values()];
    for (const k of desks) if (!k.leaving && (k.id === this.selected || k.id === this.hover)) px(k.ox + 1, k.oy + 2, CELL_W - 2, 52, k.id === this.selected ? shade(P.glow, 0.55) : shade(P.floor, 0.18));
    // Furniture and people, back to front by where they stand, so a desk hides whoever walks behind it.
    const items: { y: number; draw: () => void }[] = [];
    for (const k of desks) {
      items.push({ y: k.oy + 20, draw: () => this.chairAt(px, k, now) });
      items.push({ y: k.oy + 48, draw: () => this.desk(px, k, now, frame) });
    }
    for (const r of this.rooms.values()) {
      if (r.leaving) continue;
      items.push({ y: this.mailbox(r).y + 10, draw: () => this.mailboxAt(px, r, now) });
      items.push({ y: this.outbox(r).y + 6, draw: () => this.outboxAt(px, r) });
    }
    for (const i of this.interns.values()) items.push({ y: i.y, draw: () => this.person(px, i.x - 6, i.y - 21, i.look, i.arrived && !i.leaving ? "stand-work" : "walk", frame, "helmet") });
    for (const w of this.walkers) items.push({ y: w.y, draw: () => {
      const waiting = !!w.visit && !w.path.length;
      this.person(px, w.x - 6, w.y - 21, w.look, waiting ? "stand-work" : "walk", frame, w.courier ? "cap" : undefined);
      if (w.carry && w.courier) { px(w.x - 4, w.y - 14, 8, 6, "#c8a26a"); px(w.x - 4, w.y - 12, 8, 1, w.carry); px(w.x, w.y - 14, 1, 6, w.carry); }
      else if (w.carry && !waiting) { px(w.x - 2, w.y - 15, 5, 6, "#ffffff"); px(w.x - 2, w.y - 15, 5, 1, w.carry); px(w.x - 1, w.y - 12, 3, 1, "#bbb"); }
    } });
    items.sort((a, b) => a.y - b.y);
    for (const it of items) it.draw();
    for (const p of this.planes) {
      const t = Math.min(1, (now - p.start) / 1400);
      const x = p.from.x + (p.to.x - p.from.x) * t, y = p.from.y + (p.to.y - p.from.y) * t - Math.sin(t * Math.PI) * 24;
      px(x - 3, y, 6, 1, "#fff"); px(x - 1, y - 1, 3, 1, "#fff"); px(x - 3, y + 1, 2, 1, p.colour);
    }

    if (night) {
      g.globalCompositeOperation = "multiply";
      px(0, 0, this.W, this.H, "#8a8fb5");
      g.globalCompositeOperation = "lighter";
      for (const k of desks) if (!k.leaving && k.state !== "closed") {
        const busy = BUSY.has(k.state);
        const grd = g.createRadialGradient(k.ox + 18, k.oy + 20, 1, k.ox + 18, k.oy + 20, busy ? 30 : 18);
        grd.addColorStop(0, busy ? "rgba(120,170,255,0.38)" : "rgba(120,170,255,0.16)"); grd.addColorStop(1, "rgba(0,0,0,0)");
        g.fillStyle = grd; g.fillRect(k.ox - 14, k.oy - 12, 64, 64);
      }
      g.globalCompositeOperation = "source-over";
    }

    const c = this.ctx;
    c.imageSmoothingEnabled = false;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.drawImage(this.buf, 0, 0, this.W * this.scale, this.H * this.scale);
    this.overlay(now);
  }

  /** The stairwell (every floor's landing, joined by flights of steps) and the street at its foot. */
  private stairwell(px: Px) {
    const P = this.palette, night = this.scheme === "dark";
    const top = 0, bottom = this.H - LOBBY_H;
    const base = shade(P.wall, -0.32);
    px(0, top, STAIR_W, bottom - top, base);
    for (let y = top + 2; y < bottom; y += 6) { px(2, y, STAIR_W - 4, 1, shade(base, -0.25)); px(2, y + 1, STAIR_W - 4, 1, shade(base, 0.12)); }
    px(STAIR_W - 2, top, 2, bottom - top, shade(base, -0.45));               // the wall to the floors
    for (const r of this.rooms.values()) {
      if (r.leaving) continue;
      // The landing and the doorway onto the floor.
      px(1, r.ry + WALL_H - 2, STAIR_W - 2, 14, shade(P.floor, night ? 0.05 : -0.08));
      px(STAIR_W - 2, r.ry + WALL_H - 1, 2, 12, shade(P.floor, -0.1));
      if (r.ry > 0) px(0, r.ry, STAIR_W, 2, shade(base, -0.5));
    }
    // Street: pavement, kerb, road.
    px(0, bottom, this.W, 10, night ? "#4b4f5c" : "#c9c4b8");
    for (let x = 0; x < this.W; x += 12) px(x, bottom, 1, 10, night ? "#3d404b" : "#b5afa2");
    px(0, bottom + 10, this.W, 2, night ? "#6b6f7c" : "#e8e4da");
    px(0, bottom + 12, this.W, LOBBY_H - 12, night ? "#2a2d36" : "#5d6068");
    for (let x = 6; x < this.W; x += 24) px(x, bottom + 17, 10, 1, "#e9d98a");
    px(2, bottom - 1, STAIR_W - 4, 2, "#8b5a2b");                         // the building's entrance mat
  }

  /** Floor, wall, windows, clock and the agent's portrait. */
  private roomShell(px: Px, r: Room, now: number) {
    const P = this.palette, night = this.scheme === "dark";
    const g = this.bctx;
    const appear = Math.min(1, (now - r.bornAt) / 400), vanish = r.leaving ? Math.max(0, 1 - (now - r.leaving) / 800) : 1;
    g.globalAlpha = Math.min(appear, vanish) * (r.online ? 1 : 0.55);
    const x0 = STAIR_W, y0 = r.ry, W = r.w - STAIR_W, H = r.h;
    for (let y = y0 + WALL_H; y < y0 + H; y += 8) for (let x = x0 - T * 2; x < x0 + W; x += T * 2) {
      const xx = x + (((y - y0) / 8) % 2) * T;
      const a = Math.max(x0, xx), b = Math.min(x0 + W, xx + T * 2);
      if (b <= a) continue;
      const h = Math.min(8, y0 + H - y);
      px(a, y, b - a, h, ((xx / (T * 2) + y / 8) % 3 === 0) ? shade(P.floor, -0.06) : P.floor);
      if (h === 8) px(a, y + 7, b - a, 1, shade(P.floor, -0.15));
    }
    if (r.workTop) {
      px(MARGIN_X - 6, r.workTop - 8, r.w - MARGIN_X + 2, y0 + H - r.workTop + 2, shade(P.floor, night ? 0.06 : -0.1));
      px(MARGIN_X - 6, r.workTop - 8, r.w - MARGIN_X + 2, 2, shade(P.floor, -0.25));
    }
    px(x0, y0, W, WALL_H, P.wall);
    px(x0, y0 + WALL_H - 3, W, 3, shade(P.wall, -0.3));
    if (y0 > 0) px(x0, y0, W, 3, shade(P.wall, -0.55));                // the floor slab between two storeys
    const portraitX = MARGIN_X + 22;
    for (let x = portraitX + 96; x + 40 < r.w - 22; x += 72) this.window(px, x, y0 + 8, now);
    // The agent's portrait, over the main desk (highlighted while the wall is pointed at or picked).
    const lit = this.hover === `room:${r.id}` || this.selected === `room:${r.id}`;
    if (lit) px(portraitX - 4, y0 + 3, 28, 29, shade(P.glow, 0.45));
    px(portraitX - 2, y0 + 5, 24, 25, shade(P.desk, -0.35)); px(portraitX, y0 + 7, 20, 20, "#f4efe6");
    if (r.avatar) { g.imageSmoothingEnabled = true; g.drawImage(r.avatar, portraitX + 1, y0 + 8, 18, 18); g.imageSmoothingEnabled = false; }
    else if (!r.emoji) this.person(px, portraitX + 4, y0 + 9, lookOf(`${r.id}::main`), "sit", 0);
    const cx = r.w - 14, cy = y0 + 16;
    px(cx - 7, cy - 7, 14, 14, shade(P.wall, -0.45)); px(cx - 6, cy - 6, 12, 12, "#f8f4ea");
    const d = new Date(), ang = ((d.getHours() % 12) + d.getMinutes() / 60) / 12 * Math.PI * 2, angM = d.getMinutes() / 60 * Math.PI * 2;
    for (let i = 0; i < 4; i++) px(cx + Math.sin(ang) * i - 0.5, cy - Math.cos(ang) * i - 0.5, 1, 1, "#222");
    for (let i = 0; i < 5; i++) px(cx + Math.sin(angM) * i - 0.5, cy - Math.cos(angM) * i - 0.5, 1, 1, "#555");
    g.globalAlpha = 1;
  }

  /** A post box by the landing: the flag is up and letters peek out while mail has come in. */
  private mailboxAt(px: Px, r: Room, now: number) {
    const p = this.mailbox(r);
    px(p.x - 1, p.y + 4, 2, 7, "#5b4636");
    px(p.x - 6, p.y - 4, 12, 9, "#c0392b"); px(p.x - 6, p.y - 4, 12, 2, "#e74c3c"); px(p.x - 4, p.y, 8, 1, "#7b241c");
    if (now < r.flagUntil) { px(p.x + 6, p.y - 9, 1, 9, "#555"); px(p.x + 7, p.y - 9, 4, 3, "#f1c40f"); }
    else px(p.x + 6, p.y - 1, 5, 1, "#555");
    r.inbox.slice(-3).forEach((c, i) => { px(p.x - 5 + i * 3, p.y - 7 + (i % 2), 4, 3, "#fff"); px(p.x - 5 + i * 3, p.y - 7 + (i % 2), 4, 1, c); });
  }
  /** A tray for outgoing mail. */
  private outboxAt(px: Px, r: Room) {
    const p = this.outbox(r);
    px(p.x - 7, p.y, 14, 5, "#6b7280"); px(p.x - 6, p.y + 1, 12, 3, "#9ca3af"); px(p.x - 1, p.y + 5, 2, 3, "#4b5563");
    r.outbox.slice(-4).forEach((c, i) => { px(p.x - 5, p.y - 1 - i, 10, 1, "#ffffff"); px(p.x - 5, p.y - 1 - i, 2, 1, c); });
  }

  private window(px: Px, x: number, y: number, now: number) {
    const P = this.palette, night = this.scheme === "dark";
    px(x - 2, y - 2, 44, 26, shade(P.wall, -0.4));
    px(x, y, 40, 22, P.window);
    if (night) {
      for (let i = 0; i < 6; i++) { const h = hash(`${x}:${y}:${i}`); if ((Math.floor(now / 700) + i) % 5) px(x + 2 + (h % 36), y + 2 + ((h >>> 5) % 18), 1, 1, "#e8ecff"); }
      if (x % 3 === 0) { px(x + 28, y + 4, 5, 5, "#f4f1c9"); px(x + 30, y + 4, 3, 3, P.window); }
    } else {
      px(x + 29, y + 3, 6, 6, "#ffe066");
      const drift = ((now / 400) + x) % 52 - 12;
      px(x + drift, y + 12, 10, 3, "#ffffff"); px(x + drift + 2, y + 10, 6, 2, "#ffffff");
    }
    px(x + 19, y, 2, 22, shade(P.wall, -0.4)); px(x, y + 10, 40, 2, shade(P.wall, -0.4));
  }

  private chairAt(px: Px, k: Desk, now: number) {
    const appear = Math.min(1, (now - k.bornAt) / 400), vanish = k.leaving ? Math.max(0, 1 - (now - k.leaving) / 800) : 1;
    this.bctx.globalAlpha = Math.min(appear, vanish);
    if (k.kind === "main") { px(k.ox + 25, k.oy + 11, 18, 19, "#2b2d36"); px(k.ox + 26, k.oy + 12, 16, 16, "#7a2e2e"); }     // a high-backed chair
    else { px(k.ox + 26, k.oy + 14, 16, 16, "#3d3f4a"); px(k.ox + 27, k.oy + 15, 14, 13, "#545766"); }
    this.bctx.globalAlpha = 1;
  }

  private desk(px: Px, k: Desk, now: number, frame: number) {
    const P = this.palette, ox = k.ox, oy = k.oy;
    const appear = Math.min(1, (now - k.bornAt) / 400), vanish = k.leaving ? Math.max(0, 1 - (now - k.leaving) / 800) : 1;
    const g = this.bctx;
    g.globalAlpha = Math.min(appear, vanish) * (k.kind === "clone" && k.quietSince ? 0.7 : 1);
    const busy = BUSY.has(k.state);
    const away = k.state === "closed" || k.walking;
    const asleep = !away && !busy && !k.permission && k.state === "idle" && Date.now() - k.idleSince > SLEEP_AFTER_MS;
    const look = this.lookFor(k);
    if (!away) this.person(px, ox + 28, oy + 10, look, k.permission ? "hand" : asleep ? "sleep" : busy ? (k.tool ? "screen" : "type") : "sit", frame, k.kind === "clone" ? "double" : undefined);
    const top = k.kind === "main" ? shade(P.desk, -0.18) : k.kind === "clone" ? shade(P.desk, 0.22) : P.desk;
    px(ox + 6, oy + 26, 52, 8, top); px(ox + 6, oy + 26, 52, 1, shade(top, 0.25));
    px(ox + 6, oy + 34, 52, 10, shade(top, -0.22)); px(ox + 8, oy + 44, 3, 4, shade(top, -0.4)); px(ox + 53, oy + 44, 3, 4, shade(top, -0.4));
    if (k.kind === "main") px(ox + 26, oy + 37, 12, 3, "#d4a017");      // a brass name plate
    px(ox + 15, oy + 23, 4, 4, "#2a2c33"); px(ox + 12, oy + 26, 10, 1, "#2a2c33");
    px(ox + 8, oy + 11, 18, 13, "#2a2c33");
    const scr = { x: ox + 9, y: oy + 12, w: DESK_SCREEN.w, h: DESK_SCREEN.h };
    const computer = k.session === undefined ? undefined : this.computers.get(`${k.room}::${k.session}`);
    if (k.state === "closed") px(scr.x, scr.y, scr.w, scr.h, "#0d0f14");
    else if (computer) g.drawImage(computer, scr.x, scr.y, scr.w, scr.h);
    else {
      px(scr.x, scr.y, scr.w, scr.h, P.screen);
      if (busy && k.tool) for (let l = 0; l < 4; l++) { const h = hash(`${frame >> 1}:${l}:${k.id}`); px(scr.x + 1 + (h % 3), scr.y + 1 + l * 2 + ((frame >> 1) % 2), 4 + (h % 9), 1, l % 2 ? "#7ee787" : "#79c0ff"); }
      else if (busy) for (let l = 0; l < 3; l++) px(scr.x + 2, scr.y + 2 + l * 3, l === 2 ? 4 + (frame % 8) : 12, 1, "#c9d1d9");
      else if (asleep) { const s = (frame >> 3) % 4; px(scr.x + 2 + s * 3, scr.y + 4, 2, 2, P.glow); }
      else px(scr.x + 2, scr.y + 2, 6, 1, "#8b949e");
    }
    px(ox + 28, oy + 27, 13, 3, "#c7c9d1"); px(ox + 29, oy + 28, 11, 1, "#9a9ca6");
    if (!away && busy && !k.permission) {
      const a = k.tool ? 0 : frame % 2;
      px(ox + 29, oy + 25 + a, 3, 2, look.skin); px(ox + 37, oy + 26 - a, 3, 2, look.skin);
    }
    const m = k.look.mug;
    if (m === 0 || m === 2) { px(ox + 47, oy + 23, 4, 5, m ? "#e06c75" : "#f8f8f2"); px(ox + 51, oy + 24, 1, 2, m ? "#e06c75" : "#f8f8f2"); }
    if (m === 1 || m === 2) { px(ox + 52, oy + 18, 5, 6, "#3f8f4f"); px(ox + 53, oy + 16, 3, 3, "#58b36a"); px(ox + 52, oy + 24, 5, 3, "#9c6b3f"); }
    if (m === 3) { px(ox + 46, oy + 24, 8, 3, "#f5f0e1"); px(ox + 47, oy + 23, 6, 1, "#e9e2cf"); }
    for (const d of this.drops) if (d.desk === k.id) { px(ox + 42, oy + 26, 6, 4, "#ffffff"); px(ox + 42, oy + 26, 6, 1, d.colour); }
    if (asleep) {
      const t = (now / 900) % 3;
      for (let i = 0; i < 3; i++) if (t > i) { const zx = ox + 40 + i * 4, zy = oy + 8 - i * 4 - (t - i) * 2; px(zx, zy, 3, 1, P.text); px(zx + 1, zy + 1, 1, 1, P.text); px(zx, zy + 2, 3, 1, P.text); }
    }
    g.globalAlpha = 1;
  }

  /** A 12×18 person at (x, y). Sitting poses are cut off by the desk drawn after them. */
  private person(px: Px, x: number, y: number, L: Look, pose: "sit" | "type" | "screen" | "hand" | "sleep" | "walk" | "stand-work", frame: number, hat?: "helmet" | "cap" | "double") {
    const headY = pose === "sleep" ? y + 8 : y;
    const bob = pose === "walk" ? (frame % 2) : 0;
    const hy = headY - bob;
    px(x + 1, hy + 8, 10, 9, L.shirt);
    px(x + 1, hy + 8, 10, 1, shade(L.shirt, 0.2));
    px(x + 2, hy + 1, 8, 7, L.skin);
    px(x + 2, hy, 8, 2, L.hair);
    if (L.hairStyle === 1) { px(x + 1, hy + 1, 1, 4, L.hair); px(x + 10, hy + 1, 1, 4, L.hair); }
    if (L.hairStyle === 2) px(x + 3, hy - 1, 6, 1, L.hair);
    const look = pose === "screen" ? -1 : 0;
    if (pose === "sleep") { px(x + 4, hy + 4, 2, 1, "#3a2a20"); px(x + 7, hy + 4, 2, 1, "#3a2a20"); }
    else { px(x + 4 + look, hy + 3, 1, 2, "#1f1a17"); px(x + 7 + look, hy + 3, 1, 2, "#1f1a17"); }
    if (pose === "type" || pose === "screen") px(x + 5, hy + 6, 2, 1, shade(L.skin, -0.25));
    if (hat === "helmet") { px(x + 2, hy - 1, 8, 2, "#f59e0b"); px(x + 1, hy + 1, 10, 1, "#d97706"); }                 // a helper's hard hat
    if (hat === "cap") { px(x + 2, hy - 1, 8, 2, shade(L.shirt, -0.2)); px(x + 8, hy + 1, 4, 1, shade(L.shirt, -0.3)); }   // a courier's cap
    if (hat === "double") { px(x + 10, hy - 3, 3, 3, "#a78bfa"); px(x + 11, hy - 2, 1, 1, "#ede9fe"); }                // a sparkle: a double
    if (pose === "hand") { const w = (frame >> 1) % 2; px(x + 11, hy + 1 - w, 2, 8, L.shirt); px(x + 11, hy - 2 - w, 2, 3, L.skin); }
    if (pose === "sleep") px(x, y + 15, 12, 3, L.shirt);
    if (pose === "walk" || pose === "stand-work") {
      const s = pose === "walk" ? frame % 2 : 0;
      px(x - 1, hy + 9 + s, 2, 6, L.shirt); px(x + 11, hy + 10 - s, 2, 6, L.shirt);
      px(x + 2, hy + 17, 3, 4 - s, "#2f3442"); px(x + 7, hy + 17, 3, 3 + s, "#2f3442");
      if (pose === "stand-work") px(x + 10, hy + 12 + (frame % 3 === 0 ? 1 : 0), 3, 3, "#d6d8de");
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
    for (const r of this.rooms.values()) {
      if (r.leaving) continue;
      const portraitX = MARGIN_X + 22;
      if (!r.avatar && r.emoji) { c.font = `${Math.round(14 * s)}px system-ui, sans-serif`; c.fillText(r.emoji, (portraitX + 10) * s, (r.ry + 18) * s); }
      // The agent's name on the wall, next to the portrait.
      c.font = `600 ${Math.round(fs * 1.2)}px system-ui, sans-serif`; c.textAlign = "left";
      const label = r.online ? r.name : `${r.name} · offline`;
      const lx = (portraitX + 28) * s, ly = (r.ry + 18) * s;
      const w = c.measureText(label).width + fs;
      c.fillStyle = bg; c.beginPath(); c.roundRect(lx - fs / 2, ly - fs * 0.9, w, fs * 1.8, fs * 0.4); c.fill();
      c.fillStyle = P.text; c.fillText(label, lx, ly + 0.5);
      c.font = `${fs}px system-ui, sans-serif`; c.textAlign = "center";
    }
    for (const k of this.desks.values()) {
      if (k.leaving) continue;
      const name = k.kind === "main" ? this.sessionLabel(k) : k.label;
      if (name) pill(name.length > 22 ? `${name.slice(0, 21)}…` : name, (k.ox + 32) * s, (k.oy + 51) * s, bg, P.text);
      if (k.kind !== "worker") this.badge(this.rooms.get(k.room), (k.ox + 8) * s, (k.oy + 7) * s, fs * 1.15);
      if (k.state === "closed") continue;
      const bx = (k.ox + 34) * s, by = (k.oy + 3) * s;
      if (k.permission) pill("! permission", bx, by, "#f59e0b", "#1a1206");
      else if (BUSY.has(k.state) && k.tool) pill(k.tool.length > 14 ? `${k.tool.slice(0, 13)}…` : k.tool, (k.ox + 17) * s, (k.oy + 6) * s, "rgba(30,41,59,0.9)", "#7ee787");
      else if (BUSY.has(k.state)) pill("·".repeat(1 + (Math.floor(now / 350) % 3)), bx + 6 * s, by + 2 * s, bg, P.text);
    }
    for (const i of this.interns.values()) {
      if (!i.arrived || i.leaving) continue;
      const t = i.label.length > 22 ? `${i.label.slice(0, 21)}…` : i.label;
      pill(t, i.x * s, (i.y - 27) * s, "rgba(251,191,36,0.92)", "#1a1206");
    }
    for (const w of this.walkers) if (w.visit && !w.path.length) pill("…", w.x * s, (w.y - 26) * s, "rgba(6,182,212,0.9)", "#ffffff");   // waiting for an answer
    c.textAlign = "left"; c.fillStyle = P.text; c.globalAlpha = 0.7;
    for (const r of this.rooms.values()) if (r.workTop && !r.leaving) c.fillText("Workshop", (MARGIN_X - 2) * s, (r.workTop - 4) * s);
    c.globalAlpha = 1;
  }
  /** The agent's avatar (or emoji) as a small round badge, at screen resolution so the picture stays crisp. */
  private badge(r: Room | undefined, x: number, y: number, size: number) {
    if (!r || (!r.avatar && !r.emoji)) return;
    const c = this.ctx;
    c.save();
    c.beginPath(); c.arc(x, y, size / 2 + 2, 0, Math.PI * 2); c.fillStyle = "#ffffff"; c.fill();
    c.beginPath(); c.arc(x, y, size / 2, 0, Math.PI * 2); c.clip();
    if (r.avatar) { c.imageSmoothingEnabled = true; c.drawImage(r.avatar, x - size / 2, y - size / 2, size, size); }
    else { c.font = `${Math.round(size * 0.85)}px system-ui, sans-serif`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText(r.emoji!, x, y + 1); }
    c.restore();
  }
  private sessionLabel(k: Desk) { return k.session ? this.sessions.get(k.room)?.get(k.session)?.label ?? k.session : ""; }
}
