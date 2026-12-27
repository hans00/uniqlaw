// Charts written as Vega-Lite (docs/design/apps.md §4.11): A2UI's own VegaChart component, drawn without Vega. A
// spec in the subset below and its rows become the nodes of a Canvas (apps-canvas.ts), so every screen that draws a
// Canvas draws the chart, the same way. What is outside the subset is refused when the app is saved, with the
// property named, and the agent writes it another way.
//
//   marks       bar line area point circle arc rect rule text tick
//   channels    x y x2 y2 xOffset yOffset color size opacity theta order text tooltip · facet row column
//   types       quantitative temporal nominal ordinal
//   in a field  aggregate bin timeUnit stack sort scale axis legend title format
//   transform   filter (a predicate object) aggregate bin timeUnit stack fold
//   put together layer · facet (a grid) · concat hconcat vconcat
//   data        {"values": [...]}: rows written out, or bound to the app's data
//   not         expressions (calculate, a filter as a string), params and selections, projections and geoshape,
//               repeat and resolve, box plots and error bars, data from an address

import type { Issue, Json, Obj } from "./apps-model.ts";
import { MAX_CANVAS_NODES, textWidth } from "./apps-canvas.ts";
import { AGGREGATES, TIME_PARTS, aggregate, aggregateRows, binParams, binStart, field, fin, formatNumber, formatTime, groups, isObj, nice, passes, stackRows, tickFormat, ticks, timeEnd, timeFloor, timeParts,
  timeTickLabel, timeTicks, timeUnitFormat, toNumber, toTime, type Aggregate, type Row, type TimePart } from "./apps-vega-data.ts";

export const VEGA_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json";
/** The component's height when it gives none (the catalog's own default), and the width a chart is laid out in
 *  when its spec gives none: a phone's. A canvas scales it to the place it is in. */
export const VEGA_HEIGHT = 290, VEGA_WIDTH = 360;
/** The widest a chart is drawn, as a multiple of the width it was laid out in: wider, its text would be too large. */
export const VEGA_GROW = 1.5;
export const VEGA_MARKS = ["bar", "line", "area", "point", "circle", "arc", "rect", "rule", "text", "tick"] as const;
type Mark = (typeof VEGA_MARKS)[number];
export const VEGA_TYPES = ["quantitative", "temporal", "nominal", "ordinal"] as const;
type FieldType = (typeof VEGA_TYPES)[number];
const POSITION = ["x", "y", "x2", "y2"] as const;
export const VEGA_CHANNELS = [...POSITION, "xOffset", "yOffset", "color", "size", "opacity", "theta", "order", "text", "tooltip", "facet", "row", "column"] as const;
/** Colours of series: they read on a light and on a dark screen. */
export const VEGA_CATEGORY = ["#35c6b1", "#5b8def", "#f5b83d", "#f47174", "#a78bfa", "#3dd68c", "#f08a4b", "#8e99a8", "#e879c7", "#7dd3fc"];
const RAMPS: Record<string, string[]> = {
  viridis: ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"], blues: ["#9ecae1", "#4292c6", "#08519c"], greens: ["#a1d99b", "#41ab5d", "#006d2c"], reds: ["#fc9272", "#ef3b2c", "#a50f15"],
  oranges: ["#fdae6b", "#f16913", "#a63603"], purples: ["#bcbddc", "#807dba", "#54278f"], greys: ["#bdbdbd", "#737373", "#252525"], teals: ["#99d8c9", "#41ae76", "#00695c"],
  yellowgreenblue: ["#edf8b1", "#7fcdbb", "#1d91c0", "#253494"], redyellowgreen: ["#d73027", "#fee08b", "#1a9850"], blueorange: ["#2166ac", "#f7f7f7", "#b35806"], redblue: ["#b2182b", "#f7f7f7", "#2166ac"],
  magma: ["#000004", "#51127c", "#b73779", "#fc8961", "#fcfdbf"], inferno: ["#000004", "#57106e", "#bc3754", "#f98e09", "#fcffa4"], plasma: ["#0d0887", "#7e03a8", "#cc4778", "#f89540", "#f0f921"],
};
const CATEGORICAL = ["category10", "category20", "tableau10", "tableau20", "set1", "set2", "set3", "dark2", "accent", "paired", "pastel1", "pastel2"];
export const VEGA_SCHEMES = [...CATEGORICAL, ...Object.keys(RAMPS)];
const INTERPOLATE = ["linear", "monotone", "step", "step-before", "step-after"];

// ---------------------------------------------------------------------------------------------------------------
// What a spec may say

export interface VegaCheck { errors: Issue[]; warnings: Issue[] }
const bound = (v: Json | undefined): boolean => isObj(v) && (typeof v["@path"] === "string" || typeof v["@call"] === "string");
const esc = (k: string): string => k.replace(/~/g, "~0").replace(/\//g, "~1");
const list = (words: readonly string[]): string => words.join(", ");

const TOP = ["$schema", "description", "name", "title", "data", "transform", "mark", "encoding", "layer", "facet", "spec", "columns", "concat", "hconcat", "vconcat", "width", "height"];
const TOP_LOOKS = ["config", "background", "padding", "autosize", "view", "bounds", "spacing", "align", "center", "usermeta"];
const TOP_NOT: Record<string, string> = {
  params: "params and selections are not there: a chart here is only drawn. What the owner chooses belongs in the app (a ChoicePicker bound to the data, and a filter on that value in the data)",
  selection: "selections are not there: a chart here is only drawn",
  projection: "maps are not drawn by a chart: use the Map component",
  repeat: "repeat is not there: write the charts out in concat, or fold the fields and facet",
  resolve: "resolve is not there: the parts of a layer or a facet share their scales, the parts of a concat have their own",
  datasets: "datasets are not there: give each chart its data.values",
};
const TRANSFORM_NOT: Record<string, string> = {
  calculate: "expressions are not run: work the value out where the data is made (the action or the source that writes it), or with a function in the binding",
  window: "window is not there", joinaggregate: "joinaggregate is not there", lookup: "lookup is not there", pivot: "pivot is not there", flatten: "flatten is not there", sample: "sample is not there",
  impute: "impute is not there", density: "density is not there", regression: "regression is not there", loess: "loess is not there", quantile: "quantile is not there", extent: "extent is not there",
};
const DEF_KEYS = ["field", "type", "aggregate", "bin", "timeUnit", "stack", "sort", "scale", "axis", "legend", "title", "value", "datum", "format", "header", "columns", "bandPosition"];
const SCALE_KEYS = ["domain", "zero", "nice", "scheme", "range", "reverse", "padding", "paddingInner", "paddingOuter", "type"];
const MARK_KEYS = ["type", "color", "fill", "stroke", "opacity", "fillOpacity", "strokeOpacity", "filled", "size", "strokeWidth", "strokeDash", "interpolate", "point", "line", "innerRadius", "outerRadius", "cornerRadius",
  "fontSize", "fontWeight", "align", "baseline", "dx", "dy", "tooltip", "orient", "thickness", "width", "height", "text", "angle", "padAngle"];

/** Whether a spec is in the subset, saying what is not by its place in the spec. `at` is where the spec is. */
export function checkVega(spec: Json | undefined, at = ""): VegaCheck {
  const errors: Issue[] = [], warnings: Issue[] = [];
  const no = (path: string, message: string): void => { if (errors.length < 30) errors.push({ path, message }); };
  const hm = (path: string, message: string): void => { if (warnings.length < 30) warnings.push({ path, message }); };

  const def = (d: Json | undefined, p: string, channel: string, mark: Mark | undefined): void => {
    if (!isObj(d)) return no(p, "must be an object: {\"field\": …, \"type\": …}, {\"value\": …} or {\"datum\": …}");
    for (const k of Object.keys(d)) {
      if (k === "condition") no(`${p}/condition`, "conditions are not there (they test an expression or a selection): colour by a field instead, or put the colour in the data and use it as the field with \"scale\": null");
      else if (!DEF_KEYS.includes(k)) no(`${p}/${esc(k)}`, `"${k}" is not a property that is read here (${list(DEF_KEYS.slice(0, 15))})`);
    }
    if (d.field !== undefined && typeof d.field !== "string") no(`${p}/field`, isObj(d.field) ? "must be a field's name (repeat is not there)" : "must be a field's name");
    if (d.type !== undefined && !(VEGA_TYPES as readonly unknown[]).includes(d.type)) no(`${p}/type`, d.type === "geojson" ? "maps are not drawn by a chart: use the Map component" : `must be one of ${list(VEGA_TYPES)}`);
    if (d.aggregate !== undefined && !(AGGREGATES as readonly unknown[]).includes(d.aggregate)) no(`${p}/aggregate`, `must be one of ${list(AGGREGATES)}`);
    if (d.aggregate !== undefined && d.aggregate !== "count" && typeof d.field !== "string") no(p, `"aggregate": "${String(d.aggregate)}" needs a "field"`);
    if (d.bin !== undefined && typeof d.bin !== "boolean" && d.bin !== null) {
      if (!isObj(d.bin)) no(`${p}/bin`, "must be true or {\"maxbins\": …} or {\"step\": …}");
      else for (const k of Object.keys(d.bin)) if (!["maxbins", "step", "extent", "nice"].includes(k)) no(`${p}/bin/${esc(k)}`, k === "binned" ? "data that is binned already: give its start as x and its end as x2" : `"${k}" is not read here (maxbins, step, extent, nice)`);
    }
    if (d.timeUnit !== undefined && (typeof d.timeUnit !== "string" || !timeParts(d.timeUnit))) no(`${p}/timeUnit`, `must be made of ${list(TIME_PARTS)} (as "yearmonth", "hours", "monthdate"); week and utc units are not there`);
    if (d.stack !== undefined && d.stack !== null && typeof d.stack !== "boolean" && !["zero", "normalize", "center"].includes(d.stack as string)) no(`${p}/stack`, "must be \"zero\", \"normalize\", \"center\", true, false or null");
    if (d.sort !== undefined && d.sort !== null && !Array.isArray(d.sort)) {
      if (typeof d.sort === "string") { if (!/^(ascending|descending|-?(x|y|color|size|opacity|theta|text))$/.test(d.sort)) no(`${p}/sort`, "must be \"ascending\", \"descending\", a channel (\"y\", \"-y\"), a list of values, null (the data's order) or {\"field\": …, \"op\": …, \"order\": …}"); }
      else if (!isObj(d.sort)) no(`${p}/sort`, "must be \"ascending\", \"descending\", a channel, a list of values, null or {\"field\": …, \"op\": …, \"order\": …}");
      else {
        for (const k of Object.keys(d.sort)) if (!["field", "op", "order", "encoding"].includes(k)) no(`${p}/sort/${esc(k)}`, `"${k}" is not read here (field, op, order, encoding)`);
        if (d.sort.op !== undefined && !(AGGREGATES as readonly unknown[]).includes(d.sort.op)) no(`${p}/sort/op`, `must be one of ${list(AGGREGATES)}`);
      }
    }
    if (d.scale !== undefined && d.scale !== null) {
      if (!isObj(d.scale)) no(`${p}/scale`, "must be an object or null");
      else for (const [k, v] of Object.entries(d.scale)) {
        if (!SCALE_KEYS.includes(k)) no(`${p}/scale/${esc(k)}`, `"${k}" is not read here (${list(SCALE_KEYS)})`);
        else if (k === "type" && !["linear", "band", "point", "time", "ordinal"].includes(v as string)) no(`${p}/scale/type`, "only the scale a field gets by itself is drawn (linear for numbers, time for times, band or point for names): log, sqrt, pow, symlog, utc, quantize and threshold are not there");
        else if (k === "scheme" && !(typeof v === "string" && VEGA_SCHEMES.includes(v))) no(`${p}/scale/scheme`, `must be one of ${list(VEGA_SCHEMES)}; or give the colours as "range"`);
        else if ((k === "domain" || k === "range") && !Array.isArray(v) && !bound(v)) no(`${p}/scale/${k}`, "must be a list");
      }
    }
    for (const k of ["axis", "legend", "header"] as const) {
      if (d[k] === undefined || d[k] === null) continue;
      if (!isObj(d[k])) no(`${p}/${k}`, "must be an object or null");
      else for (const key of Object.keys(d[k] as Obj)) if (!(k === "axis" ? ["title", "format", "labelAngle", "grid", "tickCount", "labels", "values"] : ["title", "format"]).includes(key)) hm(`${p}/${k}/${esc(key)}`, `"${key}" is not drawn here (it is left out)`);
    }
    if (d.format !== undefined && typeof d.format !== "string") no(`${p}/format`, "must be a string (\".1f\", \",.0f\", \".0%\" for numbers; \"%b %d\" for times)");
    if (d.title !== undefined && d.title !== null && typeof d.title !== "string" && !bound(d.title)) no(`${p}/title`, "must be a string or null");
    const has = d.field !== undefined || d.aggregate !== undefined, fixed = d.value !== undefined || d.datum !== undefined;
    if (!has && !fixed) no(p, "needs a \"field\" (or \"aggregate\": \"count\"), a \"value\" or a \"datum\"");
    if (channel === "size" && has && mark && !["point", "circle"].includes(mark)) no(p, `size by a field is drawn for point and circle; for ${mark} give a "value"`);
    if ((channel === "theta") && mark && mark !== "arc") no(p, "theta is for arc");
    if ((channel === "xOffset" || channel === "yOffset") && mark && mark !== "bar") no(p, `${channel} is for bar (bars next to each other)`);
  };

  const encoding = (e: Json | undefined, p: string, mark: Mark | undefined, inLayer: boolean): void => {
    if (e === undefined) return;
    if (!isObj(e)) return no(p, "must be an object");
    for (const [name, d] of Object.entries(e)) {
      if (!(VEGA_CHANNELS as readonly string[]).includes(name)) { no(`${p}/${esc(name)}`, `"${name}" is not a channel that is drawn here (${list(VEGA_CHANNELS)})`); continue; }
      if (["facet", "row", "column"].includes(name) && inLayer) { no(`${p}/${name}`, "a part of a layer can't be split: put facet on the layer itself"); continue; }
      if (name === "tooltip" && Array.isArray(d)) d.forEach((x, i) => def(x, `${p}/tooltip/${i}`, name, mark));
      else if (name === "tooltip" && d === null) continue;
      else def(d, `${p}/${esc(name)}`, name, mark);
    }
    if (e.row !== undefined && e.column !== undefined) no(`${p}/column`, "rows and columns at once are not drawn: use facet with one field (and \"columns\")");
  };

  const markOf = (m: Json | undefined, p: string): Mark | undefined => {
    const type = typeof m === "string" ? m : isObj(m) ? m.type : undefined;
    if (!(VEGA_MARKS as readonly unknown[]).includes(type)) {
      no(isObj(m) ? `${p}/type` : p, `must be one of ${list(VEGA_MARKS)}${typeof type === "string" && ["boxplot", "errorbar", "errorband"].includes(type) ? `: for a ${type}, aggregate the data and draw it with bar, rule and tick in a layer` : type === "geoshape" ? ": maps are drawn by the Map component" : ""}`);
      return undefined;
    }
    if (isObj(m)) {
      for (const k of Object.keys(m)) if (!MARK_KEYS.includes(k)) hm(`${p}/${esc(k)}`, `"${k}" is not drawn here (it is left out)`);
      if (m.interpolate !== undefined && !INTERPOLATE.includes(m.interpolate as string)) hm(`${p}/interpolate`, `"${String(m.interpolate)}" is drawn as "monotone" (${list(INTERPOLATE)} are drawn as written)`);
    }
    return type as Mark;
  };

  const transforms = (t: Json | undefined, p: string): void => {
    if (t === undefined) return;
    if (!Array.isArray(t)) return no(p, "must be a list");
    t.forEach((step, i) => {
      const q = `${p}/${i}`;
      if (!isObj(step)) return no(q, "must be an object");
      const bad = Object.keys(step).find((k) => TRANSFORM_NOT[k]);
      if (bad) return no(`${q}/${bad}`, TRANSFORM_NOT[bad]!);
      if (step.filter !== undefined) {
        const pred = (f: Json, fp: string): void => {
          if (typeof f === "string") return no(fp, "expressions are not run: write the filter as an object, e.g. {\"field\": \"kind\", \"equal\": \"a\"}, {\"field\": \"n\", \"gte\": 3}, {\"field\": \"n\", \"range\": [0, 10]}, {\"field\": \"kind\", \"oneOf\": [\"a\", \"b\"]}, {\"and\": [...]}, {\"or\": [...]}, {\"not\": …}");
          if (!isObj(f)) return no(fp, "must be an object");
          if (Array.isArray(f.and)) return f.and.forEach((x, j) => pred(x, `${fp}/and/${j}`));
          if (Array.isArray(f.or)) return f.or.forEach((x, j) => pred(x, `${fp}/or/${j}`));
          if (f.not !== undefined) return pred(f.not, `${fp}/not`);
          if (f.param !== undefined) return no(`${fp}/param`, "selections are not there");
          if (typeof f.field !== "string") return no(fp, "needs a \"field\"");
          if (!["equal", "lt", "lte", "gt", "gte", "range", "oneOf", "valid"].some((k) => f[k] !== undefined)) no(fp, "needs one of equal, lt, lte, gt, gte, range, oneOf, valid");
          if (f.timeUnit !== undefined && (typeof f.timeUnit !== "string" || !timeParts(f.timeUnit))) no(`${fp}/timeUnit`, `must be made of ${list(TIME_PARTS)}`);
        };
        return pred(step.filter, `${q}/filter`);
      }
      if (step.aggregate !== undefined) {
        if (!Array.isArray(step.aggregate)) return no(`${q}/aggregate`, "must be a list of {\"op\": …, \"field\": …, \"as\": …}");
        step.aggregate.forEach((a, j) => {
          if (!isObj(a) || !(AGGREGATES as readonly unknown[]).includes(a.op) || typeof a.as !== "string") no(`${q}/aggregate/${j}`, `must be {"op": one of ${list(AGGREGATES)}, "field": …, "as": …}`);
          else if (a.op !== "count" && typeof a.field !== "string") no(`${q}/aggregate/${j}`, "needs a \"field\"");
        });
        if (step.groupby !== undefined && !(Array.isArray(step.groupby) && step.groupby.every((g) => typeof g === "string"))) no(`${q}/groupby`, "must be a list of fields");
        return;
      }
      if (step.bin !== undefined) { if (typeof step.field !== "string" || (typeof step.as !== "string" && !(Array.isArray(step.as) && step.as.length === 2))) no(q, "bin needs \"field\" and \"as\" (a name, or [start, end])"); return; }
      if (step.timeUnit !== undefined) { if (typeof step.timeUnit !== "string" || !timeParts(step.timeUnit)) no(`${q}/timeUnit`, `must be made of ${list(TIME_PARTS)}`); if (typeof step.field !== "string" || typeof step.as !== "string") no(q, "timeUnit needs \"field\" and \"as\""); return; }
      if (step.stack !== undefined) {
        if (typeof step.stack !== "string") no(`${q}/stack`, "must be the field to stack");
        if (!(Array.isArray(step.groupby) && step.groupby.every((g) => typeof g === "string"))) no(`${q}/groupby`, "must be a list of fields");
        if (!(typeof step.as === "string" || (Array.isArray(step.as) && step.as.length === 2 && step.as.every((a) => typeof a === "string")))) no(`${q}/as`, "must be a name, or [start, end]");
        if (step.offset !== undefined && !["zero", "normalize", "center"].includes(step.offset as string)) no(`${q}/offset`, "must be zero, normalize or center");
        return;
      }
      if (step.fold !== undefined) { if (!(Array.isArray(step.fold) && step.fold.every((f) => typeof f === "string"))) no(`${q}/fold`, "must be a list of fields"); return; }
      no(q, "is not a transform that is done here (filter, aggregate, bin, timeUnit, stack, fold)");
    });
  };

  const data = (d: Json | undefined, p: string): void => {
    if (d === undefined || d === null) return;
    if (!isObj(d)) return no(p, "must be {\"values\": [...]}");
    if (d.url !== undefined) return no(`${p}/url`, "data is not fetched from an address by a chart: keep the rows in the app's data (a source can fill them) and bind them, \"data\": {\"values\": {\"@path\": \"/rows\"}}");
    for (const k of Object.keys(d)) if (!["values", "name"].includes(k)) no(`${p}/${esc(k)}`, k === "format" ? "the rows are JSON already: write dates as ISO strings" : `"${k}" is not read here: give the rows as "values"`);
    if (d.values !== undefined && !Array.isArray(d.values) && !bound(d.values)) no(`${p}/values`, "must be a list of rows, or bound to one ({\"@path\": …})");
  };

  const view = (s: Json | undefined, p: string, depth: number, inLayer: boolean): void => {
    if (!isObj(s)) return no(p, "must be a Vega-Lite spec (an object)");
    if (depth > 4) return no(p, "charts inside charts go four deep at most");
    for (const k of Object.keys(s)) {
      if (TOP_NOT[k]) no(`${p}/${k}`, TOP_NOT[k]!);
      else if (TOP_LOOKS.includes(k)) hm(`${p}/${k}`, `"${k}" is not drawn here (it is left out): the chart takes the app's colours and the place it is put in`);
      else if (!TOP.includes(k)) no(`${p}/${esc(k)}`, `"${k}" is not read here`);
    }
    data(s.data, `${p}/data`);
    transforms(s.transform, `${p}/transform`);
    for (const k of ["width", "height"] as const) if (s[k] !== undefined && !fin(s[k]) && s[k] !== "container" && !isObj(s[k]) && !bound(s[k])) no(`${p}/${k}`, "must be a number");
    if (s.title !== undefined && typeof s.title !== "string" && !(isObj(s.title) && (typeof s.title.text === "string" || bound(s.title.text) || bound(s.title)))) no(`${p}/title`, "must be a string or {\"text\": …}");
    const kinds = ["mark", "layer", "facet", "concat", "hconcat", "vconcat"].filter((k) => s[k] !== undefined);
    if (s.facet !== undefined && s.spec !== undefined) {
      const f = s.facet;
      if (!isObj(f)) no(`${p}/facet`, "must be {\"field\": …, \"type\": …}");
      else if (f.row !== undefined && f.column !== undefined) no(`${p}/facet`, "rows and columns at once are not drawn: facet by one field (and \"columns\")");
      else def(isObj(f.row) ? f.row : isObj(f.column) ? f.column : f, `${p}/facet${isObj(f.row) ? "/row" : isObj(f.column) ? "/column" : ""}`, "facet", undefined);
      if (isObj(s.spec) && (s.spec.facet !== undefined || s.spec.concat !== undefined || s.spec.hconcat !== undefined || s.spec.vconcat !== undefined)) no(`${p}/spec`, "what is split is one chart or a layer");
      return view(s.spec, `${p}/spec`, depth + 1, true);
    }
    if (kinds.length !== 1) return no(p, kinds.length ? `has ${kinds.join(" and ")}: a chart is one of mark, layer, facet (with spec), concat, hconcat, vconcat` : "needs a \"mark\" (with \"encoding\"), or \"layer\", \"facet\" with \"spec\", \"concat\", \"hconcat\" or \"vconcat\"");
    const kind = kinds[0]!;
    if (kind === "mark") { const m = markOf(s.mark, `${p}/mark`); return encoding(s.encoding, `${p}/encoding`, m, inLayer); }
    if (kind === "layer") {
      if (!Array.isArray(s.layer) || !s.layer.length) return no(`${p}/layer`, "must be a list of charts");
      if (inLayer && depth > 0 && s.spec === undefined && p.includes("/layer/")) return no(p, "a layer in a layer is not drawn: put all the parts in one layer");
      encoding(s.encoding, `${p}/encoding`, undefined, false);
      s.layer.forEach((l, i) => {
        if (isObj(l) && l.layer !== undefined) return no(`${p}/layer/${i}`, "a layer in a layer is not drawn: put all the parts in one layer");
        if (isObj(l) && l.mark === undefined) return no(`${p}/layer/${i}`, "needs a \"mark\"");
        view(l, `${p}/layer/${i}`, depth + 1, true);
      });
      return;
    }
    if (kind === "facet") return no(`${p}/facet`, "needs the chart that is split, as \"spec\"");
    if (inLayer) return no(`${p}/${kind}`, "charts side by side can't be inside a layer or a facet");
    const parts = s[kind];
    if (!Array.isArray(parts) || !parts.length) return no(`${p}/${kind}`, "must be a list of charts");
    parts.forEach((x, i) => view(x, `${p}/${kind}/${i}`, depth + 1, false));
  };
  view(spec, at, 0, false);
  return { errors, warnings };
}

// ---------------------------------------------------------------------------------------------------------------
// A spec and its rows worked out

interface Ch {
  name: string; field?: string; type: FieldType; agg?: Aggregate; bin?: Obj | true; unit?: TimePart[]; value?: Json; datum?: Json;
  title: string | null | undefined; scale: Obj | null; axis: Obj | null; legend: Obj | null; sort: Json | undefined; stack: Json | undefined; format?: string; has: boolean;
  /** The field of the worked-out rows it reads, and where its bin or its unit ends. */
  key?: string; key2?: string;
}
interface MarkDef extends Obj { type: Mark }
interface Layer {
  mark: MarkDef; enc: Record<string, Ch>; tips: Ch[]; allTips: boolean; rows: Row[]; raw: Row[]; index: number;
  /** The measure that is stacked, and the fields its start and end are in. */
  stacked?: "x" | "y" | "theta"; horizontal: boolean; facet?: Ch;
}
const cont = (c: Ch | undefined): boolean => !!c && (c.type === "quantitative" || c.type === "temporal");
const numOf = (c: Ch, v: unknown): number => (v === null || v === undefined || v === "" ? NaN : c.type === "temporal" || c.unit ? toTime(v) : toNumber(v));

function channel(name: string, d: Obj): Ch {
  const unit = typeof d.timeUnit === "string" ? timeParts(d.timeUnit) : undefined, agg = (AGGREGATES as readonly unknown[]).includes(d.aggregate) ? (d.aggregate as Aggregate) : undefined;
  const bin = d.bin === true ? true : isObj(d.bin) ? d.bin : undefined;
  const type: FieldType = (VEGA_TYPES as readonly unknown[]).includes(d.type) ? (d.type as FieldType) : agg || bin ? "quantitative" : unit ? "temporal" : d.datum !== undefined ? (typeof d.datum === "number" ? "quantitative" : "nominal") : "nominal";
  return {
    name, type, title: typeof d.title === "string" || d.title === null ? d.title : undefined, scale: d.scale === null ? null : isObj(d.scale) ? d.scale : {}, axis: d.axis === null ? null : isObj(d.axis) ? d.axis : {},
    legend: d.legend === null ? null : isObj(d.legend) ? d.legend : {}, sort: d.sort, stack: d.stack, has: typeof d.field === "string" || agg !== undefined,
    ...(typeof d.field === "string" ? { field: d.field } : {}), ...(agg ? { agg } : {}), ...(bin ? { bin } : {}), ...(unit ? { unit } : {}), ...(d.value !== undefined ? { value: d.value } : {}), ...(d.datum !== undefined ? { datum: d.datum } : {}),
    ...(typeof d.format === "string" ? { format: d.format } : {}),
  };
}
const OPS: Record<string, string> = { sum: "Sum", mean: "Mean", average: "Mean", median: "Median", min: "Min", max: "Max", distinct: "Distinct", valid: "Count", missing: "Missing", variance: "Variance", stdev: "Std dev", q1: "Q1", q3: "Q3" };
const titleOf = (c: Ch): string => (typeof c.title === "string" ? c.title : c.title === null ? "" : c.agg === "count" && !c.field ? "Count" : c.agg ? `${OPS[c.agg] ?? c.agg} of ${c.field}` : c.bin ? `${c.field} (binned)` : c.field ?? "");

function transformed(rows: Row[], steps: Json | undefined): Row[] {
  if (!Array.isArray(steps)) return rows;
  for (const s of steps) {
    if (!isObj(s)) continue;
    if (s.filter !== undefined) rows = rows.filter((r) => passes(r, s.filter!));
    else if (Array.isArray(s.aggregate)) rows = aggregateRows(rows, Array.isArray(s.groupby) ? (s.groupby as string[]) : [], (s.aggregate as Obj[]).map((a) => ({ op: a.op as Aggregate, as: String(a.as), ...(typeof a.field === "string" ? { field: a.field } : {}) })));
    else if (s.bin !== undefined && typeof s.field === "string") {
      const f = s.field, vals = rows.map((r) => toNumber(field(r, f))).filter(fin), ext = isObj(s.bin) && Array.isArray(s.bin.extent) ? (s.bin.extent as number[]) : [Math.min(...vals), Math.max(...vals)];
      const b = binParams(ext[0] ?? 0, ext[1] ?? 1, isObj(s.bin) ? (s.bin as { maxbins?: number; step?: number }) : {}), as = Array.isArray(s.as) ? (s.as as string[]) : [String(s.as), `${String(s.as)}_end`];
      rows = rows.map((r) => { const v = binStart(toNumber(field(r, f)), b); return { ...r, [as[0]!]: v, [as[1]!]: v + b.step }; });
    } else if (typeof s.timeUnit === "string" && typeof s.field === "string") {
      const parts = timeParts(s.timeUnit) ?? [], f = s.field, as = String(s.as);
      rows = rows.map((r) => { const t = timeFloor(toTime(field(r, f)), parts); return { ...r, [as]: t, [`${as}_end`]: timeEnd(t, parts) }; });
    } else if (typeof s.stack === "string") {
      const as = (Array.isArray(s.as) ? s.as : [s.as, `${String(s.as)}_end`]) as [string, string], sort = Array.isArray(s.sort) ? (s.sort as Obj[]) : [];
      const order = sort.length ? (a: Row, b: Row): number => { for (const k of sort) { const d = compare(field(a, String(k.field)), field(b, String(k.field))); if (d) return k.order === "descending" ? -d : d; } return 0; } : undefined;
      rows = stackRows(rows, { field: s.stack, groupby: (s.groupby ?? []) as string[], as, ...(typeof s.offset === "string" ? { offset: s.offset } : {}), ...(order ? { order } : {}) });
    } else if (Array.isArray(s.fold)) {
      const as = (Array.isArray(s.as) ? s.as : ["key", "value"]) as string[], out: Row[] = [];
      for (const r of rows) for (const f of s.fold as string[]) out.push({ ...r, [as[0] ?? "key"]: f, [as[1] ?? "value"]: field(r, f) });
      rows = out;
    }
  }
  return rows;
}
function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
}

function prepare(unit: Obj, base: Row[], parent: Obj, facetDef: Obj | undefined, index: number): Layer {
  let rows = transformed(base, unit.transform);
  const mark: MarkDef = isObj(unit.mark) ? (unit.mark as MarkDef) : { type: unit.mark as Mark };
  const raw: Obj = { ...parent, ...(isObj(unit.encoding) ? unit.encoding : {}) }, enc: Record<string, Ch> = {}, tips: Ch[] = [];
  for (const [name, d] of Object.entries(raw)) {
    if (["facet", "row", "column"].includes(name)) continue;
    if (name === "tooltip") { for (const t of Array.isArray(d) ? d : [d]) if (isObj(t)) tips.push(channel("tooltip", t)); }
    else if (isObj(d)) enc[name] = channel(name, d);
  }
  const facet = facetDef ? channel("facet", facetDef) : undefined, all = [...Object.values(enc), ...tips, ...(facet ? [facet] : [])];
  for (const c of all) {
    if (c.field === undefined) continue;
    const f = c.field;
    if (c.bin) {
      const vals = rows.map((r) => toNumber(field(r, f))).filter(fin), o = c.bin === true ? {} : c.bin, ext = Array.isArray(o.extent) ? (o.extent as number[]) : [vals.length ? Math.min(...vals) : 0, vals.length ? Math.max(...vals) : 1];
      const b = binParams(ext[0] ?? 0, ext[1] ?? 1, { maxbins: fin(o.maxbins) ? o.maxbins : c.name === "x" || c.name === "y" ? 10 : 6, ...(fin(o.step) ? { step: o.step } : {}), ...(o.nice === false ? { nice: false } : {}) });
      c.key = `bin_${f}`; c.key2 = `bin_${f}_end`;
      rows = rows.map((r) => { const v = binStart(toNumber(field(r, f)), b); return { ...r, [c.key!]: v, [c.key2!]: v + b.step }; });
    } else if (c.unit) {
      const parts = c.unit;
      c.key = `${parts.join("")}_${f}`; c.key2 = `${c.key}_end`;
      rows = rows.map((r) => { const t = timeFloor(toTime(field(r, f)), parts); return { ...r, [c.key!]: t, [c.key2!]: timeEnd(t, parts) }; });
    } else {
      c.key = f;
      // A path into a row ("a.x"): the value under that name, so that everything after reads rows by key.
      if (f.includes(".") && rows.some((r) => !(f in r))) rows = rows.map((r) => (f in r ? r : { ...r, [f]: field(r, f) }));
    }
  }
  const before = rows, aggs = all.filter((c) => c.agg);
  if (aggs.length) {
    const by = [...new Set(all.filter((c) => !c.agg && c.key !== undefined).flatMap((c) => (c.key2 ? [c.key!, c.key2] : [c.key!])))];
    const ops = aggs.map((c) => { c.key = c.agg === "count" && c.field === undefined ? "__count" : `${c.agg}_${c.field}`; return { op: c.agg!, as: c.key, ...(c.field !== undefined ? { field: c.field } : {}) }; });
    rows = aggregateRows(rows, by, ops);
  }
  const X = enc.x, Y = enc.y, type = mark.type;
  const measure = (c: Ch | undefined): boolean => !!c && c.type === "quantitative" && !c.bin && c.has;
  let horizontal = mark.orient === "horizontal" ? true : mark.orient === "vertical" ? false : measure(X) && (!measure(Y) || (!!X!.agg && !Y!.agg)) && !(Y && Y.type === "quantitative" && !Y.bin && !X!.agg && Y.agg);
  if (measure(Y) && !measure(X)) horizontal = mark.orient === "horizontal";
  if (type === "line" || type === "area") horizontal = mark.orient === "horizontal" || (mark.orient !== "vertical" && measure(X) && !measure(Y) && !!Y && !cont(X) === false && (Y.type !== "quantitative" || !!Y.bin));
  const layer: Layer = { mark, enc, tips, allTips: mark.tooltip === true || isObj(mark.tooltip), rows, raw: before, index, horizontal, ...(facet ? { facet } : {}) };

  // What is stacked: a bar's or an area's measure, when something else tells the rows of one place apart.
  const m = horizontal ? X : Y, dim = horizontal ? Y : X, m2 = horizontal ? enc.x2 : enc.y2;
  const by = ["color", "opacity", "size"].map((k) => enc[k]).filter((c): c is Ch => !!c && c.key !== undefined && !c.agg && c.key !== dim?.key);
  const off = horizontal ? enc.yOffset : enc.xOffset;
  if ((type === "bar" || type === "area") && measure(m) && !m2 && m!.stack !== null && m!.stack !== false && (by.length > 0 || m!.stack !== undefined)) {
    const colour = by[0], order = enc.order?.key !== undefined ? enc.order : undefined;
    const sortBy = order ? (a: Row, b: Row): number => (order.sort === "descending" ? -1 : 1) * compare(a[order.key!], b[order.key!]) : colour ? (a: Row, b: Row): number => -compare(a[colour.key!], b[colour.key!]) : undefined;
    layer.rows = stackRows(rows, { field: m!.key!, groupby: [dim?.key, dim?.key2, off?.key, facet?.key].filter((k): k is string => k !== undefined), as: ["__s0", "__s1"],
      ...(typeof m!.stack === "string" ? { offset: m!.stack } : {}), ...(sortBy ? { order: sortBy } : {}) });
    layer.stacked = horizontal ? "x" : "y";
  }
  if (type === "arc" && enc.theta?.key !== undefined) {
    const colour = enc.color?.key, order = enc.order?.key !== undefined ? enc.order : undefined;
    layer.rows = stackRows(rows.filter((r) => fin(toNumber(r[enc.theta!.key!])) && toNumber(r[enc.theta!.key!]) >= 0), { field: enc.theta.key, groupby: facet?.key !== undefined ? [facet.key] : [], as: ["__s0", "__s1"],
      ...(order ? { order: (a: Row, b: Row): number => (order.sort === "descending" ? -1 : 1) * compare(a[order.key!], b[order.key!]) } : colour !== undefined ? { order: (a: Row, b: Row): number => compare(a[colour], b[colour]) } : {}) });
    layer.stacked = "theta";
  }
  return layer;
}

// ---------------------------------------------------------------------------------------------------------------
// Scales

interface Tick { at: number; label: string }
interface Scale {
  kind: "band" | "point" | "linear" | "time"; domain: unknown[]; size: number; bw: number; ch: Ch; title: string; ticks: Tick[]; grid: boolean;
  /** Where a value is: a band's start for a band scale. NaN when it is not on the scale. */
  at(v: unknown): number;
  /** The middle of a value's band, or the value's place. */
  mid(v: unknown): number;
  label(v: unknown): string;
}
const idOf = (v: unknown): string => (v instanceof Date ? String(v.getTime()) : String(v));

function show(c: Ch, v: unknown): string {
  if (v === null || v === undefined) return "";
  if (c.unit) return formatTime(toTime(v), c.format ?? timeUnitFormat(c.unit));
  if (c.type === "temporal") { const t = toTime(v); if (!fin(t)) return String(v); const d = new Date(t); return formatTime(t, c.format ?? (d.getHours() || d.getMinutes() ? "%b %-d, %Y %H:%M" : "%b %-d, %Y")); }
  if (typeof v === "number") return c.format !== undefined ? formatNumber(v, c.format) : formatNumber(Math.round(v * 1e6) / 1e6);
  if (c.type === "quantitative" && c.format !== undefined && fin(toNumber(v))) return formatNumber(toNumber(v), c.format);
  return String(v);
}

function discreteDomain(layers: Layer[], name: string): unknown[] {
  const first = layers.find((l) => l.enc[name]?.key !== undefined), c = first?.enc[name];
  const seen = new Map<string, unknown>();
  for (const l of layers) {
    const k = l.enc[name];
    if (k?.key !== undefined) for (const r of l.rows) { const v = r[k.key]; if (v !== null && v !== undefined && !(typeof v === "number" && Number.isNaN(v))) seen.set(idOf(v), v); }
    else if (k?.datum !== undefined) seen.set(idOf(k.datum), k.datum);
  }
  if (!c || !first) return [...seen.values()];
  if (Array.isArray(c.scale?.domain)) return c.scale.domain as unknown[];
  let values = [...seen.values()];
  const sort = c.sort;
  if (sort === null) return values;
  if (Array.isArray(sort)) { const given = sort.filter((v) => seen.has(idOf(v))), rest = values.filter((v) => !sort.some((s) => idOf(s) === idOf(v))); return [...given, ...rest]; }
  values = values.sort(compare);
  if (sort === "descending") return values.reverse();
  // By another channel's values, or by a field of the data.
  const by = typeof sort === "string" && sort !== "ascending" ? { enc: sort.replace(/^-/, ""), desc: sort.startsWith("-") } : isObj(sort) ? { enc: typeof sort.encoding === "string" ? sort.encoding : undefined, field: typeof sort.field === "string" ? sort.field : undefined, op: sort.op as Aggregate | undefined, desc: sort.order === "descending" } : undefined;
  if (by) {
    const other = by.enc ? first.enc[by.enc] : undefined, weight = new Map<string, number>();
    const src = other?.key !== undefined ? first.rows : first.raw, f = other?.key ?? by.field;
    if (f !== undefined) {
      for (const g of groups(src.filter((r) => r[c.key!] !== undefined), [c.key!])) weight.set(idOf(g.rows[0]![c.key!]), aggregate(by.op ?? (other ? "sum" : first.stacked ? "sum" : "min"), g.rows.map((r) => field(r, f))));
      values = values.sort((a, b) => (weight.get(idOf(a)) ?? 0) - (weight.get(idOf(b)) ?? 0));
      if (by.desc) values.reverse();
    }
  }
  return values;
}

function positional(layers: Layer[], axis: "x" | "y", size: number, count?: number): Scale | undefined {
  // A channel with a "value" only is a place in the plot: it needs no scale and makes no axis.
  const scaled = (ch: Ch | undefined): Ch | undefined => (ch && (ch.has || ch.datum !== undefined) ? ch : undefined);
  const withIt = layers.filter((l) => scaled(l.enc[axis]) || scaled(l.enc[`${axis}2`]));
  const first = withIt.find((l) => l.enc[axis]?.has) ?? withIt[0];
  const c = scaled(first?.enc[axis]) ?? scaled(first?.enc[`${axis}2`]);
  if (!c || !first) return undefined;
  const sc = c.scale ?? {}, title = titleOf(c);
  const labelOf = (v: unknown): string => show(c, v);
  if (!cont(c)) {
    const domain = discreteDomain(layers, axis), marks = withIt.filter((l) => l.enc[axis] && !cont(l.enc[axis])).map((l) => l.mark.type), n = Math.max(1, domain.length);
    const band = marks.some((m) => m === "bar" || m === "rect" || m === "tick"), offset = layers.some((l) => l.enc[`${axis}Offset`]);
    let inner = !band ? 1 : marks.includes("rect") ? 0 : offset ? 0.2 : marks.includes("bar") ? 0.1 : 0.25, outer = !band ? 0.5 : marks.includes("rect") ? 0 : offset ? 0.2 : marks.includes("bar") ? 0.05 : 0.125;
    if (fin(sc.padding)) { inner = band ? sc.padding : 1; outer = sc.padding; }
    if (fin(sc.paddingInner) && band) inner = sc.paddingInner;
    if (fin(sc.paddingOuter)) outer = sc.paddingOuter;
    const step = size / Math.max(1e-9, n - inner + 2 * outer), bw = band ? step * (1 - inner) : 0, index = new Map(domain.map((v, i) => [idOf(v), sc.reverse === true ? n - 1 - i : i]));
    const at = (v: unknown): number => { const i = index.get(idOf(v)); return i === undefined ? NaN : outer * step + i * step; };
    return { kind: band ? "band" : "point", domain, size, bw, ch: c, title, grid: c.axis?.grid === true, at, mid: (v) => at(v) + bw / 2, label: labelOf, ticks: domain.map((v) => ({ at: at(v) + bw / 2, label: labelOf(v) })) };
  }
  // A continuous scale: all the layers' values, their second ends and what is stacked.
  const time = c.type === "temporal";
  let lo = Infinity, hi = -Infinity, binned = false, unit = false;
  const take = (v: number): void => { if (fin(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
  for (const l of withIt) {
    for (const name of [axis, `${axis}2`]) {
      const k = l.enc[name];
      if (!k) continue;
      if (k.datum !== undefined) take(numOf(k, k.datum));
      if (k.key === undefined) continue;
      const stacked = l.stacked === axis && name === axis;
      if (k.bin) binned = true;
      if (k.unit && (l.mark.type === "bar" || l.mark.type === "rect")) unit = true;
      for (const r of l.rows) {
        if (stacked) { take(toNumber(r.__s0)); take(toNumber(r.__s1)); } else take(numOf(k, r[k.key]));
        if (k.key2 !== undefined && (k.bin || (k.unit && (l.mark.type === "bar" || l.mark.type === "rect")))) take(numOf(k, r[k.key2]));
      }
    }
  }
  if (!fin(lo) || !fin(hi)) { lo = 0; hi = time ? 1 : 1; }
  const given = Array.isArray(sc.domain) && sc.domain.length >= 2 ? [numOf(c, sc.domain[0]), numOf(c, sc.domain[sc.domain.length - 1])] : undefined;
  if (given && fin(given[0]) && fin(given[1])) { lo = given[0]!; hi = given[1]!; }
  else if (!time) {
    const measures = withIt.some((l) => (l.mark.type === "bar" || l.mark.type === "area") && (l.horizontal ? axis === "x" : axis === "y") && !l.enc[`${axis}2`]);
    // Vega-Lite's rule: zero is in, but not on the axis a bar, an area or a line runs along, and not for bins.
    const along = ["bar", "area", "line"].includes(first.mark.type) && (first.horizontal ? axis === "y" : axis === "x");
    if (sc.zero === true || (sc.zero !== false && ((!binned && !along) || measures))) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (lo === hi) { if (lo === 0) hi = 1; else { lo = Math.min(lo, 0); hi = Math.max(hi, 0); } }
    if (sc.nice !== false && !binned) [lo, hi] = nice(lo, hi, fin(sc.nice) ? sc.nice : 10);
  } else if (lo === hi) { lo -= 43200e3; hi += 43200e3; }
  const flip = (axis === "y") !== (sc.reverse === true), span = hi - lo || 1;
  const at = (v: unknown): number => { const n = numOf(c, v); return fin(n) ? (flip ? size - ((n - lo) / span) * size : ((n - lo) / span) * size) : NaN; };
  const want = fin(c.axis?.tickCount) ? (c.axis!.tickCount as number) : count ?? Math.ceil(size / 40);
  const fixedTicks = Array.isArray(c.axis?.values) ? (c.axis!.values as Json[]).map((v) => numOf(c, v)).filter(fin) : undefined;
  const values = fixedTicks ?? (time ? timeTicks(lo, hi, want) : ticks(lo, hi, want));
  const fmt = c.axis && typeof c.axis.format === "string" ? c.axis.format : c.format;
  const write = time ? (v: number): string => (fmt !== undefined ? formatTime(v, fmt) : unit && c.unit ? formatTime(v, timeUnitFormat(c.unit)) : timeTickLabel(v)) : fmt !== undefined ? (v: number): string => formatNumber(v, fmt) : tickFormat(lo, hi, want);
  return { kind: time ? "time" : "linear", domain: [lo, hi], size, bw: 0, ch: c, title, grid: c.axis?.grid !== false, at, mid: at, label: (v) => (typeof v === "number" ? write(v) : show(c, v)), ticks: values.map((v) => ({ at: at(v), label: write(v) })) };
}

function hex(c: string): [number, number, number] { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function ramp(stops: string[], t: number): string {
  const u = Math.max(0, Math.min(1, fin(t) ? t : 0)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(u)), f = u - i, a = hex(stops[i]!), b = hex(stops[i + 1]!);
  return `#${[0, 1, 2].map((k) => Math.round(a[k]! + (b[k]! - a[k]!) * f).toString(16).padStart(2, "0")).join("")}`;
}
interface ColorScale { kind: "category" | "ramp"; ch: Ch; title: string; of(v: unknown): string; entries: { label: string; color: string }[]; stops?: string[]; ends?: [string, string] }
function colorScale(layers: Layer[]): ColorScale | undefined {
  const first = layers.find((l) => l.enc.color?.key !== undefined) ?? layers.find((l) => l.enc.color?.datum !== undefined), c = first?.enc.color;
  if (!c || c.scale === null) return undefined;
  const sc = c.scale, range = Array.isArray(sc.range) && sc.range.every((x) => typeof x === "string") ? (sc.range as string[]) : undefined, scheme = typeof sc.scheme === "string" ? sc.scheme : undefined;
  if (c.type === "quantitative" || c.type === "temporal") {
    let lo = Infinity, hi = -Infinity;
    for (const l of layers) { const k = l.enc.color; if (k?.key !== undefined) for (const r of l.rows) { const v = numOf(k, r[k.key]); if (fin(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } } }
    if (Array.isArray(sc.domain) && sc.domain.length >= 2) { lo = numOf(c, sc.domain[0]); hi = numOf(c, sc.domain[sc.domain.length - 1]); }
    if (!fin(lo) || !fin(hi)) { lo = 0; hi = 1; }
    let stops = range && range.every((x) => /^#[0-9a-f]{6}$/i.test(x)) && range.length > 1 ? range : RAMPS[scheme ?? ""] ?? RAMPS.viridis!;
    if (sc.reverse === true) stops = [...stops].reverse();
    return { kind: "ramp", ch: c, title: titleOf(c), stops, ends: [show(c, lo), show(c, hi)], entries: [], of: (v) => ramp(stops, hi === lo ? 0.5 : (numOf(c, v) - lo) / (hi - lo)) };
  }
  const domain = discreteDomain(layers, "color"), index = new Map(domain.map((v, i) => [idOf(v), i]));
  const stops = c.type === "ordinal" || (scheme !== undefined && RAMPS[scheme]) ? RAMPS[scheme ?? ""] ?? RAMPS.blues! : undefined;
  const palette = range ?? (stops ? domain.map((_, i) => ramp(stops, domain.length < 2 ? 0.5 : i / (domain.length - 1))) : VEGA_CATEGORY);
  const pick = (i: number): string => palette[(sc.reverse === true ? domain.length - 1 - i : i) % palette.length]!;
  return { kind: "category", ch: c, title: titleOf(c), of: (v) => { const i = index.get(idOf(v)); return i === undefined ? "#8e99a8" : pick(i); }, entries: domain.map((v, i) => ({ label: show(c, v), color: pick(i) })) };
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing

type Node = Obj;
/** What a chart came to, for those who check it against Vega: each plot's place, scales and marks, in the plot's
 *  own coordinates. */
export interface VegaCell { plot: { x: number; y: number; width: number; height: number }; facet?: string; x?: { kind: string; domain: unknown[]; ticks: number[]; bandwidth: number }; y?: { kind: string; domain: unknown[]; ticks: number[]; bandwidth: number };
  marks: { mark: string; items: Record<string, number | string>[] }[] }
export interface VegaChart {
  viewBox: [number, number, number, number]; nodes: Node[]; defs: Node[];
  /** The most the canvas is to grow to, in the screen's unit. */
  width: number;
  /** What a touched mark says: the mark's id → lines. */
  tips: Record<string, string[]>;
  /** What the chart is, for a screen reader. */
  label: string; error?: string; cells: VegaCell[];
}
interface Out { nodes: Node[]; defs: Node[]; tips: Record<string, string[]>; anchors: Record<string, [number, number]>; cells: VegaCell[]; count: number }

const FG = "currentColor", FONT = 11;
/** The room over a plot for the name of what goes up its side: clear of the top tick's label. */
const TITLE_ROOM = 19;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const text = (s: string, x: number, y: number, more: Obj = {}): Node => ({ type: "text", text: s, x: r2(x), y: r2(y), "font-size": FONT, fill: FG, "fill-opacity": 0.72, ...more });
function clip(s: string, room: number, size = FONT): string {
  if (textWidth(s, size) <= room) return s;
  let out = s;
  while (out.length > 1 && textWidth(`${out}…`, size) > room) out = out.slice(0, -1);
  return `${out}…`;
}

function curve(pts: [number, number][], how: string, start: "M" | "L"): string {
  if (!pts.length) return "";
  const p = (q: [number, number]): string => `${r2(q[0])} ${r2(q[1])}`;
  let d = `${start}${p(pts[0]!)}`;
  if (how === "step" || how === "step-before" || how === "step-after") {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!, b = pts[i]!;
      if (how === "step-after") d += `H${r2(b[0])}V${r2(b[1])}`;
      else if (how === "step-before") d += `V${r2(b[1])}H${r2(b[0])}`;
      else { const m = (a[0] + b[0]) / 2; d += `H${r2(m)}V${r2(b[1])}H${r2(b[0])}`; }
    }
    return d;
  }
  if (how === "linear" || pts.length < 3) { for (let i = 1; i < pts.length; i++) d += `L${p(pts[i]!)}`; return d; }
  // Monotone in x (d3's curveMonotoneX): no overshoot between points.
  const sign = (v: number): number => (v < 0 ? -1 : 1);
  const slope3 = (a: [number, number], b: [number, number], c: [number, number]): number => {
    const h0 = b[0] - a[0], h1 = c[0] - b[0], s0 = (b[1] - a[1]) / (h0 || (h1 < 0 ? -0 : 0)), s1 = (c[1] - b[1]) / (h1 || (h0 < 0 ? -0 : 0)), q = (s0 * h1 + s1 * h0) / (h0 + h1);
    return (sign(s0) + sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(q)) || 0;
  };
  const n = pts.length, t = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) t[i] = slope3(pts[i - 1]!, pts[i]!, pts[i + 1]!);
  const slope2 = (a: [number, number], b: [number, number], k: number): number => { const h = b[0] - a[0]; return h ? ((3 * (b[1] - a[1])) / h - k) / 2 : k; };
  t[0] = slope2(pts[0]!, pts[1]!, t[1]!); t[n - 1] = slope2(pts[n - 2]!, pts[n - 1]!, t[n - 2]!);
  for (let i = 1; i < n; i++) { const a = pts[i - 1]!, b = pts[i]!, dx = (b[0] - a[0]) / 3; d += `C${r2(a[0] + dx)} ${r2(a[1] + dx * t[i - 1]!)} ${r2(b[0] - dx)} ${r2(b[1] - dx * t[i]!)} ${p(b)}`; }
  return d;
}
function arc(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  // Angles from twelve o'clock, clockwise.
  const pt = (r: number, a: number): string => `${r2(cx + r * Math.sin(a))} ${r2(cy - r * Math.cos(a))}`;
  if (a1 - a0 >= Math.PI * 2 - 1e-6) { const m = a0 + Math.PI; return `M${pt(r1, a0)}A${r2(r1)} ${r2(r1)} 0 1 1 ${pt(r1, m)}A${r2(r1)} ${r2(r1)} 0 1 1 ${pt(r1, a0)}Z${r0 > 0 ? `M${pt(r0, a0)}A${r2(r0)} ${r2(r0)} 0 1 0 ${pt(r0, m)}A${r2(r0)} ${r2(r0)} 0 1 0 ${pt(r0, a0)}Z` : ""}`; }
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return r0 > 0 ? `M${pt(r1, a0)}A${r2(r1)} ${r2(r1)} 0 ${large} 1 ${pt(r1, a1)}L${pt(r0, a1)}A${r2(r0)} ${r2(r0)} 0 ${large} 0 ${pt(r0, a0)}Z` : `M${r2(cx)} ${r2(cy)}L${pt(r1, a0)}A${r2(r1)} ${r2(r1)} 0 ${large} 1 ${pt(r1, a1)}Z`;
}

interface Plot { x: number; y: number; w: number; h: number }
interface Scales { x?: Scale | undefined; y?: Scale | undefined; color?: ColorScale | undefined; size?: ((v: unknown) => number) | undefined; opacity?: ((v: unknown) => number) | undefined; offsets: Map<Layer, { domain: unknown[]; index: Map<string, number> }> }

/** One layer's marks in one plot. */
function drawLayer(l: Layer, rows: Row[], plot: Plot, s: Scales, pre: string, out: Out, cell: VegaCell): void {
  const { mark, enc } = l, type = mark.type, X = enc.x, Y = enc.y, items: Record<string, number | string>[] = [];
  cell.marks.push({ mark: type, items });
  const fixed = (c: Ch | undefined): Json | undefined => (c && c.value !== undefined ? c.value : undefined);
  const colourOf = (r: Row): string => {
    const c = enc.color;
    if (c?.key !== undefined) return c.scale === null ? String(r[c.key]) : s.color ? s.color.of(r[c.key]) : VEGA_CATEGORY[0]!;
    if (c?.datum !== undefined && s.color) return s.color.of(c.datum);
    const v = fixed(c) ?? mark.color ?? (type === "text" || type === "rule" ? FG : undefined);
    return typeof v === "string" ? v : VEGA_CATEGORY[0]!;
  };
  const opacityOf = (r: Row): number | undefined => {
    const c = enc.opacity;
    if (c?.key !== undefined && s.opacity) return s.opacity(r[c.key]);
    const v = fixed(c) ?? mark.opacity;
    return fin(v) ? v : type === "point" || type === "circle" || type === "tick" ? 0.7 : undefined;
  };
  const tipFor = (r: Row): string[] | undefined => {
    const chs = l.tips.length ? l.tips : l.allTips ? Object.values(enc).filter((c) => c.key !== undefined && c.name !== "order") : [];
    const lines = chs.filter((c) => c.key !== undefined).map((c) => { const t = titleOf(c), v = show(c, r[c.key!]); return t ? `${t}: ${v}` : v; });
    return lines.length ? lines.slice(0, 8) : undefined;
  };
  let serial = 0;
  const tipped = l.tips.length > 0 || l.allTips;
  const put = (node: Node, r: Row | undefined, ax: number, ay: number): void => {
    if (out.count >= MAX_CANVAS_NODES - 60) { out.count++; return; }
    const lines = r && tipped ? tipFor(r) : undefined;
    if (lines) { const id = `${pre}m${l.index}_${serial}`; node.id = id; out.tips[id] = lines; out.anchors[id] = [plot.x + ax, plot.y + ay]; }
    serial++; out.count++;
    out.nodes.push(node);
  };
  const tr = `translate(${r2(plot.x)} ${r2(plot.y)})`;
  // A value's stretch along an axis: its band, its bin, its two ends; or a place only.
  // A channel's "value" is a place in the plot itself, from its left or its top ("width" and "height": the far side).
  const pixel = (c: Ch | undefined, axis: "x" | "y"): number | undefined => {
    const v = c?.key === undefined && c?.datum === undefined ? c?.value : undefined;
    return fin(v) ? v : v === "width" && axis === "x" ? plot.w : v === "height" && axis === "y" ? plot.h : undefined;
  };
  const stretch = (axis: "x" | "y", r: Row, spacing: number): { a: number; b: number } | { at: number } | undefined => {
    const c = enc[axis], c2 = enc[`${axis}2`], sc = axis === "x" ? s.x : s.y, size = axis === "x" ? plot.w : plot.h;
    const p1 = pixel(c, axis), p2 = pixel(c2, axis);
    const end2 = (): number | undefined => (p2 !== undefined ? p2 : c2 && sc && (c2.datum !== undefined || c2.key !== undefined) ? sc.at(c2.datum !== undefined ? c2.datum : r[c2.key!]) : undefined);
    if (p1 !== undefined) { const b = end2(); return b !== undefined ? { a: p1, b } : { at: p1 }; }
    if (!sc || !c) return p2 !== undefined ? { at: p2 } : c2 && sc ? { at: sc.mid(c2.datum !== undefined ? c2.datum : r[c2.key!]) } : undefined;
    const v = c.datum !== undefined ? c.datum : c.key !== undefined ? r[c.key] : undefined;
    if (l.stacked === axis) return { a: sc.at(r.__s0), b: sc.at(r.__s1) };
    if (c2) { const b = end2(); return b !== undefined ? { a: sc.at(v), b } : { at: sc.mid(v) }; }
    if (sc.kind === "band") {
      let a = sc.at(v), w = sc.bw;
      const off = enc[`${axis}Offset`], o = s.offsets.get(l);
      if (off?.key !== undefined && o && o.domain.length) { const i = o.index.get(idOf(r[off.key])) ?? 0; w = sc.bw / o.domain.length; a += i * w; }
      return { a, b: a + w };
    }
    if (c.key2 !== undefined && (c.bin || c.unit) && sc.kind !== "point") { const a = sc.at(r[c.key!]), b = sc.at(r[c.key2]); return a <= b ? { a: a + spacing, b } : { a, b: b + spacing }; }
    void size;
    return { at: sc.mid(v) };
  };
  const place = (axis: "x" | "y", r: Row): number => {
    const c = enc[axis], sc = axis === "x" ? s.x : s.y, size = axis === "x" ? plot.w : plot.h, px = pixel(c, axis);
    if (px !== undefined) return px;
    if (!c || !sc) return size / 2;
    if (l.stacked === axis) return sc.at(r.__s1);
    const v = c.datum !== undefined ? c.datum : r[c.key!];
    if (sc.kind === "band") { const st = stretch(axis, r, 0); return st && "a" in st ? (st.a + st.b) / 2 : NaN; }
    if (c.bin && c.key2 !== undefined) return (sc.at(v) + sc.at(r[c.key2])) / 2;
    return sc.mid(v);
  };
  const ok = (...v: number[]): boolean => v.every(fin);

  if (type === "bar" || type === "rect") {
    for (const r of rows) {
      const box: Record<"x" | "y", [number, number] | undefined> = { x: undefined, y: undefined };
      for (const axis of ["x", "y"] as const) {
        const size = axis === "x" ? plot.w : plot.h, sc = axis === "x" ? s.x : s.y, c = enc[axis], measure = type === "bar" && (l.horizontal ? axis === "x" : axis === "y");
        const st = stretch(axis, r, type === "bar" ? 1 : 0);
        if (st && "a" in st) box[axis] = [st.a, st.b];
        else if (measure && st && sc && c) {
          // From the baseline (zero, or the scale's nearer end) to the value.
          const zero = sc.at(0), base = fin(zero) ? Math.max(0, Math.min(size, zero)) : axis === "y" ? size : 0;
          box[axis] = [base, st.at];
        } else if (st) { const thick = fin(mark.size) ? mark.size : fin(mark[axis === "x" ? "width" : "height"]) ? (mark[axis === "x" ? "width" : "height"] as number) : 5; box[axis] = [st.at - thick / 2, st.at + thick / 2]; }
        else box[axis] = type === "bar" && !measure ? [size * 0.1, size * 0.9] : [0, size];
        const want = fin(mark.size) ? mark.size : fin(fixed(enc.size)) ? (fixed(enc.size) as number) : undefined;
        if (want !== undefined && type === "bar" && !measure && box[axis]) { const m = (box[axis]![0] + box[axis]![1]) / 2; box[axis] = [m - want / 2, m + want / 2]; }
      }
      const [x0, x1] = box.x!, [y0, y1] = box.y!;
      if (!ok(x0, x1, y0, y1)) continue;
      const x = Math.min(x0, x1), y = Math.min(y0, y1), w = Math.abs(x1 - x0), h = Math.abs(y1 - y0), o = opacityOf(r), fill = colourOf(r);
      items.push({ x: r2(x), y: r2(y), width: r2(w), height: r2(h), fill });
      put({ type: "rect", x: r2(x), y: r2(y), width: r2(w), height: r2(h), fill, transform: tr, ...(fin(mark.cornerRadius) ? { rx: Math.min(mark.cornerRadius, w / 2, h / 2) } : {}), ...(o !== undefined ? { "fill-opacity": o } : {}) }, r, x + w / 2, y);
    }
    return;
  }
  if (type === "line" || type === "area") {
    const series = enc.color?.key !== undefined ? groups(rows, [enc.color.key]) : [{ key: "", rows }];
    const how = INTERPOLATE.includes(mark.interpolate as string) ? (mark.interpolate as string) : mark.interpolate !== undefined ? "monotone" : "linear";
    const dimAxis = l.horizontal ? "y" : "x", mesAxis = l.horizontal ? "x" : "y", mes = enc[mesAxis], msc = mesAxis === "x" ? s.x : s.y, msize = mesAxis === "x" ? plot.w : plot.h;
    const order = enc.order?.key;
    series.forEach((g, gi) => {
      const pts = g.rows.map((r) => ({ r, d: place(dimAxis, r), m: place(mesAxis, r), m0: l.stacked === mesAxis && msc ? msc.at(r.__s0) : enc[`${mesAxis}2`] && msc ? msc.at(enc[`${mesAxis}2`]!.datum ?? r[enc[`${mesAxis}2`]!.key!]) : NaN })).filter((q) => ok(q.d, q.m));
      if (order !== undefined) pts.sort((a, b) => compare(a.r[order], b.r[order])); else pts.sort((a, b) => a.d - b.d);
      if (!pts.length) return;
      const zero = msc ? msc.at(0) : NaN, base = fin(zero) ? Math.max(0, Math.min(msize, zero)) : mesAxis === "y" ? msize : 0;
      const xy = (d: number, m: number): [number, number] => (l.horizontal ? [m, d] : [d, m]);
      const top = pts.map((q) => xy(q.d, q.m)), colour = colourOf(pts[0]!.r), o = opacityOf(pts[0]!.r), width = fin(mark.strokeWidth) ? mark.strokeWidth : fin(fixed(enc.size)) ? (fixed(enc.size) as number) : 2;
      const dash: Obj = Array.isArray(mark.strokeDash) ? { "stroke-dasharray": (mark.strokeDash as number[]).join(" ") } : {};
      const interp = l.horizontal && how === "monotone" ? "linear" : how;
      for (const q of pts) items.push({ x: r2(xy(q.d, q.m)[0]), y: r2(xy(q.d, q.m)[1]), ...(type === "area" ? { [l.horizontal ? "x2" : "y2"]: r2(fin(q.m0) ? q.m0 : base) } : {}), series: gi, stroke: colour });
      if (type === "area") {
        const bottom = pts.map((q) => xy(q.d, fin(q.m0) ? q.m0 : base)).reverse();
        put({ type: "path", d: `${curve(top, interp, "M")}${curve(bottom, interp, "L")}Z`, fill: colour, "fill-opacity": o ?? (l.stacked ? 0.9 : 0.55), transform: tr }, undefined, 0, 0);
        if (mark.line === true || isObj(mark.line)) put({ type: "path", d: curve(top, interp, "M"), fill: "none", stroke: colour, "stroke-width": width, "stroke-linejoin": "round", transform: tr }, undefined, 0, 0);
      } else put({ type: "path", d: curve(top, interp, "M"), fill: "none", stroke: colour, "stroke-width": width, "stroke-linejoin": "round", "stroke-linecap": "round", transform: tr, ...dash, ...(o !== undefined ? { "stroke-opacity": o } : {}) }, undefined, 0, 0);
      // Points that are asked for are drawn; with a tooltip each point is there to be touched, seen or not.
      const dots = mark.point === true || isObj(mark.point);
      if (dots || tipped) for (const q of pts) { const [px, py] = xy(q.d, q.m); put({ type: "circle", cx: r2(px), cy: r2(py), r: dots ? 3 : 9, fill: colour, transform: tr, ...(dots ? {} : { "fill-opacity": 0 }) }, q.r, px, py - 4); }
    });
    return;
  }
  if (type === "point" || type === "circle") {
    const filled = type === "circle" || mark.filled === true;
    for (const r of rows) {
      const x = place("x", r), y = place("y", r);
      if (!ok(x, y)) continue;
      const area = enc.size?.key !== undefined && s.size ? s.size(r[enc.size.key]) : fin(fixed(enc.size)) ? (fixed(enc.size) as number) : fin(mark.size) ? mark.size : 30;
      const rad = Math.sqrt(Math.max(0, area) / Math.PI), colour = colourOf(r), o = opacityOf(r);
      items.push({ x: r2(x), y: r2(y), size: r2(area), fill: colour });
      put({ type: "circle", cx: r2(x), cy: r2(y), r: r2(rad), transform: tr, ...(filled ? { fill: colour, ...(o !== undefined ? { "fill-opacity": o } : {}) } : { fill: colour, "fill-opacity": 0, stroke: colour, "stroke-width": fin(mark.strokeWidth) ? mark.strokeWidth : 2, ...(o !== undefined ? { "stroke-opacity": o } : {}) }) }, r, x, y - rad);
    }
    return;
  }
  if (type === "tick") {
    for (const r of rows) {
      const along = l.horizontal || (X && cont(X) && !(Y && cont(Y))) ? "x" : "y", across = along === "x" ? "y" : "x";
      const p = place(along, r), st = stretch(across, r, 0), size = across === "x" ? plot.w : plot.h;
      const len = st && "a" in st ? [st.a, st.b] : [(st ? st.at : size / 2) - 7.5, (st ? st.at : size / 2) + 7.5], thick = fin(mark.thickness) ? mark.thickness : 1;
      if (!ok(p, len[0]!, len[1]!)) continue;
      const x = along === "x" ? p - thick / 2 : len[0]!, y = along === "x" ? len[0]! : p - thick / 2, w = along === "x" ? thick : len[1]! - len[0]!, h = along === "x" ? len[1]! - len[0]! : thick, colour = colourOf(r);
      items.push({ x: r2(x), y: r2(y), width: r2(w), height: r2(h), fill: colour });
      put({ type: "rect", x: r2(x), y: r2(y), width: r2(w), height: r2(h), fill: colour, "fill-opacity": opacityOf(r) ?? 0.7, transform: tr }, r, x + w / 2, y);
    }
    return;
  }
  if (type === "rule") {
    const list = rows.length ? rows : [{}], seen = new Set<string>();
    for (const r of list) {
      const sx = stretch("x", r, 0), sy = stretch("y", r, 0);
      const xs: [number, number] = sx && "a" in sx ? [sx.a, sx.b] : sx ? [sx.at, sx.at] : [0, plot.w], ys: [number, number] = sy && "a" in sy ? [sy.a, sy.b] : sy ? [sy.at, sy.at] : [0, plot.h];
      if (sx && "a" in sx && s.x?.kind === "band" && !enc.x2) xs[0] = xs[1] = (sx.a + sx.b) / 2;
      if (sy && "a" in sy && s.y?.kind === "band" && !enc.y2) ys[0] = ys[1] = (sy.a + sy.b) / 2;
      if (!ok(...xs, ...ys)) continue;
      const k = `${xs.join(",")},${ys.join(",")}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const colour = colourOf(r), o = opacityOf(r);
      items.push({ x: r2(xs[0]), y: r2(ys[0]), x2: r2(xs[1]), y2: r2(ys[1]) });
      put({ type: "line", x1: r2(xs[0]), y1: r2(ys[0]), x2: r2(xs[1]), y2: r2(ys[1]), stroke: colour, "stroke-width": fin(mark.strokeWidth) ? mark.strokeWidth : fin(fixed(enc.size)) ? (fixed(enc.size) as number) : 1, transform: tr,
        ...(Array.isArray(mark.strokeDash) ? { "stroke-dasharray": (mark.strokeDash as number[]).join(" ") } : {}), ...(o !== undefined ? { "stroke-opacity": o } : colour === FG ? { "stroke-opacity": 0.6 } : {}) }, r, (xs[0] + xs[1]) / 2, Math.min(ys[0], ys[1]));
    }
    return;
  }
  if (type === "text") {
    const size = fin(mark.fontSize) ? mark.fontSize : fin(fixed(enc.size)) ? (fixed(enc.size) as number) : FONT, t = enc.text;
    const anchor = mark.align === "left" ? "start" : mark.align === "right" ? "end" : "middle", lift = mark.baseline === "top" ? size * 0.8 : mark.baseline === "bottom" ? -size * 0.2 : size * 0.35;
    const list = rows.length || !t || t.key !== undefined ? rows : [{}];
    for (const r of list) {
      const x = place("x", r) + (fin(mark.dx) ? mark.dx : 0), y = place("y", r) + (fin(mark.dy) ? mark.dy : 0);
      const str = t ? (t.key !== undefined ? show(t, r[t.key]) : t.datum !== undefined ? show(t, t.datum) : typeof t.value === "string" || typeof t.value === "number" ? String(t.value) : "") : typeof mark.text === "string" ? mark.text : "";
      if (!ok(x, y) || !str) continue;
      const o = opacityOf(r);
      items.push({ x: r2(x), y: r2(y), text: str });
      put({ type: "text", text: str, x: r2(x), y: r2(y + lift), "font-size": size, "text-anchor": anchor, fill: colourOf(r), transform: tr, ...(mark.fontWeight === "bold" || (fin(mark.fontWeight) && mark.fontWeight >= 600) ? { "font-weight": "bold" } : {}), ...(o !== undefined ? { "fill-opacity": o } : {}) }, r, x, y - size);
    }
    return;
  }
  if (type === "arc") {
    const total = rows.reduce((a, r) => Math.max(a, toNumber(r.__s1)), 0) || 1, R = Math.max(4, Math.min(plot.w, plot.h) / 2 - 2), cx = plot.w / 2, cy = plot.h / 2;
    const r1 = fin(mark.outerRadius) ? Math.min(mark.outerRadius, R) : R, r0 = fin(mark.innerRadius) ? Math.max(0, Math.min(mark.innerRadius, r1 - 2)) : 0;
    for (const r of rows) {
      const a0 = (toNumber(r.__s0) / total) * Math.PI * 2, a1 = (toNumber(r.__s1) / total) * Math.PI * 2;
      if (!ok(a0, a1) || a1 <= a0) continue;
      const colour = colourOf(r), mid = (a0 + a1) / 2, o = opacityOf(r);
      items.push({ startAngle: r2(a0), endAngle: r2(a1), fill: colour });
      put({ type: "path", d: arc(cx, cy, r0, r1, a0, a1), fill: colour, transform: tr, ...(rows.length > 1 ? { stroke: "#ffffff", "stroke-opacity": 0.6, "stroke-width": 1 } : {}), ...(o !== undefined ? { "fill-opacity": o } : {}) }, r, cx + ((r0 + r1) / 2) * Math.sin(mid), cy - ((r0 + r1) / 2) * Math.cos(mid));
    }
  }
}

function legendRows(entries: { label: string }[], width: number): number[][] {
  const rows: number[][] = [[]];
  let x = 0;
  entries.forEach((e, i) => { const w = 16 + Math.min(textWidth(e.label, FONT), width * 0.6) + 12; if (x + w > width && rows[rows.length - 1]!.length) { rows.push([]); x = 0; } rows[rows.length - 1]!.push(i); x += w; });
  return rows;
}

/** One chart or a layer of charts, split by a field or not, in a box `W` by `H`. */
function drawView(spec: Obj, inherited: Row[] | undefined, W: number, H: number, pre: string, out: Out): void {
  const inner = spec.facet !== undefined && isObj(spec.spec) ? spec.spec : spec;
  const rowsOf = (s: Obj, fallback: Row[] | undefined): Row[] | undefined => (isObj(s.data) && Array.isArray(s.data.values) ? (s.data.values as Json[]).map((v) => (isObj(v) ? (v as Row) : { data: v })) : fallback);
  const top = rowsOf(inner, rowsOf(spec, inherited)), shared = transformed(top ?? [], spec === inner ? undefined : spec.transform);
  const parts = Array.isArray(inner.layer) ? (inner.layer as Obj[]) : [inner], parentEnc = Array.isArray(inner.layer) && isObj(inner.encoding) ? inner.encoding : {};
  const encOf = isObj(inner.encoding) ? inner.encoding : {};
  let facetDef: Obj | undefined, columns: number | undefined = fin(spec.columns) ? spec.columns : fin(inner.columns) ? inner.columns : undefined;
  if (spec !== inner && isObj(spec.facet)) { const f = spec.facet; facetDef = isObj(f.row) ? f.row : isObj(f.column) ? f.column : f; if (isObj(f.row)) columns = 1; else if (isObj(f.column)) columns = Infinity; }
  else if (isObj(encOf.facet)) { facetDef = encOf.facet; if (fin(encOf.facet.columns)) columns = encOf.facet.columns; }
  else if (isObj(encOf.row)) { facetDef = encOf.row; columns = 1; }
  else if (isObj(encOf.column)) { facetDef = encOf.column; columns = Infinity; }
  // Rows before a layer's own transform, so that the facet's field can be one a transform makes.
  const base = Array.isArray(inner.layer) ? transformed(shared, inner.transform) : shared;
  const layers = parts.map((p, i) => prepare(p, rowsOf(p, undefined) && p !== inner ? rowsOf(p, undefined)! : base, parentEnc, facetDef, i));

  const polar = layers.some((l) => l.mark.type === "arc");
  const colour = colorScale(layers), legend = colour && colour.ch.legend !== null ? colour : undefined;
  const titleText = typeof spec.title === "string" ? spec.title : isObj(spec.title) && typeof spec.title.text === "string" ? spec.title.text : typeof inner.title === "string" ? inner.title : "";
  let y0 = 0;
  if (titleText) { out.nodes.push(text(clip(titleText, W, 13), 0, 13, { "font-size": 13, "font-weight": "bold", "fill-opacity": 0.92 })); y0 = 22; }

  // The legend, under the chart: a line of names, or a band of colour with its ends.
  let legendH = 0;
  const legendNodes: Node[] = [];
  if (legend) {
    const head = typeof legend.ch.legend?.title === "string" ? legend.ch.legend.title : legend.ch.legend?.title === null ? "" : legend.title;
    if (legend.kind === "ramp" && legend.stops) {
      const id = `${pre}ramp`, w = Math.min(160, W * 0.5), hw = head ? Math.min(textWidth(head, FONT) + 8, W * 0.35) : 0;
      out.defs.push({ type: "linearGradient", id, gradientUnits: "userSpaceOnUse", x1: hw, y1: 0, x2: hw + w, y2: 0, stops: legend.stops.map((c, i) => ({ offset: i / (legend.stops!.length - 1), "stop-color": c })) });
      if (head) legendNodes.push(text(clip(head, hw - 4), 0, 10));
      legendNodes.push({ type: "rect", x: hw, y: 1, width: w, height: 10, rx: 2, fill: `url(#${id})` }, text(legend.ends![0], hw, 23, { "font-size": 10 }), text(legend.ends![1], hw + w, 23, { "font-size": 10, "text-anchor": "end" }));
      legendH = 32;
    } else if (legend.entries.length) {
      const entries = legend.entries.slice(0, 24), rows = legendRows(entries, W);
      rows.forEach((row, ri) => { let x = 0; for (const i of row) { const e = entries[i]!, label = clip(e.label, W * 0.6); legendNodes.push({ type: "rect", x: r2(x), y: ri * 16 + 1, width: 10, height: 10, rx: 2, fill: e.color }, text(label, x + 14, ri * 16 + 10)); x += 16 + textWidth(label, FONT) + 12; } });
      legendH = rows.length * 16 + 8;
    }
  }
  const areaH = Math.max(40, H - y0 - legendH);

  // The cells: one, or one for each value of the facet's field.
  const facetCh = layers[0]?.facet;
  let cellsOf: unknown[] = [undefined];
  if (facetCh?.key !== undefined) {
    const seen = new Map<string, unknown>();
    for (const l of layers) if (l.facet?.key !== undefined) for (const r of l.rows) { const v = r[l.facet.key]; if (v !== null && v !== undefined) seen.set(idOf(v), v); }
    cellsOf = [...seen.values()];
    if (facetCh.sort !== null) cellsOf.sort(compare);
    if (facetCh.sort === "descending") cellsOf.reverse();
    if (Array.isArray(facetCh.sort)) { const order = facetCh.sort.map(idOf); cellsOf.sort((a, b) => (order.indexOf(idOf(a)) + 1 || 1e9) - (order.indexOf(idOf(b)) + 1 || 1e9)); }
    cellsOf = cellsOf.slice(0, 24);
    if (!cellsOf.length) cellsOf = [undefined];
  }
  const n = cellsOf.length, cols = Math.max(1, Math.min(n, columns === undefined ? Math.max(1, Math.floor(W / 150)) : columns === Infinity ? n : Math.round(columns))), rowsN = Math.ceil(n / cols);
  const gap = n > 1 ? 10 : 0, header = facetCh?.key !== undefined ? 15 : 0;

  // Room for the axes. The height of the plots first (the bottom axis is as tall as its labels' lines), then the
  // left axis from its ticks, then the width.
  const hasX = !polar && layers.some((l) => l.enc.x || l.enc.x2), hasY = !polar && layers.some((l) => l.enc.y || l.enc.y2);
  const probeX = hasX ? positional(layers, "x", 100) : undefined, probeY = hasY ? positional(layers, "y", 100) : undefined;
  const axisX = probeX && probeX.ch.axis !== null, axisY = probeY && probeY.ch.axis !== null;
  const xTitle = axisX && probeX.ch.axis?.title !== null ? (typeof probeX.ch.axis?.title === "string" ? probeX.ch.axis.title : probeX.title) : "";
  const yTitle = axisY && probeY.ch.axis?.title !== null ? (typeof probeY.ch.axis?.title === "string" ? probeY.ch.axis.title : probeY.title) : "";
  const xLabels = axisX && probeX.ch.axis?.labels !== false, yLabels = axisY && probeY.ch.axis?.labels !== false;
  const discreteX = probeX && (probeX.kind === "band" || probeX.kind === "point");
  const guessW = (W - 40 - gap * (cols - 1)) / cols, widest = (sc: Scale | undefined): number => (sc ? Math.max(0, ...sc.ticks.map((t) => textWidth(t.label, FONT))) : 0);
  const angle = fin(probeX?.ch.axis?.labelAngle) ? (probeX!.ch.axis!.labelAngle as number) : undefined;
  const turned = !!xLabels && discreteX && (angle !== undefined ? angle % 180 !== 0 : widest(probeX) + 6 > guessW / Math.max(1, probeX.domain.length));
  const xLabelH = !xLabels ? 0 : turned ? Math.min(64, widest(probeX) * 0.71 + 12) : 15;
  const bottom = (axisX ? xLabelH + (xTitle ? 15 : 0) : 0) + 2, topPad = (yTitle ? TITLE_ROOM : 4) + header;
  const plotH = Math.max(20, (areaH - rowsN * (topPad + bottom) - gap * (rowsN - 1)) / rowsN);
  const yScale = hasY ? positional(layers, "y", plotH) : undefined;
  const left = yLabels ? Math.min(W * 0.4, widest(yScale) + 8) : 2, right = discreteX || !axisX ? 4 : 12;
  const plotW = Math.max(20, (W - left - right - gap * (cols - 1)) / cols);
  let xScale = hasX ? positional(layers, "x", plotW) : undefined;
  // As many ticks along the bottom as their labels have room for.
  if (xScale && (xScale.kind === "linear" || xScale.kind === "time") && xLabels && xScale.ticks.length > 2 && !fin(xScale.ch.axis?.tickCount)) {
    for (let want = Math.ceil(plotW / 40); want > 2 && (widest(xScale) + 10) * xScale!.ticks.length > plotW; ) { want = Math.max(2, Math.floor(want * 0.7)); xScale = positional(layers, "x", plotW, want); }
  }

  // Scales that are not places.
  const sizeCh = layers.find((l) => l.enc.size?.key !== undefined)?.enc.size, opCh = layers.find((l) => l.enc.opacity?.key !== undefined)?.enc.opacity;
  const extent = (name: string, c: Ch): [number, number] => { let lo = Infinity, hi = -Infinity; for (const l of layers) { const k = l.enc[name]; if (k?.key !== undefined) for (const r of l.rows) { const v = numOf(k, r[k.key]); if (fin(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } } } const d = c.scale?.domain; return Array.isArray(d) && d.length >= 2 ? [numOf(c, d[0]), numOf(c, d[d.length - 1])] : fin(lo) ? [lo, hi] : [0, 1]; };
  let sizeOf: Scales["size"], opacityOf: Scales["opacity"];
  if (sizeCh) {
    const [lo0, hi] = extent("size", sizeCh), lo = sizeCh.scale?.zero === false || Array.isArray(sizeCh.scale?.domain) ? lo0 : Math.min(0, lo0), range = Array.isArray(sizeCh.scale?.range) && sizeCh.scale.range.length === 2 ? (sizeCh.scale.range as number[]) : [4, 361];
    sizeOf = (v) => { const t = hi === lo ? 1 : (numOf(sizeCh, v) - lo) / (hi - lo); return fin(t) ? range[0]! + Math.max(0, Math.min(1, t)) * (range[1]! - range[0]!) : range[0]!; };
  }
  if (opCh) { const [lo, hi] = extent("opacity", opCh), range = Array.isArray(opCh.scale?.range) && opCh.scale.range.length === 2 ? (opCh.scale.range as number[]) : [0.3, 0.8]; opacityOf = (v) => { const t = hi === lo ? 1 : (numOf(opCh, v) - lo) / (hi - lo); return range[0]! + Math.max(0, Math.min(1, fin(t) ? t : 0)) * (range[1]! - range[0]!); }; }
  const offsets: Scales["offsets"] = new Map();
  for (const l of layers) { const off = l.enc[l.horizontal ? "yOffset" : "xOffset"]; if (off?.key !== undefined) { const domain = [...new Map(l.rows.map((r) => [idOf(r[off.key!]), r[off.key!]])).values()]; if (off.sort !== null) domain.sort(compare); offsets.set(l, { domain, index: new Map(domain.map((v, i) => [idOf(v), i])) }); } }
  const scales: Scales = { x: xScale, y: yScale, color: colour, size: sizeOf, opacity: opacityOf, offsets };

  cellsOf.forEach((value, ci) => {
    const col = ci % cols, row = Math.floor(ci / cols), plot: Plot = { x: left + col * (plotW + gap), y: y0 + row * (topPad + plotH + bottom + gap) + topPad, w: plotW, h: plotH };
    const info = (sc: Scale): { kind: string; domain: unknown[]; ticks: number[]; bandwidth: number } => ({ kind: sc.kind, domain: sc.domain, ticks: sc.ticks.map((t) => r2(t.at)), bandwidth: r2(sc.bw) });
    const cell: VegaCell = { plot: { x: r2(plot.x), y: r2(plot.y), width: r2(plot.w), height: r2(plot.h) }, marks: [], ...(value !== undefined ? { facet: String(value) } : {}), ...(xScale ? { x: info(xScale) } : {}), ...(yScale ? { y: info(yScale) } : {}) };
    out.cells.push(cell);
    if (header) out.nodes.push(text(clip(facetCh ? show(facetCh, value) : "", plotW), plot.x + plotW / 2, plot.y - (yTitle ? TITLE_ROOM : 4) - 3, { "text-anchor": "middle", "font-weight": "bold", "fill-opacity": 0.85 }));
    if (yTitle && col === 0) out.nodes.push(text(clip(yTitle, W - 4), 0, plot.y - 9, { "font-size": 10, "fill-opacity": 0.6 }));
    // Grid lines and the axes' lines first: the marks go over them.
    if (yScale && axisY) {
      const quant = yScale.kind === "linear" || yScale.kind === "time";
      if (yScale.grid) for (const t of yScale.ticks) out.nodes.push({ type: "line", x1: r2(plot.x), x2: r2(plot.x + plot.w), y1: r2(plot.y + t.at), y2: r2(plot.y + t.at), stroke: FG, "stroke-opacity": 0.1, "stroke-width": 1 });
      if (yLabels && col === 0) {
        const room = left - 8, every = quant ? 1 : Math.max(1, Math.ceil((FONT + 2) / Math.max(1, plot.h / Math.max(1, yScale.ticks.length))));
        yScale.ticks.forEach((t, i) => { if (i % every === 0) out.nodes.push(text(clip(t.label, room), plot.x - 6, plot.y + t.at + 3.5, { "text-anchor": "end" })); });
      }
      if (!quant) out.nodes.push({ type: "line", x1: r2(plot.x), x2: r2(plot.x), y1: r2(plot.y), y2: r2(plot.y + plot.h), stroke: FG, "stroke-opacity": 0.3, "stroke-width": 1 });
    }
    if (xScale && axisX) {
      const quant = xScale.kind === "linear" || xScale.kind === "time";
      if (xScale.grid && quant && !(yScale && (yScale.kind === "linear" || yScale.kind === "time") && layers.every((l) => l.mark.type === "bar" || l.mark.type === "area" || l.mark.type === "line")))
        for (const t of xScale.ticks) out.nodes.push({ type: "line", x1: r2(plot.x + t.at), x2: r2(plot.x + t.at), y1: r2(plot.y), y2: r2(plot.y + plot.h), stroke: FG, "stroke-opacity": 0.1, "stroke-width": 1 });
      out.nodes.push({ type: "line", x1: r2(plot.x), x2: r2(plot.x + plot.w), y1: r2(plot.y + plot.h), y2: r2(plot.y + plot.h), stroke: FG, "stroke-opacity": 0.3, "stroke-width": 1 });
      if (xLabels) {
        const stepPx = plot.w / Math.max(1, xScale.ticks.length), every = quant ? 1 : turned ? Math.max(1, Math.ceil((FONT + 3) / stepPx)) : Math.max(1, Math.ceil((widest(xScale) + 6) / stepPx));
        xScale.ticks.forEach((t, i) => {
          if (i % every !== 0) return;
          const x = plot.x + t.at, y = plot.y + plot.h + 13;
          if (turned) { const a = angle !== undefined && angle % 180 !== 0 ? (angle > 0 && angle <= 90 ? angle : -Math.abs(angle > 180 ? 360 - angle : angle)) : -45; out.nodes.push(text(clip(t.label, (xLabelH - 10) / 0.71), 0, 0, { "text-anchor": a < 0 ? "end" : "start", transform: `translate(${r2(x + (a < 0 ? 3 : -3))} ${r2(y - 3)}) rotate(${a})` })); }
          else out.nodes.push(text(t.label, x, y, { "text-anchor": quant && i === 0 && t.at < textWidth(t.label, FONT) / 2 - left ? "start" : "middle" }));
        });
      }
      if (xTitle && row === Math.floor((n - 1) / cols)) out.nodes.push(text(clip(xTitle, plot.w), plot.x + plot.w / 2, plot.y + plot.h + xLabelH + 12, { "text-anchor": "middle", "font-size": 10, "fill-opacity": 0.6 }));
    }
    for (const l of layers) drawLayer(l, l.facet?.key !== undefined && value !== undefined ? l.rows.filter((r) => idOf(r[l.facet!.key!]) === idOf(value)) : l.rows, plot, scales, `${pre}c${ci}_`, out, cell);
  });
  if (legendNodes.length) out.nodes.push({ type: "g", transform: `translate(0 ${r2(H - legendH + 6)})`, children: legendNodes });
}

function drawAny(spec: Obj, inherited: Row[] | undefined, W: number, H: number, pre: string, out: Out): void {
  const kind = ["concat", "hconcat", "vconcat"].find((k) => Array.isArray(spec[k]));
  if (!kind) return drawView(spec, inherited, W, H, pre, out);
  const parts = (spec[kind] as Json[]).filter(isObj), n = parts.length;
  const own = isObj(spec.data) && Array.isArray(spec.data.values) ? (spec.data.values as Row[]) : inherited, rows = transformed(own ?? [], spec.transform);
  const cols = Math.max(1, Math.min(n, kind === "hconcat" ? n : kind === "vconcat" ? 1 : fin(spec.columns) ? Math.round(spec.columns) : Math.max(1, Math.floor(W / 170)))), lines = Math.ceil(n / cols), gap = 12;
  const titleText = typeof spec.title === "string" ? spec.title : isObj(spec.title) && typeof spec.title.text === "string" ? spec.title.text : "";
  let y0 = 0;
  if (titleText) { out.nodes.push(text(clip(titleText, W, 13), 0, 13, { "font-size": 13, "font-weight": "bold", "fill-opacity": 0.92 })); y0 = 22; }
  const w = (W - gap * (cols - 1)) / cols, h = (H - y0 - gap * (lines - 1)) / lines;
  parts.forEach((p, i) => {
    const sub: Out = { nodes: [], defs: out.defs, tips: out.tips, anchors: {}, cells: [], count: out.count }, x = (i % cols) * (w + gap), y = y0 + Math.floor(i / cols) * (h + gap);
    drawAny(p, own ? rows : undefined, w, Math.max(60, h), `${pre}k${i}_`, sub);
    out.count = sub.count;
    out.nodes.push({ type: "g", transform: `translate(${r2(x)} ${r2(y)})`, children: sub.nodes });
    for (const [id, a] of Object.entries(sub.anchors)) out.anchors[id] = [a[0] + x, a[1] + y];
    for (const c of sub.cells) out.cells.push({ ...c, plot: { ...c.plot, x: r2(c.plot.x + x), y: r2(c.plot.y + y) } });
  });
}

/** A chart as a Canvas: its viewBox, its nodes and what its marks say when touched. `active` is the mark that was
 *  touched: what it says is drawn next to it. A spec outside the subset gives a canvas that says so. */
export function vegaChart(spec: Json | undefined, o: { height?: Json | undefined; active?: string | null | undefined } = {}): VegaChart {
  const s = isObj(spec) ? spec : {}, W = Math.max(120, Math.min(2000, fin(s.width) ? s.width : VEGA_WIDTH)), H = Math.max(60, Math.min(3000, fin(o.height) && o.height > 0 ? o.height : fin(s.height) ? s.height : VEGA_HEIGHT));
  const label = typeof s.description === "string" ? s.description : typeof s.title === "string" ? s.title : isObj(s.title) && typeof s.title.text === "string" ? s.title.text : "Chart";
  const base = { viewBox: [0, 0, W, H] as [number, number, number, number], width: Math.round(W * VEGA_GROW), label };
  const sorry = (message: string): VegaChart => ({ ...base, nodes: [text(clip("This chart can't be drawn", W - 8, 12), W / 2, H / 2 - 4, { "text-anchor": "middle", "font-size": 12, "font-weight": "bold" }), text(clip(message, W - 8), W / 2, H / 2 + 12, { "text-anchor": "middle" })], defs: [], tips: {}, cells: [], error: message });
  if (spec === undefined || spec === null) return { ...base, nodes: [], defs: [], tips: {}, cells: [] };
  const check = checkVega(spec);
  if (check.errors.length) return sorry(`${check.errors[0]!.path || "/"}: ${check.errors[0]!.message}`);
  const out: Out = { nodes: [], defs: [], tips: {}, anchors: {}, cells: [], count: 0 };
  try { drawAny(s, undefined, W, H, "", out); } catch (e) { return sorry(e instanceof Error ? e.message : String(e)); }
  if (out.count >= MAX_CANVAS_NODES - 60) return sorry(`${out.count} marks are too many to draw: aggregate or filter the data (bin a number, sum by a field)`);
  const tip = typeof o.active === "string" ? out.tips[o.active] : undefined, anchor = typeof o.active === "string" ? out.anchors[o.active] : undefined;
  if (tip && anchor) {
    const lines = tip.map((t) => clip(t, W - 20)), w = Math.min(W - 4, Math.max(...lines.map((t) => textWidth(t, FONT))) + 14), h = lines.length * 14 + 8;
    const x = Math.max(2, Math.min(W - w - 2, anchor[0] - w / 2)), y = anchor[1] - h - 6 < 2 ? Math.min(H - h - 2, anchor[1] + 12) : anchor[1] - h - 6;
    out.nodes.push({ type: "g", children: [{ type: "rect", x: r2(x), y: r2(y), width: r2(w), height: h, rx: 5, fill: "#111827", "fill-opacity": 0.94, stroke: "#ffffff", "stroke-opacity": 0.18, "stroke-width": 1 },
      ...lines.map((t, i) => ({ type: "text", text: t, x: r2(x + 7), y: r2(y + 15 + i * 14), "font-size": FONT, fill: "#f9fafb" }))] });
  }
  return { ...base, nodes: out.nodes, defs: out.defs, tips: out.tips, cells: out.cells };
}

/** The Canvas a chart is drawn as: what a Canvas component would say, for the screens that draw one. Its marks are
 *  there to be touched only when they have something to say. */
export const vegaCanvas = (chart: VegaChart): Obj => ({ viewBox: chart.viewBox, defs: chart.defs as Json, width: chart.width, ...(Object.keys(chart.tips).length ? { onTap: true } : {}) });
/** The mark that is active after a touch on `target` (what was under the finger): the mark itself, or none when it
 *  was active already or when the touch was on nothing that says anything. */
export const vegaTap = (chart: VegaChart, active: string | null | undefined, target: string | null): string | null => (target !== null && chart.tips[target] !== undefined && target !== active ? target : null);
/** The same for a screen with a mouse (`tap` false: the pointer moved; `mouse`: it has moved before). A mouse is over
 *  a mark before it clicks it, so the mark is saying it already: there a click leaves it, and a finger's tap toggles. */
export const vegaTouch = (chart: VegaChart, active: string | null | undefined, target: string | null, tap: boolean, mouse: boolean): string | null =>
  tap && !mouse ? vegaTap(chart, active, target) : target !== null && chart.tips[target] !== undefined ? target : null;
