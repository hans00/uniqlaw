const LOGIC = await Bun.file(new URL("./logic.js", import.meta.url).pathname).text().catch(() => "");
const code = LOGIC || `function tiny(d){return {data:{...d,count:(d.count||0)+1}}} function spin(){while(true){}} function tryrec(){ try { return tryrec(); } catch (e) { return tryrec(); } }
function step(data, context) { const n = data.cells.length; const next = new Array(n); const w = data.w, h = n / w; for (let i = 0; i < n; i++) { let c = 0; const x = i % w, y = (i / w) | 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { if (!dx && !dy) continue; c += data.cells[((y + dy + h) % h) * w + (x + dx + w) % w]; } next[i] = (data.cells[i] ? (c === 2 || c === 3) : c === 3) ? 1 : 0; } const nodes = []; for (let i = 0; i < n; i++) if (next[i]) nodes.push({ type: "rect", x: (i % w) * 10, y: ((i / w) | 0) * 10, width: 9, height: 9 }); return { data: { ...data, cells: next, nodes } }; }`;
let worker!: Worker, seq = 0; const waiting = new Map<number, (v: { out?: string; error?: unknown }) => void>();
const start = async (): Promise<number> => { const t = performance.now(); worker = new Worker(new URL("./w.ts", import.meta.url).href); await new Promise<void>((res) => { worker.onmessage = (ev) => { const m = ev.data as { ready?: boolean; id?: number }; if (m.ready) res(); else waiting.get(m.id!)?.(ev.data); }; }); return performance.now() - t; };
const call = (fn: string, data: unknown, ms = 100, hard = 400): Promise<{ out?: string; error?: unknown; killed?: boolean }> => new Promise((res) => {
  const id = ++seq; const timer = setTimeout(() => { waiting.delete(id); worker.terminate(); res({ killed: true }); }, hard);
  waiting.set(id, (v) => { clearTimeout(timer); waiting.delete(id); res(v); });
  worker.postMessage({ id, code, fn, data: JSON.stringify(data), context: "{}", ms });
});
console.log("worker start ms", (await start()).toFixed(1), "rss", (process.memoryUsage().rss / 1e6).toFixed(0));
const bench = async (name: string, f: () => Promise<unknown>, n: number) => { await f(); const t = performance.now(); for (let i = 0; i < n; i++) await f(); console.log(name.padEnd(40), ((performance.now() - t) / n).toFixed(3), "ms/call"); };
await bench("worker, tiny", () => call("tiny", { count: 1 }), 500);
const life = (w: number, h: number) => ({ w, cells: Array.from({ length: w * h }, (_, i) => ((i * 7919) % 5 < 2 ? 1 : 0)) });
await bench("worker, life 20x20", () => call("step", life(20, 20)), 200);
await bench("worker, life 50x40 (59 KB out)", () => call("step", life(50, 40)), 100);
// The event loop stays free while a script spins.
let beats = 0; const beat = setInterval(() => beats++, 5);
let t = performance.now(); let r = await call("spin", {}, 100); console.log("spin:", JSON.stringify(r).slice(0, 80), (performance.now() - t).toFixed(0), "ms; host beats meanwhile", beats);
beats = 0; t = performance.now(); r = await call("tryrec", {}, 100, 400); console.log("tryrec:", JSON.stringify(r).slice(0, 80), (performance.now() - t).toFixed(0), "ms; beats", beats, "rss", (process.memoryUsage().rss / 1e6).toFixed(0));
clearInterval(beat);
if (r.killed) console.log("restart ms", (await start()).toFixed(1));
console.log("after:", JSON.stringify(await call("tiny", { count: 41 })), "rss", (process.memoryUsage().rss / 1e6).toFixed(0));
for (let i = 0; i < 20; i++) { await call("tryrec", {}, 50, 150); await start(); } Bun.gc(true); await Bun.sleep(300);
console.log("after 20 kills + restarts: rss", (process.memoryUsage().rss / 1e6).toFixed(0), JSON.stringify(await call("tiny", { count: 1 })));
worker.terminate();
