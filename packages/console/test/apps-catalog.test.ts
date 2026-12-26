// The catalog apps are written in (uniqlaw:apps/v1), what app_save checks, the composite components and the shared
// drawing of charts, gauges and dials.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch, buildTree, depthOf, setAt, updateToPatch, type Component, type Json, type Obj, type TreeNode } from "../src/app/apps-model.ts";
import { CANVAS_NODE_TYPES, CATALOG, CATALOG_ID, COMPONENT_NAMES, COMPOSITES, MAX_DEPTH, NOT_DRAWN, notDrawnNote, appSchemas, checkApp, componentsOf, expand, surfaceOf } from "../src/app/apps-catalog.ts";
import { arcPath, chartGeometry, dialValueAt, gaugeGeometry, niceScale, ringGeometry, shortNumber, snap } from "../src/app/apps-geometry.ts";
import { MAX_CANVAS_NODES } from "../src/app/apps-canvas.ts";
import { GALLERY_CANVAS, GALLERY_DATA, LIVING_ROOM_ACTIONS, LIVING_ROOM_DATA, LIVING_ROOM_UI } from "./apps-fixtures.ts";

const SPEC = join(import.meta.dir, "a2ui");
const nodes = (n: TreeNode | undefined): TreeNode[] => (n ? [n, ...n.children.flatMap(nodes)] : []);

describe("the catalog", () => {
  test("51 components: A2UI's 18 and 33 of ours", () => {
    expect(CATALOG.catalogId).toBe(CATALOG_ID);
    expect(COMPONENT_NAMES.length).toBe(51);
    expect(COMPONENT_NAMES.slice(0, 18)).toEqual(["Text", "Image", "Icon", "Video", "AudioPlayer", "Row", "Column", "List", "Card", "Tabs", "Modal", "Divider", "Button", "TextField", "CheckBox", "ChoicePicker", "Slider", "DateTimeInput"]);
    for (const name of [...COMPOSITES, ...Object.values(NOT_DRAWN).flat()]) expect(COMPONENT_NAMES).toContain(name);
    expect(NOT_DRAWN.web).toEqual([]); // the console draws the whole catalog
  });

  test("it is a catalog by A2UI's own definition", () => {
    const schemas = appSchemas().add("catalog_definition.json", JSON.parse(readFileSync(join(SPEC, "catalog_definition.json"), "utf8")) as Obj);
    expect(schemas.validate("catalog_definition.json", CATALOG)).toEqual([]);
  });

  test("A2UI's 43 basic examples are valid apps in it", () => {
    const dir = join(SPEC, "examples");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const { messages } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { messages: Json[] };
      const { components, data } = componentsOf(messages);
      const actions = [...JSON.stringify(components).matchAll(/"event":\{"name":"([^"]+)"/g)].map((m) => m[1]!);
      expect([file, checkApp(components, actions, data ?? {}).errors]).toEqual([file, []]);
    }
  });

  test("what we add to basic components: a button that asks or repeats, an image fetched again, inputs with an action", () => {
    const ok = (c: Obj) => appSchemas().validate("agent_to_renderer.json#/$defs/Component", c);
    expect(ok({ id: "b", component: "Button", child: "t", action: { event: { name: "x" } }, confirm: "Sure?", repeat: true, repeatMs: 200 })).toEqual([]);
    expect(ok({ id: "i", component: "Image", url: "https://cam.example/snap.jpg", refresh: 5 })).toEqual([]);
    expect(ok({ id: "s", component: "Slider", value: { "@path": "/v" }, max: { "@path": "/max" }, action: { event: { name: "x" } } })).toEqual([]);
    expect(ok({ id: "c", component: "CheckBox", label: "Done", value: { "@path": "/done" }, action: { event: { name: "x" } } })).toEqual([]);
    expect(ok({ id: "b", component: "Button", child: "t", action: { event: { name: "x" } }, colour: "red" })).toEqual([{ path: "", message: '"colour" is not a property of this' }]);
  });
});

describe("Canvas and the functions", () => {
  const canvas = (over: Obj): Component[] => [{ id: "root", component: "Canvas", viewBox: [0, 0, 100, 100], nodes: [], ...over }];
  const errors = (over: Obj, data: Json = {}): string[] => checkApp(canvas(over), ["move"], data).errors.map((e) => `${e.path} ${e.message}`);

  test("the Foundation catalog's functions are in ours, by their own definitions", () => {
    const functions = (CATALOG as unknown as { functions: Record<string, Obj> }).functions;
    for (const name of ["setValue", "toggleValue", "adjustValue", "add", "subtract", "multiply", "divide", "round", "clamp", "aggregate", "equals", "compare", "select"]) {
      expect(functions[name]).toBeDefined();
      expect(JSON.stringify((CATALOG as unknown as { $defs: { anyFunction: Obj } }).$defs.anyFunction)).toContain(`#/functions/${name}"`);
    }
    expect((functions.adjustValue!.properties as Obj)["@call"]).toEqual({ const: "adjustValue" });
    expect(checkApp([{ id: "root", component: "Text", text: { "@call": "add", args: { a: 1, b: { "@path": "/n" } } } }], [], { n: 1 }).errors).toEqual([]);
    expect(checkApp([{ id: "root", component: "Text", text: { "@call": "add", args: { a: 1 } } }], [], {}).errors.length).toBeGreaterThan(0);
    expect(checkApp([{ id: "root", component: "Button", child: "t", action: { functionCall: { "@call": "toggleValue", args: { path: "/on" } } } }, { id: "t", component: "Text", text: "x" }], [], { on: false }).errors).toEqual([]);
  });

  test("a canvas with one of every node is a valid app", () => {
    const r = checkApp([{ ...GALLERY_CANVAS, id: "root" }], ["press", "set"], GALLERY_DATA);
    expect(r.errors).toEqual([]);
    // What it reads of its own pointer (/pointer/x, /pointer/target) is written by the screen: nothing is missing.
    expect(r.warnings).toEqual([]);
    expect(CANVAS_NODE_TYPES).toEqual(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "image", "g"]);
    for (const type of CANVAS_NODE_TYPES) expect(JSON.stringify(GALLERY_CANVAS.nodes)).toContain(`"type":"${type}"`);
  });

  test("the shape of a node: its type's own properties, by SVG's names", () => {
    expect(errors({ nodes: [{ type: "circle", cx: 1, cy: 1 }] })).toEqual(['/ui/root/nodes/0 "r" is missing']);
    expect(errors({ nodes: [{ type: "blob" }] })[0]).toContain("/ui/root/nodes/0");
    expect(errors({ nodes: [{ type: "rect", width: 1, height: 1, colour: "red" }] })[0]).toContain("colour");
    expect(errors({ nodes: [{ type: "g", children: [{ type: "path" }] }] })).toEqual(['/ui/root/nodes/0/children/0 "d" is missing']);
    expect(errors({ viewBox: [0, 0, 100] })[0]).toContain("/ui/root/viewBox");
    expect(checkApp([{ id: "root", component: "Canvas", viewBox: [0, 0, 1, 1] }], [], {}).errors).toEqual([{ path: "/ui/root", message: '"nodes" is missing' }]);
    // A value may come from the data or a function, anywhere a number or a text goes.
    expect(errors({ nodes: [{ type: "circle", cx: { "@path": "/x" }, r: { "@call": "add", args: { a: 1, b: 2 } }, fill: { "@path": "/colour" }, transform: { "@call": "formatString", args: { value: "translate(${/x} 0)" } } }] }, { x: 1, colour: "red" })).toEqual([]);
  });

  test("what SVG's own syntaxes say is checked when the app is saved", () => {
    expect(errors({ nodes: [{ type: "path", d: "M0 0 L" }] })[0]).toBe("/ui/root/nodes/0/d is not SVG path data (M, L, H, V, C, S, Q, T, A, Z and numbers, starting with M)");
    expect(errors({ nodes: [{ type: "rect", width: 1, height: 1, transform: "spin(3)" }] })[0]).toContain("/ui/root/nodes/0/transform is not an SVG transform list");
    expect(errors({ nodes: [{ type: "rect", width: 1, height: 1, fill: "bluish", stroke: "#12" }] }).map((e) => e.split(" ")[0])).toEqual(["/ui/root/nodes/0/fill", "/ui/root/nodes/0/stroke"]);
    expect(errors({ nodes: [{ type: "rect", width: 1, height: 1, fill: "url(#nope)", "clip-path": "url(#nope)" }] })).toEqual(['/ui/root/nodes/0/fill no gradient in "defs" has the id "nope"', '/ui/root/nodes/0/clip-path no clipPath in "defs" has the id "nope"']);
    expect(errors({ nodes: [{ type: "polygon", points: "0,0 1" }, { type: "polyline", points: "a b c d" }] }).map((e) => e.split(" ")[0])).toEqual(["/ui/root/nodes/0/points", "/ui/root/nodes/1/points"]);
    expect(errors({ viewBox: [0, 0, 0, 100] })).toEqual(["/ui/root/viewBox its width and height (the third and fourth number) must be more than 0"]);
    // Tones and currentColor are colours here.
    expect(errors({ nodes: [{ type: "rect", width: 1, height: 1, fill: "warning", stroke: "currentColor" }, { type: "rect", width: 1, height: 1, fill: "none", stroke: "hsl(10, 50%, 50%)" }] })).toEqual([]);
  });

  test("gradients say their coordinates are the canvas's; a clip path is one shape", () => {
    const stops = [{ offset: 0, "stop-color": "red" }];
    expect(errors({ defs: [{ type: "linearGradient", id: "g", x1: 0, y1: 0, x2: 1, y2: 0, stops }] })[0]).toContain('"gradientUnits" is missing');
    expect(errors({ defs: [{ type: "linearGradient", id: "g", gradientUnits: "objectBoundingBox", x1: 0, y1: 0, x2: 1, y2: 0, stops }] })[0]).toContain("gradientUnits");
    expect(errors({ defs: [{ type: "clipPath", id: "c", children: [{ type: "rect", width: 1, height: 1 }, { type: "rect", width: 1, height: 1 }] }] })[0]).toContain("/ui/root/defs/0/children");
    expect(errors({ defs: [{ type: "clipPath", id: "c", children: [{ type: "text", text: "x" }] }] })[0]).toContain("/ui/root/defs/0/children/0");
    expect(errors({ defs: [{ type: "clipPath", id: "c", children: [{ type: "path", d: "M0 0h9v9z", "clip-rule": "evenodd" }] }, { type: "radialGradient", id: "c", gradientUnits: "userSpaceOnUse", cx: 0, cy: 0, r: 1, stops: [{ offset: 0, "stop-color": "nope" }] }] }))
      .toEqual(['/ui/root/defs the id "c" is used twice', '/ui/root/defs/1/stops/0/stop-color "nope" is not a colour']);
  });

  test("no more nodes than every end draws; a scene in the data is looked at as it is now", () => {
    const many = Array.from({ length: MAX_CANVAS_NODES + 1 }, () => ({ type: "rect", width: 1, height: 1 }));
    expect(errors({ nodes: many })).toEqual([`/ui/root/nodes ${MAX_CANVAS_NODES + 1} nodes; the most a Canvas draws is ${MAX_CANVAS_NODES}`]);
    const bound = checkApp(canvas({ nodes: { "@path": "/scene" } }), [], { scene: [{ type: "rect", width: 1, height: 1 }, { type: "path", d: "junk" }] });
    expect(bound.errors).toEqual([]);
    expect(bound.warnings[0]!.message).toContain("/nodes/1/d");
    expect(checkApp(canvas({ nodes: { "@path": "/scene" } }), [], { scene: "soon" }).warnings[0]!.message).toContain("/scene in the data is not a list of nodes");
    expect(checkApp(canvas({ nodes: [{ type: "rect", id: "a", width: 1, height: 1 }, { type: "circle", id: "a", r: 1 }] }), [], {}).warnings[0]!.message).toContain("ids used twice");
    // Its actions are checked like any other's.
    expect(errors({ onTap: { event: { name: "nope" } } })[0]).toContain('the action "nope" is not defined');
    expect(errors({ onDrag: { event: { name: "move" } }, pointer: { "@path": "/pointer" }, transition: { duration: 200, easing: "ease-in" } })).toEqual([]);
    expect(errors({ transition: { duration: 200, easing: "bouncy" } }).length).toBeGreaterThan(0);
  });
});

describe("ui.json", () => {
  const list: Component[] = [{ id: "root", component: "Text", text: "hi" }];
  test("a list of components, or {components}", () => {
    expect(componentsOf(list).components).toEqual(list);
    expect(componentsOf({ components: list }).components).toEqual(list);
    expect(componentsOf("nope").issues.length).toBe(1);
  });
  test("a list of A2UI messages: the components they come to, later ones replacing earlier", () => {
    const r = componentsOf([
      { version: "1.0", createSurface: { surfaceId: "s", catalogId: CATALOG_ID, components: list, dataModel: { a: 1 } } },
      { version: "1.0", updateComponents: { surfaceId: "s", components: [{ id: "root", component: "Text", text: "ho" }] } },
    ]);
    expect(r).toEqual({ components: [{ id: "root", component: "Text", text: "ho" }], data: { a: 1 }, issues: [] });
  });
});

describe("composite components", () => {
  test("each is rewritten into plain components that are valid and drawn from its id", () => {
    const expanded = expand(LIVING_ROOM_UI);
    expect(expanded.some((c) => COMPOSITES.includes(c.component))).toBe(false);
    for (const c of expanded) expect([c.id, appSchemas().validate("agent_to_renderer.json#/$defs/Component", c)]).toEqual([c.id, []]);
    const s = surfaceOf(LIVING_ROOM_UI, LIVING_ROOM_DATA);
    const { root, issues, unused } = buildTree(s, appSchemas());
    expect(issues).toEqual([]);
    expect(unused).toEqual([]);
    const types = new Set(nodes(root).map((n) => n.type));
    for (const t of ["Dial", "NumberInput", "SegmentedControl", "Switch", "Slider", "Grid", "Button", "Icon", "Tile", "Spacer", "Card"]) expect([t, types.has(t)]).toEqual([t, true]);
    expect(depthOf(root!)).toBeLessThan(MAX_DEPTH);
  });

  test("a thermostat: a card with a dial and a number field on the same value, the mode beside them", () => {
    const ac = (more: Obj): Component => ({ id: "ac", component: "Thermostat", target: { "@path": "/t" }, current: { "@path": "/now" }, humidity: 55, mode: { "@path": "/m" }, modes: [{ label: "Cool", value: "cool" }], action: { event: { name: "set" } }, weight: 2, ...more });
    const parts = expand([ac({})]);
    // No name: the readings are numbers of their own.
    expect(parts.map((p) => [p.id, p.component])).toEqual([["ac", "Card"], ["ac__body", "Column"], ["ac__dial", "Dial"], ["ac__info", "Row"], ["ac__cur", "Stat"], ["ac__hum", "Stat"], ["ac__setrow", "Row"], ["ac__set", "NumberInput"], ["ac__mode", "SegmentedControl"]]);
    expect(parts[0]).toMatchObject({ weight: 2, child: "ac__body" });
    expect(parts[2]).toMatchObject({ value: { "@path": "/t" }, min: 16, max: 30, step: 0.5, action: { event: { name: "set" } } });
    expect(parts.find((p) => p.id === "ac__set")).toMatchObject({ value: { "@path": "/t" }, action: { event: { name: "set" } } });
    // With a name: a tile's head that says what the room is at, kept up to date from the data.
    const named = expand([ac({ label: "Air" })]);
    expect(named.map((p) => p.component)).toEqual(["Card", "Column", "Tile", "Dial", "Row", "NumberInput", "SegmentedControl"]);
    expect(named[2]).toMatchObject({ icon: "thermostat", label: "Air", text: { "@call": "formatString", args: { value: "${/now} °C · 55%" } } });
    expect(named[3]!.label).toBeUndefined();
  });

  test("a ready-made control is a card of its own, unless the app put it in one", () => {
    const light: Component = { id: "l", component: "LightControl", on: true, label: "Desk", brightness: 40 };
    expect(expand([light]).slice(0, 3).map((p) => [p.id, p.component])).toEqual([["l", "Card"], ["l__body", "Column"], ["l__on", "Switch"]]);
    expect(expand([light])[2]).toMatchObject({ icon: "light", label: "Desk", text: "40%" });
    // In a card, directly or deeper: no second one.
    expect(expand([{ id: "c", component: "Card", child: "l" }, light])[1]).toMatchObject({ id: "l", component: "Column" });
    expect(expand([{ id: "c", component: "Card", child: "col" }, { id: "col", component: "Column", children: ["l"] }, light])[2]).toMatchObject({ id: "l", component: "Column" });
    // A grid of buttons is not a card: scenes sit on the page.
    expect(expand([{ id: "g", component: "ButtonGrid", buttons: [{ label: "A", action: { event: { name: "a" } } }] }])[0]).toMatchObject({ id: "g", component: "Grid" });
  });

  test("a light's swatches run its colour action with the colour; without that action there are none", () => {
    const light = (more: Obj): Component => ({ id: "l", component: "LightControl", on: true, swatches: ["#ff0000"], ...more });
    const sw = expand([light({ colorAction: { event: { name: "color", context: { entity: "x" } } } })]).find((p) => p.id === "l__sw0")!;
    expect(sw).toMatchObject({ component: "Button", color: "#ff0000", action: { event: { name: "color", context: { entity: "x", color: "#ff0000" } } } });
    expect(expand([light({})]).map((p) => p.id)).toEqual(["l", "l__body", "l__on"]);
  });

  test("a d-pad is a 3 × 3 grid; a direction without an action is a gap", () => {
    const parts = expand([{ id: "p", component: "DPad", upAction: { event: { name: "k" } }, okAction: { event: { name: "k" } } }]);
    expect(parts[0]).toMatchObject({ component: "Card", child: "p__body" });
    expect(parts[1]).toMatchObject({ component: "Grid", columns: 3, look: "pad" });
    expect((parts[1]!.children as string[]).length).toBe(9);
    expect(parts.find((p) => p.id === "p__up")).toMatchObject({ component: "Button", repeat: true });
    expect(parts.find((p) => p.id === "p__left")).toMatchObject({ component: "Spacer" });
  });
});

describe("what app_save checks", () => {
  test("the sample app passes; what is not in the data yet is a warning", () => {
    const r = checkApp(LIVING_ROOM_UI, LIVING_ROOM_ACTIONS, LIVING_ROOM_DATA);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.depth).toBeGreaterThan(4);
    const empty = checkApp(LIVING_ROOM_UI, LIVING_ROOM_ACTIONS, {});
    expect(empty.errors).toEqual([]);
    expect(empty.warnings[0]!.message).toContain("not in the data yet: /light/on");
  });

  test("errors the agent can act on: where, and what", () => {
    const r = checkApp([
      { id: "root", component: "Column", children: ["g", "b", "gone"] },
      { id: "g", component: "Gauge" },
      { id: "b", component: "Button", child: "t", action: { event: { name: "launch" } } },
      { id: "t", component: "Texty", text: "x" },
      { id: "b", component: "Divider" },
    ], ["refresh"], {});
    expect(r.errors).toEqual([
      { path: "/ui/g", message: '"value" is missing' },
      { path: "/ui/t/component", message: '"Texty" is not a known component' },
      { path: "/ui/b", message: 'the id "b" is used twice' },
      { path: "/ui/root", message: 'names "gone", which is not defined' },
      { path: "/ui", message: 'the action "launch" is not defined in the manifest\'s "actions" (defined: refresh)' },
    ]);
  });

  test("ids are A2UI's: identifiers", () => {
    expect(checkApp([{ id: "root", component: "Card", child: "my-text" }, { id: "my-text", component: "Text", text: "x" }], [], {}).errors.map((e) => [e.path, e.message])).toEqual([
      ["/ui/root/child", 'ids are letters, digits and _ (no "-", no space), not starting with a digit'], ["/ui/my-text/id", 'ids are letters, digits and _ (no "-", no space), not starting with a digit']]);
  });

  test("no root, a loop, too deep", () => {
    expect(checkApp([{ id: "a", component: "Text", text: "x" }], [], {}).errors.map((e) => e.message)).toEqual(['no component has the id "root": that is where drawing starts']);
    expect(checkApp([{ id: "root", component: "Card", child: "a" }, { id: "a", component: "Card", child: "root" }], [], {}).errors[0]!.message).toContain("is inside itself (root > a > root)");
    const chain: Component[] = [{ id: "root", component: "Card", child: "c1" }];
    for (let i = 1; i < MAX_DEPTH; i++) chain.push({ id: `c${i}`, component: "Card", child: `c${i + 1}` });
    chain.push({ id: `c${MAX_DEPTH}`, component: "Text", text: "bottom" });
    expect(checkApp(chain, [], {}).errors.map((e) => e.message)).toEqual([`nested ${MAX_DEPTH + 1} levels deep; the most is ${MAX_DEPTH} (composite components count as the 2 to 4 levels they are made of)`]);
    expect(checkApp(chain.slice(1).map((c, i) => (i ? c : { ...c, id: "root" })), [], {}).errors).toEqual([]);
  });

  test("a template's component is followed, and counted in the depth, with no data to repeat it", () => {
    const r = checkApp([{ id: "root", component: "List", children: { componentId: "row", path: "/items" } }, { id: "row", component: "Text", text: { "@path": "name" } }], [], {});
    expect(r).toMatchObject({ errors: [], depth: 1 });
    expect(r.warnings).toEqual([]); // "name" is relative to an item: not checked against the data
  });

  test("a component some end does not draw is allowed, and the save says where it is a placeholder", () => {
    expect(notDrawnNote(["Map", "Text", "Map", "Video"], { web: [], phone: ["Map"], desktop: ["Map", "Video"] })).toBe("shown as a placeholder: in the phone app: Map; in the desktop app: Map, Video");
    expect(notDrawnNote(["Text"], { web: [], phone: ["Map"], desktop: ["Map"] })).toBeUndefined();
    const r = checkApp([{ id: "root", component: "Map", markers: [] }], [], {});
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual(notDrawnNote(["Map"]) ? [{ path: "/ui", message: notDrawnNote(["Map"])! }] : []);
  });
});

describe("A2UI's updateDataModel as JSON Patch", () => {
  const cases: [Json, string, Json][] = [
    [{ user: { first: "A", temp: 1 } }, "/user/first", "Alice"], [{ user: { first: "A", temp: 1 } }, "/user/temp", null], [{ user: {} }, "/prefs/theme/name", "dark"],
    [{ list: [1] }, "/list/2", 3], [{ list: [1, 2, 3] }, "/list/1", null], [{ a: 1 }, "/a/b", 2], [{ a: 1 }, "/", { b: 2 }], [{ a: 1 }, "/missing", null], [{ a: { b: 1 } }, "/a/b", 1],
    [{ rows: [{ done: false }] }, "/rows/0/done", true], [[], "/x", 1],
  ];
  test.each(cases)("%j: %s = %j", (doc, path, value) => {
    const ops = updateToPatch(doc, path, value);
    expect(applyPatch(doc, ops)).toEqual(setAt(doc, path, value));
  });
  test("a change in an object is one small operation; nothing to do is no operation", () => {
    expect(updateToPatch({ user: { first: "A" } }, "/user/last", "B")).toEqual([{ op: "add", path: "/user/last", value: "B" }]);
    expect(updateToPatch({ user: { first: "A" } }, "/user/first", null)).toEqual([{ op: "remove", path: "/user/first" }]);
    expect(updateToPatch({ a: 1 }, "/a", 1)).toEqual([]);
    expect(updateToPatch({ a: 1 }, "/b", null)).toEqual([]);
  });
});

describe("drawing", () => {
  test("round axis steps", () => {
    expect(niceScale(0, 97)).toEqual({ min: 0, max: 100, ticks: [0, 20, 40, 60, 80, 100] });
    expect(niceScale(25.2, 26.1).ticks).toEqual([25.2, 25.4, 25.6, 25.8, 26, 26.2]);
    expect(niceScale(5, 5).ticks.length).toBeGreaterThan(1);
    expect(shortNumber(12500)).toBe("12.5k");
  });

  const rows = [{ t: "a", v: 1, w: 4 }, { t: "b", v: 3, w: 2 }, { t: "c", v: 2, w: 0 }];
  test("a line chart: one path a series, a point a value, ticks inside the plot", () => {
    const g = chartGeometry({ type: "line", data: rows, x: "t" }, 300, 160);
    expect(g.series.map((s) => s.key)).toEqual(["v", "w"]);
    expect(g.paths.map((p) => [p.series, p.fill])).toEqual([[0, false], [1, false]]);
    expect(g.paths[0]!.d).toMatch(/^M [\d.]+ [\d.]+ L [\d.]+ [\d.]+ L [\d.]+ [\d.]+$/);
    expect(g.points.length).toBe(6);
    expect(g.xTicks.map((t) => t.label)).toEqual(["a", "b", "c"]);
    for (const p of g.points) { expect(p.x).toBeGreaterThanOrEqual(g.plot.x); expect(p.x).toBeLessThanOrEqual(g.plot.x + g.plot.width); expect(p.y).toBeGreaterThanOrEqual(g.plot.y); expect(p.y).toBeLessThanOrEqual(g.plot.y + g.plot.height); }
  });
  test("a gap in the data breaks the line; an area is closed down to zero", () => {
    const g = chartGeometry({ type: "area", data: [{ v: 1 }, { v: null }, { v: 2 }, { v: 3 }], series: [{ key: "v" }] }, 200, 100);
    expect(g.paths.filter((p) => p.fill).length).toBe(2);
    expect(g.paths.find((p) => !p.fill)!.d.match(/M /g)!.length).toBe(2);
    expect(g.paths.find((p) => p.fill)!.d.endsWith("Z")).toBe(true);
  });
  test("bars stand on zero, a group a row", () => {
    const g = chartGeometry({ type: "bar", data: rows, x: "t", series: [{ key: "v" }, { key: "w" }] }, 300, 160);
    expect(g.bars.length).toBe(6);
    const base = g.plot.y + g.plot.height;
    for (const b of g.bars) expect(Math.abs(b.y + b.height - base)).toBeLessThan(0.01);
    expect(g.bars.find((b) => b.label === "c" && b.series === 1)!.height).toBe(0);
  });
  test("a pie's slices are shares of the whole; plain numbers work", () => {
    const g = chartGeometry({ type: "pie", data: [1, 1, 2] }, 120, 120);
    expect(g.slices.map((s) => s.share)).toEqual([0.25, 0.25, 0.5]);
    expect(g.slices[0]!.d).toMatch(/^M 60 60 L 60 2 A 58 58 0 0 1 118 60 Z$/);
    expect(chartGeometry({ type: "pie", data: [5] }, 100, 100).slices[0]!.d.match(/A /g)!.length).toBe(2);
  });
  test("a sparkline has no axes; a scatter has numbers on both", () => {
    const s = chartGeometry({ type: "sparkline", data: [1, 2, 1, 3] }, 80, 24);
    expect([s.paths.length, s.points.length, s.xTicks.length, s.yTicks.length]).toEqual([1, 0, 0, 0]);
    const sc = chartGeometry({ type: "scatter", data: [{ a: 1, b: 2 }, { a: 5, b: 3 }], x: "a", series: [{ key: "b" }] }, 200, 100);
    expect(sc.points.length).toBe(2);
    expect(sc.xTicks.length).toBeGreaterThan(1);
  });
  test("nothing to draw is an empty chart, not an error", () => {
    for (const data of [undefined, [], "x", [{ t: "a" }]]) expect(chartGeometry({ type: "line", data }, 100, 50).paths).toEqual([]);
  });

  test("arcs, rings and gauges", () => {
    expect(arcPath(50, 50, 40, 0, 90)).toBe("M 50 10 A 40 40 0 0 1 90 50");
    expect(arcPath(50, 50, 40, 0, 0)).toBe("");
    const ring = ringGeometry(25, 100, 100);
    expect(ring.share).toBe(0.25);
    expect(ring.done).toBe(arcPath(50, 50, 45, 0, 90));
    const g = gaugeGeometry(50, 0, 100, 120, [{ to: 30, tone: "warning" }, { to: 100, tone: "success" }]);
    expect(g.share).toBe(0.5);
    expect(g.segments.map((s) => s.tone)).toEqual(["warning", "success"]);
    expect(Math.round(g.knob.x)).toBe(60); // half way round is straight up
    expect(g.knob.y).toBeLessThan(20);
  });
  test("a dial: where it is touched is its value, snapped to the step", () => {
    expect(dialValueAt(60, 5, 120, 16, 30, 0.5)).toBe(23);       // the top: half way
    expect(dialValueAt(5, 60, 120, 16, 30, 0.5)).toBe(18.5);     // the left: a sixth of the way
    expect(dialValueAt(50, 118, 120, 16, 30, 0.5)).toBe(16);     // the open part, nearer the start
    expect(dialValueAt(70, 118, 120, 16, 30, 0.5)).toBe(30);
    expect(snap(0.1 + 0.2, 0, 1, 0.1)).toBe(0.3);
    expect(snap(99, 0, 10, 1)).toBe(10);
  });
});
