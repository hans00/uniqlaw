// The Canvas component's shared part (docs/design/apps.md §4.10): SVG's syntaxes read into numbers, the scene every
// end draws, what a point is on, transitions, a pointer from down to up, and the scene written out as SVG.
import { describe, expect, test } from "bun:test";
import { DragGate, Gesture, MAX_CANVAS_NODES, Pictures, canvasSize, isLocalAction, pointerParams, Tween, applyTo, canvasScene, cssColor, ease, flatten, hitTest, inFill, invert, matrixOf, multiply, onStroke, parseColor, parsePath, parseTransform, pathString, sceneImages, sceneSvg,
  textBox, textWidth, toViewBox, transitionOf, tween, type GroupNode, type Palette, type PathData, type Scene, type ShapeNode, type TextNode } from "../src/app/apps-canvas.ts";
import type { Json } from "../src/app/apps-model.ts";

const P: Palette = { fg: "#112233", neutral: "#777777", info: "#0000ee", success: "#00aa00", warning: "#ee9900", error: "#dd0000" };
const scene = (nodes: Json, more: { defs?: Json; viewBox?: Json } = {}): Scene => canvasScene({ viewBox: more.viewBox ?? [0, 0, 100, 100], nodes, ...(more.defs !== undefined ? { defs: more.defs } : {}) }, P);
const near = (a: number[], b: number[], by = 1e-6): void => { expect(a.length).toBe(b.length); a.forEach((v, i) => expect(Math.abs(v - b[i]!)).toBeLessThan(by)); };
const shape = (s: Scene, i = 0): ShapeNode => s.nodes[i] as ShapeNode;

describe("colours", () => {
  test("the forms SVG takes", () => {
    expect(parseColor("#f00")).toEqual([255, 0, 0, 1]);
    expect(parseColor("#FF000080")![3]).toBeCloseTo(128 / 255, 5);
    expect(parseColor("#0f08")).toEqual([0, 255, 0, 0x88 / 255]);
    expect(parseColor("rgb(10, 20, 30)")).toEqual([10, 20, 30, 1]);
    expect(parseColor("rgba(10 20 30 / 50%)")).toEqual([10, 20, 30, 0.5]);
    expect(parseColor("rgb(100%, 0%, 50%)")).toEqual([255, 0, 128, 1]);
    expect(parseColor("hsl(120, 100%, 50%)")).toEqual([0, 255, 0, 1]);
    expect(parseColor("hsla(0, 100%, 50%, 0.25)")).toEqual([255, 0, 0, 0.25]);
    expect(parseColor("rebeccapurple")).toEqual([102, 51, 153, 1]);
    expect(parseColor("CornflowerBlue")).toEqual([100, 149, 237, 1]);
    expect(parseColor("transparent")).toEqual([0, 0, 0, 0]);
  });
  test("what is not a colour", () => {
    for (const bad of ["", "#12", "#12345", "#ggg", "rgb(1,2)", "rgb(a,b,c)", "hsl(1,2,3)", "nosuchcolour", "url(#x)", "var(--x)"]) expect(parseColor(bad)).toBeUndefined();
  });
  test("written back as CSS and SVG read them", () => {
    expect(cssColor([255, 0, 128, 1])).toBe("#ff0080");
    expect(cssColor([1, 2, 3, 0.5])).toBe("rgba(1,2,3,0.5)");
  });
});

describe("transforms", () => {
  test("SVG's transform list", () => {
    expect(parseTransform("translate(10 20) rotate(45)")).toEqual([{ f: "translate", a: [10, 20] }, { f: "rotate", a: [45, 0, 0] }]);
    expect(parseTransform("translate(5)")).toEqual([{ f: "translate", a: [5, 0] }]);
    expect(parseTransform("scale(2)")).toEqual([{ f: "scale", a: [2, 2] }]);
    expect(parseTransform("rotate(90, 10, 10),scale(1 -1)")).toEqual([{ f: "rotate", a: [90, 10, 10] }, { f: "scale", a: [1, -1] }]);
    expect(parseTransform(" matrix(1 0 0 1 3 4) skewX(30)skewY(-1e1) ")).toEqual([{ f: "matrix", a: [1, 0, 0, 1, 3, 4] }, { f: "skewX", a: [30] }, { f: "skewY", a: [-10] }]);
    expect(parseTransform("")).toEqual([]);
  });
  test("what is not one", () => {
    for (const bad of ["rotate", "rotate(1 2)", "matrix(1 2 3)", "spin(3)", "translate(a)", "translate(1 2) junk", "scale()"]) expect(parseTransform(bad)).toBeUndefined();
  });
  test("the list is applied as SVG applies it: the last function first", () => {
    // translate(10 0) rotate(90): a point is turned, then moved.
    near(applyTo(matrixOf(parseTransform("translate(10 0) rotate(90)")!), 1, 0), [10, 1]);
    near(applyTo(matrixOf(parseTransform("rotate(90 10 10)")!), 20, 10), [10, 20]);
    near(applyTo(matrixOf(parseTransform("skewX(45)")!), 0, 5), [5, 5]);
    const m = matrixOf(parseTransform("translate(3 4) scale(2 5) rotate(30)")!);
    near(applyTo(multiply(invert(m)!, m), 7, -2), [7, -2]);
    expect(invert([0, 0, 0, 0, 1, 1])).toBeUndefined();
  });
});

describe("path data", () => {
  test("every command, relative and absolute, as moves, lines and curves", () => {
    expect(parsePath("M10 20 L30 40 H50 V60 Z")).toEqual({ ops: "MLLLZ", pts: [10, 20, 30, 40, 50, 40, 50, 60] });
    expect(parsePath("m10,20 l5,5 h-5 v-5 z")).toEqual({ ops: "MLLLZ", pts: [10, 20, 15, 25, 10, 25, 10, 20] });
    // A move with more pairs: the rest are lines.
    expect(parsePath("M0 0 10 0 10 10")).toEqual({ ops: "MLL", pts: [0, 0, 10, 0, 10, 10] });
    expect(parsePath("M0 0C1 2 3 4 5 6S9 10 11 12")).toEqual({ ops: "MCC", pts: [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
    expect(parsePath("M0 0Q5 5 10 0T20 0")).toEqual({ ops: "MQQ", pts: [0, 0, 5, 5, 10, 0, 15, -5, 20, 0] });
    // Numbers run together as SVG allows: signs, dots and exponents end one.
    expect(parsePath("M.5.5-1-1L1e1-2E0")).toEqual({ ops: "MLL", pts: [0.5, 0.5, -1, -1, 10, -2] });
    // After a close, a relative move starts from where the outline started.
    expect(parsePath("M10 10 l5 0 z m1 1 l1 0")).toEqual({ ops: "MLZML", pts: [10, 10, 15, 10, 11, 11, 12, 11] });
  });
  test("an arc is curves that pass through the same points", () => {
    const p = parsePath("M10 0 A10 10 0 0 1 0 10")!; // a quarter of a circle about 0,0
    expect(p.ops).toBe("MC");
    near(p.pts.slice(-2), [0, 10]);
    const mid = flatten(p)[0]!, i = mid.length / 2 - (mid.length / 2) % 2;
    expect(Math.hypot(mid[i]!, mid[i + 1]!)).toBeCloseTo(10, 2);
    // The large one the other way round is three quarters.
    expect(parsePath("M10 0 A10 10 0 1 0 0 10")!.ops).toBe("MCCC");
    // Flags may stand right against the next number.
    expect(parsePath("M10 0a10 10 0 01-10 10")!.ops).toBe("MC");
    // Radii too small for the distance are made to fit; none at all is a line.
    near(parsePath("M0 0 A1 1 0 0 1 10 0")!.pts.slice(-2), [10, 0]);
    expect(parsePath("M0 0 A0 5 0 0 1 10 0")).toEqual({ ops: "ML", pts: [0, 0, 10, 0] });
  });
  test("what is not path data is no path at all", () => {
    for (const bad of ["L1 1", "M1", "M1 1 L", "M0 0 X1 1", "M0 0 L1 a", "10 10", "M0 0 A1 1 0 2 0 5 5", "M0 0 Z 5 5"]) expect(parsePath(bad)).toBeUndefined();
    expect(parsePath("")).toEqual({ ops: "", pts: [] });
  });
  test("written back, it reads as the same path", () => {
    const p = parsePath("M1.5 2 C3 4 5 6 7 8 Q9 10 11 12 L13 14 Z")!;
    expect(pathString(p)).toBe("M1.5 2C3 4 5 6 7 8Q9 10 11 12L13 14Z");
    expect(parsePath(pathString(p))).toEqual(p);
  });
});

describe("the scene", () => {
  test("every shape is the path it is", () => {
    const s = scene([
      { type: "rect", x: 10, y: 20, width: 30, height: 40 },
      { type: "circle", cx: 50, cy: 50, r: 10 },
      { type: "ellipse", cx: 0, cy: 0, rx: 4, ry: 2 },
      { type: "line", x1: 1, y1: 2, x2: 3, y2: 4 },
      { type: "polyline", points: "0,0 10,5 20,0" },
      { type: "polygon", points: [0, 0, 10, 0, 5, 8] },
      { type: "rect", width: 20, height: 10, rx: 3 },
      { type: "path", d: "M0 0h5" },
    ]);
    expect(s.issues).toEqual([]);
    expect(s.count).toBe(8);
    expect(s.nodes.map((n) => (n as ShapeNode).d.ops)).toEqual(["MLLLZ", "MCCCCZ", "MCCCCZ", "ML", "MLL", "MLLZ", "MLCLCLCLCZ", "ML"]);
    expect(shape(s, 0).d.pts).toEqual([10, 20, 40, 20, 40, 60, 10, 60]);
    // A circle's outline is 10 from its centre all the way round.
    for (const line of flatten(shape(s, 1).d)) for (let i = 0; i < line.length; i += 2) expect(Math.hypot(line[i]! - 50, line[i + 1]! - 50)).toBeCloseTo(10, 1);
    // rx alone is ry too; neither is more than half the side.
    expect(shape(scene([{ type: "rect", width: 10, height: 4, rx: 99 }]), 0).d.pts.slice(0, 4)).toEqual([5, 0, 5, 0]);
  });

  test("SVG's defaults, and what a group passes on to what is in it", () => {
    const s = scene([{ type: "g", fill: "red", stroke: "#00f", "stroke-width": 3, "stroke-linecap": "round", opacity: 0.5, children: [
      { type: "rect", width: 1, height: 1 }, { type: "rect", width: 1, height: 1, fill: "none", "stroke-width": 1 }, { type: "g", "fill-opacity": 0.2, children: [{ type: "circle", r: 1 }] }] },
      { type: "rect", width: 1, height: 1 }]);
    expect(s.issues).toEqual([]);
    const g = s.nodes[0] as GroupNode, [a, b, inner] = g.children as [ShapeNode, ShapeNode, GroupNode];
    expect([a.fill, a.stroke, a.strokeWidth, a.cap]).toEqual([[255, 0, 0, 1], [0, 0, 255, 1], 3, "round"]);
    expect([b.fill, b.strokeWidth]).toEqual([null, 1]);
    expect((inner.children[0] as ShapeNode).fillOpacity).toBe(0.2);
    expect((inner.children[0] as ShapeNode).fill).toEqual([255, 0, 0, 1]);
    // Opacity is the group's own, not something its children take over.
    expect([g.opacity, a.opacity]).toEqual([0.5, 1]);
    // Outside the group: black fill, no line, as in SVG.
    const plain = shape(s, 1);
    expect([plain.fill, plain.stroke, plain.strokeWidth, plain.cap, plain.join, plain.miter, plain.rule]).toEqual([[0, 0, 0, 1], null, 1, "butt", "miter", 4, "nonzero"]);
  });

  test("a tone's name and currentColor are the theme's colours", () => {
    const s = scene([{ type: "rect", width: 1, height: 1, fill: "info", stroke: "currentColor" }, { type: "rect", width: 1, height: 1, fill: "error" }]);
    expect([shape(s, 0).fill, shape(s, 0).stroke, shape(s, 1).fill]).toEqual([[0, 0, 238, 1], [17, 34, 51, 1], [221, 0, 0, 1]]);
  });

  test("dashes: an odd count is the list twice, all zero is a whole line", () => {
    expect(shape(scene([{ type: "line", x2: 9, stroke: "red", "stroke-dasharray": "4 2 1" }])).dash).toEqual([4, 2, 1, 4, 2, 1]);
    expect(shape(scene([{ type: "line", x2: 9, stroke: "red", "stroke-dasharray": [0, 0] }])).dash).toEqual([]);
    expect(shape(scene([{ type: "line", x2: 9, stroke: "red", "stroke-dasharray": "none" }])).dash).toEqual([]);
  });

  test("text is one line; an image keeps its box and how it fits", () => {
    const s = scene([{ type: "text", x: 5, y: 9, text: "two\nlines", "font-size": 12, "font-weight": "bold", "text-anchor": "middle", fill: "success" }, { type: "text", text: 42 },
      { type: "image", href: "https://example.com/a.png", x: 1, y: 2, width: 30, height: 20, preserveAspectRatio: "xMidYMid slice" }]);
    expect(s.issues).toEqual([]);
    expect(s.nodes[0]).toMatchObject({ type: "text", x: 5, y: 9, text: "two lines", size: 12, weight: 700, anchor: "middle", fill: [0, 170, 0, 1] });
    expect(s.nodes[1]).toMatchObject({ type: "text", x: 0, y: 0, text: "42", size: 16, weight: 400, anchor: "start" });
    expect(s.nodes[2]).toMatchObject({ type: "image", href: "https://example.com/a.png", x: 1, y: 2, width: 30, height: 20, fit: "slice" });
    expect(sceneImages(s)).toEqual(["https://example.com/a.png"]);
  });

  test("gradients and a clip path are named by id", () => {
    const s = scene([{ type: "rect", width: 10, height: 10, fill: "url(#g)", "clip-path": "url(#c)" }, { type: "circle", r: 3, fill: "url(#r)" }], { defs: [
      { type: "linearGradient", id: "g", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 10, y2: 0, stops: [{ offset: 0, "stop-color": "red" }, { offset: "50%", "stop-color": "#00f", "stop-opacity": 0.5 }] },
      { type: "radialGradient", id: "r", gradientUnits: "userSpaceOnUse", cx: 1, cy: 2, r: 3, stops: [{ offset: 1, "stop-color": "info" }] },
      { type: "clipPath", id: "c", children: [{ type: "circle", cx: 5, cy: 5, r: 5, transform: "translate(1 0)" }] }] });
    expect(s.issues).toEqual([]);
    expect(s.gradients.g).toEqual({ type: "linear", x1: 0, y1: 0, x2: 10, y2: 0, stops: [{ offset: 0, color: [255, 0, 0, 1] }, { offset: 0.5, color: [0, 0, 255, 0.5] }] });
    expect(s.gradients.r).toMatchObject({ type: "radial", cx: 1, cy: 2, r: 3, fx: 1, fy: 2 });
    expect(s.clips.c!.tf).toEqual([{ f: "translate", a: [1, 0] }]);
    expect([shape(s, 0).fill, shape(s, 0).clip]).toEqual(["g", "c"]);
  });

  test("what is wrong is left out and said; the rest is drawn", () => {
    const s = scene([{ type: "path", d: "nope" }, { type: "rect", width: 5, height: 5, fill: "nosuch" }, { type: "blob" }, "text", { type: "circle" }, { type: "rect", width: 2, height: 2, transform: "spin(1)" },
      { type: "rect", width: 2, height: 2, fill: "url(#gone)" }, { type: "rect", width: 2, height: 2, "clip-path": "url(#gone)" }, { type: "rect", width: 1, height: 1 }],
      { defs: [{ type: "linearGradient", id: "box", x1: 0, y1: 0, x2: 1, y2: 0, stops: [{ offset: 0, "stop-color": "red" }] }, { type: "clipPath", id: "two", children: [{ type: "rect", width: 1, height: 1 }, { type: "rect", width: 1, height: 1 }] }] });
    expect(s.issues.map((i) => i.path)).toEqual(["/defs/0/gradientUnits", "/defs/1/children", "/nodes/0/d", "/nodes/1/fill", "/nodes/2", "/nodes/3", "/nodes/4/r", "/nodes/5/transform", "/nodes/7/clip-path", "/nodes"]);
    // The bad colour's rect is still there, black; the gradient that is not there paints nothing.
    expect(s.nodes.length).toBe(4);
    expect(shape(s, 0).fill).toEqual([0, 0, 0, 1]);
    expect(shape(s, 1).fill).toBeNull();
    expect(scene("nodes").issues[0]!.path).toBe("/nodes");
    expect(canvasScene({ viewBox: [0, 0, 0, 10], nodes: [] }, P).issues[0]!.path).toBe("/viewBox");
  });

  test("a scene has no more nodes than the most, and groups no deeper", () => {
    const many = Array.from({ length: MAX_CANVAS_NODES + 50 }, (_, i) => ({ type: "rect", x: i, width: 1, height: 1 }));
    const s = scene(many);
    expect(s.nodes.length).toBe(MAX_CANVAS_NODES);
    expect(s.count).toBe(MAX_CANVAS_NODES);
    expect(s.issues.length).toBe(1);
    let deep: Json = { type: "rect", width: 1, height: 1 };
    for (let i = 0; i < 14; i++) deep = { type: "g", children: [deep] };
    expect(scene([deep]).issues[0]!.message).toContain("nested");
  });
});

describe("what a point is on", () => {
  test("inside a fill, by either rule", () => {
    const ring = parsePath("M0 0h10v10h-10z M3 3h4v4h-4z")!; // both outlines the same way round
    expect(inFill(ring, 1, 1, "nonzero")).toBe(true);
    expect(inFill(ring, 5, 5, "nonzero")).toBe(true);
    expect(inFill(ring, 5, 5, "evenodd")).toBe(false);
    expect(inFill(ring, 11, 5, "nonzero")).toBe(false);
    // An outline that is not closed is filled as if it were.
    expect(inFill(parsePath("M0 0L10 0L10 10")!, 8, 2, "nonzero")).toBe(true);
    expect(inFill(parsePath("M0 0L10 0L10 10")!, 2, 8, "nonzero")).toBe(false);
  });
  test("on a line, half its width either side", () => {
    const line = parsePath("M0 0L10 0")!;
    expect(onStroke(line, 5, 1.9, 2)).toBe(true);
    expect(onStroke(line, 5, 2.1, 2)).toBe(false);
    expect(onStroke(line, 11.5, 0, 2)).toBe(true); // ends are taken as round
    expect(onStroke(parsePath("M0 0Q5 10 10 0")!, 5, 5, 0.5)).toBe(true);
  });

  const board = scene([
    { type: "rect", width: 100, height: 100, fill: "#eee" },                                  // no id: lets the point through
    { type: "rect", id: "a", x: 10, y: 10, width: 40, height: 40 },
    { type: "circle", id: "b", cx: 50, cy: 50, r: 15 },                                       // over a's corner
    { type: "g", id: "piece", transform: "translate(70 70) rotate(45)", children: [{ type: "rect", x: -10, y: -10, width: 20, height: 20 }, { type: "rect", id: "dot", x: -2, y: -2, width: 4, height: 4 }] },
    { type: "line", id: "wire", x1: 0, y1: 90, x2: 40, y2: 90, stroke: "red", "stroke-width": 6 },
    { type: "rect", id: "hollow", x: 80, y: 0, width: 20, height: 20, fill: "none", stroke: "black", "stroke-width": 2 },
    { type: "rect", id: "ghost", x: 0, y: 0, width: 8, height: 8, opacity: 0 },
    { type: "text", id: "label", x: 60, y: 40, text: "Hi", "font-size": 10 },
  ]);
  test("the node painted last there that has an id; a group's id for what is in it", () => {
    expect(board.issues).toEqual([]);
    expect(hitTest(board, 20, 20)).toBe("a");
    expect(hitTest(board, 48, 48)).toBe("b");       // the circle is on top of a
    expect(hitTest(board, 5, 60)).toBeNull();       // only the background, which has no id
    expect(hitTest(board, 70, 58)).toBe("piece");   // the turned square's corner reaches up to y = 56
    expect(hitTest(board, 79, 79)).toBeNull();      // inside the square's box, outside the turned square
    expect(hitTest(board, 70, 70)).toBe("dot");     // a node's own id before its group's
    expect(hitTest(board, 20, 92)).toBe("wire");
    expect(hitTest(board, 20, 94)).toBeNull();
    expect(hitTest(board, 90, 10)).toBeNull();      // no fill: only its line counts
    expect(hitTest(board, 80.5, 10)).toBe("hollow");
    expect(hitTest(board, 4, 4)).toBe("ghost");     // painted, however faint
    expect(hitTest(board, 62, 37)).toBe("label");
    expect(hitTest(board, 200, 200)).toBeNull();
  });
  test("what a clip path cuts away is not there", () => {
    const s = scene([{ type: "rect", id: "r", width: 100, height: 100, "clip-path": "url(#c)" }, { type: "g", id: "g", transform: "translate(0 50)", "clip-path": "url(#c)", children: [{ type: "rect", width: 100, height: 50, fill: "red" }] }],
      { defs: [{ type: "clipPath", id: "c", children: [{ type: "circle", cx: 20, cy: 20, r: 10 }] }] });
    expect(hitTest(s, 20, 20)).toBe("r");
    expect(hitTest(s, 40, 40)).toBeNull();
    // The group's clip is in the group's own coordinates: the circle is 50 lower.
    expect(hitTest(s, 20, 70)).toBe("g");
    expect(hitTest(s, 20, 95)).toBeNull();
  });
  test("a text's box is an estimate that is the same everywhere", () => {
    expect(textWidth("ab", 10)).toBeCloseTo(10.4, 5);
    expect(textWidth("中文", 10)).toBe(20);
    expect(textWidth("AB 12", 10, 700)).toBeCloseTo((0.62 * 4 + 0.3) * 10 * 1.06, 5);
    const t = scene([{ type: "text", x: 50, y: 20, text: "中文", "font-size": 10, "text-anchor": "middle" }]).nodes[0] as TextNode;
    expect(textBox(t)).toEqual([40, 11.5, 20, 11]);
  });
  test("where a point of the drawn canvas is in the viewBox", () => {
    // 200 by 100 on a 100 by 100 viewBox: the content is 100 wide in the middle.
    expect(toViewBox([0, 0, 100, 100], 200, 100, 100, 50)).toEqual({ x: 50, y: 50, scale: 1 });
    expect(toViewBox([0, 0, 100, 100], 200, 100, 50, 0)).toEqual({ x: 0, y: 0, scale: 1 });
    expect(toViewBox([-10, -10, 20, 20], 100, 100, 50, 25)).toEqual({ x: 0, y: -5, scale: 5 });
  });
});

describe("transitions", () => {
  test("only with a time; the easing is one of CSS's", () => {
    expect(transitionOf(undefined)).toBeUndefined();
    expect(transitionOf({ duration: 0 })).toBeUndefined();
    expect(transitionOf({ duration: 150 })).toEqual({ duration: 150, easing: "ease" });
    expect(transitionOf({ duration: 99999, easing: "linear" })).toEqual({ duration: 10000, easing: "linear" });
    expect(ease("linear", 0.3)).toBe(0.3);
    expect(ease("ease-in-out", 0.5)).toBeCloseTo(0.5, 3);
    expect(ease("ease-in", 0.5)).toBeLessThan(0.5);
    expect(ease("ease-out", 0.5)).toBeGreaterThan(0.5);
    expect(ease("ease", 0.25)).toBeCloseTo(0.4094, 2); // cubic-bezier(.25,.1,.25,1), as browsers work it out
    expect([ease("ease", -1), ease("ease", 2)]).toEqual([0, 1]);
  });
  test("a node moves from where the node with its id was", () => {
    const a = scene([{ type: "rect", id: "r", x: 0, y: 0, width: 10, height: 10, fill: "#000000", opacity: 0, transform: "translate(0 0) rotate(0)" }, { type: "circle", cx: 0, cy: 0, r: 1 }]);
    const b = scene([{ type: "circle", cx: 50, cy: 0, r: 1 }, { type: "rect", id: "r", x: 20, y: 0, width: 30, height: 10, fill: "#ff0000", opacity: 1, transform: "translate(100 0) rotate(90)" }, { type: "rect", id: "new", width: 5, height: 5 }]);
    const mid = tween(a, b, 0.5), r = mid.nodes[1] as ShapeNode;
    expect(r.d.pts.slice(0, 4)).toEqual([10, 0, 30, 0]);
    expect(r.fill).toEqual([127.5, 0, 0, 1]);
    expect(r.opacity).toBe(0.5);
    expect(r.tf).toEqual([{ f: "translate", a: [50, 0] }, { f: "rotate", a: [45, 0, 0] }]);
    // No id: where it is going, at once. So is a node that was not there.
    expect((mid.nodes[0] as ShapeNode).d).toEqual((b.nodes[0] as ShapeNode).d);
    expect(mid.nodes[2]).toEqual(b.nodes[2]!);
    expect(tween(a, b, 1)).toBe(b);
  });
  test("what cannot be blended is the new scene's at once", () => {
    const a = scene([{ type: "path", id: "p", d: "M0 0L10 0", stroke: "red", transform: "rotate(10)" }, { type: "text", id: "t", x: 0, text: "old" }, { type: "rect", id: "k", width: 1, height: 1, fill: "none" }]);
    const b = scene([{ type: "path", id: "p", d: "M0 0Q5 5 10 0", stroke: "red", transform: "scale(2)" }, { type: "text", id: "t", x: 10, text: "new" }, { type: "circle", id: "k", r: 1, fill: "blue" }]);
    const mid = tween(a, b, 0.5);
    expect((mid.nodes[0] as ShapeNode).d).toEqual((b.nodes[0] as ShapeNode).d);
    // Different functions: blended as matrices.
    expect((mid.nodes[0] as ShapeNode).tf[0]!.f).toBe("matrix");
    expect(mid.nodes[1]).toMatchObject({ text: "new", x: 5 });
    expect((mid.nodes[2] as ShapeNode).fill).toEqual([0, 0, 255, 1]); // from none: no colour to start from
  });
  // The web console's canvas is drawn again whenever anything on the screen changes (a key typed elsewhere, its own
  // pointer written): giving the scene it already has must not start the transition anew.
  test("the same scene given again leaves a transition on its way as it is", () => {
    const at = (x: number): Scene => scene([{ type: "rect", id: "r", x, width: 1, height: 1 }]), how = { duration: 100, easing: "linear" as const };
    const tw = new Tween(), to = at(100);
    tw.set(at(0), how, 0);
    expect(tw.set(to, how, 1000)).toBe(true);
    for (const now of [1020, 1040, 1060, 1080]) expect(tw.set(to, how, now)).toBe(true);
    expect(shape(tw.frame(1090)!).d.pts[0]).toBe(90);     // where it would be had nothing been drawn in between
    expect(tw.set(to, how, 1100)).toBe(false);            // there at the time it was given
    expect(shape(tw.frame(1100)!).d.pts[0]).toBe(100);
  });
  // Two instances behind a hub can each have a picture at the same address; two canvases can show the same picture.
  test("pictures are kept by where they are really fetched from, fetched once, and everyone watching is told", async () => {
    const pics = new Pictures<string>(), told: string[] = [], loads: string[] = [];
    const stopA = pics.watch(() => told.push("a")), stopB = pics.watch(() => told.push("b"));
    let arrive!: (v: string) => void;
    const load = (key: string) => () => { loads.push(key); return new Promise<string>((ok) => { arrive = ok; }); };
    expect(pics.get("/i/one/api/apps/x/image?url=cam", load("one"))).toBeUndefined();
    expect(pics.get("/i/one/api/apps/x/image?url=cam", load("one"))).toBeUndefined();   // the second canvas: no second fetch
    arrive("pixels of one");
    await Promise.resolve(); await Promise.resolve();
    expect(told).toEqual(["a", "b"]);
    expect(pics.peek("/i/one/api/apps/x/image?url=cam")).toBe("pixels of one");
    // The same address written in the app, another instance: its own picture.
    expect(pics.get("/i/two/api/apps/x/image?url=cam", load("two"))).toBeUndefined();
    arrive("pixels of two");
    await Promise.resolve(); await Promise.resolve();
    expect(pics.get("/i/two/api/apps/x/image?url=cam", load("two"))).toBe("pixels of two");
    expect(pics.get("/i/one/api/apps/x/image?url=cam", load("one"))).toBe("pixels of one");
    expect(loads).toEqual(["one", "two"]);
    // One that fails is left out, and is not asked for over and over.
    expect(pics.get("gone", () => { loads.push("gone"); return Promise.reject(new Error("404")); })).toBeUndefined();
    await Promise.resolve(); await Promise.resolve();
    expect(pics.get("gone", () => { loads.push("gone"); return Promise.reject(new Error("404")); })).toBeUndefined();
    expect(loads).toEqual(["one", "two", "gone"]);
    stopA(); stopB();
    expect(told).toEqual(["a", "b", "a", "b"]);
  });
  test("a new scene while one is on its way starts from what was showing", () => {
    const at = (x: number): Scene => scene([{ type: "rect", id: "r", x, width: 1, height: 1 }]), how = { duration: 100, easing: "linear" as const };
    const tw = new Tween();
    expect(tw.set(at(0), how, 0)).toBe(false);            // the first scene is just shown
    expect(tw.set(at(100), how, 1000)).toBe(true);
    expect(shape(tw.frame(1050)!).d.pts[0]).toBe(50);
    expect(tw.set(at(0), how, 1050)).toBe(true);          // turned round half way
    expect(shape(tw.frame(1100)!).d.pts[0]).toBe(25);
    expect(tw.moving(1149)).toBe(true);
    expect(tw.moving(1150)).toBe(false);
    expect(shape(tw.frame(1150)!).d.pts[0]).toBe(0);
    expect(tw.set(at(7), undefined, 2000)).toBe(false);   // no transition: there at once
    expect(shape(tw.frame(2000)!).d.pts[0]).toBe(7);
    expect(tw.target).toBe(tw.frame(2001)!);
  });
});

describe("a pointer from down to up", () => {
  test("a tap", () => {
    const g = new Gesture();
    expect(g.down(10, 20, "a")).toEqual({ pointer: { x: 10, y: 20, startX: 10, startY: 20, phase: "down", kind: "tap", target: "a" }, events: [] });
    expect(g.move(11, 20, 5)).toEqual({ pointer: { x: 11, y: 20, startX: 10, startY: 20, phase: "move", kind: "tap", target: "a" }, events: [] }); // a finger is never quite still
    expect(g.up(11, 21)).toEqual({ pointer: { x: 11, y: 21, startX: 10, startY: 20, phase: "up", kind: "tap", target: "a" }, events: ["onTap"] });
    expect(g.active).toBe(false);
    expect(g.up(0, 0)).toBeUndefined();
  });
  test("a drag keeps the target it went down on", () => {
    const g = new Gesture();
    g.down(0, 0, "piece");
    expect(g.move(10, 0, 5)!.events).toEqual(["onDragStart", "onDrag"]);
    expect(g.move(20, 5, 5)).toEqual({ pointer: { x: 20, y: 5, startX: 0, startY: 0, phase: "move", kind: "drag", target: "piece" }, events: ["onDrag"] });
    expect(g.long()).toBeUndefined(); // not a long press once it moves
    expect(g.up(30, 5)).toEqual({ pointer: { x: 30, y: 5, startX: 0, startY: 0, phase: "up", kind: "drag", target: "piece" }, events: ["onDragEnd"] });
  });
  test("a long press is not a tap when it is let go; it may still become a drag", () => {
    const g = new Gesture();
    g.down(0, 0, null);
    expect(g.long()).toEqual({ pointer: { x: 0, y: 0, startX: 0, startY: 0, phase: "down", kind: "longpress", target: null }, events: ["onLongPress"] });
    expect(g.long()).toBeUndefined();
    expect(g.up(0, 0)!.events).toEqual([]);
    g.down(0, 0, null); g.long();
    expect(g.move(50, 0, 5)!.events).toEqual(["onDragStart", "onDrag"]);
    expect(g.up(50, 0)!.events).toEqual(["onDragEnd"]);
  });
  test("taken away by the system: a drag ends, a tap does not happen", () => {
    const g = new Gesture();
    g.down(0, 0, "a");
    expect(g.cancel()).toEqual({ pointer: { x: 0, y: 0, startX: 0, startY: 0, phase: "cancel", kind: "tap", target: "a" }, events: [] });
    g.down(0, 0, "a"); g.move(9, 9, 5);
    expect(g.cancel()!.events).toEqual(["onDragEnd"]);
    expect(g.cancel()).toBeUndefined();
    expect(g.long()).toBeUndefined();
  });
});

describe("the scene as SVG", () => {
  test("the standard's own words: any SVG reader shows the same picture", () => {
    const s = scene([
      { type: "g", id: "grp", transform: "translate(10 10) rotate(45)", opacity: 0.5, "clip-path": "url(#c)", children: [
        { type: "rect", id: "a&b", width: 10, height: 10, fill: "url(#g)", stroke: "info", "stroke-width": 2, "stroke-dasharray": "4 2", "stroke-dashoffset": 1, "stroke-linecap": "round", "stroke-linejoin": "bevel" }] },
      { type: "path", d: "M0 0L5 5", fill: "none", stroke: "rgba(255,0,0,0.5)", "stroke-opacity": 0.5, "fill-rule": "evenodd" },
      { type: "text", x: 5, y: 9, text: "<Hi & \"you\">", "font-size": 12, "font-weight": "bold", "text-anchor": "end", fill: "currentColor" },
      { type: "image", href: "https://example.com/a.png", x: 1, y: 2, width: 30, height: 20 },
    ], { viewBox: [0, 0, 200, 100], defs: [{ type: "linearGradient", id: "g", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 10, y2: 0, stops: [{ offset: 0, "stop-color": "red" }, { offset: 1, "stop-color": "rgba(0,0,255,0.5)" }] },
      { type: "clipPath", id: "c", children: [{ type: "circle", r: 20, "clip-rule": "evenodd" }] }] });
    expect(s.issues).toEqual([]);
    const svg = sceneSvg(s, { font: "Noto Sans", href: (url) => `/cache/${url.split("/").pop()}` });
    expect(svg).toBe('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 100" width="200" height="100">'
      + '<defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="10" y2="0"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff" stop-opacity="0.5"/></linearGradient>'
      + '<clipPath id="c"><path d="M20 0C20 11.046 11.046 20 0 20C-11.046 20 -20 11.046 -20 0C-20 -11.046 -11.046 -20 0 -20C11.046 -20 20 -11.046 20 0Z" clip-rule="evenodd"/></clipPath></defs>'
      + '<g id="grp" transform="translate(10 10) rotate(45 0 0)" opacity="0.5" clip-path="url(#c)"><path id="a&amp;b" d="M0 0L10 0L10 10L0 10Z" fill="url(#g)" stroke="#0000ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="bevel" stroke-dasharray="4 2" stroke-dashoffset="1"/></g>'
      + '<path d="M0 0L5 5" fill="none" fill-rule="evenodd" stroke="#ff0000" stroke-opacity="0.25" stroke-width="1"/>'
      + '<text x="5" y="9" font-size="12" font-family="Noto Sans" font-weight="700" text-anchor="end" fill="#112233">&lt;Hi &amp; &quot;you&quot;&gt;</text>'
      + '<image x="1" y="2" width="30" height="20" preserveAspectRatio="xMidYMid meet" xlink:href="/cache/a.png"/></svg>');
    // A picture that is not fetched yet is left out.
    expect(sceneSvg(s, { href: () => "" })).not.toContain("<image");
    expect(sceneSvg(s, { width: 400, height: 200 })).toContain('width="400" height="200"');
  });
  test("a path written out and read back is the same outline", () => {
    const d = "M10 80 C 40 10, 65 10, 95 80 S 150 150, 180 80 A 45 45, 0, 1, 0, 125 125 Q 95 10 180 80 T 20 20 Z";
    const first = parsePath(d) as PathData, again = parsePath(pathString(first)) as PathData;
    expect(again.ops).toBe(first.ops);
    near(again.pts, first.pts, 1e-3);
  });
});

describe("the small things every end shares", () => {
  test("how large a canvas is drawn", () => {
    expect(canvasSize([0, 0, 200, 100], 400, undefined, 600)).toEqual({ width: 400, height: 200 });
    expect(canvasSize([0, 0, 200, 100], 400, 320, 600)).toEqual({ width: 320, height: 160 });
    expect(canvasSize([0, 0, 100, 300], 400, undefined, 600)).toEqual({ width: 200, height: 600 }); // too tall: narrower, the same shape
  });
  test("onDrag to the daemon: one at a time, at a pace", () => {
    const g = new DragGate();
    expect(g.pass(1000)).toBe(true);
    expect(g.pass(1100)).toBe(false);  // the first is not answered yet
    g.done();
    expect(g.pass(1040)).toBe(false);  // too soon after the last
    expect(g.pass(1050)).toBe(true);
    expect(isLocalAction({ functionCall: { "@call": "setValue", args: {} } })).toBe(true);
    expect(isLocalAction({ event: { name: "move" } })).toBe(false);
    expect(pointerParams({ x: 1, y: 2, startX: 3, startY: 4, phase: "move", kind: "drag", target: "a" })).toEqual({ x: 1, y: 2, startX: 3, startY: 4, target: "a" });
  });
});
