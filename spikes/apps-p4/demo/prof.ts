const W = `${import.meta.dir}/../../..`;
const { canvasScene } = await import(`${W}/packages/console/src/app/apps-canvas.ts`);
const { nodeEl } = await import(`${W}/apps/mobile/src/app-canvas.ts`);
const { AppState } = await import(`${W}/packages/console/src/app/apps-state.ts`);
const { buildTree } = await import(`${W}/packages/console/src/app/apps-model.ts`).catch(() => ({} as never));
const P = { fg: "#111", neutral: "#777", info: "#00f", success: "#0f0", warning: "#fa0", error: "#f00" };
const n = 1000, cols = Math.ceil(Math.sqrt(n * 1.5)), size = 300 / cols, nodes: unknown[] = [];
for (let i = 0; i < n - 1; i++) { const x = (i % cols) * size, y = Math.floor(i / cols) * size, kind = i % 3; const paint = { fill: ["#0ea5e9", "#f59e0b", "#22c55e", "#ef4444"][i % 4], stroke: "#00000033", "stroke-width": 0.2 };
  nodes.push(kind === 0 ? { type: "rect", id: `n${i}`, x, y, width: size * 0.8, height: size * 0.8, rx: 1, ...paint } : kind === 1 ? { type: "circle", id: `n${i}`, cx: x, cy: y, r: size * 0.4, ...paint } : { type: "path", id: `n${i}`, d: `M${x} ${y + size} L${x + size / 2} ${y} L${x + size} ${y + size} Z`, ...paint }); }
const t = (name: string, f: () => unknown, k = 30) => { f(); const t0 = performance.now(); for (let i = 0; i < k; i++) f(); console.log(name, ((performance.now() - t0) / k).toFixed(2), "ms"); };
let scene: any;
t("stringify input", () => JSON.stringify({ viewBox: [0, 0, 300, 200], nodes }));
t("canvasScene", () => { scene = canvasScene({ viewBox: [0, 0, 300, 200], nodes }, P); });
t("nodeEl + stringify", () => scene.nodes.map((x: unknown) => JSON.stringify(nodeEl(x, () => undefined))));
t("nodeEl only", () => scene.nodes.map((x: unknown) => nodeEl(x, () => undefined)));
console.log(Object.keys(await import(`${W}/packages/console/src/app/apps-state.ts`)).join(","), !!buildTree, !!AppState);
