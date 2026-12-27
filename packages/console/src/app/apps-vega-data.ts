// What a chart is worked out with (docs/design/apps.md §4.11), with no import but the shared model: number and time
// ticks and formats as d3 makes them, and the Vega-Lite transforms an app may use (filter by a predicate object,
// aggregate, bin, timeUnit, stack, fold). apps-vega.ts turns a spec and these into a Canvas's nodes.

import type { Json, Obj } from "./apps-model.ts";

export type Row = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A row's field: its own key, or a path with dots (`a.b`) when there is no such key. */
export function field(row: Row, name: string): unknown {
  if (name in row) return row[name];
  if (!name.includes(".")) return undefined;
  let v: unknown = row;
  for (const part of name.split(".")) { if (typeof v !== "object" || v === null) return undefined; v = (v as Row)[part]; }
  return v;
}
/** A value as a number: a number, a numeric string, a date's time. NaN for anything else. */
export function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  return NaN;
}
/** A value as a time in milliseconds: a number is one already, a string is read as JavaScript reads a date. */
export function toTime(v: unknown): number {
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") { const t = Date.parse(v); return Number.isNaN(t) && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : t; }
  return NaN;
}

// ---------------------------------------------------------------------------------------------------------------
// Numbers: ticks, nice domains, formats (d3-array, d3-scale, d3-format)

const E10 = Math.sqrt(50), E5 = Math.sqrt(10), E2 = Math.sqrt(2);
function tickSpec(start: number, stop: number, count: number): [number, number, number] {
  const step = (stop - start) / Math.max(0, count), power = Math.floor(Math.log10(step)), error = step / 10 ** power;
  const factor = error >= E10 ? 10 : error >= E5 ? 5 : error >= E2 ? 2 : 1;
  let i1: number, i2: number, inc: number;
  if (power < 0) {
    inc = 10 ** -power / factor; i1 = Math.round(start * inc); i2 = Math.round(stop * inc);
    if (i1 / inc < start) ++i1;
    if (i2 / inc > stop) --i2;
    inc = -inc;
  } else {
    inc = 10 ** power * factor; i1 = Math.round(start / inc); i2 = Math.round(stop / inc);
    if (i1 * inc < start) ++i1;
    if (i2 * inc > stop) --i2;
  }
  if (i2 < i1 && 0.5 <= count && count < 2) return tickSpec(start, stop, count * 2);
  return [i1, i2, inc];
}
/** About `count` round numbers from start to stop. */
export function ticks(start: number, stop: number, count: number): number[] {
  if (!(count > 0) || !fin(start) || !fin(stop)) return [];
  if (start === stop) return [start];
  const reverse = stop < start, [i1, i2, inc] = reverse ? tickSpec(stop, start, count) : tickSpec(start, stop, count);
  if (!(i2 >= i1)) return [];
  const n = i2 - i1 + 1, out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = inc < 0 ? (i1 + i) / -inc : (i1 + i) * inc;
  return reverse ? out.reverse() : out;
}
const tickIncrement = (start: number, stop: number, count: number): number => tickSpec(start, stop, count)[2];
/** The distance between the ticks `ticks` gives. */
export function tickStep(start: number, stop: number, count: number): number {
  if (start === stop) return 0;
  const reverse = stop < start, inc = reverse ? tickIncrement(stop, start, count) : tickIncrement(start, stop, count);
  return (reverse ? -1 : 1) * (inc < 0 ? 1 / -inc : inc);
}
/** A domain widened to round numbers. */
export function nice(start: number, stop: number, count = 10): [number, number] {
  if (!fin(start) || !fin(stop)) return [start, stop];
  const flip = stop < start;
  if (flip) [start, stop] = [stop, start];
  let before: number | undefined;
  for (let i = 0; i < 10; i++) {
    const step = tickIncrement(start, stop, count);
    if (step === before || !fin(step)) break;
    if (step > 0) { start = Math.floor(start / step) * step; stop = Math.ceil(stop / step) * step; }
    else if (step < 0) { start = Math.ceil(start * step) / step; stop = Math.floor(stop * step) / step; }
    else break;
    before = step;
  }
  return flip ? [stop, start] : [start, stop];
}

const group3 = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
function fixed(v: number, places: number, comma: boolean): string {
  const s = Math.abs(v).toFixed(Math.max(0, Math.min(20, places))), [whole, frac] = s.split(".");
  return (comma ? group3(whole!) : whole!) + (frac ? `.${frac}` : "");
}
const trimZeros = (s: string): string => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);
const SI = ["y", "z", "a", "f", "p", "n", "µ", "m", "", "k", "M", "G", "T", "P", "E", "Z", "Y"];
/** A number as a d3-format string says (`,.1f`, `.0%`, `$,.2f`, `~s`, `d`, `+.1f`, `.2e`). What is not understood
 *  gives the plain number. */
export function formatNumber(v: number, spec?: string): string {
  if (!fin(v)) return "";
  const m = /^(?:(.)?([<>=^]))?([+\-( ])?([$#])?(0)?(\d+)?(,)?(?:\.(\d+))?(~)?([a-zA-Z%])?$/.exec(spec ?? "");
  if (!m || spec === undefined || spec === "") return trimZeros(fixed(v, 6, true)).replace(/^/, v < 0 ? "−" : "");
  const sign = m[3], money = m[4] === "$", comma = m[7] === ",", trim = m[9] === "~", type = m[10] ?? (m[8] !== undefined ? "g" : "");
  const places = m[8] !== undefined ? Number(m[8]) : undefined;
  let body: string, tail = "";
  const abs = Math.abs(v);
  switch (type) {
    case "d": body = fixed(Math.round(abs), 0, comma); break;
    case "f": body = fixed(abs, places ?? 6, comma); break;
    case "%": body = fixed(abs * 100, places ?? 6, comma); tail = "%"; break;
    case "e": body = abs.toExponential(Math.min(20, places ?? 6)).replace(/e\+/, "e"); break;
    case "s": {
      // To its significant digits first (d3's way): 0.1234 as .2s is 120m.
      const p = Math.max(1, Math.min(21, places ?? 6)), r = Number(abs.toPrecision(p));
      const exp = r === 0 ? 0 : Math.max(-8, Math.min(8, Math.floor(Math.log10(r) / 3))), scaled = r / 10 ** (exp * 3);
      const digits = Math.max(0, p - (scaled === 0 ? 1 : Math.floor(Math.log10(scaled)) + 1));
      body = fixed(scaled, digits, comma); tail = SI[exp + 8]!;
      break;
    }
    case "g": case "r": { const p = Math.max(1, Math.min(21, places ?? 6)), s = abs.toPrecision(p); body = /e/.test(s) ? s.replace(/e\+/, "e") : fixed(Number(s), Math.max(0, p - 1 - Math.floor(Math.log10(abs || 1))), comma); break; }
    default: body = trimZeros(fixed(abs, places ?? 6, comma));
  }
  if (trim && /^[fse%g]$/.test(type)) body = /e/.test(body) ? body.replace(/\.?0+e/, "e") : trimZeros(body);
  const neg = v < 0 && (sign === "+" || Number(body.replace(/[^0-9.e-]/g, "")) !== 0);
  return (neg ? (sign === "(" ? "(" : "−") : sign === "+" ? "+" : sign === " " ? " " : "") + (money ? "$" : "") + body + tail + (neg && sign === "(" ? ")" : "");
}
/** How a linear scale's ticks are written: as many decimals as their step needs, thousands apart. */
export function tickFormat(start: number, stop: number, count: number): (v: number) => string {
  const step = Math.abs(tickStep(start, stop, count)), places = fin(step) && step > 0 ? Math.max(0, -Math.floor(Math.log10(step) + 1e-9)) : 0;
  return (v) => (v < 0 ? "−" : "") + fixed(v, places, true);
}

// ---------------------------------------------------------------------------------------------------------------
// Time: units, ticks, formats (local time, as Vega-Lite's default)

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const p2 = (n: number): string => String(n).padStart(2, "0");
/** A time as a strftime-like string says (%Y %y %m %d %e %j %H %I %M %S %L %p %b %B %a %A %q %%). */
export function formatTime(ms: number, spec: string): string {
  if (!fin(ms)) return "";
  const d = new Date(ms);
  return spec.replace(/%([-_0]?)([a-zA-Z%])/g, (_, pad: string, c: string) => {
    const two = (n: number): string => (pad === "-" ? String(n) : pad === "_" ? String(n).padStart(2, " ") : p2(n));
    switch (c) {
      case "Y": return String(d.getFullYear());
      case "y": return p2(d.getFullYear() % 100);
      case "m": return two(d.getMonth() + 1);
      case "d": return two(d.getDate());
      case "e": return pad === "0" ? p2(d.getDate()) : pad === "-" ? String(d.getDate()) : String(d.getDate()).padStart(2, " ");
      case "H": return two(d.getHours());
      case "I": return two(d.getHours() % 12 || 12);
      case "M": return two(d.getMinutes());
      case "S": return two(d.getSeconds());
      case "L": return String(d.getMilliseconds()).padStart(3, "0");
      case "p": return d.getHours() < 12 ? "AM" : "PM";
      case "b": return MONTHS[d.getMonth()]!.slice(0, 3);
      case "B": return MONTHS[d.getMonth()]!;
      case "a": return DAYS[d.getDay()]!.slice(0, 3);
      case "A": return DAYS[d.getDay()]!;
      case "q": return String(Math.floor(d.getMonth() / 3) + 1);
      case "j": return String(1 + Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(d.getFullYear(), 0, 1).getTime()) / 864e5)).padStart(pad === "-" ? 1 : 3, "0");
      case "%": return "%";
      default: return `%${pad}${c}`;
    }
  });
}

export const TIME_PARTS = ["year", "quarter", "month", "date", "day", "hours", "minutes", "seconds", "milliseconds"] as const;
export type TimePart = (typeof TIME_PARTS)[number];
/** The parts a time unit keeps (`yearmonth` → year, month), or undefined when it is not one we know. */
export function timeParts(unit: string): TimePart[] | undefined {
  const out: TimePart[] = [];
  let rest = unit;
  // "date" and "day" both start with "da": the longer names first.
  const names = [...TIME_PARTS].sort((a, b) => b.length - a.length);
  while (rest) {
    const hit = names.find((n) => rest.startsWith(n));
    if (!hit || out.includes(hit)) return undefined;
    out.push(hit); rest = rest.slice(hit.length);
  }
  if (!out.length || (out.includes("day") && out.includes("date"))) return undefined;
  return TIME_PARTS.filter((p) => out.includes(p));
}
/** A time cut down to a unit, as Vega does: the parts the unit leaves out are those of 1 January 2012, 00:00. */
export function timeFloor(ms: number, parts: readonly TimePart[]): number {
  if (!fin(ms)) return NaN;
  const d = new Date(ms), has = (p: TimePart): boolean => parts.includes(p);
  const year = has("year") ? d.getFullYear() : 2012;
  const month = has("month") ? d.getMonth() : has("quarter") ? Math.floor(d.getMonth() / 3) * 3 : 0;
  // 1 January 2012 was a Sunday: a weekday is that week's day.
  const date = has("date") ? d.getDate() : has("day") ? 1 + d.getDay() : 1;
  const out = new Date(year, month, date, has("hours") ? d.getHours() : 0, has("minutes") ? d.getMinutes() : 0, has("seconds") ? d.getSeconds() : 0, has("milliseconds") ? d.getMilliseconds() : 0);
  if (year < 100) out.setFullYear(year);
  return out.getTime();
}
/** Where the unit that starts at `ms` ends: its smallest part, one further. */
export function timeEnd(ms: number, parts: readonly TimePart[]): number {
  const d = new Date(ms), last = parts[parts.length - 1]!;
  switch (last) {
    case "year": d.setFullYear(d.getFullYear() + 1); break;
    case "quarter": d.setMonth(d.getMonth() + 3); break;
    case "month": d.setMonth(d.getMonth() + 1); break;
    case "date": case "day": d.setDate(d.getDate() + 1); break;
    case "hours": return ms + 3600e3;
    case "minutes": return ms + 60e3;
    case "seconds": return ms + 1e3;
    default: return ms + 1;
  }
  return d.getTime();
}
/** How a time of a unit is written on an axis, in a legend, in a tooltip. */
export function timeUnitFormat(parts: readonly TimePart[]): string {
  const has = (p: TimePart): boolean => parts.includes(p), out: string[] = [];
  if (has("day")) out.push("%a");
  if (has("month") && has("date")) out.push("%b %d");
  else if (has("month")) out.push("%b");
  else if (has("date")) out.push("%d");
  if (has("quarter")) out.push("Q%q");
  if (has("year")) out.push(out.length && has("date") ? ", %Y" : "%Y");
  let s = out.join(" ").replace(" , ", ", ");
  const clock = has("hours") ? (has("minutes") ? (has("seconds") ? "%H:%M:%S" : "%H:%M") : "%H:00") : has("minutes") ? (has("seconds") ? "%M:%S" : ":%M") : has("seconds") ? ":%S" : "";
  if (clock) s = s ? `${s} ${clock}` : clock;
  if (has("milliseconds")) s = s ? `${s}.%L` : ".%L";
  return s;
}

type Unit = "ms" | "second" | "minute" | "hour" | "day" | "week" | "month" | "year";
const SEC = 1e3, MIN = 60e3, HOUR = 3600e3, DAY = 86400e3, WEEK = 7 * DAY, MONTH = 30 * DAY, YEAR = 365 * DAY;
const INTERVALS: [Unit, number, number][] = [["second", 1, SEC], ["second", 5, 5 * SEC], ["second", 15, 15 * SEC], ["second", 30, 30 * SEC], ["minute", 1, MIN], ["minute", 5, 5 * MIN], ["minute", 15, 15 * MIN], ["minute", 30, 30 * MIN],
  ["hour", 1, HOUR], ["hour", 3, 3 * HOUR], ["hour", 6, 6 * HOUR], ["hour", 12, 12 * HOUR], ["day", 1, DAY], ["day", 2, 2 * DAY], ["week", 1, WEEK], ["month", 1, MONTH], ["month", 3, 3 * MONTH], ["year", 1, YEAR]];
function floorTo(ms: number, unit: Unit): number {
  const d = new Date(ms);
  switch (unit) {
    case "ms": return ms;
    case "second": return ms - d.getMilliseconds();
    case "minute": return ms - d.getMilliseconds() - d.getSeconds() * SEC;
    case "hour": return ms - d.getMilliseconds() - d.getSeconds() * SEC - d.getMinutes() * MIN;
    case "day": d.setHours(0, 0, 0, 0); return d.getTime();
    case "week": d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); return d.getTime();
    case "month": d.setHours(0, 0, 0, 0); d.setDate(1); return d.getTime();
    case "year": d.setHours(0, 0, 0, 0); d.setMonth(0, 1); return d.getTime();
  }
}
function stepOn(ms: number, unit: Unit): number {
  const d = new Date(ms);
  switch (unit) {
    case "ms": return ms + 1;
    case "second": return ms + SEC;
    case "minute": return ms + MIN;
    case "hour": return ms + HOUR;
    case "day": d.setDate(d.getDate() + 1); return d.getTime();
    case "week": d.setDate(d.getDate() + 7); return d.getTime();
    case "month": d.setMonth(d.getMonth() + 1); return d.getTime();
    case "year": d.setFullYear(d.getFullYear() + 1); return d.getTime();
  }
}
function partOf(ms: number, unit: Unit): number {
  const d = new Date(ms);
  return unit === "second" ? d.getSeconds() : unit === "minute" ? d.getMinutes() : unit === "hour" ? d.getHours() : unit === "day" ? d.getDate() - 1 : unit === "month" ? d.getMonth() : unit === "year" ? d.getFullYear() : unit === "ms" ? ms : 0;
}
/** About `count` round times from start to stop (d3-time's ticks). */
export function timeTicks(start: number, stop: number, count: number): number[] {
  if (!fin(start) || !fin(stop) || !(count > 0)) return [];
  if (stop < start) return timeTicks(stop, start, count).reverse();
  const target = (stop - start) / count;
  let i = INTERVALS.findIndex((x) => x[2] > target);
  if (i < 0) i = INTERVALS.length;
  let unit: Unit, every: number;
  if (i === INTERVALS.length) { unit = "year"; every = Math.max(1, tickStep(start / YEAR, stop / YEAR, count)); }
  else if (i === 0) { unit = "ms"; every = Math.max(1, tickStep(start, stop, count)); }
  else { const pick = INTERVALS[target / INTERVALS[i - 1]![2] < INTERVALS[i]![2] / target ? i - 1 : i]!; unit = pick[0]; every = pick[1]; }
  const out: number[] = [];
  let t = floorTo(start, unit);
  if (t < start) t = stepOn(t, unit);
  for (let guard = 0; t <= stop && guard < 5000; guard++, t = stepOn(t, unit)) if (every <= 1 || unit === "week" || Math.round(partOf(t, unit)) % Math.round(every) === 0) out.push(t);
  return out;
}
/** A tick's time, written by what it is the start of: a year, a month, a day, an hour… */
export function timeTickLabel(ms: number): string {
  const is = (unit: Unit): boolean => floorTo(ms, unit) === ms;
  return formatTime(ms, !is("second") ? ".%L" : !is("minute") ? ":%S" : !is("hour") ? "%H:%M" : !is("day") ? "%H:00" : !is("month") ? "%b %-d" : !is("year") ? "%b" : "%Y");
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms

export const AGGREGATES = ["count", "sum", "mean", "average", "median", "min", "max", "distinct", "valid", "missing", "variance", "stdev", "q1", "q3"] as const;
export type Aggregate = (typeof AGGREGATES)[number];
function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const h = (sorted.length - 1) * p, lo = Math.floor(h), hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (h - lo);
}
/** One number for a group's values. */
export function aggregate(op: Aggregate, values: unknown[]): number {
  if (op === "count") return values.length;
  if (op === "missing") return values.filter((v) => v === null || v === undefined).length;
  if (op === "distinct") return new Set(values.map((v) => (v instanceof Date ? v.getTime() : v))).size;
  // Valid is "not missing", whatever the value is: a name counts, an empty text too (as in Vega).
  if (op === "valid") return values.filter((v) => v !== null && v !== undefined && !(typeof v === "number" && Number.isNaN(v))).length;
  const nums = values.filter((v) => v !== null && v !== undefined && v !== "").map(toNumber).filter(fin);
  if (!nums.length) return op === "sum" ? 0 : NaN;
  const sum = nums.reduce((a, b) => a + b, 0), mean = sum / nums.length;
  switch (op) {
    case "sum": return sum;
    case "mean": case "average": return mean;
    case "min": return Math.min(...nums);
    case "max": return Math.max(...nums);
    case "median": return quantile([...nums].sort((a, b) => a - b), 0.5);
    case "q1": return quantile([...nums].sort((a, b) => a - b), 0.25);
    case "q3": return quantile([...nums].sort((a, b) => a - b), 0.75);
    case "variance": case "stdev": { const v = nums.length > 1 ? nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1) : 0; return op === "stdev" ? Math.sqrt(v) : v; }
  }
}
const keyOf = (v: unknown): string => (v instanceof Date ? `d${v.getTime()}` : typeof v === "number" ? `n${v}` : typeof v === "string" ? `s${v}` : JSON.stringify(v ?? null));
/** Rows in groups by some fields, in the order the groups first appear. */
export function groups(rows: Row[], by: string[]): { key: string; rows: Row[] }[] {
  const out = new Map<string, Row[]>();
  for (const r of rows) { const k = by.map((f) => keyOf(field(r, f))).join("\u0001"); const g = out.get(k); if (g) g.push(r); else out.set(k, [r]); }
  return [...out].map(([key, rs]) => ({ key, rows: rs }));
}
export function aggregateRows(rows: Row[], by: string[], ops: { op: Aggregate; field?: string; as: string }[]): Row[] {
  return groups(rows, by).map((g) => {
    const out: Row = {};
    for (const f of by) out[f] = field(g.rows[0]!, f);
    for (const o of ops) out[o.as] = aggregate(o.op, o.field === undefined ? g.rows : g.rows.map((r) => field(r, o.field!)));
    return out;
  });
}

/** Where bins start, how wide they are and where the last one ends (vega-statistics' bin). */
export function binParams(min: number, max: number, o: { maxbins?: number; step?: number; nice?: boolean } = {}): { start: number; stop: number; step: number } {
  const maxb = o.maxbins && o.maxbins > 1 ? o.maxbins : 10, span = max - min || Math.abs(min) || 1;
  let step = o.step && o.step > 0 ? o.step : 0;
  if (!step) {
    const level = Math.ceil(Math.log(maxb) / Math.LN10);
    step = 10 ** (Math.round(Math.log(span) / Math.LN10) - level);
    while (Math.ceil(span / step) > maxb) step *= 10;
    for (const div of [5, 2]) { const v = step / div; if (span / v <= maxb) step = v; }
  }
  const lg = Math.log(step), precision = lg >= 0 ? 0 : Math.trunc(-lg / Math.LN10) + 1, eps = 10 ** (-precision - 1);
  if (o.nice !== false) { const v = Math.floor(min / step + eps) * step; min = min < v ? v - step : v; max = Math.ceil(max / step) * step; }
  return { start: min, stop: max === min ? min + step : max, step };
}
export function binStart(v: number, b: { start: number; stop: number; step: number }): number {
  if (!fin(v)) return NaN;
  const clamped = Math.max(b.start, Math.min(v, b.stop - b.step / 2));
  return b.start + b.step * Math.floor((clamped - b.start) / b.step + 1e-10);
}

/** Whether a row passes a Vega-Lite predicate object ({field, equal | lt | lte | gt | gte | range | oneOf | valid},
 *  {and}, {or}, {not}). */
export function passes(row: Row, p: Json): boolean {
  if (!isObj(p)) return true;
  if (Array.isArray(p.and)) return p.and.every((q) => passes(row, q));
  if (Array.isArray(p.or)) return p.or.some((q) => passes(row, q));
  if (p.not !== undefined) return !passes(row, p.not);
  if (typeof p.field !== "string") return true;
  const parts = typeof p.timeUnit === "string" ? timeParts(p.timeUnit) : undefined;
  const raw = field(row, p.field), isDate = (x: unknown): boolean => typeof x === "string" && Number.isNaN(Number(x)) && !Number.isNaN(Date.parse(x));
  const cmp = (x: unknown): number | string | boolean | null => {
    // A number for one unit is that unit's value, as Vega-Lite counts it: month 1 is January, day 1 is Monday.
    if (parts && parts.length === 1 && typeof x === "number") {
      const u = parts[0]!, at = (y: number, mo: number, d: number, h = 0, mi = 0, sec = 0, ms = 0): number => new Date(y, mo, d, h, mi, sec, ms).getTime();
      return u === "year" ? at(x, 0, 1) : u === "quarter" ? at(2012, (x - 1) * 3, 1) : u === "month" ? at(2012, x - 1, 1) : u === "date" ? at(2012, 0, x) : u === "day" ? at(2012, 0, 1 + (x % 7))
        : u === "hours" ? at(2012, 0, 1, x) : u === "minutes" ? at(2012, 0, 1, 0, x) : u === "seconds" ? at(2012, 0, 1, 0, 0, x) : at(2012, 0, 1, 0, 0, 0, x);
    }
    if (parts) return timeFloor(toTime(x), parts);
    if (typeof x === "string" && (typeof raw === "number" || isDate(x)) && typeof raw !== "string") return isDate(x) ? Date.parse(x) : Number(x);
    return x as number | string | boolean | null;
  };
  const v = parts ? timeFloor(toTime(raw), parts) : typeof raw === "string" && isDate(raw) && [p.lt, p.lte, p.gt, p.gte, ...(Array.isArray(p.range) ? p.range : [])].some(isDate) ? Date.parse(raw) : (raw as number | string | boolean | null | undefined);
  const side = (x: unknown): number | string => { const c = typeof v === "number" && typeof x === "string" && isDate(x) ? Date.parse(x) : cmp(x); return c as number | string; };
  if (p.valid !== undefined) return (v !== null && v !== undefined && !(typeof v === "number" && Number.isNaN(v))) === (p.valid === true);
  if (v === null || v === undefined) return false;
  if (p.equal !== undefined) return v === cmp(p.equal);
  if (Array.isArray(p.oneOf)) return p.oneOf.some((x) => v === cmp(x));
  if (Array.isArray(p.range)) return p.range.length === 2 && (p.range[0] === null || v >= side(p.range[0])) && (p.range[1] === null || v <= side(p.range[1]));
  if (p.lt !== undefined) return v < side(p.lt);
  if (p.lte !== undefined) return v <= side(p.lte);
  if (p.gt !== undefined) return v > side(p.gt);
  if (p.gte !== undefined) return v >= side(p.gte);
  return true;
}

/** Rows stacked on each other in groups: `as[0]` where a row's part starts, `as[1]` where it ends. `order` puts
 *  the rows of a group in the order they are stacked in. */
export function stackRows(rows: Row[], o: { field: string; groupby: string[]; offset?: string; as: [string, string]; order?: (a: Row, b: Row) => number }): Row[] {
  const out: Row[] = [];
  for (const g of groups(rows, o.groupby)) {
    const list = o.order ? [...g.rows].sort(o.order) : g.rows;
    const vals = list.map((r) => { const v = toNumber(field(r, o.field)); return fin(v) ? v : 0; });
    const total = vals.reduce((a, b) => a + Math.abs(b), 0);
    let up = o.offset === "center" ? -total / 2 : 0, down = 0;
    list.forEach((r, i) => {
      const v = o.offset === "normalize" ? (total ? Math.abs(vals[i]!) / total : 0) : o.offset === "center" ? Math.abs(vals[i]!) : vals[i]!;
      // What is under zero is stacked downwards from zero, as Vega does.
      if (v < 0) { out.push({ ...r, [o.as[0]]: down, [o.as[1]]: down + v }); down += v; }
      else { out.push({ ...r, [o.as[0]]: up, [o.as[1]]: up + v }); up += v; }
    });
  }
  return out;
}
