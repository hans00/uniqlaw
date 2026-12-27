// The catalog apps are written in, `uniqlaw:apps/v1` (docs/design/apps.md §4.3): A2UI's basic catalog (18 components)
// plus 31 of our own, as JSON Schema; what an app's components must satisfy before they are saved; and the composite
// components, which are rewritten here into plain ones so that no end has to draw them. Shared by the daemon (app_save
// checks with it), the console, the phone app and the desktop app: relative imports only, no package.
import { Schemas, a2uiSchemas, clone, getAt, resolve, type Catalog, type Component, type Issue, type Json, type Obj, type Surface } from "./apps-model.ts";
import { A2UI_AGENT_TO_RENDERER, A2UI_BASIC_CATALOG, A2UI_COMMON_TYPES, A2UI_FOUNDATION_FUNCTIONS, A2UI_RENDERER_TO_AGENT } from "./apps-a2ui.ts";
import { MAX_CANVAS_DEPTH, MAX_CANVAS_NODES, NODE_TYPES, canvasScene, parseColor, parsePath, parseTransform, TONE_NAMES, type Palette } from "./apps-canvas.ts";
import { BASIC_ICON_NAMES, EXTRA_ICON_NAMES } from "./apps-icons.ts";
import { VEGA_CATALOG_ID, VEGA_HEIGHT, checkVega, vegaChart } from "./apps-vega.ts";

export const CATALOG_ID = "uniqlaw:apps/v1";
/** How deep a tree may be, the root being 0: the desktop window is compiled with this many levels (design §4.3). */
export const MAX_DEPTH = 16;
/** The size an app's data may have (data.json), in bytes of JSON. */
export const MAX_DATA_BYTES = 1024 * 1024;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------------------
// The schemas

const ref = (name: string): Obj => ({ $ref: `common_types.json#/$defs/${name}` });
const STR = ref("DynamicString"), NUM = ref("DynamicNumber"), BOOL = ref("DynamicBoolean"), ANY = ref("DynamicValue");
const ACTION = ref("Action"), CHILD = ref("Child"), CHILDREN = ref("ChildList"), WEIGHT: Obj = { $ref: "#/$defs/Weight" };
const TONES = ["neutral", "info", "success", "warning", "error"];
const TONE: Obj = { type: "string", enum: TONES };
const num = (extra: Obj = {}): Obj => ({ type: "number", ...extra });
const OPTIONS: Obj = { type: "array", minItems: 1, items: { type: "object", properties: { label: STR, value: { type: "string" } }, required: ["label", "value"], additionalProperties: false } };

// ---- Canvas (docs/design/apps.md §4.10): SVG's static subset, as JSON. Names and meanings are SVG's.

/** One of some words, or a place in the data, or a function. */
const word = (...of: string[]): Obj => ({ oneOf: [{ type: "string", enum: of }, ref("DataBinding"), ref("FunctionCall")] });
/** SVG's lists of numbers ("4 2", "0,0 10,5"): the text, or the numbers. */
const NUMBERS: Obj = { oneOf: [{ type: "string" }, { type: "array", items: { type: "number" } }, ref("DataBinding"), ref("FunctionCall")] };
const NODE_COMMON: Obj = { id: { type: "string", minLength: 1 }, transform: STR, opacity: NUM, "clip-path": STR };
const NODE_PAINT: Obj = { fill: STR, stroke: STR, "fill-opacity": NUM, "stroke-opacity": NUM, "stroke-width": NUM, "stroke-linecap": word("butt", "round", "square"), "stroke-linejoin": word("miter", "round", "bevel"),
  "stroke-miterlimit": NUM, "stroke-dasharray": NUMBERS, "stroke-dashoffset": NUM, "fill-rule": word("nonzero", "evenodd") };
const canvasNode = (type: string, own: Obj, required: string[] = [], paint = true): Obj =>
  ({ type: "object", properties: { type: { const: type }, ...own, ...NODE_COMMON, ...(paint ? NODE_PAINT : {}) }, required: ["type", ...required], additionalProperties: false });
const CANVAS_NODES: Record<string, Obj> = {
  path: canvasNode("path", { d: STR }, ["d"]),
  rect: canvasNode("rect", { x: NUM, y: NUM, width: NUM, height: NUM, rx: NUM, ry: NUM }, ["width", "height"]),
  circle: canvasNode("circle", { cx: NUM, cy: NUM, r: NUM }, ["r"]),
  ellipse: canvasNode("ellipse", { cx: NUM, cy: NUM, rx: NUM, ry: NUM }, ["rx", "ry"]),
  line: canvasNode("line", { x1: NUM, y1: NUM, x2: NUM, y2: NUM }),
  polyline: canvasNode("polyline", { points: NUMBERS }, ["points"]),
  polygon: canvasNode("polygon", { points: NUMBERS }, ["points"]),
  // One line, one style, the end's own font (SVG's text layout is not the same on any two ends).
  text: canvasNode("text", { x: NUM, y: NUM, text: STR, "font-size": NUM, "font-weight": { oneOf: [{ type: "string", enum: ["normal", "bold"] }, { type: "number", minimum: 1, maximum: 1000 }, ref("DataBinding"), ref("FunctionCall")] }, "text-anchor": word("start", "middle", "end") }, ["text"]),
  image: canvasNode("image", { href: STR, x: NUM, y: NUM, width: NUM, height: NUM, preserveAspectRatio: { type: "string", enum: ["xMidYMid meet", "xMidYMid slice", "none"] } }, ["href", "width", "height"], false),
  g: canvasNode("g", { children: { type: "array", items: { $ref: "#/$defs/CanvasNode" } } }),
};
const CANVAS_SHAPES = ["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"];
const STOPS: Obj = { type: "array", minItems: 1, items: { type: "object", properties: { offset: { oneOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "string", pattern: "^[0-9.]+%$" }] }, "stop-color": { type: "string" }, "stop-opacity": { type: "number", minimum: 0, maximum: 1 } }, required: ["offset", "stop-color"], additionalProperties: false } };
// A gradient's points are the canvas's own coordinates, and that has to be said (SVG's default is the shape's box).
const USER_SPACE: Obj = { const: "userSpaceOnUse" };
const CANVAS_DEFS: Obj[] = [
  { type: "object", properties: { type: { const: "linearGradient" }, id: { type: "string", minLength: 1 }, gradientUnits: USER_SPACE, x1: num(), y1: num(), x2: num(), y2: num(), stops: STOPS }, required: ["type", "id", "gradientUnits", "x1", "y1", "x2", "y2", "stops"], additionalProperties: false },
  { type: "object", properties: { type: { const: "radialGradient" }, id: { type: "string", minLength: 1 }, gradientUnits: USER_SPACE, cx: num(), cy: num(), r: num({ minimum: 0 }), fx: num(), fy: num(), stops: STOPS }, required: ["type", "id", "gradientUnits", "cx", "cy", "r", "stops"], additionalProperties: false },
  // One shape: every end cuts along one outline the same way (a path may have several M … Z).
  { type: "object", properties: { type: { const: "clipPath" }, id: { type: "string", minLength: 1 }, children: { type: "array", minItems: 1, maxItems: 1, items: { $ref: "#/$defs/CanvasClipShape" } } }, required: ["type", "id", "children"], additionalProperties: false },
];
/** What the catalog's $defs get for the Canvas. */
const CANVAS_DEFINITIONS: Obj = {
  ...Object.fromEntries(Object.entries(CANVAS_NODES).map(([type, schema]) => [`Canvas_${type}`, schema])),
  CanvasNode: { oneOf: Object.keys(CANVAS_NODES).map((type) => ({ $ref: `#/$defs/Canvas_${type}` })), discriminator: { propertyName: "type" } },
  CanvasClipShape: { oneOf: CANVAS_SHAPES.map((type) => { const s = clone(CANVAS_NODES[type]!); (s.properties as Obj)["clip-rule"] = { type: "string", enum: ["nonzero", "evenodd"] }; return s; }), discriminator: { propertyName: "type" } },
  CanvasDef: { oneOf: CANVAS_DEFS, discriminator: { propertyName: "type" } },
};

const def = (name: string, properties: Obj, required: string[] = []): Obj =>
  ({ type: "object", properties: { component: { const: name }, ...properties, weight: WEIGHT }, required: ["component", ...required] });

/** Our own components. What each property means is in skills/uniqlaw-apps/SKILL.md, which agents read. */
const OWN: Record<string, Obj> = {
  // Layout
  Grid: def("Grid", { children: CHILDREN, columns: { type: "integer", minimum: 1, maximum: 12 }, minColumnWidth: num({ minimum: 40 }), gap: num({ minimum: 0 }), look: { type: "string", enum: ["grid", "pad"] } }, ["children"]),
  Spacer: def("Spacer", { size: num({ minimum: 0 }) }),
  Accordion: def("Accordion", { items: { type: "array", minItems: 1, items: { type: "object", properties: { title: STR, child: CHILD, open: { type: "boolean" } }, required: ["title", "child"], additionalProperties: false } } }, ["items"]),
  // Display
  Stat: def("Stat", { label: STR, value: ANY, unit: STR, icon: STR, trend: { oneOf: [{ type: "string", enum: ["up", "down", "flat"] }, ref("DataBinding")] }, delta: STR, tone: TONE, sparkline: ANY }, ["value"]),
  Badge: def("Badge", { text: STR, tone: { oneOf: [TONE, ref("DataBinding")] } }, ["text"]),
  Progress: def("Progress", { value: NUM, max: num({ exclusiveMinimum: 0 }), variant: { type: "string", enum: ["bar", "ring"] }, label: STR, tone: TONE }, ["value"]),
  Gauge: def("Gauge", { value: NUM, min: num(), max: num(), unit: STR, label: STR,
    segments: { type: "array", items: { type: "object", properties: { to: num(), tone: TONE }, required: ["to", "tone"], additionalProperties: false } } }, ["value"]),
  Chart: def("Chart", { type: { type: "string", enum: ["line", "bar", "area", "pie", "scatter", "sparkline"] }, data: ANY, x: { type: "string" },
    series: { type: "array", minItems: 1, items: { type: "object", properties: { key: { type: "string" }, label: STR }, required: ["key"], additionalProperties: false } },
    title: STR, height: num({ minimum: 40 }) }, ["type", "data"]),
  Table: def("Table", { rows: ANY, columns: { type: "array", minItems: 1, items: { type: "object", properties: { key: { type: "string" }, label: STR,
      kind: { type: "string", enum: ["text", "number", "badge", "progress"] }, sortable: { type: "boolean" }, align: { type: "string", enum: ["start", "center", "end"] },
      tones: { type: "object", additionalProperties: TONE }, max: num({ exclusiveMinimum: 0 }) }, required: ["key"], additionalProperties: false } },
    action: ACTION, empty: STR }, ["rows", "columns"]),
  Markdown: def("Markdown", { text: STR }, ["text"]),
  Banner: def("Banner", { text: STR, title: STR, tone: TONE, dismissible: { type: "boolean" } }, ["text"]),
  Timeline: def("Timeline", { items: ANY }, ["items"]),
  Avatar: def("Avatar", { url: STR, name: STR, size: num({ minimum: 16 }) }),
  QRCode: def("QRCode", { value: STR, size: num({ minimum: 64 }) }, ["value"]),
  // Input
  // The head of a card: an icon in a round patch, a name, a line about how things are, a value to the right.
  Tile: def("Tile", { label: STR, text: STR, icon: STR, value: STR, active: BOOL, tone: TONE, action: ACTION, confirm: STR }, ["label"]),
  Switch: def("Switch", { label: STR, value: BOOL, action: ACTION, confirm: STR, icon: STR, text: STR }, ["value"]),
  SegmentedControl: def("SegmentedControl", { label: STR, options: OPTIONS, value: STR, action: ACTION }, ["options", "value"]),
  NumberInput: def("NumberInput", { label: STR, value: NUM, min: num(), max: num(), step: num({ exclusiveMinimum: 0 }), unit: STR, action: ACTION }, ["value"]),
  Search: def("Search", { value: STR, placeholder: STR, action: ACTION, delayMs: num({ minimum: 0 }) }, ["value"]),
  Dial: def("Dial", { label: STR, value: NUM, min: num(), max: num(), step: num({ exclusiveMinimum: 0 }), unit: STR, action: ACTION }, ["value"]),
  Rating: def("Rating", { label: STR, value: NUM, max: { type: "integer", minimum: 1, maximum: 10 }, action: ACTION }, ["value"]),
  DateRange: def("DateRange", { label: STR, start: STR, end: STR, action: ACTION }, ["start", "end"]),
  ColorPicker: def("ColorPicker", { label: STR, value: STR, swatches: { type: "array", items: { type: "string" } }, action: ACTION }, ["value"]),
  FilePicker: def("FilePicker", { label: STR, accept: { type: "string" }, source: { type: "string", enum: ["file", "camera"] }, action: ACTION }, ["action"]),
  // Data views
  Calendar: def("Calendar", { month: STR, marks: ANY, action: ACTION }),
  Map: def("Map", { center: ANY, zoom: num({ minimum: 0, maximum: 19 }), markers: ANY, route: ANY, action: ACTION, height: num({ minimum: 80 }) }),
  // Drawing (design §4.10). `nodes`: written out, or a list in the data. `pointer`: where the pointer's state is written.
  Canvas: def("Canvas", { viewBox: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 },
    nodes: { oneOf: [{ type: "array", items: { $ref: "#/$defs/CanvasNode" } }, ref("DataBinding"), ref("FunctionCall")] },
    defs: { type: "array", items: { $ref: "#/$defs/CanvasDef" } },
    pointer: ref("DataBinding"), onTap: ACTION, onLongPress: ACTION, onDragStart: ACTION, onDrag: ACTION, onDragEnd: ACTION,
    transition: { type: "object", properties: { duration: num({ minimum: 0, maximum: 10000 }), easing: { type: "string", enum: ["linear", "ease", "ease-in", "ease-out", "ease-in-out"] } }, required: ["duration"], additionalProperties: false },
    width: num({ minimum: 16 }) }, ["viewBox", "nodes"]),
  // Composites: rewritten into the components above by expand().
  Thermostat: def("Thermostat", { label: STR, target: NUM, current: NUM, humidity: NUM, min: num(), max: num(), step: num({ exclusiveMinimum: 0 }), unit: STR,
    mode: STR, modes: OPTIONS, action: ACTION, modeAction: ACTION, currentLabel: STR, humidityLabel: STR }, ["target"]),
  LightControl: def("LightControl", { label: STR, icon: { type: "string" }, on: BOOL, brightness: NUM, colorTemp: NUM, minColorTemp: num(), maxColorTemp: num(), swatches: { type: "array", items: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } },
    action: ACTION, brightnessAction: ACTION, colorTempAction: ACTION, colorAction: ACTION, brightnessLabel: STR, colorTempLabel: STR }, ["on"]),
  MediaControls: def("MediaControls", { title: STR, subtitle: STR, cover: STR, position: NUM, duration: NUM, volume: NUM,
    playAction: ACTION, pauseAction: ACTION, previousAction: ACTION, nextAction: ACTION, seekAction: ACTION, volumeAction: ACTION }),
  ButtonGrid: def("ButtonGrid", { columns: { type: "integer", minimum: 1, maximum: 12 }, buttons: { type: "array", minItems: 1, items: { type: "object",
    properties: { label: STR, icon: { type: "string", enum: [...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES] }, active: BOOL, action: ACTION, confirm: STR }, required: ["label", "action"], additionalProperties: false } } }, ["buttons"]),
  DPad: def("DPad", { upAction: ACTION, downAction: ACTION, leftAction: ACTION, rightAction: ACTION, okAction: ACTION, okLabel: STR, repeat: { type: "boolean" } }),
  CoverControl: def("CoverControl", { label: STR, icon: { type: "string" }, position: NUM, openAction: ACTION, stopAction: ACTION, closeAction: ACTION, positionAction: ACTION, openLabel: STR, stopLabel: STR, closeLabel: STR }),
};

/** What we add to basic components: a button that asks first or repeats while held, an image that is fetched again
 *  every N seconds (a camera's snapshot), inputs that run an action when their value changes, a slider whose ends
 *  can come from the data. */
const ADDED: Record<string, Obj> = {
  Button: { confirm: STR, repeat: { type: "boolean" }, repeatMs: num({ minimum: 50 }), active: BOOL, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } },
  Image: { refresh: num({ minimum: 1 }) },
  TextField: { action: ACTION }, CheckBox: { action: ACTION }, ChoicePicker: { action: ACTION }, DateTimeInput: { action: ACTION },
  Slider: { action: ACTION, min: NUM, max: NUM, track: { type: "string", enum: ["fill", "warmth"] } },
};

/** The object of a component's schema that lists its properties (a checkable one is an allOf of two). */
function propsOf(schema: Obj): Obj {
  if (isObj(schema.properties) && isObj(schema.properties.component)) return schema;
  if (Array.isArray(schema.allOf)) for (const part of schema.allOf) if (isObj(part) && isObj(part.properties) && isObj(part.properties.component)) return part;
  throw new Error("a component schema without properties");
}

function buildCatalog(): Catalog {
  const basic = clone(A2UI_BASIC_CATALOG);
  const components = basic.components as Obj;
  for (const [name, added] of Object.entries(ADDED)) Object.assign(propsOf(components[name] as Obj).properties as Obj, clone(added));
  // More icons than the basic 59: what a home's devices need.
  const names = ((propsOf(components.Icon as Obj).properties as Obj).name as Obj).oneOf as Obj[];
  (names[0]!.enum as string[]).push(...EXTRA_ICON_NAMES);
  for (const [name, schema] of Object.entries(OWN)) components[name] = clone(schema);
  const defs = basic.$defs as Obj;
  defs.anyComponent = { oneOf: Object.keys(components).map((name) => ({ $ref: `#/components/${name}` })), discriminator: { propertyName: "component" } };
  Object.assign(defs, clone(CANVAS_DEFINITIONS));
  // The Foundation catalog's functions (design §4.12), by their own names and arguments.
  const functions = basic.functions as Obj;
  for (const [name, schema] of Object.entries(A2UI_FOUNDATION_FUNCTIONS)) { functions[name] = clone(schema); ((defs.anyFunction as Obj).oneOf as Obj[]).push({ $ref: `#/functions/${name}` }); }
  return { ...basic, $id: CATALOG_ID, catalogId: CATALOG_ID, components } as Catalog;
}

export const CATALOG: Catalog = buildCatalog();
/** Every component of the catalog, basic ones first. */
export const COMPONENT_NAMES: string[] = Object.keys(CATALOG.components);
export const COMPOSITES = ["Thermostat", "LightControl", "MediaControls", "ButtonGrid", "DPad", "CoverControl"];
/** The ends that draw apps. */
export type AppClient = "web" | "phone" | "desktop";
/** In the catalog, and so allowed in an app, but not drawn by that end: a placeholder says so (design §4.3). Each
 *  end's renderer has a test that it draws everything else. */
export const NOT_DRAWN: Record<AppClient, string[]> = {
  web: [],
  phone: [],
  desktop: [],
};
/** For the agent, after a save: which of these components some end shows as a placeholder. */
export function notDrawnNote(types: string[], table: Record<AppClient, string[]> = NOT_DRAWN): string | undefined {
  const names: Record<AppClient, string> = { web: "the web console", phone: "the phone app", desktop: "the desktop app" };
  const parts = (Object.keys(table) as AppClient[]).map((c) => ({ c, list: [...new Set(types)].filter((t) => table[c].includes(t)) })).filter((x) => x.list.length);
  return parts.length ? `shown as a placeholder: ${parts.map((x) => `in ${names[x.c]}: ${x.list.join(", ")}`).join("; ")}` : undefined;
}

/** A2UI's own VegaChart catalog (design §4.11), as it is published: one component, whose `spec` is Vega-Lite. A
 *  component of it says so with `@catalogId`, as A2UI v1.0 has it for a surface of more than one catalog. */
export const VEGA_CATALOG: Catalog = { $schema: "https://json-schema.org/draft/2020-12/schema", $id: VEGA_CATALOG_ID, protocolVersion: "1.0", catalogId: VEGA_CATALOG_ID,
  components: { VegaChart: { type: "object", properties: { component: { const: "VegaChart" }, spec: { $ref: "common_types.json#/$defs/DynamicValue" }, height: { $ref: "common_types.json#/$defs/DynamicNumber", default: VEGA_HEIGHT } }, required: ["component", "spec"] } } };
/** The components of the other catalogs that are drawn. */
export const OTHER_COMPONENT_NAMES: string[] = Object.keys(VEGA_CATALOG.components);
/** The catalogs every end draws (A2UI's `supportedCatalogIds`): ours, and VegaChart's. */
export const SUPPORTED_CATALOG_IDS: string[] = [CATALOG_ID, VEGA_CATALOG_ID];

let cached: Schemas | undefined;
/** The A2UI v1.0 schemas with our catalog put in. */
export function appSchemas(): Schemas {
  if (cached) return cached;
  // One document to check against: our catalog's components and the other catalogs', each by its name.
  const all = clone(CATALOG), components = all.components as Obj;
  for (const [name, schema] of Object.entries(VEGA_CATALOG.components)) { components[name] = clone(schema); (((all.$defs as Obj).anyComponent as Obj).oneOf as Obj[]).push({ $ref: `#/components/${name}` }); }
  return (cached = a2uiSchemas({ common: A2UI_COMMON_TYPES, agentToRenderer: A2UI_AGENT_TO_RENDERER, rendererToAgent: A2UI_RENDERER_TO_AGENT }, all as Catalog));
}

// ---------------------------------------------------------------------------------------------------------------
// An app's UI as it is kept (ui.json)

/** ui.json may be a list of components, `{components: […]}`, or a list of A2UI v1.0 messages (createSurface,
 *  updateComponents, updateDataModel): the components it comes to, and the data the messages set. */
export function componentsOf(ui: Json | undefined): { components: Component[]; data?: Json; issues: Issue[] } {
  const list = isObj(ui) && Array.isArray(ui.components) ? ui.components : ui;
  if (!Array.isArray(list)) return { components: [], issues: [{ path: "", message: "must be a list of components, or {\"components\": [...]}" }] };
  const messages = list.length > 0 && list.every((m) => isObj(m) && (isObj(m.createSurface) || isObj(m.updateComponents) || isObj(m.updateDataModel) || isObj(m.deleteSurface)));
  if (!messages) return { components: list as Component[], issues: [] };
  const byId = new Map<string, Component>();
  let data: Json | undefined;
  const put = (cs: Json | undefined): void => { if (Array.isArray(cs)) for (const c of cs) if (isObj(c) && typeof c.id === "string") byId.set(c.id, c as Component); };
  for (const m of list as Obj[]) {
    if (isObj(m.createSurface)) { put(m.createSurface.components); if (m.createSurface.dataModel !== undefined) data = m.createSurface.dataModel; }
    else if (isObj(m.updateComponents)) put(m.updateComponents.components);
    else if (isObj(m.updateDataModel)) data = setWhole(data, m.updateDataModel);
  }
  return { components: [...byId.values()], ...(data !== undefined ? { data } : {}), issues: [] };
}
function setWhole(data: Json | undefined, m: Obj): Json {
  // Only whole-model updates are kept from a message list: the data lives in data.json, not in ui.json.
  return typeof m.path !== "string" || m.path === "/" || m.path === "" ? (m.value ?? {}) : (data ?? {});
}

// ---------------------------------------------------------------------------------------------------------------
// Composite components

const withContext = (action: Json | undefined, more: Obj): Json | undefined => {
  if (!isObj(action) || !isObj(action.event)) return action;
  return { event: { ...action.event, context: { ...(isObj(action.event.context) ? action.event.context : {}), ...more } } };
};
/** Only the properties that are set. */
const some = (o: Record<string, Json | undefined>): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Obj;
const ARROWS: Record<string, string> = {
  up: "M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z", down: "M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z",
  left: "M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z", right: "M8.59 16.59 10 18l6-6-6-6-1.41 1.41L13.17 12z",
};

/** A value with something after it ("60" + "%"), as a text the data keeps up to date; undefined when the value is
 *  neither a plain one nor a place in the data. */
function said(value: Json | undefined, after = ""): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" || typeof value === "string") return `${value}${after}`;
  return isObj(value) && typeof value["@path"] === "string" ? `\${${value["@path"]}}${after}` : undefined;
}
/** Such texts as one line, as a component's property. */
function sentence(parts: (string | undefined)[]): Json | undefined {
  const have = parts.filter((p): p is string => p !== undefined);
  if (!have.length) return undefined;
  const text = have.join(" · ");
  return text.includes("${") ? { "@call": "formatString", args: { value: text } } : text;
}
/** The ids a component names as its parts, wherever it names them. */
function namedBy(c: Component): string[] {
  const out: string[] = [];
  const take = (v: Json | undefined): void => { if (typeof v === "string") out.push(v); };
  for (const key of ["child", "content", "trigger"]) take(c[key]);
  if (Array.isArray(c.children)) c.children.forEach(take); else if (isObj(c.children)) take(c.children.componentId);
  for (const key of ["tabs", "items"]) if (Array.isArray(c[key])) for (const x of c[key] as Json[]) if (isObj(x)) take(x.child);
  return out;
}
/** The ready-made controls that are a card of their own, unless the app already put them in one. */
const OWN_CARD = new Set(["Thermostat", "LightControl", "MediaControls", "CoverControl", "DPad"]);

type Expander = (c: Component, id: (suffix: string) => string) => Obj[];
const EXPAND: Record<string, Expander> = {
  Thermostat: (c, id) => {
    const unit = c.unit ?? "°C";
    const range = some({ min: c.min ?? 16, max: c.max ?? 30, step: c.step ?? 0.5, unit });
    const mode = Array.isArray(c.modes) && c.mode !== undefined;
    // With a name it is a tile: the name, and what the room is at now, above the dial.
    const now = [typeof unit === "string" ? said(c.current, ` ${unit}`) : undefined, said(c.humidity, "%")];
    const head: Obj[] = c.label !== undefined ? [{ id: id("head"), component: "Tile", icon: "thermostat", label: c.label, ...some({ text: sentence(now) }) }] : [];
    const stats: Obj[] = [];
    if (!head.length && c.current !== undefined) stats.push({ id: id("cur"), component: "Stat", label: c.currentLabel ?? "Now", value: c.current, unit });
    if (!head.length && c.humidity !== undefined) stats.push({ id: id("hum"), component: "Stat", label: c.humidityLabel ?? "Humidity", value: c.humidity, unit: "%" });
    const out: Obj[] = [
      { id: c.id, component: "Column", align: "stretch", children: [...head.map((h) => h.id as string), id("dial"), ...(stats.length ? [id("info")] : []), id("setrow"), ...(mode ? [id("mode")] : [])] },
      ...head,
      { id: id("dial"), component: "Dial", ...some({ label: head.length ? undefined : c.label, action: c.action }), value: c.target!, ...range },
    ];
    if (stats.length) out.push({ id: id("info"), component: "Row", justify: "spaceEvenly", children: stats.map((s) => s.id!) }, ...stats);
    out.push({ id: id("setrow"), component: "Row", justify: "center", children: [id("set")] }, { id: id("set"), component: "NumberInput", value: c.target!, ...range, ...some({ action: c.action }) });
    if (mode) out.push({ id: id("mode"), component: "SegmentedControl", options: c.modes!, value: c.mode!, ...some({ action: c.modeAction }) });
    return out;
  },
  LightControl: (c, id) => {
    const swatches = Array.isArray(c.swatches) && c.colorAction !== undefined ? c.swatches.filter((s): s is string => typeof s === "string") : [];
    const parts: Obj[] = [{ id: id("on"), component: "Switch", icon: c.icon ?? "light", value: c.on!, ...some({ label: c.label, action: c.action, text: sentence([said(c.brightness, "%")]) }) }];
    if (c.brightness !== undefined) parts.push({ id: id("bri"), component: "Slider", label: c.brightnessLabel ?? "Brightness", value: c.brightness, min: 0, max: 100, ...some({ action: c.brightnessAction }) });
    if (c.colorTemp !== undefined) parts.push({ id: id("ct"), component: "Slider", label: c.colorTempLabel ?? "Colour temperature", track: "warmth", value: c.colorTemp, min: c.minColorTemp ?? 2700, max: c.maxColorTemp ?? 6500, ...some({ action: c.colorTempAction }) });
    const out: Obj[] = [{ id: c.id, component: "Column", children: [...parts.map((p) => p.id as string), ...(swatches.length ? [id("sw")] : [])] }, ...parts];
    if (swatches.length) {
      out.push({ id: id("sw"), component: "Row", align: "center", children: swatches.map((_, i) => id(`sw${i}`)) });
      swatches.forEach((color, i) => out.push(
        { id: id(`sw${i}`), component: "Button", child: id(`sw${i}t`), color, action: withContext(c.colorAction, { color })!, "@accessibility": { label: color } },
        { id: id(`sw${i}t`), component: "Text", text: "" }));
    }
    return out;
  },
  MediaControls: (c, id) => {
    const button = (key: string, icon: string, action: Json | undefined, primary = false): Obj[] => action === undefined ? [] : [
      { id: id(key), component: "Button", child: id(`${key}i`), action, ...(primary ? { variant: "primary" } : {}) }, { id: id(`${key}i`), component: "Icon", name: icon }];
    const buttons = [...button("prev", "skipPrevious", c.previousAction), ...button("play", "play", c.playAction, true), ...button("pause", "pause", c.pauseAction), ...button("next", "skipNext", c.nextAction)];
    const head: Obj[] = [];
    const texts: Obj[] = [];
    if (c.title !== undefined) texts.push({ id: id("title"), component: "Text", text: c.title });
    if (c.subtitle !== undefined) texts.push({ id: id("sub"), component: "Text", text: c.subtitle, variant: "caption" });
    if (c.cover !== undefined) head.push({ id: id("cover"), component: "Image", url: c.cover, variant: "smallFeature", fit: "cover" });
    if (texts.length) head.push({ id: id("text"), component: "Column", weight: 1, children: texts.map((t) => t.id!) }, ...texts);
    const rows: string[] = [];
    const out: Obj[] = [];
    // No cover picture: the title is a tile's head, as a light's name is.
    if (c.cover === undefined && c.title !== undefined) { rows.push(id("head")); out.push({ id: id("head"), component: "Tile", icon: "music", label: c.title, ...some({ text: c.subtitle }) }); }
    else if (head.length) { rows.push(id("head")); out.push({ id: id("head"), component: "Row", align: "center", children: head.filter((h) => h.id === id("cover") || h.id === id("text")).map((h) => h.id as string) }, ...head); }
    if (c.position !== undefined) { rows.push(id("pos")); out.push({ id: id("pos"), component: "Slider", value: c.position, min: 0, max: c.duration ?? 100, ...some({ action: c.seekAction }) }); }
    if (buttons.length) { rows.push(id("keys")); out.push({ id: id("keys"), component: "Row", justify: "center", align: "center", children: buttons.filter((b) => b.component === "Button").map((b) => b.id as string) }, ...buttons); }
    if (c.volume !== undefined) {
      rows.push(id("vol"));
      out.push({ id: id("vol"), component: "Row", align: "center", children: [id("voli"), id("vols")] }, { id: id("voli"), component: "Icon", name: "volumeUp" },
        { id: id("vols"), component: "Slider", weight: 1, value: c.volume, min: 0, max: 100, ...some({ action: c.volumeAction }) });
    }
    return [{ id: c.id, component: "Column", children: rows }, ...out];
  },
  ButtonGrid: (c, id) => {
    const buttons = (Array.isArray(c.buttons) ? c.buttons : []).filter(isObj);
    const out: Obj[] = [{ id: c.id, component: "Grid", columns: c.columns ?? Math.min(3, buttons.length || 1), children: buttons.map((_, i) => id(String(i))) }];
    buttons.forEach((b, i) => {
      const icon = typeof b.icon === "string" && b.icon;
      out.push({ id: id(String(i)), component: "Button", child: icon ? id(`${i}c`) : id(`${i}t`), action: b.action!, ...some({ confirm: b.confirm, active: b.active }) });
      if (icon) out.push({ id: id(`${i}c`), component: "Column", align: "center", children: [id(`${i}i`), id(`${i}t`)] }, { id: id(`${i}i`), component: "Icon", name: icon });
      out.push({ id: id(`${i}t`), component: "Text", text: b.label!, ...(icon ? { variant: "caption" } : {}) });
    });
    return out;
  },
  DPad: (c, id) => {
    const repeat = c.repeat !== false;
    const cell = (key: string, action: Json | undefined, child: Obj, more: Obj = {}): Obj[] => action === undefined ? [{ id: id(key), component: "Spacer" }]
      : [{ id: id(key), component: "Button", child: child.id!, action, ...more }, child];
    const arrow = (key: string, action: Json | undefined): Obj[] => cell(key, action, { id: id(`${key}i`), component: "Icon", name: { svgPath: ARROWS[key]! }, "@accessibility": { label: key } }, repeat ? { repeat: true } : {});
    const blank = (n: number): Obj => ({ id: id(`b${n}`), component: "Spacer" });
    const cells = [[blank(1)], arrow("up", c.upAction), [blank(2)], arrow("left", c.leftAction), cell("ok", c.okAction, { id: id("okt"), component: "Text", text: c.okLabel ?? "OK" }, { variant: "primary" }),
      arrow("right", c.rightAction), [blank(3)], arrow("down", c.downAction), [blank(4)]];
    // `look` is for the renderers: a round pad, not a table of buttons.
    return [{ id: c.id, component: "Grid", columns: 3, look: "pad", children: cells.map((x) => x[0]!.id as string) }, ...cells.flat()];
  },
  CoverControl: (c, id) => {
    const button = (key: string, label: Json, icon: Json, action: Json | undefined): Obj[] => action === undefined ? [] : [{ id: id(key), component: "Button", child: id(`${key}i`), action, "@accessibility": { label } }, { id: id(`${key}i`), component: "Icon", name: icon }];
    const buttons = [...button("open", c.openLabel ?? "Open", { svgPath: ARROWS.up! }, c.openAction), ...button("stop", c.stopLabel ?? "Stop", "stop", c.stopAction), ...button("close", c.closeLabel ?? "Close", { svgPath: ARROWS.down! }, c.closeAction)];
    const rows: string[] = [];
    const out: Obj[] = [];
    if (c.label !== undefined) { rows.push(id("label")); out.push({ id: id("label"), component: "Tile", icon: c.icon ?? "curtains", label: c.label, ...some({ text: sentence([said(c.position, "%")]) }) }); }
    if (buttons.length) { rows.push(id("keys")); out.push({ id: id("keys"), component: "Row", justify: "center", children: buttons.filter((b) => b.component === "Button").map((b) => b.id as string) }, ...buttons); }
    if (c.position !== undefined) { rows.push(id("pos")); out.push({ id: id("pos"), component: "Slider", value: c.position, min: 0, max: 100, ...some({ action: c.positionAction }) }); }
    return [{ id: c.id, component: "Column", children: rows }, ...out];
  },
};

/** The components with every composite one rewritten into plain ones. The first of its parts keeps the composite's
 *  id, weight and accessibility text, so whatever names it as a child still does; the others are `<id>__<part>`. */
export function expand(components: Component[]): Component[] {
  const out: Component[] = [];
  // Everything inside a card, however deep.
  const byId = new Map(components.filter((c) => isObj(c) && typeof c.id === "string").map((c) => [c.id, c]));
  const inCard = new Set<string>();
  const into = (id: string): void => { if (inCard.has(id)) return; inCard.add(id); const c = byId.get(id); if (c) for (const k of namedBy(c)) into(k); };
  for (const c of byId.values()) if (c.component === "Card") for (const k of namedBy(c)) into(k);
  for (const c of components) {
    const f = isObj(c) && typeof c.component === "string" ? EXPAND[c.component] : undefined;
    if (!f) { out.push(c); continue; }
    let parts = f(c, (suffix) => `${c.id}__${suffix}`) as Component[];
    // A light, a thermostat, a player: a card of its own, so it is a tile wherever the app put it.
    if (OWN_CARD.has(c.component) && !inCard.has(c.id)) parts = [{ id: c.id, component: "Card", child: `${c.id}__body` }, { ...parts[0]!, id: `${c.id}__body` }, ...parts.slice(1)];
    const first = parts[0]!;
    if (c.weight !== undefined) first.weight = c.weight;
    if (c["@accessibility"] !== undefined) first["@accessibility"] = c["@accessibility"];
    out.push(...parts);
  }
  return out;
}

/** What an end draws from: the app's components (composites rewritten) and its data. */
export function surfaceOf(components: Component[], data: Json, id = "app"): Surface {
  return { id, catalogId: CATALOG_ID, components: new Map(expand(components).map((c) => [c.id, c])), data, sendDataModel: false };
}

// ---------------------------------------------------------------------------------------------------------------
// What an app must satisfy

export interface AppCheck {
  /** Reasons the app is not saved. */
  errors: Issue[];
  /** Saved all the same: things the agent probably wants to know. */
  warnings: Issue[];
  /** How deep the tree is (composites rewritten), the root being 0. */
  depth: number;
}

/** The ids a component names as children (templates too), by the property that names them. */
function childIds(schemas: Schemas, c: Component): string[] {
  const out: string[] = [];
  const schema = (schemas.get("catalog.json")?.components as Obj | undefined)?.[c.component];
  const walk = (s: Json | undefined, v: Json | undefined, depth: number): void => {
    if (!isObj(s) || v === undefined || depth > 6) return;
    if (typeof s.$ref === "string") {
      if (s.$ref.endsWith("#/$defs/Child")) { if (typeof v === "string") out.push(v); return; }
      if (s.$ref.endsWith("#/$defs/ChildList")) {
        if (Array.isArray(v)) out.push(...v.filter((x): x is string => typeof x === "string"));
        else if (isObj(v) && typeof v.componentId === "string") out.push(v.componentId);
        return;
      }
    }
    if (Array.isArray(s.allOf)) for (const part of s.allOf) walk(part, v, depth + 1);
    if (isObj(s.properties) && isObj(v)) for (const [k, ps] of Object.entries(s.properties)) walk(ps, v[k], depth + 1);
    if (isObj(s.items) && Array.isArray(v)) for (const item of v) walk(s.items, item, depth + 1);
  };
  walk(schema, c, 0);
  return out;
}

/** Every value of a kind inside a component, however deep: `{"event": {"name": …}}` actions, `{"@path": …}` bindings. */
function collect(v: Json | undefined, into: { actions: Set<string>; paths: Set<string> }): void {
  if (Array.isArray(v)) { for (const x of v) collect(x, into); return; }
  if (!isObj(v)) return;
  if (isObj(v.event) && typeof v.event.name === "string") into.actions.add(v.event.name);
  if (typeof v["@path"] === "string") into.paths.add(v["@path"]);
  for (const x of Object.values(v)) collect(x, into);
}

/** Check an app's components against the catalog, its own actions and its data. `actions`: the names the manifest
 *  defines. Nothing is drawn and nothing is fetched. */
export function checkApp(components: Json | undefined, actions: string[], data: Json): AppCheck {
  const errors: Issue[] = [], warnings: Issue[] = [];
  if (!Array.isArray(components) || !components.length) return { errors: [{ path: "/ui", message: "must be a list with at least the component \"root\"" }], warnings, depth: 0 };
  const schemas = appSchemas();
  const seen = new Set<string>();
  const valid: Component[] = [];
  // A Modal's trigger only opens it: its own action never runs, so it needs none.
  const triggers = new Set(components.filter((c): c is Obj => isObj(c) && c.component === "Modal" && typeof c.trigger === "string").map((c) => c.trigger as string));
  components.forEach((c, i) => {
    const at = isObj(c) && typeof c.id === "string" ? `/ui/${c.id}` : `/ui/${i}`;
    const opens = isObj(c) && c.component === "Button" && typeof c.id === "string" && triggers.has(c.id);
    const issues = schemas.validate("agent_to_renderer.json#/$defs/Component", c).filter((x) => !(opens && x.message === '"action" is missing'));
    for (const issue of issues) errors.push({ path: `${at}${issue.path}`, message: issue.message.startsWith("must match ^[\\p{XID_Start}") ? "ids are letters, digits and _ (no \"-\", no space), not starting with a digit" : issue.message });
    if (!isObj(c) || typeof c.id !== "string" || typeof c.component !== "string") return;
    if (seen.has(c.id)) errors.push({ path: at, message: `the id "${c.id}" is used twice` });
    seen.add(c.id);
    if (c.id.includes("__")) warnings.push({ path: at, message: "ids with \"__\" are used for the parts of composite components; pick another to be safe" });
    if (!issues.length) valid.push(c as Component);
  });
  if (!seen.has("root")) errors.push({ path: "/ui", message: "no component has the id \"root\": that is where drawing starts" });

  // The tree as it will be drawn: composites rewritten, templates followed once.
  const byId = new Map(expand(valid).map((c) => [c.id, c]));
  const used = new Set<string>();
  let depth = 0;
  const walk = (id: string, level: number, above: string[], from: string): void => {
    const c = byId.get(id);
    if (!c) { if (!seen.has(id)) errors.push({ path: `/ui/${from}`, message: `names "${id}", which is not defined` }); return; }
    if (above.includes(id)) { errors.push({ path: `/ui/${id}`, message: `is inside itself (${[...above, id].join(" > ")})` }); return; }
    used.add(id);
    depth = Math.max(depth, level);
    for (const child of childIds(schemas, c)) walk(child, level + 1, [...above, id], id);
  };
  if (byId.has("root")) walk("root", 0, [], "root");
  if (depth >= MAX_DEPTH) errors.push({ path: "/ui", message: `nested ${depth + 1} levels deep; the most is ${MAX_DEPTH} (composite components count as the 2 to 4 levels they are made of)` });
  const unused = valid.filter((c) => !used.has(c.id) && byId.has("root")).map((c) => c.id);
  if (unused.length) warnings.push({ path: "/ui", message: `not reachable from "root", so never drawn: ${unused.slice(0, 20).join(", ")}` });

  const found = { actions: new Set<string>(), paths: new Set<string>() };
  for (const c of valid) collect(c, found);
  for (const name of found.actions) if (!actions.includes(name)) errors.push({ path: "/ui", message: `the action "${name}" is not defined in the manifest's "actions"${actions.length ? ` (defined: ${actions.join(", ")})` : ""}` });
  // Where a Canvas writes its pointer is filled in by the screen: not something the data has to hold.
  const written = valid.filter((c) => c.component === "Canvas" && isObj(c.pointer) && typeof c.pointer["@path"] === "string").map((c) => String((c.pointer as Obj)["@path"]));
  const missing = [...found.paths].filter((p) => p.startsWith("/") && getAt(data, p) === undefined && !written.some((w) => p === w || p.startsWith(`${w}/`)));
  if (missing.length) warnings.push({ path: "/data", message: `bound, but not in the data yet: ${missing.slice(0, 20).join(", ")}` });
  for (const c of valid) if (c.component === "Canvas") {
    const found = checkCanvas(c, data);
    for (const issue of found.errors) errors.push({ path: `/ui/${c.id}${issue.path}`, message: issue.message });
    for (const issue of found.warnings) warnings.push({ path: `/ui/${c.id}${issue.path}`, message: issue.message });
  }
  // Which catalog a component is of: ours when it does not say, and then only the ones that are drawn.
  for (const c of valid) {
    const of = c["@catalogId"], own = c.component in VEGA_CATALOG.components ? VEGA_CATALOG_ID : CATALOG_ID;
    if (of === undefined ? own !== CATALOG_ID : of !== own) errors.push({ path: `/ui/${c.id}${of === undefined ? "" : "/@catalogId"}`, message: own === CATALOG_ID ? `${c.component} is of this app's own catalog: leave "@catalogId" out` : `${c.component} is of another catalog: add "@catalogId": "${own}"` });
    if (c.component !== "VegaChart") continue;
    // The spec as it is written is refused when it is outside the subset. One that is in the data is only what the
    // data has now, and the data changes without the app being saved: that is said, and the chart says it too.
    const from = isObj(c.spec) && typeof c.spec["@path"] === "string" ? c.spec["@path"] : undefined, spec = from !== undefined ? getAt(data, from) : c.spec;
    if (spec === undefined || (isObj(c.spec) && typeof c.spec["@call"] === "string")) continue;
    const found = checkVega(spec, "/spec");
    for (const issue of found.errors) (from === undefined ? errors : warnings).push({ path: `/ui/${c.id}${issue.path}`, message: from === undefined ? issue.message : `the spec in the data (${from}) can't be drawn: ${issue.message}` });
    for (const issue of found.warnings) warnings.push({ path: `/ui/${c.id}${issue.path}`, message: issue.message });
    if (found.errors.length) continue;
    const drawn = vegaChart(resolve(spec, { data, scope: "" }), { height: typeof c.height === "number" ? c.height : undefined });
    if (drawn.error) warnings.push({ path: `/ui/${c.id}/spec`, message: `with the data as it is now: ${drawn.error}` });
  }
  const later = notDrawnNote(expand(valid).map((c) => c.component));
  if (later) warnings.push({ path: "/ui", message: later });
  return { errors, warnings, depth };
}

// ---------------------------------------------------------------------------------------------------------------
// A Canvas: what its schema cannot say

const CHECK_PALETTE: Palette = { fg: "#000000", neutral: "#666666", info: "#0000ff", success: "#008000", warning: "#ffa500", error: "#ff0000" };
const dynamic = (v: Json | undefined): boolean => isObj(v) && (typeof v["@path"] === "string" || typeof v["@call"] === "string");

/** A Canvas whose shape the schema has passed: the texts that are SVG's own syntax (path data, transforms,
 *  colours, lists of numbers), the ids nodes name, how many nodes and how deep. Values that come from the data are
 *  not looked at, but a scene that IS in the data now (`nodes` bound to a list) is drawn once to see what is wrong
 *  with it: that is a warning, since the data changes without the app being saved. */
export function checkCanvas(c: Obj, data: Json): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = [], warnings: Issue[] = [];
  const defs = Array.isArray(c.defs) ? c.defs.filter(isObj) : [];
  const ids = (type: string): Set<string> => new Set(defs.filter((d) => (type === "gradient" ? d.type !== "clipPath" : d.type === "clipPath")).map((d) => String(d.id)));
  const gradients = ids("gradient"), clips = ids("clip"), all = defs.map((d) => String(d.id));
  for (const id of new Set(all.filter((id, i) => all.indexOf(id) !== i))) errors.push({ path: "/defs", message: `the id "${id}" is used twice` });
  let count = 0;
  const seen = new Set<string>(), twice = new Set<string>();
  const url = (v: string): string | undefined => /^url\(\s*#([^)\s]+)\s*\)$/.exec(v.trim())?.[1];
  const node = (v: Json, at: string, depth: number): void => {
    if (!isObj(v)) return;
    count++;
    if (typeof v.id === "string") { if (seen.has(v.id)) twice.add(v.id); seen.add(v.id); }
    if (typeof v.d === "string" && !parsePath(v.d)) errors.push({ path: `${at}/d`, message: "is not SVG path data (M, L, H, V, C, S, Q, T, A, Z and numbers, starting with M)" });
    if (typeof v.transform === "string" && !parseTransform(v.transform)) errors.push({ path: `${at}/transform`, message: "is not an SVG transform list: translate(x y), rotate(deg cx cy), scale(x y), skewX(deg), skewY(deg), matrix(a b c d e f)" });
    for (const k of ["fill", "stroke"]) {
      const p = v[k];
      if (typeof p !== "string" || p === "none" || p.toLowerCase() === "currentcolor" || (TONE_NAMES as readonly string[]).includes(p)) continue;
      const g = url(p);
      if (g !== undefined) { if (!gradients.has(g)) errors.push({ path: `${at}/${k}`, message: `no gradient in "defs" has the id "${g}"` }); }
      else if (!parseColor(p)) errors.push({ path: `${at}/${k}`, message: `"${p}" is not a colour: #rrggbb, rgb(), hsl(), a CSS colour's name, a tone (${TONE_NAMES.join(", ")}), currentColor, none or url(#id)` });
    }
    const clip = v["clip-path"];
    if (typeof clip === "string" && clip !== "none") { const id = url(clip); if (id === undefined) errors.push({ path: `${at}/clip-path`, message: "must be url(#id), the id of a clipPath in \"defs\"" }); else if (!clips.has(id)) errors.push({ path: `${at}/clip-path`, message: `no clipPath in "defs" has the id "${id}"` }); }
    for (const k of ["points", "stroke-dasharray"]) {
      const p = v[k];
      if (typeof p === "string" && p.trim() !== "none" && !p.trim().split(/\s*,\s*|\s+/).every((x) => x !== "" && Number.isFinite(Number(x)))) errors.push({ path: `${at}/${k}`, message: "must be numbers (\"0,0 10,5\" or [0, 0, 10, 5])" });
    }
    if (v.points !== undefined && !dynamic(v.points)) { const n = Array.isArray(v.points) ? v.points.length : typeof v.points === "string" ? v.points.trim().split(/\s*,\s*|\s+/).length : 0; if (n < 4 || n % 2) errors.push({ path: `${at}/points`, message: "must be pairs of numbers, at least two points" }); }
    if (v.type === "g" && Array.isArray(v.children)) {
      if (depth >= MAX_CANVAS_DEPTH) errors.push({ path: at, message: `groups nested more than ${MAX_CANVAS_DEPTH} deep` });
      else v.children.forEach((k, i) => node(k, `${at}/children/${i}`, depth + 1));
    }
  };
  if (Array.isArray(c.nodes)) c.nodes.forEach((v, i) => node(v, `/nodes/${i}`, 0));
  for (const d of defs) if (d.type === "clipPath" && Array.isArray(d.children)) { const before = count; node(d.children[0] ?? null, `/defs/${defs.indexOf(d)}/children/0`, 0); count = before; }
  for (const d of defs) if (Array.isArray(d.stops)) d.stops.forEach((st, i) => { if (isObj(st) && typeof st["stop-color"] === "string" && !parseColor(st["stop-color"]) && !(TONE_NAMES as readonly string[]).includes(st["stop-color"]) && st["stop-color"].toLowerCase() !== "currentcolor") errors.push({ path: `/defs/${defs.indexOf(d)}/stops/${i}/stop-color`, message: `"${st["stop-color"]}" is not a colour` }); });
  if (count > MAX_CANVAS_NODES) errors.push({ path: "/nodes", message: `${count} nodes; the most a Canvas draws is ${MAX_CANVAS_NODES}` });
  if (twice.size) warnings.push({ path: "/nodes", message: `ids used twice (a tap reports the id, a transition follows it): ${[...twice].slice(0, 10).join(", ")}` });
  if (Array.isArray(c.viewBox) && !(Number(c.viewBox[2]) > 0 && Number(c.viewBox[3]) > 0)) errors.push({ path: "/viewBox", message: "its width and height (the third and fourth number) must be more than 0" });
  const bound = isObj(c.nodes) && typeof c.nodes["@path"] === "string" ? getAt(data, c.nodes["@path"]) : undefined;
  if (Array.isArray(bound)) {
    const scene = canvasScene({ viewBox: c.viewBox, nodes: bound, defs: c.defs }, CHECK_PALETTE);
    if (scene.issues.length) warnings.push({ path: "/nodes", message: `the scene in the data now has nodes that are left out: ${scene.issues.slice(0, 5).map((i) => `${i.path} ${i.message}`).join("; ")}` });
  } else if (isObj(c.nodes) && typeof c.nodes["@path"] === "string" && bound !== undefined) warnings.push({ path: "/nodes", message: `${c.nodes["@path"]} in the data is not a list of nodes` });
  return { errors, warnings };
}
/** The kinds of node a Canvas has (for the skill's test). */
export const CANVAS_NODE_TYPES: readonly string[] = NODE_TYPES;
