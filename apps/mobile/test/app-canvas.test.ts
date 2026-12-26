// A Canvas on the phone (docs/design/apps.md §4.10): the scene as react-native-svg's elements.
import { expect, test } from "bun:test";
import { canvasScene, type Palette } from "../../../packages/console/src/app/apps-canvas.ts";
import { GALLERY_CANVAS } from "../../../packages/console/test/apps-fixtures.ts";
import { canvasLayers, defEls, nodeEl, pictureName, type SvgEl } from "../src/app-canvas.ts";

const P: Palette = { fg: "#111111", neutral: "#777777", info: "#0000ff", success: "#00ff00", warning: "#ffaa00", error: "#ff0000" };
const scene = (nodes: unknown, defs?: unknown) => canvasScene({ viewBox: [0, 0, 200, 100], nodes: nodes as never, ...(defs ? { defs: defs as never } : {}) }, P);
const els = (nodes: unknown, defs?: unknown): SvgEl[] => scene(nodes, defs).nodes.map((n) => nodeEl(n, (href) => (href === "here" ? "file:///cache/here" : undefined))).filter((e): e is SvgEl => !!e);

test("every shape is a Path; paint is a colour and how strong it is", () => {
  expect(els([{ type: "rect", x: 1, y: 2, width: 3, height: 4, fill: "rgba(255,0,0,0.5)", "fill-opacity": 0.5 }])).toEqual([{ el: "Path", props: { fill: "#ff0000", fillOpacity: 0.25, d: "M1 2L4 2L4 6L1 6Z" } }]);
  expect(els([{ type: "line", x1: 0, y1: 0, x2: 9, y2: 0, fill: "none", stroke: "info", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "bevel", "stroke-dasharray": "4 2", "stroke-dashoffset": 1 }]))
    .toEqual([{ el: "Path", props: { fill: "none", stroke: "#0000ff", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "bevel", strokeDasharray: [4, 2], strokeDashoffset: 1, d: "M0 0L9 0" } }]);
  // A line no wider than nothing is no line; an empty shape is nothing at all.
  expect(els([{ type: "rect", width: 1, height: 1, stroke: "red", "stroke-width": 0, "fill-rule": "evenodd" }])[0]!.props).toEqual({ fill: "#000000", fillRule: "evenodd", d: "M0 0L1 0L1 1L0 1Z" });
  expect(els([{ type: "circle", r: 0 }])).toEqual([]);
});

test("a transform is the shared module's matrix; groups, clips and opacity are SVG's", () => {
  const [g] = els([{ type: "g", id: "piece", transform: "translate(10 20) scale(2)", opacity: 0.5, "clip-path": "url(#c)", fill: "url(#g)", children: [{ type: "rect", width: 1, height: 1 }, { type: "circle", r: 0 }] }],
    [{ type: "clipPath", id: "c", children: [{ type: "rect", width: 5, height: 5, transform: "translate(1 1)", "clip-rule": "evenodd" }] }, { type: "linearGradient", id: "g", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 1, y2: 0, stops: [{ offset: 0, "stop-color": "red" }] }]);
  expect(g).toEqual({ el: "G", props: { transform: [2, 0, 0, 2, 10, 20], opacity: 0.5, clipPath: "url(#c)" }, kids: [{ el: "Path", props: { fill: "url(#g)", d: "M0 0L1 0L1 1L0 1Z" } }] });
});

test("text in the phone's font; a picture once it is on the phone", () => {
  expect(els([{ type: "text", x: 5, y: 9, text: "Hi <there>", "font-size": 12, "font-weight": "bold", "text-anchor": "middle", fill: "currentColor" }]))
    .toEqual([{ el: "Text", props: { fill: "#111111", x: 5, y: 9, fontSize: 12, fontWeight: "700", textAnchor: "middle" }, text: "Hi <there>" }]);
  expect(els([{ type: "image", href: "here", x: 1, y: 2, width: 30, height: 20, preserveAspectRatio: "xMidYMid slice" }, { type: "image", href: "not yet", width: 30, height: 20 }]))
    .toEqual([{ el: "Image", props: { x: 1, y: 2, width: 30, height: 20, preserveAspectRatio: "xMidYMid slice", href: { uri: "file:///cache/here" } } }]);
});

test("gradients in the canvas's own coordinates, a clip path with its outline", () => {
  // As the screen hands them over: what comes from the data is read already.
  const nodes = (GALLERY_CANVAS.nodes as Record<string, unknown>[]).map((n) => (n.id === "knob" ? { ...n, transform: "translate(60 50)" } : n.type === "image" ? { ...n, href: "pic" } : n));
  const s = scene(nodes, GALLERY_CANVAS.defs);
  expect(s.issues).toEqual([]);
  const defs = defEls(s);
  expect(defs.map((d) => [d.el, d.props.id])).toEqual([["LinearGradient", "sky"], ["RadialGradient", "glow"], ["ClipPath", "frame"]]);
  expect(defs[0]).toEqual({ el: "LinearGradient", props: { id: "sky", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 0, y2: 100 }, kids: [{ el: "Stop", props: { offset: 0, stopColor: "#dbeafe", stopOpacity: 1 } }, { el: "Stop", props: { offset: 1, stopColor: "#eff6ff", stopOpacity: 1 } }] });
  expect(defs[1]!.props).toEqual({ id: "glow", gradientUnits: "userSpaceOnUse", cx: 0, cy: 0, r: 12, fx: 0, fy: 0 });
  expect(defs[2]!.kids![0]!.props.d).toMatch(/^M10 2L190 2C/);
  // One of everything comes out as something (the picture of the data is on the phone already: a data: address).
  const all = s.nodes.map((n) => nodeEl(n, () => "data:image/png;base64,AAAA"));
  expect(all.every(Boolean)).toBe(true);
  expect(all.map((e) => e!.el)).toEqual(["G", "Path", "Path", "Path", "Path", "G", "Text", "Image"]);
});

test("a picture is kept under a name of its address", () => {
  expect(pictureName("https://a/b?url=1")).toMatch(/^canvas-[0-9a-f]{16}$/);
  expect(pictureName("https://a/b?url=1")).toBe(pictureName("https://a/b?url=1"));
  expect(pictureName("https://a/b?url=1")).not.toBe(pictureName("https://a/b?url=2"));
});

test("a scene is drawn in a few parts, in order", () => {
  expect(canvasLayers([])).toEqual([]);
  expect(canvasLayers([1, 2, 3])).toEqual([[1, 2, 3]]);
  const many = Array.from({ length: 1000 }, (_, i) => i), parts = canvasLayers(many);
  expect(parts.length).toBe(8);
  expect(parts.flat()).toEqual(many);
  expect(canvasLayers(Array.from({ length: 50 }, (_, i) => i)).map((p) => p.length)).toEqual([24, 24, 2]);
});
