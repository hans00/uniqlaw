import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
const t0 = performance.now();
const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
console.log("module load ms", (performance.now() - t0).toFixed(1), "rss MB", (process.memoryUsage().rss / 1e6).toFixed(0));

const LOGIC = `
function step(data, context) {
  const n = data.cells.length; let alive = 0;
  const next = new Array(n);
  const w = data.w, h = n / w;
  for (let i = 0; i < n; i++) { let c = 0; const x = i % w, y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { if (!dx && !dy) continue; const xx = (x + dx + w) % w, yy = (y + dy + h) % h; c += data.cells[yy * w + xx]; }
    next[i] = (data.cells[i] ? (c === 2 || c === 3) : c === 3) ? 1 : 0; alive += next[i]; }
  const nodes = []; for (let i = 0; i < n; i++) if (next[i]) nodes.push({ type: "rect", x: (i % w) * 10, y: ((i / w) | 0) * 10, width: 9, height: 9, fill: "accent" });
  return { data: { ...data, cells: next, alive, nodes, t: context.now } };
}
function tiny(data, context) { return { data: { ...data, count: (data.count || 0) + 1 } }; }
function spin() { while (true) {} }
function hog() { const a = []; while (true) a.push(new Array(1000).fill("xxxxxxxxxxxxxxxx" + a.length)); }
function deep() { return deep() + 1; }
function bigstr() { let s = "x"; while (true) s += s; }
function regex() { return /^(a+)+$/.test("a".repeat(40) + "b"); }
function bigout() { return { data: { s: "y".repeat(50_000_000) } }; }
function globals() { return { data: { g: Object.getOwnPropertyNames(globalThis).sort(), now: typeof Date.now === "function" ? Date.now() : null, rnd: Math.random() } }; }
function thrower() { throw new Error("boom at " + 1); }
`;
function makeRuntime(limits = { mem: 32 << 20, stack: 512 << 10 }) {
  const rt = QuickJS.newRuntime(); rt.setMemoryLimit(limits.mem); rt.setMaxStackSize(limits.stack); return rt;
}
/** Fresh runtime + context each call. */
function callFresh(fn: string, data: unknown, context: unknown, ms = 200): { ok: boolean; out?: unknown; err?: string; ms: number } {
  const t = performance.now(), rt = makeRuntime();
  rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + ms));
  const vm = rt.newContext();
  try {
    const r0 = vm.evalCode(LOGIC, "logic.js");
    if (r0.error) { const e = vm.dump(r0.error); r0.error.dispose(); return { ok: false, err: JSON.stringify(e), ms: performance.now() - t }; }
    r0.value.dispose();
    const r = vm.evalCode(`JSON.stringify(${fn}(${JSON.stringify(data)}, ${JSON.stringify(context)}))`, "call.js");
    if (r.error) { const e = vm.dump(r.error); r.error.dispose(); return { ok: false, err: JSON.stringify(e).slice(0, 200), ms: performance.now() - t }; }
    const s = vm.getString(r.value); r.value.dispose();
    return { ok: true, out: s.length > 5e6 ? `(${s.length} chars)` : JSON.parse(s), ms: performance.now() - t };
  } finally { vm.dispose(); rt.dispose(); }
}
const bench = (name: string, f: () => unknown, n: number): void => { f(); const t = performance.now(); for (let i = 0; i < n; i++) f(); console.log(name.padEnd(46), ((performance.now() - t) / n).toFixed(3), "ms/call"); };

bench("fresh runtime, tiny update (data 30 B)", () => callFresh("tiny", { count: 1 }, { now: 1 }), 200);
const life = (w: number, h: number) => ({ w, cells: Array.from({ length: w * h }, (_, i) => ((i * 7919) % 5 < 2 ? 1 : 0)) });
bench("fresh runtime, life 20x20 (400 cells)", () => callFresh("step", life(20, 20), { now: 1 }), 100);
bench("fresh runtime, life 50x40 (2000 cells)", () => callFresh("step", life(50, 40), { now: 1 }), 50);
const big = callFresh("step", life(50, 40), { now: 1 }); console.log("  out size", JSON.stringify(big.out).length, "nodes", (big.out as { data: { nodes: unknown[] } }).data.nodes.length);

// Reused runtime+context (logic evaluated once).
{
  const rt = makeRuntime(), vm = rt.newContext(); vm.evalCode(LOGIC).value!.dispose();
  const call = (fn: string, data: unknown): unknown => { rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 200)); const r = vm.evalCode(`JSON.stringify(${fn}(${JSON.stringify(data)}, {now:1}))`); if (r.error) { r.error.dispose(); throw new Error("x"); } const s = vm.getString(r.value); r.value.dispose(); return JSON.parse(s); };
  bench("kept context, tiny update", () => call("tiny", { count: 1 }), 2000);
  bench("kept context, life 20x20", () => call("step", life(20, 20)), 200);
  bench("kept context, life 50x40", () => call("step", life(50, 40)), 100);
  vm.dispose(); rt.dispose();
}
// Native Bun for comparison.
{ const f = new Function(LOGIC + "; return { step, tiny };")() as { step: (d: unknown, c: unknown) => unknown }; bench("native JSC, life 50x40 (for scale)", () => JSON.parse(JSON.stringify(f.step(life(50, 40), { now: 1 }))), 200); }

for (const [fn, ms] of [["spin", 100], ["hog", 2000], ["deep", 500], ["bigstr", 2000], ["regex", 300], ["bigout", 3000], ["thrower", 100], ["globals", 100]] as const) {
  const before = process.memoryUsage().rss; const r = callFresh(fn, {}, {}, ms);
  console.log(fn.padEnd(8), r.ok ? "OK " : "ERR", r.ms.toFixed(0).padStart(5), "ms", "rss +" + ((process.memoryUsage().rss - before) / 1e6).toFixed(0) + "MB", r.ok ? JSON.stringify(r.out).slice(0, 700) : r.err);
}
console.log("host alive; tiny again:", JSON.stringify(callFresh("tiny", { count: 41 }, {}).out));
