// A throwaway daemon with Canvas apps (P4 spike): a board to drag pieces on, benches of N nodes, the gallery.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const W = `${import.meta.dir}/../../..`;
const HERE = process.env.SPIKE_DIR ?? (await import("node:os")).tmpdir();   // where the throwaway project and its state go
process.env.XDG_STATE_HOME = join(HERE, "xdg-Hyzutm"); mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
const { startDaemon } = await import(`${W}/packages/daemon/src/index.ts`);
const { AppStore } = await import(`${W}/packages/apps/src/index.ts`);
const fx = await import(`${W}/packages/console/test/apps-fixtures.ts`);
const dir = join(HERE, "proj-Hyzutm");
mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
  profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, web: { port: Number(process.env.PORT ?? 0), host: "127.0.0.1" },
  plugins: { fake: { module: `${W}/packages/daemon/test/fixtures/fake-provider.ts` } },
}));
const d = await startDaemon(dir, {});
const store = new AppStore({ projectDir: dir });
const report = (id: string, r: { warnings: unknown[] }) => { if (r.warnings.length) console.log("WARN", id, JSON.stringify(r.warnings).slice(0, 400)); };
const any = (names: string[]) => Object.fromEntries(names.map((n) => [n, { type: "state", patch: [{ op: "add", path: "/last", value: n }] }]));
report("gallery", store.save("gallery", { manifest: { name: "Gallery", icon: "photo", actions: any(fx.GALLERY_ACTIONS) }, ui: fx.GALLERY_UI, data: fx.GALLERY_DATA }));

// A bench: N small shapes in a grid and a knob on top that follows the pointer. mode "one": only the knob changes;
// "all": every shape moves with the pointer (each node's transform is worked out from the data again).
function bench(n: number, mode: "one" | "all") {
  const cols = Math.ceil(Math.sqrt(n * 1.5)), size = 300 / cols, nodes: unknown[] = [];
  for (let i = 0; i < n - 1; i++) {
    const x = (i % cols) * size, y = Math.floor(i / cols) * size, kind = i % 3;
    const move = mode === "all" ? { transform: { "@call": "formatString", args: { value: "translate(${/pointer/dx} 0)" } } } : {};
    const paint = { fill: ["#0ea5e9", "#f59e0b", "#22c55e", "#ef4444"][i % 4], stroke: "#00000033", "stroke-width": 0.2 };
    nodes.push(kind === 0 ? { type: "rect", id: `n${i}`, x: x + size * 0.1, y: y + size * 0.1, width: size * 0.8, height: size * 0.8, rx: size * 0.15, ...paint, ...move }
      : kind === 1 ? { type: "circle", id: `n${i}`, cx: x + size / 2, cy: y + size / 2, r: size * 0.4, ...paint, ...move }
      : { type: "path", id: `n${i}`, d: `M${x + size * 0.1} ${y + size * 0.9} L${x + size / 2} ${y + size * 0.1} L${x + size * 0.9} ${y + size * 0.9} Z`, ...paint, ...move });
  }
  nodes.push({ type: "circle", id: "knob", r: 14, fill: "#111827", stroke: "#ffffff", "stroke-width": 2, opacity: 0.9, transform: { "@call": "formatString", args: { value: "translate(${/pointer/x} ${/pointer/y})" } } });
  const ui = [{ id: "root", component: "Column", children: ["c", "t"] },
    { id: "c", component: "Canvas", viewBox: [0, 0, 300, 200], pointer: { "@path": "/pointer" }, nodes,
      ...(mode === "all" ? { onDrag: { functionCall: { "@call": "setValue", args: { path: "/pointer/dx", value: { "@call": "subtract", args: { a: { "@path": "/pointer/x" }, b: { "@path": "/pointer/startX" } } } } } } } : {}) },
    { id: "t", component: "Text", text: { "@call": "formatString", args: { value: `${n} nodes, ${mode} · \${/pointer/kind} \${/pointer/target}` } } }];
  return { manifest: { name: `Bench ${n} ${mode}`, actions: {} }, ui, data: { pointer: { x: 150, y: 100, dx: 0, startX: 0, startY: 0, kind: "-", target: "-" } } };
}
for (const n of [300, 1000, 2000]) for (const mode of ["one", "all"] as const) report(`bench-${n}-${mode}`, store.save(`bench-${n}-${mode}`, bench(n, mode)));

// A board: three pieces. One follows the pointer while it is the one being dragged; where it is let go is kept by
// an action, which also takes the pointer back (the daemon writing /pointer ends what the screen had there).
const held = (id: string) => ({ "@call": "and", args: { values: [{ "@call": "equals", args: { a: { "@path": "/pointer/target" }, b: id } }, { "@call": "equals", args: { a: { "@path": "/pointer/kind" }, b: "drag" } }] } });
const at = (id: string, axis: "x" | "y") => ({ "@call": "select", args: { condition: held(id), then: { "@path": `/pointer/${axis}` }, else: { "@path": `/pieces/${id}/${axis}` } } });
const pieceNode = (id: string, fill: string) => ({ type: "g", id, children: [
  { type: "circle", cx: at(id, "x"), cy: at(id, "y"), r: 16, fill, stroke: "#00000055", "stroke-width": 1.5 },
  { type: "text", x: at(id, "x"), y: { "@call": "add", args: { a: at(id, "y"), b: 5 } }, text: id.toUpperCase(), "font-size": 14, "font-weight": "bold", "text-anchor": "middle", fill: "white" }] });
const lines = Array.from({ length: 7 }, (_, i) => [{ type: "line", x1: 20 + i * 40, y1: 20, x2: 20 + i * 40, y2: 180, stroke: "neutral", "stroke-width": 0.6 }, ...(i < 5 ? [{ type: "line", x1: 20, y1: 20 + i * 40, x2: 260, y2: 20 + i * 40, stroke: "neutral", "stroke-width": 0.6 }] : [])]).flat();
report("board", store.save("board", { manifest: { name: "Board", icon: "grid", actions: { put: { type: "state", patch: [{ op: "add", path: "/pieces/{{params.piece}}", value: { x: "{{params.x}}", y: "{{params.y}}" } }, { op: "add", path: "/moves/-", value: "{{params.piece}}" }, { op: "add", path: "/pointer", value: { at: "{{now}}" } }] } } },
  ui: [{ id: "root", component: "Column", children: ["c", "t"] },
    { id: "c", component: "Canvas", viewBox: [0, 0, 280, 200], pointer: { "@path": "/pointer" },
      onDragEnd: { event: { name: "put", context: { piece: { "@path": "/pointer/target" } } } },
      nodes: [{ type: "rect", width: 280, height: 200, rx: 10, fill: "#fef3c7" }, ...lines, pieceNode("a", "#ef4444"), pieceNode("b", "#0ea5e9"), pieceNode("c", "#22c55e")] },
    { id: "t", component: "Text", text: { "@call": "formatString", args: { value: "${/pointer/kind} on ${/pointer/target} · moves: ${/moves}" } } }],
  data: { pieces: { a: { x: 60, y: 60 }, b: { x: 140, y: 100 }, c: { x: 220, y: 140 } }, moves: [] } }));
report("drawing", store.save("drawing", { manifest: { name: "Drawing", actions: any(fx.GALLERY_ACTIONS) }, data: fx.GALLERY_DATA,
  ui: [{ id: "root", component: "Column", children: ["canvas", "canvas_data"] }, ...fx.GALLERY_UI.filter((c: { id: string }) => c.id === "canvas" || c.id === "canvas_data")] }));
{ const b = JSON.parse((await import("node:fs")).readFileSync(`${W}/skills/uniqlaw-apps/examples/board.json`, "utf8")); report("ex-board", store.save("ex-board", { manifest: b.manifest, ui: b.ui, data: b.data })); }
console.log(`READY http://127.0.0.1:${d.webPort}/#apps dir=${dir} pid=${process.pid}`);
