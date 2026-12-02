// Office walkers must never cross furniture (docs §17 M6): every route stays on lanes (behind a row, the gaps
// between desks, the aisles, the corridor), and depth order follows where people stand.
import { afterAll, beforeAll, expect, test } from "bun:test";

const KEYS = ["document", "devicePixelRatio", "innerHeight"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  for (const k of KEYS) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  // Just enough DOM for the engine (it never draws in these tests). Removed again afterwards: test files share a process.
  const ctx = new Proxy({}, { get: () => () => ({ addColorStop() {} }) });
  const canvas = () => ({ width: 0, height: 0, style: {}, getContext: () => ctx, parentElement: { clientWidth: 1200 } });
  Object.assign(globalThis, { document: { createElement: canvas, hidden: false }, devicePixelRatio: 1, innerHeight: 900 });
});
afterAll(() => {
  for (const k of KEYS) { const d = saved.get(k); if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as Record<string, unknown>)[k]; }
});

interface Pt { x: number; y: number }
type Desk = { id: string; ox: number; oy: number };
/** Floor under a desk (back legs to front legs, end to end), where nobody may stand. */
const footprint = (d: Desk) => ({ x0: d.ox + 6, x1: d.ox + 58, y0: d.oy + 30, y1: d.oy + 48 });
function crossings(from: Pt, path: Pt[], desks: Desk[]): string[] {
  const out: string[] = [];
  let a = from;
  for (const b of path) {
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
    for (let i = 0; i <= n; i++) {
      const x = a.x + ((b.x - a.x) * i) / n, y = a.y + ((b.y - a.y) * i) / n;
      for (const d of desks) { const f = footprint(d); if (x > f.x0 && x < f.x1 && y > f.y0 && y < f.y1) out.push(`${d.id} at ${x.toFixed(0)},${y.toFixed(0)}`); }
    }
    a = b;
  }
  return out;
}

test("walks between every pair of desks, from the door, couriers and helpers' routes avoid all desks, in every room", async () => {
  const { OfficeEngine } = await import("../src/app/office/engine.ts");
  const e = new OfficeEngine(document.createElement("canvas") as unknown as HTMLCanvasElement, { floor: "#d9c7a7", wall: "#efe6d6", window: "#bfe3ff", desk: "#9a6b43", screen: "#1f2937", glow: "#0f766e", shade: "#000", text: "#000" }, "light");
  // Two agents: one with five chats working at once (main desk + four doubles, over two rows) and two workers.
  const chats = ["tg:1", "tg:2", "tg:3", "tg:4", "tg:5", "tg:6", "tg:7"].map((key, i) => ({ key, label: key, state: i < 7 ? "running" : "idle", worker: false, lastActivityAt: i }));
  const workers = ["worker:a", "worker:b"].map((key) => ({ key, label: key, state: "idle", worker: true }));
  e.setRooms([{ id: "A", name: "Alpha", online: true, sessions: [...chats, ...workers] }, { id: "B", name: "Beta", online: true, sessions: [{ key: "tg:9", label: "tg:9", state: "idle", worker: false }] }]);
  const E = e as unknown as { desks: Map<string, Desk & { walking: boolean; room: string; kind: string; session?: string }>; rooms: Map<string, { ry: number }>;
    walkers: { x: number; y: number; path: Pt[]; back?: Pt[] }[]; door(r: unknown): Pt; internRoute(d: Desk, slot: number): Pt[] };
  const desks = [...E.desks.values()];
  const inA = desks.filter((d) => d.room === "A");
  expect(inA.filter((d) => d.kind === "clone").length).toBe(6);                       // the other working chats got doubles
  expect(new Set(inA.map((d) => d.oy)).size).toBeGreaterThan(2);                     // two front rows plus the workshop
  expect(E.rooms.get("B")!.ry).toBeGreaterThan(E.rooms.get("A")!.ry);                 // rooms stack
  const keyOf = (d: { kind: string; session?: string }) => d.session ?? "tg:1";
  const bad: string[] = [];
  for (const a of inA) for (const b of inA) {
    if (a === b) continue;
    E.walkers.length = 0; for (const d of desks) d.walking = false;
    e.event("A", { type: "bus", from: keyOf(a), to: keyOf(b), mode: "ask", at: 0 });
    const w = E.walkers[0];
    if (!w) { bad.push(`${a.id}→${b.id}: nobody walked`); continue; }
    bad.push(...crossings({ x: w.x, y: w.y }, w.path, desks).map((c) => `${a.id}→${b.id}: ${c}`));
    bad.push(...crossings(w.path.at(-1)!, w.back!, desks).map((c) => `${a.id}→${b.id} back: ${c}`));
  }
  for (const room of ["A", "B"]) {
    const r = E.rooms.get(room)!;
    for (const b of desks.filter((d) => d.room === room)) {
      E.walkers.length = 0;
      e.event(room, { type: "bus", from: "cli", to: keyOf(b), mode: "trigger", at: 0 });
      const w = E.walkers[0]!;
      bad.push(...crossings({ x: w.x, y: w.y }, w.path, desks).map((c) => `door→${b.id}: ${c}`));
      for (const slot of [0, 1, 2]) bad.push(...crossings(E.door(r), E.internRoute(b, slot), desks).map((c) => `helper ${slot} → ${b.id}: ${c}`));
    }
    for (const dir of ["in", "out"] as const) {
      E.walkers.length = 0;
      e.event(room, { type: "message", dir, platform: "telegram", chat: "telegram:1", at: 0 });
      const w = E.walkers[0]!;
      expect(w).toBeTruthy();
      bad.push(...crossings({ x: w.x, y: w.y }, [...w.path, ...(w.back ?? [])], desks).map((c) => `courier ${dir} in ${room}: ${c}`));
    }
  }
  // An A2A request to another floor: the asker walks there through the stairwell, waits, and comes back with the answer.
  e.setPeers({ A: { "a2a:beta": "B" } });
  E.walkers.length = 0; for (const d of desks) d.walking = false;
  e.event("A", { type: "bus", from: "tg:1", to: "a2a:beta", mode: "a2a", at: 0 });
  const v = E.walkers[0] as unknown as { x: number; y: number; path: Pt[]; visit?: { home: Pt[] } };
  expect(v?.visit).toBeTruthy();
  const bMain = desks.find((d) => d.id === "B::main")!;
  expect(v.path.at(-1)!.y).toBe(bMain.oy + 61);                                       // at the aisle in front of B's main desk
  bad.push(...crossings({ x: v.x, y: v.y }, v.path, desks).map((c) => `visit A→B: ${c}`));
  bad.push(...crossings(v.path.at(-1)!, v.visit!.home, desks).map((c) => `visit back: ${c}`));
  e.event("A", { type: "bus", from: "a2a:beta", to: "tg:1", mode: "result", at: 0 });
  expect(v.visit).toBeUndefined();                                                     // on the way home
  expect(bad).toEqual([]);
});

test("a double sits down while a second chat works, and leaves once it is quiet", async () => {
  const { OfficeEngine } = await import("../src/app/office/engine.ts");
  const e = new OfficeEngine(document.createElement("canvas") as unknown as HTMLCanvasElement, { floor: "#d9c7a7", wall: "#efe6d6", window: "#bfe3ff", desk: "#9a6b43", screen: "#1f2937", glow: "#0f766e", shade: "#000", text: "#000" }, "light");
  const E = e as unknown as { desks: Map<string, { kind: string; session?: string; leaving?: number; quietSince?: number }> };
  e.setRooms([{ id: "A", name: "Alpha", online: true, sessions: [{ key: "tg:1", label: "one", state: "idle", worker: false }, { key: "tg:2", label: "two", state: "idle", worker: false }] }]);
  expect([...E.desks.values()].map((d) => d.kind)).toEqual(["main"]);
  e.event("A", { type: "state", channelKey: "tg:1", state: "running", at: 0 });
  e.event("A", { type: "state", channelKey: "tg:2", state: "running", at: 0 });
  expect(E.desks.get("A::main")!.session).toBe("tg:1");
  expect(E.desks.get("A::clone:tg:2")).toBeTruthy();
  e.event("A", { type: "state", channelKey: "tg:2", state: "idle", at: 0 });
  expect(E.desks.get("A::clone:tg:2")!.quietSince).toBeNumber();                     // lingers a moment
  E.desks.get("A::clone:tg:2")!.quietSince = Date.now() - 10_000;
  e.event("A", { type: "state", channelKey: "tg:1", state: "idle", at: 0 });
  expect(E.desks.get("A::clone:tg:2")!.leaving).toBeNumber();
});
