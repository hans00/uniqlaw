// The drawing that the three ends share for an app's charts, gauges, rings and dials (docs/design/apps.md §4.3):
// numbers in, SVG path strings and tick positions out. The console puts them in inline SVG, the phone app in
// react-native-svg, the desktop app in Slint's Path, so all three draw the same picture. No import.

export interface Tick { at: number; label: string }
export interface ChartSeries { key: string; label: string; index: number }
export interface ChartPath { series: number; d: string; fill: boolean }
export interface ChartBar { series: number; x: number; y: number; width: number; height: number; value: number; label: string }
export interface ChartPoint { series: number; x: number; y: number; value: number; label: string }
export interface ChartSlice { series: number; d: string; value: number; label: string; share: number }
export interface ChartGeometry {
  width: number; height: number;
  /** The plot area inside the margins (where the axes are). */
  plot: { x: number; y: number; width: number; height: number };
  series: ChartSeries[];
  paths: ChartPath[]; bars: ChartBar[]; points: ChartPoint[]; slices: ChartSlice[];
  xTicks: Tick[]; yTicks: Tick[];
}
export type ChartType = "line" | "bar" | "area" | "pie" | "scatter" | "sparkline";
export interface ChartInput {
  type: ChartType;
  /** Rows (objects) or plain numbers. */
  data: unknown;
  /** The key of a row that names it (the x axis, a pie's labels). For scatter: the key of the x value. */
  x?: string;
  /** The keys of a row that are drawn. Default: every numeric key but `x`; "value" for plain numbers. */
  series?: { key: string; label?: string }[];
}

const n2 = (v: number): string => (Math.round(v * 100) / 100).toString();
const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const numberOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** A short text for a number on an axis: 1200 -> "1.2k", 0.5 -> "0.5". */
export function shortNumber(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${n2(v / 1e9)}B`;
  if (a >= 1e6) return `${n2(v / 1e6)}M`;
  if (a >= 1e4) return `${n2(v / 1e3)}k`;
  return n2(v);
}

/** Round steps (1, 2, 5 × 10ⁿ) that cover [min, max] in about `count` parts: the ends of the axis and its ticks. */
export function niceScale(min: number, max: number, count = 5): { min: number; max: number; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, ticks: [0, 1] };
  if (min === max) { const pad = Math.abs(min) || 1; min -= pad; max += pad; }
  const raw = (max - min) / Math.max(1, count), power = 10 ** Math.floor(Math.log10(raw)), unit = raw / power;
  const step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
  // Whole steps, without the noise of binary fractions (25.2 / 0.2 is 125.99999999999999).
  const digits = Math.min(12, Math.max(0, 1 - Math.floor(Math.log10(step)))), clean = (v: number): number => Number(v.toFixed(digits));
  const lo = clean(Math.floor(min / step + 1e-9) * step), hi = clean(Math.ceil(max / step - 1e-9) * step);
  const ticks: number[] = [];
  for (let i = 0; i < 50; i++) { const v = clean(lo + i * step); if (v > hi) break; ticks.push(v); }
  return { min: lo, max: hi, ticks };
}

/** The rows and series a chart draws, from whatever the data model holds. */
export function chartRows(input: ChartInput): { rows: Record<string, unknown>[]; series: ChartSeries[]; x?: string } {
  const list = Array.isArray(input.data) ? input.data : [];
  const rows = list.map((v, i): Record<string, unknown> => (isRow(v) ? v : { value: v, label: String(i + 1) }));
  const plain = list.length > 0 && !list.some(isRow);
  const x = input.x ?? (plain ? "label" : undefined);
  let keys = input.series?.map((s) => ({ key: s.key, label: s.label ?? s.key }));
  if (!keys?.length) {
    const found = new Set<string>();
    for (const r of rows) for (const [k, v] of Object.entries(r)) if (k !== x && numberOf(v) !== undefined) found.add(k);
    keys = [...found].slice(0, 12).map((key) => ({ key, label: key }));
  }
  return { rows, series: keys.map((s, index) => ({ ...s, index })), ...(x !== undefined ? { x } : {}) };
}

/** A chart of `width` × `height`. Margins leave room for the axes' texts (none for a sparkline or a pie). */
export function chartGeometry(input: ChartInput, width: number, height: number): ChartGeometry {
  const { rows, series, x } = chartRows(input);
  const bare = input.type === "sparkline" || input.type === "pie";
  const m = bare ? { l: 2, r: 2, t: 2, b: 2 } : { l: 40, r: 10, t: 8, b: 22 };
  const plot = { x: m.l, y: m.t, width: Math.max(1, width - m.l - m.r), height: Math.max(1, height - m.t - m.b) };
  const out: ChartGeometry = { width, height, plot, series, paths: [], bars: [], points: [], slices: [], xTicks: [], yTicks: [] };
  const labelOf = (r: Record<string, unknown>, i: number): string => (x !== undefined && r[x] !== undefined && r[x] !== null ? String(r[x]) : String(i + 1));
  if (!rows.length || !series.length) return out;

  if (input.type === "pie") {
    const key = series[0]!.key;
    const values = rows.map((r) => Math.max(0, numberOf(r[key]) ?? 0)), total = values.reduce((a, b) => a + b, 0);
    if (total <= 0) return out;
    const cx = width / 2, cy = height / 2, r = Math.max(1, Math.min(plot.width, plot.height) / 2);
    let from = -90;
    values.forEach((v, i) => {
      if (v <= 0) return;
      const sweep = (v / total) * 360;
      out.slices.push({ series: i, value: v, label: labelOf(rows[i]!, i), share: v / total,
        d: sweep >= 359.999 ? `M ${n2(cx - r)} ${n2(cy)} A ${n2(r)} ${n2(r)} 0 1 1 ${n2(cx + r)} ${n2(cy)} A ${n2(r)} ${n2(r)} 0 1 1 ${n2(cx - r)} ${n2(cy)} Z`
          : `M ${n2(cx)} ${n2(cy)} L ${polar(cx, cy, r, from)} A ${n2(r)} ${n2(r)} 0 ${sweep > 180 ? 1 : 0} 1 ${polar(cx, cy, r, from + sweep)} Z` });
      from += sweep;
    });
    return out;
  }

  const all = rows.flatMap((r) => series.map((s) => numberOf(r[s.key]))).filter((v): v is number => v !== undefined);
  if (!all.length) return out;
  const zero = input.type === "bar" || input.type === "area";
  const y = niceScale(Math.min(...all, ...(zero ? [0] : [])), Math.max(...all, ...(zero ? [0] : [])));
  const py = (v: number): number => plot.y + plot.height - ((v - y.min) / (y.max - y.min)) * plot.height;
  if (!bare) out.yTicks = y.ticks.map((v) => ({ at: py(v), label: shortNumber(v) }));

  if (input.type === "scatter") {
    const xs = rows.map((r) => (x !== undefined ? numberOf(r[x]) : undefined)).map((v, i) => v ?? i);
    const xr = niceScale(Math.min(...xs), Math.max(...xs));
    const px = (v: number): number => plot.x + ((v - xr.min) / (xr.max - xr.min)) * plot.width;
    out.xTicks = xr.ticks.map((v) => ({ at: px(v), label: shortNumber(v) }));
    rows.forEach((r, i) => series.forEach((s) => { const v = numberOf(r[s.key]); if (v !== undefined) out.points.push({ series: s.index, x: px(xs[i]!), y: py(v), value: v, label: shortNumber(xs[i]!) }); }));
    return out;
  }

  if (input.type === "bar") {
    const band = plot.width / rows.length, inner = band * 0.72, w = inner / series.length, base = py(Math.max(y.min, Math.min(0, y.max)));
    rows.forEach((r, i) => series.forEach((s) => {
      const v = numberOf(r[s.key]);
      if (v === undefined) return;
      const top = py(v);
      out.bars.push({ series: s.index, x: plot.x + i * band + (band - inner) / 2 + s.index * w, y: Math.min(top, base), width: Math.max(1, w - 1), height: Math.abs(base - top), value: v, label: labelOf(r, i) });
    }));
    out.xTicks = spread(rows.length, Math.floor(plot.width / 48)).map((i) => ({ at: plot.x + (i + 0.5) * band, label: labelOf(rows[i]!, i) }));
    return out;
  }

  // line, area, sparkline: points spread evenly; a gap in the data breaks the line.
  const px = (i: number): number => plot.x + (rows.length === 1 ? plot.width / 2 : (i / (rows.length - 1)) * plot.width);
  const floor = py(Math.max(y.min, Math.min(0, y.max)));
  for (const s of series) {
    let d = "", run: [number, number][] = [];
    const close = (): void => {
      if (!run.length) return;
      const line = run.map(([a, b], i) => `${i ? "L" : "M"} ${n2(a)} ${n2(b)}`).join(" ");
      d += (d ? " " : "") + line;
      if (input.type === "area") out.paths.push({ series: s.index, fill: true, d: `${line} L ${n2(run[run.length - 1]![0])} ${n2(floor)} L ${n2(run[0]![0])} ${n2(floor)} Z` });
      run = [];
    };
    rows.forEach((r, i) => {
      const v = numberOf(r[s.key]);
      if (v === undefined) { close(); return; }
      run.push([px(i), py(v)]);
      if (input.type !== "sparkline") out.points.push({ series: s.index, x: px(i), y: py(v), value: v, label: labelOf(r, i) });
    });
    close();
    if (d) out.paths.push({ series: s.index, fill: false, d });
  }
  if (!bare) out.xTicks = spread(rows.length, Math.floor(plot.width / 56)).map((i) => ({ at: px(i), label: labelOf(rows[i]!, i) }));
  return out;
}

/** About `most` of `count` positions, evenly, the first and last among them. */
function spread(count: number, most: number): number[] {
  if (count <= Math.max(2, most)) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil((count - 1) / Math.max(1, most - 1));
  const out: number[] = [];
  for (let i = 0; i < count - 1; i += step) out.push(i);
  if (count - 1 - out[out.length - 1]! < step / 2) out.pop();
  out.push(count - 1);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Arcs: rings, gauges, dials. Angles are in degrees, clockwise, 0 at the top.

function polar(cx: number, cy: number, r: number, degrees: number): string {
  const a = (degrees * Math.PI) / 180;
  return `${n2(cx + r * Math.cos(a))} ${n2(cy + r * Math.sin(a))}`;
}
const top = (degrees: number): number => degrees - 90;

/** An open arc from `from` to `to` degrees (clockwise from the top), to be stroked. */
export function arcPath(cx: number, cy: number, r: number, from: number, to: number): string {
  const sweep = Math.min(359.999, Math.max(0, to - from));
  if (sweep <= 0) return "";
  return `M ${polar(cx, cy, r, top(from))} A ${n2(r)} ${n2(r)} 0 ${sweep > 180 ? 1 : 0} 1 ${polar(cx, cy, r, top(from + sweep))}`;
}

const share = (value: number, min: number, max: number): number => (max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0);

/** A progress ring: the whole track and the part that is done. */
export function ringGeometry(value: number, max: number, size: number, stroke = Math.max(3, size / 10)): { track: string; done: string; stroke: number; share: number } {
  const c = size / 2, r = c - stroke / 2, s = share(value, 0, max);
  return { track: arcPath(c, c, r, 0, 359.999), done: arcPath(c, c, r, 0, s * 360), stroke, share: s };
}

/** Where a gauge's or a dial's arc starts and how far it goes: open at the bottom. */
export const SWEEP = { from: 225, span: 270 };

export interface GaugeGeometry { size: number; stroke: number; track: string; value: string; segments: { d: string; tone: string }[]; share: number;
  /** Where the value's end is, for a knob or a needle's tip. */
  knob: { x: number; y: number } }
/** A gauge or a dial of `size`: a 270° arc, open at the bottom. `segments`: coloured parts of the scale, each up to
 *  `to`, in rising order. */
export function gaugeGeometry(value: number, min: number, max: number, size: number, segments: { to: number; tone: string }[] = [], stroke = Math.max(4, size / 12)): GaugeGeometry {
  const c = size / 2, r = c - stroke / 2 - 1, s = share(value, min, max);
  const at = (v: number): number => SWEEP.from + share(v, min, max) * SWEEP.span;
  let from = min;
  const parts = segments.slice().sort((a, b) => a.to - b.to).map((seg) => { const d = arcPath(c, c, r, at(from), at(seg.to)); from = Math.max(from, seg.to); return { d, tone: seg.tone }; }).filter((p) => p.d);
  const a = ((top(SWEEP.from + s * SWEEP.span)) * Math.PI) / 180;
  return { size, stroke, track: arcPath(c, c, r, SWEEP.from, SWEEP.from + SWEEP.span), value: arcPath(c, c, r, SWEEP.from, SWEEP.from + s * SWEEP.span), segments: parts, share: s,
    knob: { x: c + r * Math.cos(a), y: c + r * Math.sin(a) } };
}

/** The value a dial of `size` has when it is touched at (x, y), snapped to `step`. Touches in the open part at the
 *  bottom go to the nearer end. */
export function dialValueAt(x: number, y: number, size: number, min: number, max: number, step = 1): number {
  const c = size / 2;
  let degrees = (Math.atan2(y - c, x - c) * 180) / Math.PI + 90; // clockwise from the top
  degrees = ((degrees - SWEEP.from) % 360 + 360) % 360;
  const s = degrees <= SWEEP.span ? degrees / SWEEP.span : degrees - SWEEP.span < (360 - SWEEP.span) / 2 ? 1 : 0;
  return snap(min + s * (max - min), min, max, step);
}

/** A value kept inside [min, max] and on a multiple of `step` from `min`, without 0.30000000000000004. */
export function snap(value: number, min: number, max: number, step = 1): number {
  const s = step > 0 ? step : 1;
  const v = Math.min(max, Math.max(min, min + Math.round((value - min) / s) * s));
  const digits = Math.min(10, Math.max(0, -Math.floor(Math.log10(s)) + 1));
  return Number(v.toFixed(digits));
}
