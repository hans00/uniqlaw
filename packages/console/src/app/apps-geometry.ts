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

// ---------------------------------------------------------------------------------------------------------------
// Stars (Rating).

/** A five-pointed star around (cx, cy) with outer radius r, to be filled. */
export function starPath(cx: number, cy: number, r: number): string {
  let d = "";
  for (let i = 0; i < 10; i++) d += `${i ? "L" : "M"} ${polar(cx, cy, i % 2 ? r * 0.45 : r, top(i * 36))} `;
  return `${d}Z`;
}

// ---------------------------------------------------------------------------------------------------------------
// Colours (ColorPicker): #rrggbb ↔ hue (0–360), saturation and value (0–1).

export interface Hsv { h: number; s: number; v: number }
export const isHex = (s: unknown): s is string => typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);
export function hexToHsv(hex: string): Hsv {
  if (!isHex(hex)) return { h: 0, s: 0, v: 1 };
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round(h * 60 * 10) / 10 % 360, s: max === 0 ? 0 : d / max, v: max };
}
export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (n: number): string => {
    const k = (n + (((h % 360) + 360) % 360) / 60) % 6, c = v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, "0");
  };
  return `#${f(5)}${f(3)}${f(1)}`;
}
/** The hue a ring of `size` has where it is touched (0 at the top, clockwise). */
export function hueAt(x: number, y: number, size: number): number {
  const c = size / 2;
  return Math.round((((Math.atan2(y - c, x - c) * 180) / Math.PI + 90) % 360 + 360) % 360);
}
/** A hue ring cut into `parts` arcs, each to be stroked in its colour. */
export function hueRing(size: number, stroke: number, parts = 36): { d: string; color: string; hue: number }[] {
  const c = size / 2, r = c - stroke / 2, step = 360 / parts;
  return Array.from({ length: parts }, (_, i) => ({ d: arcPath(c, c, r, i * step - 0.4, (i + 1) * step + 0.4), color: hsvToHex({ h: i * step + step / 2, s: 1, v: 1 }), hue: i * step }));
}

// ---------------------------------------------------------------------------------------------------------------
// Dates: a month as weeks (Calendar), and what the components take as a day.

const pad2 = (n: number): string => String(n).padStart(2, "0");
export const dayKey = (y: number, m: number, d: number): string => `${y}-${pad2(m)}-${pad2(d)}`;
/** "2026-12" (or a date, whose month is meant) → year and month; undefined when it is neither. */
export function monthOf(value: unknown): { year: number; month: number } | undefined {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(value) : null;
  const month = m ? Number(m[2]) : 0;
  return m && month >= 1 && month <= 12 ? { year: Number(m[1]), month } : undefined;
}
export const monthKey = (year: number, month: number): string => `${year}-${pad2(month)}`;
/** The month `by` months later (earlier when negative). */
export function addMonths(year: number, month: number, by: number): { year: number; month: number } {
  const n = year * 12 + (month - 1) + by;
  return { year: Math.floor(n / 12), month: (((n % 12) + 12) % 12) + 1 };
}
export interface CalendarDay { date: string; day: number; inMonth: boolean; /** 0 = Sunday. */ weekday: number }
/** The weeks that show a month: whole weeks from `weekStart` (0 = Sunday, 1 = Monday), with the days of the
 *  neighbouring months that fill them. */
export function calendarWeeks(year: number, month: number, weekStart = 1): CalendarDay[][] {
  const first = new Date(Date.UTC(year, month - 1, 1)), lead = (first.getUTCDay() - weekStart + 7) % 7;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate(), weeks: CalendarDay[][] = [];
  for (let i = -lead; i < days || weeks[weeks.length - 1]!.length < 7; i++) {
    const d = new Date(Date.UTC(year, month - 1, 1 + i));
    if (!weeks.length || weeks[weeks.length - 1]!.length === 7) weeks.push([]);
    weeks[weeks.length - 1]!.push({ date: dayKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()), day: d.getUTCDate(), inMonth: i >= 0 && i < days, weekday: d.getUTCDay() });
  }
  return weeks;
}
/** The seven weekdays in the order the weeks have them (0 = Sunday). */
export const weekdayOrder = (weekStart = 1): number[] => Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);

export interface CalendarMark { date: string; label: string; tone: string; count: number }
/** A Calendar's `marks` as agents write them — a list of dates, a list of `{date, label?, tone?}`, or an object
 *  from date to a label, a number or `{label?, tone?}` — as one entry a day. Several marks on a day are counted;
 *  the first one's label and tone show. */
export function calendarMarks(marks: unknown): Map<string, CalendarMark> {
  const out = new Map<string, CalendarMark>();
  const add = (date: unknown, more: unknown) => {
    const key = typeof date === "string" ? /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0] : undefined;
    if (!key) return;
    const o = typeof more === "object" && more !== null ? (more as Record<string, unknown>) : {};
    const label = typeof more === "string" ? more : typeof more === "number" ? String(more) : typeof o.label === "string" ? o.label : typeof o.title === "string" ? o.title : "";
    const had = out.get(key);
    if (had) had.count++; else out.set(key, { date: key, label, tone: typeof o.tone === "string" ? o.tone : "info", count: 1 });
  };
  if (Array.isArray(marks)) for (const m of marks) add(typeof m === "string" ? m : (m as { date?: unknown } | null)?.date, m);
  else if (typeof marks === "object" && marks !== null) for (const [k, v] of Object.entries(marks)) add(k, v);
  return out;
}

export interface TimelineItem { time: string; title: string; text: string; tone: string; icon: string }
/** A Timeline's `items`: a list of `{time?, title, text?, tone?, icon?}` (or plain strings). */
export function timelineItems(items: unknown): TimelineItem[] {
  if (!Array.isArray(items)) return [];
  const s = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  return items.slice(0, 500).map((it) => {
    const o: Record<string, unknown> = typeof it === "object" && it !== null ? (it as Record<string, unknown>) : { title: it };
    return { time: s(o.time ?? o.at ?? o.date), title: s(o.title ?? o.label), text: s(o.text ?? o.description), tone: s(o.tone) || "neutral", icon: s(o.icon) };
  }).filter((it) => it.title || it.text || it.time);
}

/** The letters an Avatar shows without a picture: the first of the first two words (or the first two letters). */
export function initials(name: unknown): string {
  const words = (typeof name === "string" ? name : "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const first = [...words[0]!];
  return (words.length > 1 ? first[0]! + [...words[1]!][0]! : first.slice(0, /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(first[0]!) ? 1 : 2).join("")).toUpperCase();
}

// ---------------------------------------------------------------------------------------------------------------
// Maps: Web Mercator tiles of 256 px, as OpenStreetMap and most others serve them.

export const TILE = 256;
export const MAX_ZOOM = 19;
export interface LatLon { lat: number; lon: number }
export interface MapMarker extends LatLon { label: string; id: string; tone: string }
const clampLat = (lat: number): number => Math.max(-85.0511, Math.min(85.0511, lat));
/** A place in the world's picture at a zoom level, in pixels from its top left. */
export function project(p: LatLon, zoom: number): { x: number; y: number } {
  const scale = TILE * 2 ** zoom, s = Math.sin((clampLat(p.lat) * Math.PI) / 180);
  return { x: ((p.lon + 180) / 360) * scale, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale };
}
export function unproject(x: number, y: number, zoom: number): LatLon {
  const scale = TILE * 2 ** zoom, n = Math.PI - (2 * Math.PI * y) / scale;
  return { lat: (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))), lon: ((((x / scale) * 360 - 180 + 180) % 360) + 360) % 360 - 180 };
}
/** `{lat, lon}` (also `lng`, `longitude`…) or `[lat, lon]`, as agents write a place. */
export function latLon(v: unknown): LatLon | undefined {
  const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : undefined);
  let lat: number | undefined, lon: number | undefined;
  if (Array.isArray(v)) { lat = num(v[0]); lon = num(v[1]); }
  else if (typeof v === "object" && v !== null) { const o = v as Record<string, unknown>; lat = num(o.lat ?? o.latitude); lon = num(o.lon ?? o.lng ?? o.long ?? o.longitude); }
  return lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : undefined;
}
export function mapMarkers(v: unknown): MapMarker[] {
  if (!Array.isArray(v)) return [];
  const out: MapMarker[] = [];
  for (const [i, m] of v.slice(0, 500).entries()) {
    const p = latLon(m), o = typeof m === "object" && m !== null && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
    if (p) out.push({ ...p, label: typeof o.label === "string" ? o.label : typeof o.name === "string" ? o.name : "", id: typeof o.id === "string" || typeof o.id === "number" ? String(o.id) : String(i), tone: typeof o.tone === "string" ? o.tone : "info" });
  }
  return out;
}
export const mapRoute = (v: unknown): LatLon[] => (Array.isArray(v) ? v.slice(0, 5000).map(latLon).filter((p): p is LatLon => !!p) : []);

/** The view that shows all the points in a picture of width × height with some room around them: the middle and
 *  the deepest zoom they fit at. One point (or none): `fallbackZoom`. */
export function fitMap(points: LatLon[], width: number, height: number, fallbackZoom = 14, margin = 32): { center: LatLon; zoom: number } {
  if (!points.length) return { center: { lat: 0, lon: 0 }, zoom: 1 };
  const lats = points.map((p) => p.lat), lons = points.map((p) => p.lon);
  const box = { n: Math.max(...lats), s: Math.min(...lats), e: Math.max(...lons), w: Math.min(...lons) };
  if (box.n === box.s && box.e === box.w) return { center: points[0]!, zoom: fallbackZoom };
  let zoom = MAX_ZOOM;
  for (; zoom > 0; zoom--) {
    const a = project({ lat: box.n, lon: box.w }, zoom), b = project({ lat: box.s, lon: box.e }, zoom);
    if (b.x - a.x <= Math.max(1, width - margin * 2) && b.y - a.y <= Math.max(1, height - margin * 2)) break;
  }
  const a = project({ lat: box.n, lon: box.w }, zoom), b = project({ lat: box.s, lon: box.e }, zoom);
  return { center: unproject((a.x + b.x) / 2, (a.y + b.y) / 2, zoom), zoom };
}

export interface MapTile { z: number; x: number; y: number; left: number; top: number }
export interface MapView {
  center: LatLon; zoom: number; width: number; height: number;
  /** The tiles that cover the picture, with where each one's top left goes. */
  tiles: MapTile[];
  markers: (MapMarker & { x: number; y: number; index: number })[];
  /** The route as an SVG path in the picture's own pixels ("" without one). */
  route: string;
}
/** What to draw for a map: `center` and `zoom` as given, else fitted to the markers and the route. */
export function mapView(input: { center?: unknown; zoom?: unknown; markers?: unknown; route?: unknown }, width: number, height: number): MapView {
  const markers = mapMarkers(input.markers), route = mapRoute(input.route), fitted = fitMap([...markers, ...route], width, height);
  const center = latLon(input.center) ?? fitted.center;
  const zoom = typeof input.zoom === "number" && Number.isFinite(input.zoom) ? Math.max(0, Math.min(MAX_ZOOM, Math.round(input.zoom))) : latLon(input.center) && !markers.length && !route.length ? 13 : fitted.zoom;
  const c = project(center, zoom), left = c.x - width / 2, topPx = c.y - height / 2, count = 2 ** zoom;
  const tiles: MapTile[] = [];
  for (let ty = Math.floor(topPx / TILE); ty * TILE < topPx + height; ty++) {
    if (ty < 0 || ty >= count) continue;
    for (let tx = Math.floor(left / TILE); tx * TILE < left + width; tx++) tiles.push({ z: zoom, x: ((tx % count) + count) % count, y: ty, left: Math.round(tx * TILE - left), top: Math.round(ty * TILE - topPx) });
  }
  const at = (p: LatLon) => { const q = project(p, zoom); return { x: Math.round((q.x - left) * 10) / 10, y: Math.round((q.y - topPx) * 10) / 10 }; };
  return { center, zoom, width, height, tiles, markers: markers.map((m, index) => ({ ...m, ...at(m), index })),
    route: route.map((p, i) => { const q = at(p); return `${i ? "L" : "M"} ${q.x} ${q.y}`; }).join(" ") };
}
/** The middle after the picture was dragged by (dx, dy) pixels. */
export function mapPan(center: LatLon, zoom: number, dx: number, dy: number): LatLon {
  const c = project(center, zoom), size = TILE * 2 ** zoom;
  return unproject(c.x - dx, Math.max(0, Math.min(size, c.y - dy)), zoom);
}
/** A tile's address from a template with `{z}`, `{x}`, `{y}` (and `{s}`, a subdomain a, b or c). */
export const tileUrl = (template: string, t: { z: number; x: number; y: number }): string =>
  template.replace(/\{z\}/g, String(t.z)).replace(/\{x\}/g, String(t.x)).replace(/\{y\}/g, String(t.y)).replace(/\{s\}/g, "abc"[(t.x + t.y) % 3]!);
export const OSM_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const OSM_CREDIT = "© OpenStreetMap contributors";
/** A pin whose tip is at (x, y), to be filled. */
export const pinPath = (x: number, y: number, r = 9): string =>
  `M ${n2(x)} ${n2(y)} C ${n2(x - r * 0.4)} ${n2(y - r * 1.1)} ${n2(x - r)} ${n2(y - r * 1.4)} ${n2(x - r)} ${n2(y - r * 2)} A ${r} ${r} 0 1 1 ${n2(x + r)} ${n2(y - r * 2)} C ${n2(x + r)} ${n2(y - r * 1.4)} ${n2(x + r * 0.4)} ${n2(y - r * 1.1)} ${n2(x)} ${n2(y)} Z`;

// ---------------------------------------------------------------------------------------------------------------
// How an app looks: the same numbers for every end (docs §23, "The look")

/** Sizes every renderer uses, in its own unit (px, dp, logical px). */
export const LOOK = {
  /** Corners of a card, of a card inside a card, of a button; the space inside a card and between cards. */
  cardRadius: 18, innerRadius: 14, buttonRadius: 12, cardPadding: 16, gap: 14,
  /** The round patch behind a tile's icon. */
  bubble: 42,
  /** A slider's bar. */
  sliderHeight: 30, sliderRadius: 10,
  /** A card is not made narrower than this to fit one more column; and no more columns than that. */
  minCard: 300, maxColumns: 4,
} as const;

/** How many columns of cards fit in a screen this wide. */
export const cardColumns = (width: number, gap: number = LOOK.gap): number => Math.max(1, Math.min(LOOK.maxColumns, Math.floor((width + gap) / (LOOK.minCard + gap))));

/** A column whose children are laid out as a grid of cards: at the top of an app or of a tab, with two cards or
 *  more among them. `kinds` are its children's components, `top` whether it is at the top. */
export const flowsAsCards = (kinds: readonly string[], top: boolean): boolean => top && kinds.filter((k) => k === "Card").length >= 2;

/** What makes a card two columns wide when there is room: it needs the width to be read. */
export const WIDE_IN_CARD: readonly string[] = ["Table", "Chart", "Map", "Calendar", "Video"];

/** A number as a table shows it: thousands apart ("12,000"). */
export function grouped(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const [whole, part] = String(Math.abs(n)).split(".");
  return `${n < 0 ? "-" : ""}${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${part ? `.${part}` : ""}`;
}

export interface FlowItem { card: boolean; wide?: boolean }
/** The rows of such a column: cards side by side, `columns` at most, a wide one taking two places; anything that
 *  is not a card has a row of its own. A card goes into the first row of its run that still has room, so a wide
 *  card leaves no hole when a narrow one follows. Each row lists the children's indexes with the places they take. */
export function cardRows(items: readonly FlowItem[], columns: number): { index: number; span: number }[][] {
  const rows: { index: number; span: number }[][] = [];
  const n = Math.max(1, columns);
  let from = 0; // where the rows of this run of cards start
  const room = (row: { span: number }[]) => n - row.reduce((a, x) => a + x.span, 0);
  items.forEach((it, index) => {
    if (!it.card) { rows.push([{ index, span: n }]); from = rows.length; return; }
    const span = it.wide ? Math.min(2, n) : 1;
    const row = rows.slice(from).find((r) => room(r) >= span);
    if (row) row.push({ index, span }); else rows.push([{ index, span }]);
  });
  return rows;
}

const channel = (v: number): number => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
/** Relative luminance of #rrggbb, 0 (black) to 1 (white). */
export const luminance = (hex: string): number => 0.2126 * channel(parseInt(hex.slice(1, 3), 16)) + 0.7152 * channel(parseInt(hex.slice(3, 5), 16)) + 0.0722 * channel(parseInt(hex.slice(5, 7), 16));
const mix = (hex: string, toward: number, by: number): string => `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - by) + toward * by).toString(16).padStart(2, "0")).join("")}`;
/** An app's own colour as a theme can use it: darkened until it reads on a light background, lightened until it
 *  reads on a dark one; and black or white, whichever reads better on it. Undefined when it is no colour. */
export function accentFor(hex: unknown, dark: boolean): { accent: string; fg: string } | undefined {
  if (!isHex(hex)) return undefined;
  let accent = hex.toLowerCase();
  for (let i = 0; i < 20 && (dark ? luminance(accent) < 0.3 : luminance(accent) > 0.32); i++) accent = mix(accent, dark ? 255 : 0, 0.1);
  const l = luminance(accent);
  // White on it while that reads well enough for a button's words; black on the light ones.
  return { accent, fg: 1.05 / (l + 0.05) >= 3 ? "#ffffff" : "#111111" };
}
