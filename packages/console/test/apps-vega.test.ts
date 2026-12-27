// Charts written as Vega-Lite and drawn without Vega (docs/design/apps.md §4.11). The first part holds our own
// working-out of a spec against the real Vega's, which is here for these tests only: the same spec, the same size of
// plot, and then the scales' domains, the ticks and every mark's place have to be the same.
import { describe, expect, test } from "bun:test";
import * as vega from "vega";
import * as vl from "vega-lite";
import { MAX_CANVAS_NODES, canvasScene, hitTest, type Palette } from "../src/app/apps-canvas.ts";
import { VEGA_CATALOG_ID, VEGA_HEIGHT, VEGA_WIDTH, checkVega, vegaCanvas, vegaChart, vegaTap, vegaTouch, type VegaCell } from "../src/app/apps-vega.ts";
import { COMPONENT_NAMES, SUPPORTED_CATALOG_IDS, VEGA_CATALOG, checkApp, checkCanvas } from "../src/app/apps-catalog.ts";
import { aggregate, binParams, formatNumber, formatTime, nice, passes, ticks, timeFloor, timeParts, timeTicks, timeUnitFormat } from "../src/app/apps-vega-data.ts";
import type { Json, Obj } from "../src/app/apps-model.ts";

const PALETTE: Palette = { fg: "#111111", neutral: "#888888", info: "#0000ff", success: "#00aa00", warning: "#ffaa00", error: "#ff0000" };

// Sales of three products in four regions over twelve months, the same every run.
const SALES: Obj[] = [];
{
  let seed = 7;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let m = 0; m < 12; m++) for (const product of ["Tea", "Coffee", "Cocoa"]) for (const region of ["North", "South", "East", "West"])
    SALES.push({ date: `2024-${String(m + 1).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 27)).padStart(2, "0")}T12:00:00`, month: m + 1, product, region, units: Math.round(20 + rnd() * 180), price: Math.round((2 + rnd() * 8) * 100) / 100, margin: Math.round((rnd() - 0.3) * 100) });
}
const data = { values: SALES as Json };

type Item = Record<string, number | string>;
interface Theirs { scales: Record<string, { type: string; domain: unknown[]; bandwidth?: number; ticks?: (count: number) => number[] }>; marks: Record<string, Item[]> }
/** What Vega makes of a spec whose plot is `width` by `height`. */
async function theirs(spec: Obj, width: number, height: number): Promise<Theirs> {
  const view = new vega.View(vega.parse(vl.compile({ ...spec, width, height, autosize: "none" } as never).spec), { renderer: "none" });
  await view.runAsync();
  const scales: Theirs["scales"] = {};
  for (const name of ["x", "y"]) {
    let s: { type: string; domain(): unknown[]; bandwidth?(): number; ticks?(n: number): number[] } & ((v: unknown) => number);
    try { s = view.scale(name) as never; } catch { continue; }
    scales[name] = { type: s.type, domain: s.domain().map((v) => (v instanceof Date ? v.getTime() : v)), ...(s.bandwidth ? { bandwidth: s.bandwidth() } : {}), ...(s.ticks ? { ticks: (count: number) => s.ticks!(count).map((v) => s(v)) } : {}) };
  }
  const marks: Theirs["marks"] = {};
  const walk = (it: { marktype?: string; role?: string; items?: never[] }): void => {
    if (it.marktype && it.marktype !== "group" && it.role === "mark") (marks[it.marktype] ??= []).push(...(it.items as unknown as Item[]));
    for (const c of it.items ?? []) walk(c);
  };
  walk((view.scenegraph() as unknown as { root: never }).root);
  return { scales, marks };
}
const near = (a: unknown, b: unknown, by = 0.02): boolean => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= by;
function same(mine: Item[], vegas: Item[], keys: string[], what: string): void {
  expect(`${what}: ${mine.length}`).toBe(`${what}: ${vegas.length}`);
  const order = (list: Item[]): Item[] => [...list].sort((p, q) => { for (const k of keys) { const d = Math.round(Number(p[k]) * 10) - Math.round(Number(q[k]) * 10); if (d) return d; } return 0; });
  const a = order(mine), b = order(vegas);
  for (let i = 0; i < a.length; i++) for (const k of keys) if (!near(a[i]![k], b[i]![k], 0.06)) throw new Error(`${what} ${i}: ${k} is ${String(a[i]![k])} here and ${String(b[i]![k])} in Vega (${JSON.stringify(a[i])} / ${JSON.stringify(keys.map((x) => b[i]![x]))})`);
}
/** Our chart against Vega's: one plot (or a facet's plots, which are alike). */
async function against(spec: Obj, o: { height?: number } = {}): Promise<VegaCell[]> {
  const chart = vegaChart(spec as Json, { height: o.height ?? 290 });
  expect(chart.error).toBeUndefined();
  const cell = chart.cells[0]!, t = await theirs(spec, cell.plot.width, cell.plot.height);
  for (const axis of ["x", "y"] as const) {
    const mine = cell[axis], vs = t.scales[axis];
    if (!mine || !vs) { expect(`${axis}: ${!!mine}`).toBe(`${axis}: ${!!vs}`); continue; }
    expect(`${axis} ${mine.kind}`).toBe(`${axis} ${vs.type}`);
    if (mine.kind === "linear" || mine.kind === "time") { for (let i = 0; i < 2; i++) if (!near(mine.domain[i], vs.domain[i], 1e-6)) throw new Error(`${axis} domain: ${JSON.stringify(mine.domain)} here, ${JSON.stringify(vs.domain)} in Vega`); }
    else expect(mine.domain.map(String)).toEqual(vs.domain.map(String));
    if (vs.bandwidth !== undefined && mine.kind === "band") expect(near(mine.bandwidth, vs.bandwidth, 0.02)).toBe(true);
    if (mine.kind === "linear") {
      // As many ticks as Vega-Lite asks for (one for every 40 of the axis); along the bottom fewer, when their labels
      // would run into each other: then they are Vega's ticks for that smaller number.
      const size = axis === "x" ? cell.plot.width : cell.plot.height, counts = [Math.ceil(size / 40)];
      if (axis === "x") while (counts[counts.length - 1]! > 2) counts.push(Math.max(2, Math.floor(counts[counts.length - 1]! * 0.7)));
      const fits = counts.some((c) => { const v = vs.ticks!(c); return v.length === mine.ticks.length && v.every((x, i) => near(x, mine.ticks[i], 0.02)); });
      if (!fits) throw new Error(`${axis} ticks: ${JSON.stringify(mine.ticks)} here, ${JSON.stringify(vs.ticks!(counts[0]!))} in Vega`);
    }
  }
  const all = (mark: string): Item[] => chart.cells.flatMap((c) => c.marks.filter((m) => m.mark === mark).flatMap((m) => m.items));
  const rects = [...all("bar"), ...all("rect"), ...all("tick")];
  if (rects.length || t.marks.rect) same(rects, t.marks.rect ?? [], ["x", "y", "width", "height"], "rect");
  const dots = [...all("point"), ...all("circle")];
  if (dots.length || t.marks.symbol) same(dots, t.marks.symbol ?? [], ["x", "y", "size"], "symbol");
  if (all("line").length || t.marks.line) same(all("line"), t.marks.line ?? [], ["x", "y"], "line");
  if (all("area").length || t.marks.area) same(all("area"), t.marks.area ?? [], ["x", "y", "y2"], "area");
  // Vega draws a rule at a fixed value once for every row; one is enough.
  const once = (list: Item[]): Item[] => [...new Map(list.map((i) => [JSON.stringify(i), i])).values()];
  if (all("rule").length || t.marks.rule) same(all("rule"), once((t.marks.rule ?? []).map((r) => ({ x: Math.min(Number(r.x), Number(r.x2 ?? r.x)), x2: Math.max(Number(r.x), Number(r.x2 ?? r.x)), y: Math.min(Number(r.y), Number(r.y2 ?? r.y)), y2: Math.max(Number(r.y), Number(r.y2 ?? r.y)) }))), ["x", "y", "x2", "y2"], "rule");
  if (all("text").length || t.marks.text) { same(all("text"), (t.marks.text ?? []).map((i) => ({ ...i, x: Number(i.x) + Number(i.dx ?? 0), y: Number(i.y) + Number(i.dy ?? 0) })), ["x", "y"], "text"); // Numbers are written with their thousands apart here ("4,682"), which Vega does only when a format says so.
  expect(all("text").map((i) => String(i.text).replace(/(\d),(?=\d{3})/g, "$1")).sort()).toEqual((t.marks.text ?? []).map((i) => String(i.text)).sort()); }
  if (all("arc").length || t.marks.arc) same(all("arc"), (t.marks.arc ?? []).map((a) => ({ startAngle: Math.min(Number(a.startAngle), Number(a.endAngle)), endAngle: Math.max(Number(a.startAngle), Number(a.endAngle)) })), ["startAngle", "endAngle"], "arc");
  return chart.cells;
}
const q = (field: string, more: Obj = {}): Obj => ({ field, type: "quantitative", ...more });
const n = (field: string, more: Obj = {}): Obj => ({ field, type: "nominal", ...more });

describe("the same as Vega", () => {
  test("bars: a sum for each name", async () => { await against({ data, mark: "bar", encoding: { x: n("product"), y: q("units", { aggregate: "sum" }) } }); });
  test("bars lying down, sorted by their length", async () => { await against({ data, mark: "bar", encoding: { y: n("region", { sort: "-x" }), x: q("units", { aggregate: "mean" }) } }); });
  test("bars stacked by colour", async () => { await against({ data, mark: "bar", encoding: { x: n("region"), y: q("units", { aggregate: "sum" }), color: n("product") } }); });
  test("bars stacked to a whole", async () => { await against({ data, mark: "bar", encoding: { x: n("region"), y: q("units", { aggregate: "sum", stack: "normalize" }), color: n("product") } }); });
  test("bars next to each other (xOffset)", async () => { await against({ data, mark: "bar", encoding: { x: n("region"), xOffset: { field: "product" }, y: q("units", { aggregate: "sum" }), color: n("product") } }); });
  test("bars under zero", async () => { await against({ data, mark: "bar", encoding: { x: n("region"), y: q("margin", { aggregate: "sum" }) } }); });
  test("a histogram (bin and count)", async () => { await against({ data, mark: "bar", encoding: { x: q("units", { bin: true }), y: { aggregate: "count" } } }); });
  test("a histogram with bins of its own", async () => { await against({ data, mark: "bar", encoding: { x: q("price", { bin: { maxbins: 20 } }), y: { aggregate: "count" } } }); });
  test("bars by month of a date", async () => { await against({ data, mark: "bar", encoding: { x: { field: "date", timeUnit: "yearmonth", type: "temporal" }, y: q("units", { aggregate: "sum" }) } }); });
  test("bars by month as names", async () => { await against({ data, mark: "bar", encoding: { x: { field: "date", timeUnit: "month", type: "ordinal" }, y: q("units", { aggregate: "sum" }) } }); });
  test("a line over time", async () => { await against({ data, mark: "line", encoding: { x: { field: "date", timeUnit: "yearmonth", type: "temporal" }, y: q("units", { aggregate: "sum" }) } }); });
  test("lines by colour", async () => { await against({ data, mark: "line", encoding: { x: { field: "month", type: "ordinal" }, y: q("units", { aggregate: "mean" }), color: n("product") } }); });
  test("a line that does not start at zero", async () => { await against({ data, mark: "line", encoding: { x: q("month"), y: q("price", { aggregate: "mean", scale: { zero: false } }) } }); });
  test("an area, stacked", async () => { await against({ data, mark: "area", encoding: { x: { field: "month", type: "ordinal" }, y: q("units", { aggregate: "sum" }), color: n("product") } }); });
  test("an area over time", async () => { await against({ data, mark: "area", encoding: { x: { field: "date", timeUnit: "yearmonth", type: "temporal" }, y: q("units", { aggregate: "sum" }) } }); });
  test("points", async () => { await against({ data, mark: "point", encoding: { x: q("price"), y: q("units") } }); });
  test("points with a domain of their own", async () => { await against({ data, mark: "circle", encoding: { x: q("price", { scale: { domain: [0, 20] } }), y: q("units", { scale: { zero: false, nice: false } }) } }); });
  test("bubbles (size)", async () => { await against({ data, mark: "point", encoding: { x: n("region"), y: q("price", { aggregate: "mean" }), size: q("units", { aggregate: "sum" }) } }); });
  test("a heat map (rect)", async () => { await against({ data, mark: "rect", encoding: { x: { field: "month", type: "ordinal" }, y: n("product"), color: q("units", { aggregate: "sum" }) } }); });
  test("a pie and a ring (arc)", async () => {
    await against({ data, mark: "arc", encoding: { theta: q("units", { aggregate: "sum" }), color: n("product") } });
    await against({ data, mark: { type: "arc", innerRadius: 40 }, encoding: { theta: q("units", { aggregate: "sum" }), color: n("region") } });
  });
  test("ticks", async () => { await against({ data, mark: "tick", encoding: { x: q("units"), y: n("product") } }); });
  test("a rule at a value, over bars (layer)", async () => {
    await against({ data, layer: [{ mark: "bar", encoding: { x: n("region"), y: q("units", { aggregate: "mean" }) } }, { mark: "rule", encoding: { y: { datum: 120 } } }] });
  });
  test("names on bars (layer, text)", async () => {
    await against({ data, encoding: { x: n("product"), y: q("units", { aggregate: "sum" }) }, layer: [{ mark: "bar" }, { mark: { type: "text", dy: -6 }, encoding: { text: q("units", { aggregate: "sum" }) } }] });
  });
  test("a filter, an aggregate and a fold before the marks", async () => {
    await against({ data, transform: [{ filter: { field: "region", oneOf: ["North", "South"] } }, { filter: { and: [{ field: "units", gte: 50 }, { not: { field: "product", equal: "Cocoa" } }] } }], mark: "bar", encoding: { x: n("product"), y: q("units", { aggregate: "sum" }), color: n("region") } });
    await against({ data, transform: [{ aggregate: [{ op: "sum", field: "units", as: "total" }, { op: "mean", field: "price", as: "avg" }], groupby: ["product"] }], mark: "bar", encoding: { x: n("product"), y: q("total") } });
    await against({ data, transform: [{ fold: ["units", "margin"], as: ["what", "amount"] }], mark: "bar", encoding: { x: n("what"), y: q("amount", { aggregate: "sum" }) } });
    await against({ data, transform: [{ timeUnit: "month", field: "date", as: "m" }, { bin: { step: 50 }, field: "units", as: "b" }], mark: "point", encoding: { x: { field: "m", type: "temporal" }, y: q("b") } });
  });
  test("fields inside a row's objects (a.x)", async () => {
    const nested = { values: [{ a: { x: 1, y: 2 }, k: { n: "p" } }, { a: { x: 3, y: 5 }, k: { n: "q" } }, { a: { x: 4, y: 1 }, k: { n: "p" } }] };
    const cells = await against({ data: nested, mark: "point", encoding: { x: q("a.x"), y: q("a.y"), color: n("k.n") } });
    expect(cells[0]!.marks[0]!.items.length).toBe(3);
    await against({ data: nested, mark: "bar", encoding: { x: n("k.n"), y: q("a.y", { aggregate: "sum" }) } });
  });
  test("a fixed place on an axis (value)", async () => {
    const cells = await against({ data, mark: "point", encoding: { x: { value: 25 }, y: q("units") } });
    expect(cells[0]!.marks[0]!.items.length).toBe((data.values as Json[]).length);
    expect(new Set(cells[0]!.marks[0]!.items.map((i) => i.x))).toEqual(new Set([25]));
    const rule = vegaChart({ data, layer: [{ mark: "bar", encoding: { x: n("region"), y: q("units", { aggregate: "sum" }) } }, { mark: "rule", encoding: { y: { value: 40 } } }] } as never, {}).cells[0]!;
    expect(rule.marks[1]!.items).toMatchObject([{ x: 0, x2: rule.plot.width, y: 40, y2: 40 }]);
    const span = vegaChart({ data, mark: "rect", encoding: { x: { value: 10 }, x2: { value: "width" }, y: n("region") } } as never, {}).cells[0]!;
    expect(span.marks[0]!.items[0]).toMatchObject({ x: 10, width: span.plot.width - 10 });
  });
  test("a facet's plots", async () => {
    const cells = await against({ data, mark: "bar", encoding: { x: n("product"), y: q("units", { aggregate: "sum" }), column: n("region") } }, { height: 200 });
    expect(cells.map((c) => c.facet)).toEqual(["East", "North", "South", "West"]);
    expect(new Set(cells.map((c) => `${c.plot.width}x${c.plot.height}`)).size).toBe(1);
    expect(new Set(cells.map((c) => JSON.stringify(c.y))).size).toBe(1);   // one scale for all of them
  });
});

// d3's own helpers are what Vega draws its axes with: ours against them, for what an axis and a tooltip show.
describe("numbers, times and bins the way d3 and Vega have them", () => {
  test("valid counts what is not missing, numbers or not", () => {
    expect(aggregate("valid", ["Tea", "Coffee", null, undefined, "", NaN, 0])).toBe(4);
    expect(aggregate("missing", ["Tea", null, undefined])).toBe(2);
  });
  test("ticks and nice ends", () => {
    for (const [a, b, c] of [[0, 1, 10], [0, 5233, 7], [-37, 412, 5], [0.001, 0.009, 4], [3, 3, 5], [100, 0, 6]] as const) {
      const scale = (vega as unknown as { scale(n: string): () => { domain(d: number[]): { ticks(n: number): number[]; nice(n: number): { domain(): number[] } } } }).scale("linear")();
      expect(ticks(Math.min(a, b), Math.max(a, b), c)).toEqual(scale.domain([Math.min(a, b), Math.max(a, b)]).ticks(c));
      if (a < b) expect(nice(a, b, c)).toEqual(scale.domain([a, b]).nice(c).domain() as [number, number]);
    }
  });
  test("a number's format", () => {
    const f = (vega as unknown as { defaultLocale(): { format(s: string): (v: number) => string } }).defaultLocale().format;
    for (const spec of [",.0f", ".1f", ".0%", ".2%", ",d", "d", ".2s", "$,.2f", "+.1f", ".3~f", "~s"]) for (const v of [0, 1, -1, 0.1234, 12.5, 1234.5678, 1234567, -0.004])
      expect(`${spec} ${v}: ${formatNumber(v, spec)}`).toBe(`${spec} ${v}: ${f(spec)(v)}`);
    expect(formatNumber(1234.5)).toBe("1,234.5");
    expect(formatNumber(0.30000000000000004)).toBe("0.3");
  });
  test("a time's format and its units", () => {
    const tf = (vega as unknown as { defaultLocale(): { timeFormat(s: string): (d: Date) => string } }).defaultLocale().timeFormat;
    const when = new Date(2024, 2, 5, 14, 7, 9).getTime();
    for (const spec of ["%Y-%m-%d", "%b %d, %Y", "%B %-d", "%H:%M:%S", "%I:%M %p", "%a %e", "%A", "%y/%j", "Q%q %Y", "100%%"]) expect(`${spec}: ${formatTime(when, spec)}`).toBe(`${spec}: ${tf(spec)(new Date(when))}`);
    expect(timeParts("yearmonthdate")).toEqual(["year", "month", "date"]);
    expect(timeParts("hoursminutes")).toEqual(["hours", "minutes"]);
    expect(timeParts("week")).toBeUndefined();
    expect(timeParts("utcyear")).toBeUndefined();
    expect(new Date(timeFloor(when, ["year", "month"])).toString()).toBe(new Date(2024, 2, 1).toString());
    // What a unit leaves out is the same for every row: Vega's 2012.
    expect(new Date(timeFloor(when, ["month"])).toString()).toBe(new Date(2012, 2, 1).toString());
    expect(formatTime(when, timeUnitFormat(["year", "month"]))).toBe("Mar 2024");
    const time = (vega as unknown as { scale(n: string): () => { domain(d: Date[]): { ticks(n: number): Date[] } } }).scale("time");
    for (const [a, b, count] of [[new Date(2024, 0, 1), new Date(2024, 11, 31), 6], [new Date(2024, 0, 1), new Date(2024, 0, 9), 8], [new Date(2020, 5, 1), new Date(2026, 5, 1), 5], [new Date(2024, 2, 5, 8), new Date(2024, 2, 5, 20), 6], [new Date(2024, 2, 5, 8, 0), new Date(2024, 2, 5, 8, 40), 4]] as const)
      expect(timeTicks(a.getTime(), b.getTime(), count)).toEqual(time().domain([a, b]).ticks(count).map((d) => d.getTime()));
  });
  test("bins", () => {
    const bin = (vega as unknown as { bin(o: Obj): { start: number; stop: number; step: number } }).bin;
    for (const [lo, hi, maxbins] of [[20, 200, 10], [2.03, 9.97, 20], [0, 1, 5], [-50, 70, 8]] as const) expect(binParams(lo, hi, { maxbins })).toEqual((({ start, stop, step }) => ({ start, stop, step }))(bin({ extent: [lo, hi], maxbins })));
    expect(binParams(0, 95, { step: 25 })).toEqual({ start: 0, stop: 100, step: 25 });
  });
  test("a filter's predicates", () => {
    const row = { kind: "a", n: 5, when: "2024-03-05T10:00:00", none: null };
    const yes: Json[] = [{ field: "kind", equal: "a" }, { field: "n", gte: 5 }, { field: "n", lt: 6 }, { field: "n", range: [0, 5] }, { field: "kind", oneOf: ["a", "b"] }, { field: "n", valid: true }, { not: { field: "kind", equal: "b" } },
      { and: [{ field: "n", gt: 1 }, { field: "kind", equal: "a" }] }, { or: [{ field: "n", gt: 100 }, { field: "kind", equal: "a" }] }, { field: "when", timeUnit: "month", equal: 3 }, { field: "when", timeUnit: "day", equal: 2 }, { field: "when", timeUnit: "hours", range: [9, 11] }, { field: "when", timeUnit: "year", gt: 2023 }, { field: "when", gte: "2024-01-01" }];
    const no: Json[] = [{ field: "kind", equal: "b" }, { field: "n", gt: 5 }, { field: "n", range: [6, 9] }, { field: "kind", oneOf: ["x"] }, { field: "none", valid: true }, { field: "gone", equal: 1 }, { and: [{ field: "n", gt: 1 }, { field: "kind", equal: "b" }] }];
    for (const p of yes) expect(`${JSON.stringify(p)} ${passes(row, p)}`).toBe(`${JSON.stringify(p)} true`);
    for (const p of no) expect(`${JSON.stringify(p)} ${passes(row, p)}`).toBe(`${JSON.stringify(p)} false`);
  });
});

const bars: Obj = { data: { values: [{ k: "a", v: 3 }, { k: "b", v: 5 }] }, mark: "bar", encoding: { x: n("k"), y: q("v") } };
const texts = (nodes: Json[]): string[] => nodes.flatMap((x) => (isNode(x) ? [...(typeof x.text === "string" ? [x.text] : []), ...(Array.isArray(x.children) ? texts(x.children) : [])] : []));
const isNode = (v: Json): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

describe("what is outside the subset is refused, by its place in the spec", () => {
  const refused: [string, Obj, string, RegExp][] = [
    ["an expression worked out", { ...bars, transform: [{ calculate: "datum.v * 2", as: "w" }] }, "/transform/0/calculate", /expressions are not run/],
    ["a filter as an expression", { ...bars, transform: [{ filter: "datum.v > 3" }] }, "/transform/0/filter", /write the filter as an object/],
    ["a filter inside and", { ...bars, transform: [{ filter: { and: [{ field: "v", gt: 1 }, "datum.v < 9"] } }] }, "/transform/0/filter/and/1", /expressions/],
    ["a selection", { ...bars, params: [{ name: "pick", select: "interval" }] }, "/params", /ChoicePicker/],
    ["a filter by a selection", { ...bars, transform: [{ filter: { param: "pick" } }] }, "/transform/0/filter/param", /selections/],
    ["a condition", { ...bars, encoding: { x: n("k"), y: q("v"), color: { condition: { test: "datum.v > 3", value: "red" }, value: "grey" } } }, "/encoding/color/condition", /colour by a field/],
    ["a map", { data: { values: [] }, projection: { type: "mercator" }, mark: "geoshape" }, "/projection", /Map component/],
    ["a geoshape", { data: { values: [] }, mark: "geoshape" }, "/mark", /Map component/],
    ["repeat", { repeat: ["a", "b"], spec: bars }, "/repeat", /concat/],
    ["resolve", { ...bars, resolve: { scale: { y: "independent" } } }, "/resolve", /share their scales/],
    ["a box plot", { ...bars, mark: "boxplot" }, "/mark", /bar, rule and tick/],
    ["an error bar, as an object", { ...bars, mark: { type: "errorbar" } }, "/mark/type", /errorbar/],
    ["data from an address", { ...bars, data: { url: "https://example.com/rows.csv" } }, "/data/url", /bind them/],
    ["a window", { ...bars, transform: [{ window: [{ op: "rank", as: "r" }] }] }, "/transform/0/window", /window/],
    ["a channel that is not drawn", { ...bars, encoding: { x: n("k"), y: q("v"), shape: n("k") } }, "/encoding/shape", /not a channel/],
    ["a type of field", { ...bars, encoding: { x: { field: "k", type: "geojson" }, y: q("v") } }, "/encoding/x/type", /Map component/],
    ["an aggregate", { ...bars, encoding: { x: n("k"), y: q("v", { aggregate: "argmax" }) } }, "/encoding/y/aggregate", /must be one of count, sum/],
    ["a log scale", { ...bars, encoding: { x: n("k"), y: q("v", { scale: { type: "log" } }) } }, "/encoding/y/scale/type", /log, sqrt/],
    ["a unit of time", { ...bars, encoding: { x: { field: "k", type: "temporal", timeUnit: "yearweek" }, y: q("v") } }, "/encoding/x/timeUnit", /week and utc/],
    ["a scheme that is not there", { ...bars, encoding: { x: n("k"), y: q("v"), color: n("k", { scale: { scheme: "rainbow" } }) } }, "/encoding/color/scale/scheme", /viridis/],
    ["a layer in a layer", { data: bars.data!, layer: [{ layer: [{ mark: "bar" }] }] }, "/layer/0", /one layer/],
    ["rows and columns", { ...bars, encoding: { x: n("k"), y: q("v"), row: n("k"), column: n("k") } }, "/encoding/column", /facet with one field/],
    ["a part of a concat, by its place", { hconcat: [bars, { ...bars, mark: "violin" }] }, "/hconcat/1/mark", /must be one of bar/],
    ["no mark at all", { data: bars.data! }, "", /needs a "mark"/],
    ["a mark and a layer", { ...bars, layer: [bars] }, "", /mark and layer/],
    ["size by a field on bars", { ...bars, encoding: { x: n("k"), y: q("v"), size: q("v") } }, "/encoding/size", /point and circle/],
  ];
  for (const [what, spec, path, message] of refused) test(what, () => {
    const found = checkVega(spec as Json);
    expect(found.errors.map((e) => e.path)).toContain(path);
    expect(found.errors.find((e) => e.path === path)!.message).toMatch(message);
    // And the chart, should such a spec get to a screen (bound data), says so where it would be.
    const chart = vegaChart(spec as Json);
    expect(chart.error).toContain(found.errors[0]!.message);
    expect(texts(chart.nodes)[0]).toBe("This chart can't be drawn");
  });
  test("where the spec is, is part of the place", () => {
    expect(checkVega({ ...bars, mark: "boxplot" } as Json, "/spec").errors[0]!.path).toBe("/spec/mark");
  });
  test("what only changes the look is left out with a warning, and the chart is drawn", () => {
    const spec = { ...bars, config: { view: { stroke: null } }, background: "white", autosize: "fit", mark: { type: "bar", cursor: "pointer", interpolate: "basis" },
      encoding: { x: n("k", { axis: { labelAngle: -30, labelFont: "serif" } }), y: q("v", { axis: { tickCount: 3, gridDash: [2, 2] } }), color: n("k", { legend: { orient: "bottom", title: "Kind" } }) } };
    const found = checkVega(spec as Json);
    expect(found.errors).toEqual([]);
    expect(found.warnings.map((w) => w.path).sort()).toEqual(["/autosize", "/background", "/config", "/encoding/color/legend/orient", "/encoding/x/axis/labelFont", "/encoding/y/axis/gridDash", "/mark/cursor", "/mark/interpolate"]);
    expect(vegaChart(spec as Json).error).toBeUndefined();
  });
  test("everything the subset has passes: every mark, channel, type, transform and way of putting charts together", () => {
    for (const mark of ["bar", "line", "area", "point", "circle", "rect", "rule", "text", "tick"]) {
      const spec = { ...bars, mark, encoding: { x: n("k"), y: q("v"), ...(mark === "text" ? { text: q("v") } : {}) } };
      expect(`${mark}: ${JSON.stringify(checkVega(spec as Json).errors)}`).toBe(`${mark}: []`);
      expect(vegaChart(spec as Json).cells[0]!.marks[0]!.items.length).toBeGreaterThan(0);
    }
    const all = { data, transform: [{ filter: { field: "units", gt: 0 } }, { timeUnit: "yearmonth", field: "date", as: "ym" }, { bin: { maxbins: 5 }, field: "price", as: ["p0", "p1"] }, { fold: ["units", "margin"] },
      { aggregate: [{ op: "sum", field: "value", as: "total" }], groupby: ["key", "product", "region"] }, { stack: "total", groupby: ["region"], as: ["lo", "hi"] }],
      vconcat: [{ facet: { field: "region", type: "nominal" }, columns: 2, spec: { layer: [{ mark: "bar", encoding: { x: n("product"), y: q("total", { aggregate: "sum", stack: "zero" }), color: n("key"), opacity: { value: 0.8 }, order: { field: "key" }, tooltip: [n("product")] } }, { mark: "rule", encoding: { y: { datum: 0 } } }] } },
        { hconcat: [{ mark: "arc", encoding: { theta: q("total", { aggregate: "sum" }), color: n("product") } }, { mark: "rect", encoding: { x: { field: "lo", type: "quantitative" }, x2: { field: "hi" }, y: { field: "region", type: "ordinal" }, y2: { field: "region" } } }] },
        { concat: [{ mark: "circle", encoding: { x: { field: "total", type: "quantitative" }, y: { field: "region", type: "nominal" }, size: q("total"), xOffset: undefined as never } }], columns: 1 }] };
    expect(checkVega(JSON.parse(JSON.stringify(all)) as Json).errors).toEqual([]);
    expect(vegaChart(JSON.parse(JSON.stringify(all)) as Json, { height: 600 }).error).toBeUndefined();
  });
});

describe("a chart as a Canvas", () => {
  test("its size: the spec's or a phone's width, the component's height before the spec's, and how far it may grow", () => {
    expect(vegaChart(bars as Json).viewBox).toEqual([0, 0, VEGA_WIDTH, VEGA_HEIGHT]);
    expect(vegaChart({ ...bars, width: 500, height: 180 } as Json).viewBox).toEqual([0, 0, 500, 180]);
    expect(vegaChart({ ...bars, width: 500, height: 180 } as Json, { height: 240 }).viewBox).toEqual([0, 0, 500, 240]);
    expect(vegaChart({ ...bars, width: "container" } as Json).viewBox[2]).toBe(VEGA_WIDTH);
    expect(vegaChart(bars as Json).width).toBe(540);
    expect(vegaCanvas(vegaChart(bars as Json))).toEqual({ viewBox: [0, 0, VEGA_WIDTH, VEGA_HEIGHT], defs: [], width: 540 });
  });
  test("every node is one a Canvas draws, in the theme's colours", () => {
    for (const spec of [bars, { data, mark: "rect", encoding: { x: { field: "month", type: "ordinal" }, y: n("product"), color: q("units", { aggregate: "sum" }) } }, { data, mark: { type: "line", point: true }, encoding: { x: q("month"), y: q("units", { aggregate: "mean" }), color: n("product") } }]) {
      const chart = vegaChart(spec as Json), found = checkCanvas({ viewBox: chart.viewBox, nodes: chart.nodes as Json, defs: chart.defs as Json }, {});
      expect(found.errors).toEqual([]);
      const scene = canvasScene({ viewBox: chart.viewBox, nodes: chart.nodes as Json, defs: chart.defs as Json }, PALETTE);
      expect(scene.nodes.length).toBe(chart.nodes.length);
    }
  });
  test("what it is called, for a screen reader: its description, its title, or a chart", () => {
    expect(vegaChart(bars as Json).label).toBe("Chart");
    expect(vegaChart({ ...bars, title: "Sales" } as Json).label).toBe("Sales");
    expect(vegaChart({ ...bars, title: { text: "Sales" }, description: "Sales by kind" } as Json).label).toBe("Sales by kind");
  });
  test("axes say what they measure, a legend names the colours, and either can be left out", () => {
    const spec = { data, mark: "bar", encoding: { x: n("region", { title: "Where" }), y: q("units", { aggregate: "sum" }), color: n("product") } };
    const said = texts(vegaChart(spec as Json).nodes);
    for (const word of ["Where", "Sum of units", "East", "North", "South", "West", "Cocoa", "Coffee", "Tea", "0", "1,000"]) expect(said).toContain(word);
    const bare = { data, mark: "bar", encoding: { x: n("region", { axis: null }), y: q("units", { aggregate: "sum", axis: { title: null } }), color: n("product", { legend: null }) } };
    const less = texts(vegaChart(bare as Json).nodes);
    for (const word of ["region", "Sum of units", "East", "Cocoa"]) expect(less).not.toContain(word);
    expect(less).toContain("1,000");
  });
  test("names too long for their place are cut, or turned when there are many", () => {
    const long = { data: { values: ["Kaohsiung International", "Taipei Songshan", "Taichung", "Tainan", "Hualien", "Penghu Magong"].map((city, i) => ({ city, v: i + 1 })) }, mark: "bar", encoding: { x: n("city"), y: q("v") } };
    const chart = vegaChart(long as Json), turned = chart.nodes.filter((x) => isNode(x) && typeof x.transform === "string" && x.transform.includes("rotate(-45)"));
    expect(turned.length).toBe(6);
    expect(texts(turned)).toContain("Kaohsiung In…");
  });
  test("a mark says what it stands for when touched: by its id, next to it, and once more puts it away", () => {
    const spec = { ...bars, encoding: { x: n("k", { title: "Kind" }), y: q("v", { title: "Count", format: ".1f" }), tooltip: [n("k", { title: "Kind" }), q("v", { title: "Count", format: ".1f" })] } };
    const chart = vegaChart(spec as Json);
    expect(Object.values(chart.tips)).toEqual([["Kind: a", "Count: 3.0"], ["Kind: b", "Count: 5.0"]]);
    expect(vegaCanvas(chart).onTap).toBe(true);
    // The second bar, found the way a screen finds what a finger is on.
    const scene = canvasScene({ viewBox: chart.viewBox, nodes: chart.nodes as Json }, PALETTE), cell = chart.cells[0]!, bar = cell.marks[0]!.items[1]!;
    const on = hitTest(scene, cell.plot.x + Number(bar.x) + Number(bar.width) / 2, cell.plot.y + Number(bar.y) + Number(bar.height) / 2);
    expect(on).not.toBeNull();
    expect(chart.tips[on!]).toEqual(["Kind: b", "Count: 5.0"]);
    expect(vegaTap(chart, null, on)).toBe(on);
    expect(vegaTap(chart, on, on)).toBeNull();
    expect(vegaTap(chart, on, null)).toBeNull();
    expect(vegaTap(chart, null, "nothing")).toBeNull();
    // With a mouse: the mark under it speaks, a click on it leaves that (it toggled it away before), leaving ends it.
    expect(vegaTouch(chart, null, on, false, true)).toBe(on);
    expect(vegaTouch(chart, on, on, true, true)).toBe(on);
    expect(vegaTouch(chart, on, null, false, true)).toBeNull();
    expect(vegaTouch(chart, on, on, true, false)).toBeNull();
    const shown = vegaChart(spec as Json, { active: on });
    expect(shown.nodes.length).toBe(chart.nodes.length + 1);
    expect(texts([shown.nodes[shown.nodes.length - 1]!])).toEqual(["Kind: b", "Count: 5.0"]);
    // The box stays inside the chart.
    const box = (shown.nodes[shown.nodes.length - 1] as Obj).children as Obj[];
    expect(Number(box[0]!.x)).toBeGreaterThanOrEqual(0);
    expect(Number(box[0]!.x) + Number(box[0]!.width)).toBeLessThanOrEqual(VEGA_WIDTH);
    expect(Number(box[0]!.y)).toBeGreaterThanOrEqual(0);
    // A mark that is not there (the data changed) shows nothing.
    expect(vegaChart(spec as Json, { active: "gone" }).nodes.length).toBe(chart.nodes.length);
  });
  test("a chart without tooltips has nothing to touch; \"tooltip\": true on the mark says every field", () => {
    const plain = vegaChart(bars as Json);
    expect(plain.tips).toEqual({});
    expect(vegaCanvas(plain).onTap).toBeUndefined();
    expect(plain.nodes.some((x) => isNode(x) && x.id !== undefined)).toBe(false);
    const all = vegaChart({ ...bars, mark: { type: "bar", tooltip: true } } as Json);
    expect(Object.values(all.tips)[0]).toEqual(["k: a", "v: 3"]);
  });
  test("a line's points are there to be touched, seen or not", () => {
    const line = { data: { values: [{ t: 1, v: 2 }, { t: 2, v: 4 }, { t: 3, v: 3 }] }, mark: "line", encoding: { x: q("t"), y: q("v"), tooltip: [q("v")] } };
    const chart = vegaChart(line as Json), dots = chart.nodes.filter((x) => isNode(x) && x.type === "circle") as Obj[];
    expect(dots.map((d) => d["fill-opacity"])).toEqual([0, 0, 0]);
    expect(Object.values(chart.tips)).toEqual([["v: 2"], ["v: 4"], ["v: 3"]]);
    const scene = canvasScene({ viewBox: chart.viewBox, nodes: chart.nodes as Json }, PALETTE), cell = chart.cells[0]!, p = cell.marks[0]!.items[1]!;
    expect(chart.tips[hitTest(scene, cell.plot.x + Number(p.x) + 4, cell.plot.y + Number(p.y) - 4)!]).toEqual(["v: 4"]);
  });
  test("rows that are not there yet draw the axes and no mark; no spec draws nothing", () => {
    const empty = vegaChart({ ...bars, data: { values: [] } } as Json);
    expect(empty.error).toBeUndefined();
    expect(empty.cells[0]!.marks[0]!.items).toEqual([]);
    expect(vegaChart(undefined)).toMatchObject({ nodes: [], tips: {} });
    expect(vegaChart(null).nodes).toEqual([]);
    expect(vegaChart("a chart" as Json).error).toContain("must be a Vega-Lite spec");
  });
  test("more marks than a Canvas draws: the chart says how to have fewer", () => {
    const many = { data: { values: Array.from({ length: MAX_CANVAS_NODES + 10 }, (_, i) => ({ a: i, b: i % 17 })) }, mark: "point", encoding: { x: q("a"), y: q("b") } };
    const chart = vegaChart(many as Json);
    expect(chart.error).toMatch(/too many to draw: aggregate or filter/);
    expect(chart.nodes.length).toBe(2);
    // The same rows, binned: a few bars.
    expect(vegaChart({ ...many, mark: "bar", encoding: { x: q("a", { bin: true }), y: { aggregate: "count" } } } as Json).error).toBeUndefined();
  });
  test("rows with holes, texts for numbers and dates as texts are read as Vega reads them", () => {
    const rows = { values: [{ d: "2024-01-05", v: "3" }, { d: "2024-02-05", v: null }, { d: "2024-03-05", v: 4 }, { d: "2024-04-05" }] };
    const chart = vegaChart({ data: rows, mark: "line", encoding: { x: { field: "d", type: "temporal" }, y: q("v") } } as Json);
    expect(chart.error).toBeUndefined();
    expect(chart.cells[0]!.x!.kind).toBe("time");
    expect(chart.cells[0]!.marks[0]!.items.length).toBe(2);
  });
});

describe("a VegaChart in an app", () => {
  const ui = (chart: Obj): Json => [{ id: "root", component: "Column", children: ["c"] }, { id: "c", component: "VegaChart", "@catalogId": VEGA_CATALOG_ID, ...chart }] as Json;
  test("it is A2UI's own component, of its own catalog, which the app names", () => {
    expect(SUPPORTED_CATALOG_IDS).toEqual(["uniqlaw:apps/v1", "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json"]);
    expect(Object.keys(VEGA_CATALOG.components)).toEqual(["VegaChart"]);
    expect(COMPONENT_NAMES).not.toContain("VegaChart");
    expect(checkApp(ui({ spec: bars, height: 240 }), [], {})).toMatchObject({ errors: [], warnings: [] });
    const without = checkApp([{ id: "root", component: "VegaChart", spec: bars }] as Json, [], {});
    expect(without.errors).toEqual([{ path: "/ui/root", message: `VegaChart is of another catalog: add "@catalogId": "${VEGA_CATALOG_ID}"` }]);
    const wrong = checkApp([{ id: "root", component: "Text", text: "hi", "@catalogId": VEGA_CATALOG_ID }] as Json, [], {});
    expect(wrong.errors).toEqual([{ path: "/ui/root/@catalogId", message: "Text is of this app's own catalog: leave \"@catalogId\" out" }]);
    expect(checkApp([{ id: "root", component: "Text", text: "hi", "@catalogId": "uniqlaw:apps/v1" }] as Json, [], {}).errors).toEqual([]);
  });
  test("its shape is the catalog's: a spec is needed, and nothing else is known", () => {
    expect(checkApp(ui({}), [], {}).errors.map((e) => `${e.path} ${e.message}`)).toEqual(['/ui/c "spec" is missing']);
    expect(checkApp(ui({ spec: bars, height: "tall" }), [], {}).errors.length).toBeGreaterThan(0);
    expect(checkApp(ui({ spec: bars, zoom: 2 }), [], {}).errors.length).toBeGreaterThan(0);
  });
  test("a spec outside the subset is refused when the app is saved, with the property named", () => {
    const found = checkApp(ui({ spec: { ...bars, transform: [{ calculate: "datum.v * 2", as: "w" }] } }), [], {});
    expect(found.errors.map((e) => e.path)).toEqual(["/ui/c/spec/transform/0/calculate"]);
    const looks = checkApp(ui({ spec: { ...bars, config: {} } }), [], {});
    expect(looks.errors).toEqual([]);
    expect(looks.warnings.map((w) => w.path)).toEqual(["/ui/c/spec/config"]);
  });
  test("its rows can be the app's data, and so can the whole spec", () => {
    const rows = { ...bars, data: { values: { "@path": "/rows" } } };
    expect(checkApp(ui({ spec: rows }), [], { rows: [{ k: "a", v: 1 }] })).toMatchObject({ errors: [], warnings: [] });
    expect(checkApp(ui({ spec: rows }), [], {}).warnings.map((w) => w.message)).toEqual(["bound, but not in the data yet: /rows"]);
    expect(checkApp(ui({ spec: { "@path": "/chart" } }), [], { chart: bars as Json }).errors).toEqual([]);
    // A spec in the data that is outside the subset: said, and the app is still saved and shown (the data changes
    // without a save, and one chart must not take the app with it). The chart says it in its place.
    const inData = checkApp(ui({ spec: { "@path": "/chart" } }), [], { chart: { ...bars, mark: "boxplot" } as Json });
    expect(inData.errors).toEqual([]);
    expect(inData.warnings.map((w) => `${w.path} ${w.message}`)).toEqual(["/ui/c/spec/mark the spec in the data (/chart) can't be drawn: must be one of bar, line, area, point, circle, arc, rect, rule, text, tick: for a boxplot, aggregate the data and draw it with bar, rule and tick in a layer"]);
    // With the rows there are now, more marks than are drawn: said, and not refused (the rows change).
    const many = checkApp(ui({ spec: { data: { values: { "@path": "/rows" } }, mark: "point", encoding: { x: q("a"), y: q("a") } } }), [], { rows: Array.from({ length: MAX_CANVAS_NODES + 5 }, (_, a) => ({ a })) });
    expect(many.errors).toEqual([]);
    expect(many.warnings[0]!.message).toMatch(/with the data as it is now: .* too many to draw/);
  });
});
