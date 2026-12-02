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

test("walks between every pair of desks, from the door, and helpers' routes avoid all desks", async () => {
  const { OfficeEngine } = await import("../src/app/office/engine.ts");
  const e = new OfficeEngine(document.createElement("canvas") as unknown as HTMLCanvasElement, { floor: "#d9c7a7", wall: "#efe6d6", window: "#bfe3ff", desk: "#9a6b43", screen: "#1f2937", glow: "#0f766e", shade: "#000", text: "#000" }, "light");
  const names = ["tg:1", "tg:2", "tg:3", "tg:4", "tg:5", "tg:6", "tg:7"];
  e.setAgents([...names.map((name) => ({ name, kind: "chat", state: "idle" })), { name: "worker:a", kind: "worker", state: "idle" }, { name: "worker:b", kind: "worker", state: "idle" }]);
  const E = e as unknown as { desks: Map<string, Desk & { walking: boolean }>; walkers: { x: number; y: number; path: Pt[]; back?: Pt[] }[];
    interns: Map<string, { x: number; y: number; path: Pt[] }>; door(): Pt; internRoute(d: Desk, slot: number): Pt[] };
  const desks = [...E.desks.values()];
  expect(new Set(desks.map((d) => d.oy)).size).toBeGreaterThan(1);                 // more than one row, plus the workshop
  const bad: string[] = [];
  for (const a of desks) for (const b of desks) {
    if (a === b) continue;
    E.walkers.length = 0; for (const d of desks) d.walking = false;
    e.event({ type: "bus", from: a.id, to: b.id, mode: "ask", at: 0 });
    const w = E.walkers[0]!;
    expect(w).toBeTruthy();
    bad.push(...crossings({ x: w.x, y: w.y }, w.path, desks).map((c) => `${a.id}→${b.id}: ${c}`));
    bad.push(...crossings(w.path.at(-1)!, w.back!, desks).map((c) => `${a.id}→${b.id} back: ${c}`));
  }
  for (const b of desks) {
    E.walkers.length = 0;
    e.event({ type: "bus", from: "cli", to: b.id, mode: "trigger", at: 0 });
    const w = E.walkers[0]!;
    bad.push(...crossings({ x: w.x, y: w.y }, w.path, desks).map((c) => `door→${b.id}: ${c}`));
    for (const slot of [0, 1, 2]) bad.push(...crossings(E.door(), E.internRoute(b, slot), desks).map((c) => `helper ${slot} → ${b.id}: ${c}`));
  }
  expect(bad).toEqual([]);
});
