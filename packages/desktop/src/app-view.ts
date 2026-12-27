// An app as the window draws it (docs/design/apps.md §4.3 "Slint 那端的攤平怎麼寫", §5.3): the app's tree turned
// into flat rows. Slint has no component that contains itself, so the window draws a list (window/ui/apps.slint,
// the levels in window/build.rs): each row says what kind it is, what it shows (texts already resolved, chart and
// gauge paths already worked out by the shared geometry) and, for a container, which rows are inside it and where
// each sits in its grid. Whatever a container does (which tab shows, which fold is open, a Modal's content instead
// of the page) is decided here, from `AppUi`, so the window needs one way to nest only.
// Pure: no window, no network, no clock (the day comes in). Tested in test/view.test.ts, as view.ts is.
import { MAX_DEPTH, NOT_DRAWN, appSchemas } from "@uniqlaw/console/apps-catalog";
import { buildTree, type Json, type Obj, type TreeNode } from "@uniqlaw/console/apps-model";
import { addMonths, calendarMarks, calendarWeeks, cardColumns, cardRows, chartGeometry, dayKey, flowsAsCards, gaugeGeometry, grouped, hueRing, initials, isHex, mapView, monthOf, pinPath, ringGeometry, starPath,
  tileUrl, timelineItems, weekdayOrder, LOOK, OSM_CREDIT, OSM_TILES, TILE, WIDE_IN_CARD, type ChartType, type MapView } from "@uniqlaw/console/apps-geometry";
import { Tween, canvasScene, sceneSvg, transitionOf, viewBoxOf, type Palette, type Scene, type SceneNode } from "@uniqlaw/console/apps-canvas";
import { vegaCanvas, vegaChart, type VegaChart } from "@uniqlaw/console/apps-vega";
import { iconPath } from "@uniqlaw/console/apps-icons";
import { qrCode, qrPath } from "@uniqlaw/console/apps-qr";
import { num, show, type AppState } from "@uniqlaw/console/apps-state";
import type { Lang, T } from "./i18n.ts";

/** A part of a row that has several (window/ui/apps.slint `Item`). */
export interface ItemV { kind?: string; text?: string; sub?: string; value?: string; tone?: string; path?: string; on?: boolean; x?: number; y?: number; w?: number; h?: number; color?: string; image?: string }
/** A row (window/ui/apps.slint `Node`); what is left out is empty, zero or false. */
export interface RowV {
  key: string; kind: string; holds?: boolean; variant?: string; tone?: string; align?: string; valign?: string;
  text?: string; label?: string; unit?: string; hint?: string; note?: string; path?: string; path2?: string;
  value?: number; min?: number; max?: number; step?: number; w?: number; h?: number;
  on?: boolean; enabled: boolean; flag?: boolean; plain?: boolean; color?: string; image?: string;
  weight?: number; row: number; col: number; gap?: number; items?: ItemV[]; children?: number[];
  /** As wide as this and no wider (a card of a grid of cards, a key of a pad): the columns of a grid are equal. */
  cell?: number;
}

/** What the screen keeps about rows that the app's data doesn't hold (the console keeps these in its components). */
export interface AppUi {
  /** The tab shown, by Tabs row. */
  tabs: Map<string, number>;
  /** Folds opened or closed by hand, by `${row}#${item}`. */
  folds: Map<string, boolean>;
  /** The Modal whose content is shown instead of the page. */
  modal?: string;
  /** A table's order, by row. */
  sorts: Map<string, { key: string; down: boolean }>;
  /** Banners closed. */
  dismissed: Set<string>;
  /** What is typed in a choice's filter, by row. */
  filters: Map<string, string>;
  /** Buttons and switches asking "sure?". */
  asking: Set<string>;
  /** Text boxes the person has left once (their problems show from then). */
  touched: Set<string>;
  /** Text as typed, until the box is left, by `${row}|${part}` (a number half typed is not a number yet). */
  typed: Map<string, string>;
  /** The month a Calendar shows when its `month` is not in the data. */
  months: Map<string, { year: number; month: number }>;
  /** A FilePicker's last file. */
  files: Map<string, { name: string; phase: "sending" | "done" | "error"; error?: string }>;
  /** A text box that isn't what it should be (a date typed wrong), by row. */
  problems: Map<string, string>;
  /** Each Canvas's scenes over time, by row: `key` is what the scene was made of (a new one starts a transition).
   *  appRows itself keeps these. */
  canvases: Map<string, { key: string; scene: Scene; tween: Tween }>;
  /** The mark of a chart that was touched (it says what it stands for), by row. */
  charts: Map<string, string>;
}
export const emptyUi = (): AppUi => ({ tabs: new Map(), folds: new Map(), sorts: new Map(), dismissed: new Set(), filters: new Map(), asking: new Set(), touched: new Set(),
  typed: new Map(), months: new Map(), files: new Map(), problems: new Map(), canvases: new Map(), charts: new Map() });

export interface AppViewDeps {
  t: T; lang: Lang;
  /** Today as YYYY-MM-DD (a Calendar marks it). */
  today: string;
  /** The file a picture was fetched into, if it was. */
  image(url: string): string | undefined;
  /** The file a map tile was fetched into, if it was. */
  tile(url: string): string | undefined;
  /** How wide the app is drawn, when the window has said (cards are then laid out as a grid of equal columns). */
  width?: number;
  /** A Canvas: whether the window's theme is the dark one (default), the font its texts are in, and the time (a
   *  transition is drawn as far as it has come by then; default: now). */
  dark?: boolean; font?: string; now?: number;
}

/** The window's colours a Canvas can name (window/ui/theme.slint: fg, muted, info, ok, warn, danger). */
export const CANVAS_PALETTE: { dark: Palette; light: Palette } = {
  dark: { fg: "#eceef0", neutral: "#9aa1aa", info: "#6aa5ff", success: "#3dd68c", warning: "#f5b83d", error: "#f47174" },
  light: { fg: "#1a1c1f", neutral: "#646a72", info: "#2563eb", success: "#0f9d58", warning: "#a85a06", error: "#d93036" },
};
/** No taller than this in the window (then narrower, the same shape). */
export const CANVAS_MAX_HEIGHT = 720;

export interface AppRowsView {
  rows: RowV[];
  /** The component behind each row a person can act on. */
  nodes: Map<string, TreeNode>;
  /** Pictures and tiles the rows want and don't have yet; pictures to fetch again every so many seconds. */
  images: string[]; tiles: string[]; refresh: { url: string; every: number }[];
  /** Each map drawn, for "open in a maps app". */
  maps: Map<string, MapView>;
  /** Each Canvas drawn: the scene a pointer is tested against. */
  canvases: Map<string, Scene>;
  /** Each VegaChart drawn: what its marks say when touched. */
  charts: Map<string, VegaChart>;
  /** A Canvas is on its way from one scene to the next: the rows are to be made again for the next frame. */
  moving: boolean;
  /** Why nothing can be drawn. */
  problem?: string;
}

// What the rest of the window's state says about apps (ViewState, view.ts): Chats | Apps, the list, the app shown.
/** accent: the app's own colour as this theme shows it ("": the window's); accentFg: what is written on it. */
/** tag: a word about what kind it is (an HTML app, which opens a window of its own); "": nothing to say. */
/** An app in the list. link: its main agent. */
export interface AppItemV { id: string; link: string; name: string; icon: string; status: string; pinned: boolean; problem: boolean; accent: string; tag: string }
/** A main agent's group in the list of apps: its name and avatar's file, whether its apps can be opened now (its
 *  link is up), and what to say under its name (why not, or that it has none; "": nothing). */
export interface AppGroupV { link: string; name: string; avatar: string; available: boolean; note: string }
export interface AppHeadV { id: string; link: string; name: string; status: string; pinned: boolean; agent: string; note: string; error: string; loading: boolean; accent: string; accentFg: string }
/** apps: every main agent's, group after group (`appGroups`, in the chats' order). */
export interface AppsV { mode: "chats" | "apps"; apps: AppItemV[]; appGroups: AppGroupV[]; app: AppHeadV; appToasts: { text: string; tone: string }[]; appsHint: string; tooDeep: string }

export const NO_APP: AppHeadV = { id: "", link: "", name: "", status: "", pinned: false, agent: "", note: "", error: "", loading: false, accent: "", accentFg: "" };
export const noApps = (): AppsV => ({ mode: "chats", apps: [], appGroups: [], app: NO_APP, appToasts: [], appsHint: "", tooDeep: "" });


/** The row kind of every component the window draws. The composite ones never get here (the catalog rewrites
 *  them); what is missing is in NOT_DRAWN.desktop and shows a line saying so. */
export const ROW_KINDS: Record<string, string> = {
  Row: "row", Column: "column", List: "list", Card: "card", Grid: "grid", Tabs: "column", Modal: "modal", Accordion: "column", Button: "button",
  Spacer: "spacer", Divider: "divider", Text: "text", Markdown: "text", Image: "image", Icon: "icon", TextField: "field", CheckBox: "check", ChoicePicker: "choice",
  Slider: "slider", DateTimeInput: "datetime", Switch: "switch", SegmentedControl: "segments", NumberInput: "number", Search: "search", Dial: "dial", Stat: "stat",
  Badge: "badge", Progress: "progress", Gauge: "gauge", Chart: "chart", Table: "table", Banner: "banner", Timeline: "timeline", Avatar: "avatar", QRCode: "qr",
  Tile: "tile", Rating: "rating", DateRange: "range", ColorPicker: "color", Calendar: "calendar", FilePicker: "file", Map: "map", Video: "media", AudioPlayer: "media",
  Canvas: "canvas", VegaChart: "canvas",
};
/** Every kind a row can have: the ones above, and the rows this file adds (a tab bar, a fold's header…). The
 *  window has a branch for each (checked in test/view.test.ts against the Slint source). */
export const EXTRA_KINDS = ["tabbar", "fold", "confirm", "close", "ring", "note"];
const HOLDS = new Set(["row", "column", "list", "card", "grid", "modal", "button"]);
/** Leaves that take the room a Row has left (the others keep the size of what they show). */
const WIDE = new Set(["field", "datetime", "choice", "slider", "search", "range", "segments", "progress", "chart", "table", "banner", "timeline", "calendar", "map", "canvas", "media", "switch", "check", "tile"]);

export const DIAL = 180, GAUGE = 140, RING = 64, CHART_WIDTH = 560, MAP_WIDTH = 640, TABLE_ROWS = 200, HUE = 132;
/** A chart's series, in order; readable on the dark and on the light theme. */
export const SERIES = ["#35c6b1", "#5b8def", "#f5b83d", "#f47174", "#a78bfa", "#3dd68c", "#f08a4b", "#8e99a8"];
const SWATCHES = ["#f47174", "#f08a4b", "#f5b83d", "#3dd68c", "#35c6b1", "#5b8def", "#a78bfa", "#ffffff"];
const TONES = new Set(["neutral", "info", "success", "warning", "error"]);
const tone = (v: Json | undefined): string => (typeof v === "string" && TONES.has(v) ? v : "neutral");
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const round2 = (v: number) => Math.round(v * 100) / 100;

/** A round key of a pad, a round button of one icon; a ButtonGrid's tile; a patch of colour. */
export const KEY = 52, ROUND = 44, TILE_HEIGHT = 76, SWATCH = 34, SPARK_HEIGHT = 40;
/** What a button is drawn as (as the phone decides it): a round patch of its colour, a round key for a lone icon,
 *  a tall tile when it holds a column (an icon over a word), else a plain button. */
export function buttonShape(kinds: readonly string[], color: boolean): "swatch" | "icon" | "tile" | "" {
  return color ? "swatch" : kinds.length === 1 && kinds[0] === "Icon" ? "icon" : kinds.includes("Column") ? "tile" : "";
}
/** How many columns a Grid has in a place this wide: what it asked for, but no column narrower than its
 *  `minColumnWidth`; and a Grid of cards has two under 860, one under 520 unless a card holds one Stat and nothing
 *  else (numbers stay side by side), as on the web and the phone. */
export function gridColumns(asked: number, kids: readonly { type: string; children: readonly { type: string }[] }[], width: number | undefined, minColumn = 0, gap = 10): number {
  let cols = Math.max(1, Math.round(asked));
  if (!width) return cols;
  if (minColumn > 0) cols = Math.min(cols, Math.max(1, Math.floor((width + gap) / (minColumn + gap))));
  if (width <= 860 && kids.some((k) => k.type === "Card")) {
    const loneStat = kids.some((k) => k.type === "Card" && k.children.length === 1 && k.children[0]!.type === "Stat");
    cols = Math.min(cols, width <= 520 && !loneStat ? 1 : 2);
  }
  return cols;
}
const holdsWide = (n: TreeNode): boolean => WIDE_IN_CARD.includes(n.type) || n.children.some(holdsWide);

/** What a DateTimeInput takes, by what it asks for. */
export function dateShape(c: Obj): { type: "date" | "time" | "datetime"; hint: string; ok: RegExp } {
  const date = c.enableDate !== false, time = c.enableTime === true;
  return date && time ? { type: "datetime", hint: "YYYY-MM-DDTHH:MM", ok: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ }
    : time ? { type: "time", hint: "HH:MM", ok: /^\d{2}:\d{2}$/ } : { type: "date", hint: "YYYY-MM-DD", ok: /^\d{4}-\d{2}-\d{2}$/ };
}
const cutDate = (raw: string, type: "date" | "time" | "datetime") => (type === "date" ? raw.slice(0, 10) : type === "time" ? (raw.includes("T") ? raw.slice(11, 16) : raw.slice(0, 5)) : raw.slice(0, 16));

/** A slider's step, as the console picks it. */
export function sliderStep(c: Obj, min: number, max: number): number {
  return typeof c.steps === "number" && c.steps > 0 ? (max - min) / c.steps : (max - min) / 100 < 1 && Number.isInteger(min) && Number.isInteger(max) && max - min >= 10 ? 1 : (max - min) / 100;
}

/** The first day of the week where the language is spoken (0 = Sunday). */
export const weekStartOf = (lang: Lang): number => (lang === "zh-CN" ? 1 : 0);

/** A choice's options as chips: rows of as many as fit about 56 characters. */
function chipPlaces(labels: string[]): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  let x = 0, y = 0, used = 0;
  for (const l of labels) {
    const w = [...l].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0) + 4;
    if (x > 0 && used + w > 56) { x = 0; y++; used = 0; }
    out.push({ x, y });
    x++; used += w;
  }
  return out;
}

/** The app's rows. `state.surface` is the app as this screen shows it (what was typed included). */
export function appRows(state: AppState, ui: AppUi, d: AppViewDeps): AppRowsView {
  const t = d.t, rows: RowV[] = [], nodes = new Map<string, TreeNode>(), images = new Set<string>(), tiles = new Set<string>(), refresh: { url: string; every: number }[] = [], maps = new Map<string, MapView>(), canvases = new Map<string, Scene>(), charts = new Map<string, VegaChart>();
  let moving = false;
  const { root, issues } = buildTree(state.surface, appSchemas());
  const out = (): AppRowsView => ({ rows, nodes, images: [...images], tiles: [...tiles], refresh, maps, canvases, charts, moving });
  if (!root) return { ...out(), problem: issues[0]?.message ?? t("This app has nothing to show.") };

  const v = (n: TreeNode, prop: string) => state.value(n, prop);
  const a11y = (n: TreeNode): string => { const a = v(n, "@accessibility"); return isObj(a) && typeof a.label === "string" ? a.label : ""; };
  /** A value inside a list of a component's property (an option's label, a tab's title). */
  const inner = (n: TreeNode, value: Json | undefined): string => {
    if (!isObj(value) && typeof value !== "string") return show(value);
    return show(state.value({ ...n, component: { ...n.component, __v: value as Json } }, "__v"));
  };
  const picture = (url: string): string => { if (!url) return ""; const f = d.image(url); if (!f) images.add(url); return f ?? ""; };
  /** The words a button shows (what a screen reader says, and what tests click). */
  const wordsOf = (n: TreeNode): string => {
    if (n.type === "Text" || n.type === "Markdown") return show(v(n, "text"));
    if (n.type === "Icon") return a11y(n) || show(v(n, "name"));
    return n.children.map(wordsOf).filter(Boolean).join(" ");
  };

  interface Place { row: number; col: number; valign?: string; weight?: number }
  /** width: how wide this place is, where that is known; top: the top of the app or of a tab; card: inside a card;
   *  pad: a key of a pad. */
  interface Ctx { ink?: string; align?: string; inRow?: boolean; width?: number; top?: boolean; card?: boolean; pad?: boolean }
  const push = (r: RowV): number => { rows.push(r); return rows.length - 1; };
  const leaf = (key: string, kind: string, p: Place, more: Partial<RowV> = {}): number => push({ key, kind, enabled: true, row: p.row, col: p.col, ...(p.valign ? { valign: p.valign } : {}), ...(p.weight ? { weight: p.weight } : {}), ...more });
  const note = (key: string, text: string, p: Place, kindTone = ""): number => leaf(key, "note", p, { text, ...(kindTone ? { tone: kindTone } : {}) });

  /** A container: its row first, then what is inside it (each child says where it sits). */
  const box = (key: string, kind: string, p: Place, more: Partial<RowV>, fill: (at: number) => number[]): number => {
    const at = push({ key, kind, holds: true, enabled: true, row: p.row, col: p.col, ...(p.valign ? { valign: p.valign } : {}), ...(p.weight ? { weight: p.weight } : {}), ...more });
    rows[at]!.children = fill(at);
    return at;
  };

  const weightOf = (n: TreeNode): number | undefined => (typeof n.component.weight === "number" ? n.component.weight : undefined);

  /** Children side by side, with the room that is left put where `justify` says. */
  const across = (n: TreeNode, kids: TreeNode[], depth: number, justify: string, valign: string, ctx: Ctx): number[] => {
    const flexible = kids.some((k) => weightOf(k) !== undefined || (k.type === "Spacer" && k.component.size === undefined) || WIDE.has(ROW_KINDS[k.type] ?? ""));
    const list: number[] = [];
    let col = 0;
    const gapRow = (i: number) => list.push(leaf(`${n.key}#gap${i}`, "spacer", { row: 0, col: col++, weight: 1 }));
    const around = !flexible && (justify === "center" || justify === "end" || justify === "spaceAround" || justify === "spaceEvenly");
    if (around) gapRow(0);
    kids.forEach((k, i) => {
      if (i > 0 && !flexible && (justify === "spaceBetween" || justify === "spaceAround" || justify === "spaceEvenly")) gapRow(i);
      const w = weightOf(k) ?? (!flexible && justify === "stretch" ? 1 : WIDE.has(ROW_KINDS[k.type] ?? "") ? 1 : 0);
      list.push(draw(k, depth, { row: 0, col: col++, valign, ...(w ? { weight: w } : {}) }, { ...ctx, inRow: true }));
    });
    if (!flexible && (justify === "start" || justify === "center" || justify === "spaceAround" || justify === "spaceEvenly")) gapRow(kids.length);
    return list;
  };
  const down = (kids: TreeNode[], depth: number, ctx: Ctx): number[] => kids.map((k, i) => draw(k, depth, { row: i, col: 0 }, { ...ctx, inRow: false, top: false }));
  const fix = (at: number, width: number): number => { rows[at]!.cell = round2(width); return at; };
  /** A column of cards as a grid of cards (the shared rule): rows of equal columns, a wide card on two, anything
   *  that is not a card on a row of its own. */
  const flow = (n: TreeNode, depth: number, place: Place, width: number): number => {
    const gap = LOOK.gap, cols = cardColumns(width, gap), cell = (width - gap * (cols - 1)) / cols;
    const lines = cardRows(n.children.map((k) => ({ card: k.type === "Card", wide: k.type === "Card" && holdsWide(k) })), cols);
    return box(n.key, "column", place, { gap }, () => lines.map((line, y) => {
      const first = n.children[line[0]!.index]!;
      if (cols === 1 || first.type !== "Card") return draw(first, depth, { row: y, col: 0 }, { width });
      return box(`${n.key}#row${y}`, "row", { row: y, col: 0 }, { gap }, () => {
        const list = line.map((p, x) => { const w = cell * p.span + gap * (p.span - 1); return fix(draw(n.children[p.index]!, depth + 1, { row: 0, col: x, valign: "stretch" }, { width: w }), w); });
        if (line.reduce((a, p) => a + p.span, 0) < cols) list.push(leaf(`${n.key}#row${y}#rest`, "spacer", { row: 0, col: line.length, weight: 1 }));
        return list;
      });
    }));
  };
  const valignOf = (align: Json | undefined) => (align === "center" ? "center" : align === "end" ? "end" : "start");
  const alignOf = (align: Json | undefined) => (align === "center" ? "center" : align === "end" ? "end" : "");

  function draw(n: TreeNode, depth: number, p: Place, ctx: Ctx): number {
    const c = n.component, kind = ROW_KINDS[n.type];
    const place: Place = { ...p, ...(p.weight === undefined && weightOf(n) !== undefined ? { weight: weightOf(n)! } : {}) };
    if (NOT_DRAWN.desktop.includes(n.type)) return note(n.key, t("{component} can't be shown on this device yet.", { component: n.type }), place);
    if (!kind) return note(n.key, t("Unknown component: {component}", { component: n.type }), place);
    // The window nests MAX_DEPTH levels: what is inside the last one is not drawn.
    if (HOLDS.has(kind) || n.type === "Tabs" || n.type === "Accordion") {
      if (depth >= MAX_DEPTH - 1 && n.children.length) return note(n.key, t("Nested too deep to show here."), place, "warning");
    }
    nodes.set(n.key, n);
    const inside = depth + 1, label = show(v(n, "label"));
    switch (n.type) {
      case "Row": return box(n.key, "row", place, { gap: 10 }, () => across(n, n.children, inside, String(c.justify ?? "start"), valignOf(c.align), { ...ctx, width: undefined, top: false }));
      case "Column":
        if (ctx.top && ctx.width && flowsAsCards(n.children.map((k) => k.type), true)) return flow(n, inside, place, ctx.width);
        return box(n.key, "column", place, { gap: ctx.card ? 12 : LOOK.gap }, () => down(n.children, inside, { ...ctx, align: alignOf(c.align) || ctx.align }));
      case "List": return c.direction === "horizontal"
        ? box(n.key, "list", place, { gap: 8 }, () => across(n, n.children, inside, "start", valignOf(c.align), { ...ctx, width: undefined, top: false }))
        : box(n.key, "list", place, { gap: 8 }, () => down(n.children, inside, ctx));
      // A card in a card is a flat tinted panel.
      case "Card": {
        const pad = ctx.card ? 12 : LOOK.cardPadding;
        return box(n.key, "card", place, { gap: 12, ...(ctx.card ? { variant: "inner" } : {}) }, () => down(n.children, inside, { card: true, ...(ctx.width ? { width: ctx.width - 2 * pad } : {}) }));
      }
      case "Grid": {
        // A pad (a DPad): round keys in a round patch, as large as its keys, in the middle of its place.
        if (c.look === "pad") {
          return box(`${n.key}#pad`, "row", place, {}, () => [
            leaf(`${n.key}#l`, "spacer", { row: 0, col: 0, weight: 1 }),
            box(n.key, "grid", { row: 0, col: 1 }, { gap: 6, variant: "pad" }, () => n.children.map((k, i) => fix(draw(k, inside + 1, { row: Math.floor(i / 3), col: i % 3, valign: "center" }, { pad: true }), KEY))),
            leaf(`${n.key}#r`, "spacer", { row: 0, col: 2, weight: 1 }),
          ]);
        }
        const gap = num(c.gap, n.children.some((k) => k.type === "Card") ? LOOK.gap : 10), cols = gridColumns(num(c.columns, 2), n.children, ctx.width, num(c.minColumnWidth, 0), gap);
        const cell = ctx.width ? (ctx.width - gap * (cols - 1)) / cols : 0;
        return box(n.key, "grid", place, { gap }, () => n.children.map((k, i) => {
          const at = draw(k, inside, { row: Math.floor(i / cols), col: i % cols, weight: 1, valign: k.type === "Card" ? "stretch" : "" }, { card: ctx.card, ...(cell ? { width: cell } : {}) });
          return cell ? fix(at, cell) : at;
        }));
      }
      case "Tabs": {
        const tabs = Array.isArray(c.tabs) ? c.tabs.filter(isObj) : [], shown = Math.max(0, Math.min(ui.tabs.get(n.key) ?? 0, tabs.length - 1));
        const body = n.children.find((k) => k.slot === `tabs/${shown}/child`);
        return box(n.key, "column", place, { gap: 10 }, () => [
          leaf(`${n.key}#tabs`, "tabbar", { row: 0, col: 0 }, { items: tabs.map((tab, i) => ({ text: inner(n, tab.title), on: i === shown })) }),
          ...(body ? [draw(body, inside, { row: 1, col: 0 }, { top: true, ...(ctx.width ? { width: ctx.width } : {}) })] : []),
        ]);
      }
      case "Modal": {
        const trigger = n.children.find((k) => k.slot === "trigger");
        return box(n.key, "modal", place, {}, () => (trigger ? [draw(trigger, inside, { row: 0, col: 0 }, ctx)] : []));
      }
      case "Accordion": {
        const items = Array.isArray(c.items) ? c.items : [];
        return box(n.key, "column", place, { gap: 4 }, () => {
          const list: number[] = [];
          items.forEach((item, i) => {
            const open = ui.folds.get(`${n.key}#${i}`) ?? (isObj(item) && item.open === true), body = n.children.find((k) => k.slot === `items/${i}/child`);
            list.push(leaf(`${n.key}#${i}`, "fold", { row: list.length, col: 0 }, { text: isObj(item) ? inner(n, item.title) : "", on: open, value: i }));
            if (open && body) list.push(draw(body, inside, { row: list.length, col: 0 }, {}));
          });
          return list;
        });
      }
      case "Button": {
        const confirm = show(v(n, "confirm"));
        if (ui.asking.has(n.key)) return leaf(n.key, "confirm", place, { text: confirm, label: t("Yes"), unit: t("Cancel") });
        const failed = state.checks(n), color = isHex(c.color) ? c.color : "", primary = c.variant === "primary", active = v(n, "active") === true;
        const shape = ctx.pad ? "icon" : buttonShape(n.children.map((k) => k.type), !!color);
        // hint: its shape; w, h: the least it is (a round one is as high as wide).
        const size = shape === "swatch" ? SWATCH : shape === "icon" ? (primary || ctx.pad ? KEY : ROUND) : 0;
        return box(n.key, "button", place, { variant: primary ? "primary" : c.variant === "borderless" ? "borderless" : "", on: active, enabled: failed.length === 0, hint: shape,
          ...(size ? { w: size, h: size } : shape === "tile" ? { h: TILE_HEIGHT } : {}),
          flag: c.repeat === true && !confirm, step: Math.max(50, num(c.repeatMs, 250)), label: a11y(n) || wordsOf(n) || failed.join(" "), ...(color ? { color } : {}), ...(failed.length ? { note: failed.join(" ") } : {}) },
          // A patch of colour shows nothing but its colour.
          () => (shape === "swatch" ? [] : n.children.map((k, i) => draw(k, inside, { row: 0, col: i, valign: "center" }, { ink: primary ? "onAccent" : active ? "accent" : "", align: "center" }))));
      }
      case "Spacer": return typeof c.size === "number" ? leaf(n.key, "spacer", place, { w: c.size, h: c.size }) : leaf(n.key, "spacer", { ...place, weight: place.weight ?? 1 });
      case "Divider": return leaf(n.key, "divider", place, { variant: c.axis === "vertical" ? "vertical" : "" });
      case "Text": case "Markdown": {
        const variant = n.type === "Text" && typeof c.variant === "string" ? c.variant : "body", heading = /^h[1-5]$/.test(variant);
        return leaf(n.key, "text", place, { text: show(v(n, "text")), variant, plain: heading || !!ctx.ink || ctx.align === "center" || ctx.align === "end", ...(ctx.ink ? { tone: ctx.ink } : {}), ...(ctx.align ? { align: ctx.align } : {}) });
      }
      case "Image": {
        const url = show(v(n, "url")), every = num(c.refresh, 0), variant = String(c.variant ?? "mediumFeature");
        if (url && every > 0) refresh.push({ url, every: Math.max(1, every) });
        const size: Record<string, [number, number]> = { icon: [24, 24], avatar: [40, 40], smallFeature: [96, 96], mediumFeature: [0, 220], largeFeature: [0, 360], header: [0, 160] };
        const [w, h] = size[variant] ?? size.mediumFeature!, alt = show(v(n, "description")) || a11y(n);
        return leaf(n.key, "image", place, { image: picture(url), w, h, flag: variant === "avatar", variant: c.fit === "contain" || c.fit === "scaleDown" || c.fit === "none" ? "contain" : c.fit === "fill" ? "fill" : "cover",
          label: alt, text: alt || t("No picture"), ...(ctx.align ? { align: ctx.align } : {}) });
      }
      case "Icon": return leaf(n.key, "icon", place, { path: iconPath(v(n, "name")) ?? "", w: 20, label: a11y(n), ...(ctx.ink ? { tone: ctx.ink } : {}), ...(ctx.align ? { align: ctx.align } : {}) });
      case "TextField": {
        const typed = ui.typed.get(`${n.key}|value`), variant = String(c.variant ?? "shortText");
        return leaf(n.key, "field", place, { label, text: typed ?? show(v(n, "value")), hint: show(v(n, "placeholder")), variant, note: ui.touched.has(n.key) ? state.checks(n).join(" ") : "" });
      }
      case "CheckBox": return leaf(n.key, "check", place, { label, on: v(n, "value") === true });
      case "ChoicePicker": {
        const filter = ui.filters.get(n.key) ?? "", now = v(n, "value"), picked = new Set(Array.isArray(now) ? now.map(String) : typeof now === "string" ? [now] : []);
        const options = (Array.isArray(c.options) ? c.options.filter(isObj) : []).map((o) => ({ value: String(o.value), label: inner(n, o.label) })).filter((o) => !filter || o.label.toLowerCase().includes(filter.toLowerCase()));
        const chips = c.displayStyle === "chips", places = chips ? chipPlaces(options.map((o) => o.label)) : options.map((_, i) => ({ x: 0, y: i }));
        return leaf(n.key, "choice", place, { label: c.label !== undefined ? label : "", on: c.variant === "multipleSelection", variant: chips ? "chips" : "", flag: c.filterable === true, hint: filter, unit: t("Filter…"),
          note: state.checks(n).join(" "), items: options.map((o, i) => ({ text: o.label, value: o.value, on: picked.has(o.value), ...places[i]! })) });
      }
      case "Slider": {
        const min = num(v(n, "min"), 0), max = num(v(n, "max"), 100), value = num(v(n, "value"), min);
        // plain: no name, so no line over the bar; variant "warmth": a warm-to-cool bar with only the handle.
        return leaf(n.key, "slider", place, { label: label || a11y(n), min, max: Math.max(max, min), value, step: sliderStep(c, min, max) || 0, text: String(round2(value)), plain: !label,
          ...(c.track === "warmth" ? { variant: "warmth" } : {}) });
      }
      case "DateTimeInput": {
        const shape = dateShape(c);
        return leaf(n.key, "datetime", place, { label, text: ui.typed.get(`${n.key}|value`) ?? cutDate(show(v(n, "value")), shape.type), hint: shape.hint, note: ui.problems.get(n.key) ?? "" });
      }
      case "Switch": {
        if (ui.asking.has(n.key)) return leaf(n.key, "confirm", place, { text: show(v(n, "confirm")), label: t("Yes"), unit: t("Cancel") });
        const on = v(n, "value") === true, more = show(v(n, "text"));
        // With a name, the line under it says how it is (as the console's does).
        return leaf(n.key, "switch", place, { label: label || a11y(n), on, ...(c.icon !== undefined ? { path: iconPath(show(v(n, "icon"))) ?? "" } : {}),
          ...(label && (c.icon !== undefined || more) ? { note: `${on ? t("On") : t("Off")}${more ? ` · ${more}` : ""}` } : {}) });
      }
      case "Tile": {
        if (ui.asking.has(n.key)) return leaf(n.key, "confirm", place, { text: show(v(n, "confirm")), label: t("Yes"), unit: t("Cancel") });
        return leaf(n.key, "tile", place, { label, text: show(v(n, "text")), unit: show(v(n, "value")), tone: tone(v(n, "tone")), on: v(n, "active") === true, flag: c.action !== undefined,
          ...(c.icon !== undefined ? { path: iconPath(show(v(n, "icon"))) ?? "" } : {}) });
      }
      case "SegmentedControl": {
        const now = v(n, "value");
        return leaf(n.key, "segments", place, { label, items: (Array.isArray(c.options) ? c.options.filter(isObj) : []).map((o) => ({ text: inner(n, o.label), value: String(o.value), on: now === o.value })) });
      }
      case "NumberInput": {
        const min = num(c.min, -Infinity), max = num(c.max, Infinity), value = num(v(n, "value"), Number.isFinite(min) ? min : 0);
        return leaf(n.key, "number", place, { label: label || a11y(n), text: ui.typed.get(`${n.key}|value`) ?? String(value), value, min: Number.isFinite(min) ? min : -3e38, max: Number.isFinite(max) ? max : 3e38,
          step: num(c.step, 1), unit: show(v(n, "unit")), hint: t("Less"), note: t("More") });
      }
      case "Search": return leaf(n.key, "search", place, { text: ui.typed.get(`${n.key}|value`) ?? show(v(n, "value")), hint: show(v(n, "placeholder")) || t("Search…"), label: a11y(n) || t("Search"), unit: t("Clear") });
      case "Dial": {
        const min = num(c.min, 0), max = num(c.max, 100), value = num(v(n, "value"), min), g = gaugeGeometry(value, min, max, DIAL), unit = show(v(n, "unit"));
        return leaf(n.key, "dial", place, { label: label || a11y(n), text: `${value}${unit ? ` ${unit}` : ""}`, value, min, max, step: num(c.step, 1), w: DIAL, h: g.stroke, path: g.track, path2: g.value,
          items: [{ x: round2(g.knob.x), y: round2(g.knob.y) }], ...(ctx.inRow ? { align: "start" } : {}) });
      }
      case "Stat": {
        const trend = v(n, "trend"), spark = v(n, "sparkline"), nums = Array.isArray(spark) ? spark.filter((x): x is number => typeof x === "number") : [];
        // The line over the whole width of its place (where that is known), with the area under it.
        const sw = Math.max(60, Math.round(ctx.width ?? 200)), line = nums.length > 1 ? chartGeometry({ type: "sparkline", data: nums }, sw, SPARK_HEIGHT).paths[0]?.d ?? "" : "";
        const ends = line ? [...line.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)] : [];
        return leaf(n.key, "stat", place, { label: (c.label !== undefined ? label : "").toUpperCase(), text: show(v(n, "value")), unit: c.unit !== undefined ? show(v(n, "unit")) : "", tone: tone(v(n, "tone")),
          variant: trend === "up" || trend === "down" || trend === "flat" ? trend : "", hint: show(v(n, "delta")), path: line, w: sw, h: SPARK_HEIGHT,
          ...(c.icon !== undefined ? { path2: iconPath(show(v(n, "icon"))) ?? "" } : {}),
          ...(ends.length > 1 ? { items: [{ path: `${line} L ${ends.at(-1)![1]} ${SPARK_HEIGHT} L ${ends[0]![1]} ${SPARK_HEIGHT} Z` }] } : {}) });
      }
      case "Badge": return leaf(n.key, "badge", place, { text: show(v(n, "text")), tone: tone(v(n, "tone")), ...(ctx.align ? { align: ctx.align } : {}) });
      case "Progress": {
        const max = num(c.max, 100), value = Math.min(max, Math.max(0, num(v(n, "value")))), pct = `${Math.round((value / max) * 100)}%`;
        if (c.variant === "ring") { const g = ringGeometry(value, max, RING); return leaf(n.key, "ring", place, { label, text: pct, w: RING, h: g.stroke, path: g.track, path2: g.done, tone: tone(c.tone), ...(ctx.inRow ? { align: "start" } : {}) }); }
        return leaf(n.key, "progress", place, { label, text: pct, value: value / max, tone: tone(c.tone) });
      }
      case "Gauge": {
        const min = num(c.min, 0), max = num(c.max, 100), value = num(v(n, "value"), min), unit = show(v(n, "unit"));
        const segments = (Array.isArray(c.segments) ? c.segments.filter(isObj) : []).map((s) => ({ to: num(s.to), tone: tone(s.tone) })), g = gaugeGeometry(value, min, max, GAUGE, segments);
        return leaf(n.key, "gauge", place, { label, text: `${Math.round(value * 10) / 10}${unit ? ` ${unit}` : ""}`, w: GAUGE, h: g.stroke, path: g.track, path2: g.value, tone: segments.find((s) => value <= s.to)?.tone ?? "neutral",
          items: g.segments.map((s) => ({ path: s.d, tone: s.tone })), ...(ctx.inRow ? { align: "start" } : {}) });
      }
      case "Chart": return chart(n, place);
      case "Table": return table(n, place);
      case "Banner": {
        const text = show(v(n, "text")), title = show(v(n, "title"));
        if (ui.dismissed.has(n.key) || (!text && !title)) return leaf(n.key, "spacer", place);
        return leaf(n.key, "banner", place, { text, label: title, tone: tone(c.tone ?? "info"), flag: c.dismissible === true, hint: t("Dismiss") });
      }
      case "Timeline": {
        const items = timelineItems(v(n, "items"));
        return items.length ? leaf(n.key, "timeline", place, { items: items.map((it) => ({ sub: it.time, text: it.title, value: it.text, tone: tone(it.tone) })) }) : note(n.key, t("Nothing here yet."), place);
      }
      case "Avatar": {
        const name = show(v(n, "name")), size = Math.min(256, num(c.size, 40));
        return leaf(n.key, "avatar", place, { image: picture(show(v(n, "url"))), text: initials(name) || "?", label: name || t("Avatar"), w: size, ...(ctx.align ? { align: ctx.align } : {}) });
      }
      case "QRCode": {
        const value = show(v(n, "value")), size = Math.min(640, num(c.size, 180)), qr = value ? qrCode(value) : undefined;
        return leaf(n.key, "qr", place, { w: size, path: qr ? qrPath(qr, size) : "", label: t("QR code: {text}", { text: value.length > 80 ? `${value.slice(0, 80)}…` : value }),
          note: value ? t("Too long for a QR code") : t("Nothing to show"), ...(ctx.align ? { align: ctx.align } : {}) });
      }
      case "Rating": {
        const max = Math.min(10, Math.max(1, Math.round(num(c.max, 5)))), value = Math.min(max, Math.max(0, num(v(n, "value"), 0)));
        return leaf(n.key, "rating", place, { label: label || a11y(n), value, max, flag: true, path: starPath(12, 12, 10), items: Array.from({ length: max }, (_, i) => ({ on: i < Math.round(value) })) });
      }
      case "DateRange": return leaf(n.key, "range", place, { label, text: ui.typed.get(`${n.key}|start`) ?? show(v(n, "start")).slice(0, 10), unit: ui.typed.get(`${n.key}|end`) ?? show(v(n, "end")).slice(0, 10), hint: "YYYY-MM-DD", note: ui.problems.get(n.key) ?? "" });
      case "ColorPicker": {
        const value = show(v(n, "value")), now = isHex(value) ? value.toLowerCase() : "#ffffff", stroke = 16;
        const swatches = (Array.isArray(c.swatches) ? c.swatches.filter(isHex) : []).slice(0, 24), list = swatches.length ? swatches : SWATCHES;
        return leaf(n.key, "color", place, { label: label || a11y(n) || t("Colour"), text: ui.typed.get(`${n.key}|value`) ?? value, color: now, w: HUE, h: stroke,
          items: [...hueRing(HUE, stroke).map((a) => ({ kind: "arc", path: a.d, color: a.color })), ...list.map((s, i) => ({ kind: "swatch", text: s, color: s, on: s.toLowerCase() === now, x: i % 6, y: Math.floor(i / 6) }))] });
      }
      case "Calendar": return calendar(n, place);
      case "FilePicker": {
        const f = ui.files.get(n.key), camera = c.source === "camera";
        const status = f ? (f.phase === "sending" ? t("Sending {name}…", { name: f.name }) : f.phase === "done" ? t("{name} sent", { name: f.name }) : f.error || t("{name} could not be sent", { name: f.name })) : camera ? t("This computer takes no photo here: choose a picture file instead.") : "";
        return leaf(n.key, "file", place, { text: label || t("Choose a file"), enabled: f?.phase !== "sending", note: status, tone: f?.phase === "error" ? "error" : "" });
      }
      case "Map": return map(n, place);
      case "Canvas": return canvas(n, place);
      // A chart is the Canvas its spec comes to (design §4.11), with the mark that was touched saying what it is.
      case "VegaChart": { const chart = vegaChart(v(n, "spec"), { height: v(n, "height"), active: ui.charts.get(n.key) }); charts.set(n.key, chart); return canvas(n, place, chart); }
      case "Video": case "AudioPlayer": {
        const url = show(v(n, "url")), web = /^https?:\/\//i.test(url), about = show(v(n, "description"));
        const name = about || (web ? decodeURIComponent(url.split(/[?#]/)[0]!.split("/").pop() ?? "") : "") || (n.type === "Video" ? t("Video") : t("Sound"));
        return leaf(n.key, "media", place, { text: name, label: t("Open with the system player"), enabled: web, note: !url ? t("Nothing to play") : web ? "" : t("It can't be played in this window. Open the app in the web console or on the phone.") });
      }
    }
    return note(n.key, t("Unknown component: {component}", { component: n.type }), place);
  }

  function chart(n: TreeNode, place: Place): number {
    const c = n.component, type = String(c.type) as ChartType, height = num(c.height, type === "sparkline" ? 40 : 200), width = type === "pie" ? Math.min(height, CHART_WIDTH) : CHART_WIDTH;
    const series = Array.isArray(c.series) ? c.series.filter(isObj).map((s) => ({ key: String(s.key), ...(s.label !== undefined ? { label: show(state.value({ ...n, component: { ...n.component, __v: s.label as Json } }, "__v")) } : {}) })) : undefined;
    const g = chartGeometry({ type, data: v(n, "data"), ...(typeof c.x === "string" ? { x: c.x } : {}), ...(series ? { series } : {}) }, width, height);
    const empty = !g.paths.length && !g.bars.length && !g.points.length && !g.slices.length, title = show(v(n, "title")), col = (i: number) => SERIES[i % SERIES.length]!;
    const legend = type === "pie" ? g.slices.map((s) => ({ i: s.series, label: s.label })) : g.series.length > 1 ? g.series.map((s) => ({ i: s.index, label: s.label })) : [];
    const items: ItemV[] = empty ? [] : [
      ...g.yTicks.flatMap((tk) => [{ kind: "grid", x: g.plot.x, y: round2(tk.at), w: g.plot.width }, { kind: "ytick", x: g.plot.x - 6, y: round2(tk.at), text: tk.label }]),
      ...g.xTicks.map((tk) => ({ kind: "xtick", x: round2(tk.at), y: g.plot.y + g.plot.height + 3, text: tk.label, sub: tk.at > g.plot.x + g.plot.width - 12 ? "end" : "middle" })),
      ...g.bars.map((b) => ({ kind: "bar", x: round2(b.x), y: round2(b.y), w: round2(b.width), h: round2(b.height), color: col(b.series) })),
      ...g.paths.map((p) => ({ kind: "path", path: p.d, on: p.fill, color: col(p.series) })),
      ...(type !== "sparkline" ? g.points.map((p) => ({ kind: "point", x: round2(p.x), y: round2(p.y), w: type === "scatter" ? 4 : 3, color: col(p.series) })) : []),
      ...g.slices.map((s) => ({ kind: "slice", path: s.d, color: col(s.series) })),
      ...legend.map((l) => ({ kind: "legend", text: l.label, color: col(l.i) })),
    ];
    return leaf(n.key, "chart", place, { label: title, hint: title || type, w: width, h: height, note: empty ? t("No data yet") : "", flag: legend.length > 0, items });
  }

  function table(n: TreeNode, place: Place): number {
    const c = n.component, sort = ui.sorts.get(n.key);
    const columns = (Array.isArray(c.columns) ? c.columns.filter(isObj) : []).map((col): Obj & { key: string; label: string } => ({ ...col, key: String(col.key), label: col.label !== undefined ? inner(n, col.label) : String(col.key) }));
    const all = v(n, "rows"), list = (Array.isArray(all) ? all : []).map((row, index) => ({ row, index }));
    if (sort) list.sort((a, b) => {
      const x = isObj(a.row) ? a.row[sort.key] : undefined, y = isObj(b.row) ? b.row[sort.key] : undefined;
      const diff = typeof x === "number" && typeof y === "number" ? x - y : show(x).localeCompare(show(y), undefined, { numeric: true });
      return sort.down ? -diff : diff;
    });
    if (!list.length) return leaf(n.key, "table", place, { note: show(v(n, "empty")) || t("Nothing here yet.") });
    const alignOfCol = (col: Obj) => (col.align === "end" || (col.align === undefined && col.kind === "number") ? "end" : col.align === "center" ? "center" : "start");
    const items: ItemV[] = columns.map((col, x) => ({ kind: "head", text: col.label, value: sort?.key === col.key ? (sort.down ? " ▼" : " ▲") : "", on: col.sortable === true, sub: alignOfCol(col), x, y: 0 }));
    list.slice(0, TABLE_ROWS).forEach(({ row, index }, y) => columns.forEach((col, x) => {
      const value = isObj(row) ? row[col.key] : undefined;
      if (col.kind === "badge") items.push({ kind: "badge", text: value === undefined || value === null ? "" : show(value), tone: tone(isObj(col.tones) ? col.tones[show(value)] : undefined), sub: alignOfCol(col), x, y: y + 1, h: index });
      else if (col.kind === "progress") { const max = num(col.max, 100); items.push({ kind: "progress", w: Math.min(max, Math.max(0, num(value))) / max, x, y: y + 1, h: index }); }
      else items.push({ kind: "text", text: col.kind === "number" && typeof value === "number" ? grouped(value) : show(value), sub: alignOfCol(col), x, y: y + 1, h: index });
    }));
    return leaf(n.key, "table", place, { items, flag: c.action !== undefined, hint: list.length > TABLE_ROWS ? t("{n} more rows are not shown here.", { n: list.length - TABLE_ROWS }) : "" });
  }

  function calendar(n: TreeNode, place: Place): number {
    const shown = monthOf(v(n, "month")) ?? ui.months.get(n.key) ?? monthOf(d.today)!, first = weekStartOf(d.lang);
    const marks = calendarMarks(v(n, "marks")), utc = (date: Date, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(d.lang, { ...o, timeZone: "UTC" }).format(date);
    const items: ItemV[] = weekdayOrder(first).map((w, x) => ({ kind: "wd", text: utc(new Date(Date.UTC(2023, 0, 1 + w)), { weekday: "short" }), x, y: 0 })); // 1 January 2023 was a Sunday
    calendarWeeks(shown.year, shown.month, first).forEach((week, y) => week.forEach((day, x) => {
      const mark = marks.get(day.date);
      items.push({ kind: "day", text: String(day.day), value: day.date, on: day.inMonth, tone: mark ? tone(mark.tone) === "neutral" ? "info" : tone(mark.tone) : "", sub: mark ? (mark.count > 1 ? String(mark.count) : mark.label) : "", h: day.date === d.today ? 1 : 0, x, y: y + 1 });
    }));
    return leaf(n.key, "calendar", place, { text: utc(new Date(Date.UTC(shown.year, shown.month - 1, 1)), { year: "numeric", month: "long" }), hint: t("Previous month"), unit: t("Next month"), flag: n.component.action !== undefined, items });
  }

  function map(n: TreeNode, place: Place): number {
    const c = n.component, height = Math.min(900, num(c.height, 280)), source = state.doc.tiles ?? { url: OSM_TILES, credit: OSM_CREDIT };
    const view = mapView({ center: v(n, "center"), zoom: v(n, "zoom"), markers: v(n, "markers"), route: v(n, "route") }, MAP_WIDTH, height);
    maps.set(n.key, view);
    const items: ItemV[] = view.tiles.map((tl) => { const url = tileUrl(source.url, tl), file = d.tile(url); if (!file) tiles.add(url); return { kind: "tile", x: tl.left, y: tl.top, w: TILE, image: file ?? "" }; });
    for (const m of view.markers) items.push({ kind: "pin", path: pinPath(m.x, m.y), text: m.label, tone: tone(m.tone), x: m.x, y: m.y, h: m.index });
    return leaf(n.key, "map", place, { label: a11y(n) || t("Map"), w: MAP_WIDTH, h: height, path: view.route, hint: source.credit, unit: t("Open in a maps app"), flag: c.action !== undefined, items });
  }

  /** A Canvas: the scene as an SVG document, which the window draws as a picture (the P4 spike: no slower than
   *  one Path a node, texts in the window's own font, and all of SVG's painting for nothing more to build). */
  function canvas(n: TreeNode, place: Place, chart?: VegaChart): number {
    const c = chart ? vegaCanvas(chart) : n.component, box = viewBoxOf(c.viewBox) ?? [0, 0, 100, 100], now = d.now ?? Date.now();
    const input = { viewBox: c.viewBox, nodes: chart ? (chart.nodes as Json) : v(n, "nodes"), defs: c.defs }, palette = CANVAS_PALETTE[d.dark === false ? "light" : "dark"];
    const key = JSON.stringify(input) + (d.dark === false ? "L" : "D");
    let kept = ui.canvases.get(n.key);
    if (!kept || kept.key !== key) {
      const scene = canvasScene(input, palette), tween = kept?.tween ?? new Tween();
      tween.set(scene, transitionOf(c.transition), now);
      kept = { key, scene, tween };
      ui.canvases.set(n.key, kept);
    }
    const shown = kept.tween.frame(now) ?? kept.scene;
    if (kept.tween.moving(now)) moving = true;
    canvases.set(n.key, kept.scene);
    // Only a file this process fetched is ever named in the document; what is not here yet is left out.
    const svg = sceneSvg(shown, { ...(d.font ? { font: d.font } : {}), href: (url) => picture(url) });
    const texts: string[] = [], walk = (list: SceneNode[]): void => { for (const k of list) { if (k.type === "g") walk(k.children); else if (k.type === "text" && k.text.trim()) texts.push(k.text.trim()); } };
    walk(kept.scene.nodes);
    const drags = isObj(c.pointer) || c.onDragStart !== undefined || c.onDrag !== undefined || c.onDragEnd !== undefined;
    return leaf(n.key, "canvas", place, { text: svg, plain: true, label: a11y(n) || (chart ? chart.label : texts.join(" · ")) || t("Drawing"), w: box[2], h: box[3], min: box[0], step: box[1], max: typeof c.width === "number" ? c.width : 0,
      value: CANVAS_MAX_HEIGHT, flag: drags || c.onTap !== undefined || c.onLongPress !== undefined });
  }

  // A Modal that is open: what it holds instead of the page, under a way back.
  const opened = ui.modal ? find(root, ui.modal) : undefined, content = opened?.children.find((k) => k.slot === "content");
  if (opened && content) {
    nodes.set(opened.key, opened);
    box("#modal", "column", { row: 0, col: 0 }, { gap: 12 }, () => [leaf(`${opened.key}#close`, "close", { row: 0, col: 0 }, { text: t("Back") }), draw(content, 1, { row: 1, col: 0 }, d.width ? { width: d.width } : {})]);
  } else draw(root, 0, { row: 0, col: 0 }, { top: true, ...(d.width ? { width: d.width } : {}) });
  return out();
}

function find(n: TreeNode, key: string): TreeNode | undefined {
  if (n.key === key) return n;
  for (const k of n.children) { const f = find(k, key); if (f) return f; }
  return undefined;
}
