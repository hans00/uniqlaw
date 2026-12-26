// The Canvas component (docs/design/apps.md §4.10), as the three ends share it: what an app writes is SVG's static
// subset as JSON (SVG Native's elements and a one-line `text`); this module turns it into a scene every end draws
// the same way, tells what a point is on, blends two scenes for a transition, follows a finger from down to up and
// writes the scene out as an SVG document (the desktop window draws that; tests compare with it). No import.
//
//   colours, path data, transform lists (SVG's own syntax) -> numbers ·
//   nodes -> a Scene (attributes inherited as in SVG, every shape as a path) · hitTest · tween · Gesture · sceneSvg
import type { Issue, Json, Obj } from "./apps-model.ts";

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The most nodes a Canvas draws (the P4 spike: 1000 nodes that all change keep 60 frames a second in the desktop
 *  window and in a browser; 5000 do not). What is over it is not drawn, and saving an app with more is refused. */
export const MAX_CANVAS_NODES = 2000;
/** How deep groups may nest. */
export const MAX_CANVAS_DEPTH = 12;

// ---------------------------------------------------------------------------------------------------------------
// Colours

/** Red, green, blue (0 to 255) and alpha (0 to 1). */
export type Rgba = [number, number, number, number];
/** What an end's theme gives: the colour of text where the canvas stands (`currentColor`), and the catalog's tones. */
export interface Palette { fg: string; neutral: string; info: string; success: string; warning: string; error: string }
export const TONE_NAMES = ["neutral", "info", "success", "warning", "error"] as const;

const NAMED: Record<string, string> = Object.fromEntries("aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32".split(",").map((s) => s.split(":") as [string, string]));
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const byte = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));

/** A CSS colour as SVG takes it: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), rgba(), hsl(), hsla(), a colour name,
 *  `transparent`. Undefined when it is none of these. */
export function parseColor(s: string): Rgba | undefined {
  const v = s.trim().toLowerCase();
  if (v[0] === "#") {
    const h = v.slice(1);
    if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(h)) return undefined;
    const full = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16), full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1];
  }
  if (v === "transparent") return [0, 0, 0, 0];
  if (NAMED[v]) return parseColor(`#${NAMED[v]}`);
  const f = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(v);
  if (!f) return undefined;
  const parts = f[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return undefined;
  const n = (p: string, whole: number): number => (p.endsWith("%") ? (Number(p.slice(0, -1)) / 100) * whole : Number(p));
  const alpha = parts.length === 4 ? clamp01(n(parts[3]!, 1)) : 1;
  if (f[1]!.startsWith("rgb")) {
    const c = parts.slice(0, 3).map((p) => n(p, 255));
    return c.every(Number.isFinite) && Number.isFinite(alpha) ? [byte(c[0]!), byte(c[1]!), byte(c[2]!), alpha] : undefined;
  }
  const h = Number(parts[0]!.replace(/deg$/, "")), sat = n(parts[1]!, 1), l = n(parts[2]!, 1);
  if (![h, sat, l, alpha].every(Number.isFinite) || !parts[1]!.endsWith("%") || !parts[2]!.endsWith("%")) return undefined;
  const a = clamp01(sat) * Math.min(clamp01(l), 1 - clamp01(l));
  const k = (i: number): number => { const x = (i + (((h % 360) + 360) % 360) / 30) % 12; return byte((clamp01(l) - a * Math.max(-1, Math.min(x - 3, 9 - x, 1))) * 255); };
  return [k(0), k(8), k(4), alpha];
}

const n3 = (v: number): string => String(Math.round(v * 1000) / 1000);
/** A colour as CSS and SVG write it. */
export const cssColor = (c: Rgba): string => (c[3] >= 1 ? `#${[c[0], c[1], c[2]].map((x) => byte(x).toString(16).padStart(2, "0")).join("")}` : `rgba(${byte(c[0])},${byte(c[1])},${byte(c[2])},${n3(c[3])})`);

/** `none`: nothing is painted. A colour. `url(#id)`: a gradient of the canvas's `defs`, kept as its id. */
export type Paint = null | Rgba | string;

function parsePaint(v: Json | undefined, palette: Palette): Paint | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (s === "none" || s === "") return null;
  const url = /^url\(\s*#([^)\s]+)\s*\)$/.exec(s);
  if (url) return url[1]!;
  if (s.toLowerCase() === "currentcolor") return parseColor(palette.fg) ?? [0, 0, 0, 1];
  if ((TONE_NAMES as readonly string[]).includes(s)) return parseColor(palette[s as (typeof TONE_NAMES)[number]]) ?? [0, 0, 0, 1];
  return parseColor(s);
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms: SVG's transform lists, as numbers

/** x' = a·x + c·y + e, y' = b·x + d·y + f (SVG's matrix(a b c d e f)). */
export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** One function of a transform list, with all its arguments (rotate has three, the centre being 0 0 when left out). */
export interface Tf { f: "matrix" | "translate" | "scale" | "rotate" | "skewX" | "skewY"; a: number[] }

/** `m` after `n`: a point goes through n first. */
export const multiply = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
export function invert(m: Matrix): Matrix | undefined {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
export const applyTo = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const rad = (deg: number): number => (deg * Math.PI) / 180;
function matrixOfOne(t: Tf): Matrix {
  const a = t.a;
  switch (t.f) {
    case "matrix": return [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!];
    case "translate": return [1, 0, 0, 1, a[0]!, a[1]!];
    case "scale": return [a[0]!, 0, 0, a[1]!, 0, 0];
    case "rotate": { const c = Math.cos(rad(a[0]!)), s = Math.sin(rad(a[0]!)), x = a[1]!, y = a[2]!; return [c, s, -s, c, x - c * x + s * y, y - s * x - c * y]; }
    case "skewX": return [1, 0, Math.tan(rad(a[0]!)), 1, 0, 0];
    case "skewY": return [1, Math.tan(rad(a[0]!)), 0, 1, 0, 0];
  }
}
export const matrixOf = (list: readonly Tf[]): Matrix => list.reduce<Matrix>((m, t) => multiply(m, matrixOfOne(t)), IDENTITY);

const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
/** SVG's `transform` attribute. Undefined when it is not one. */
export function parseTransform(s: string): Tf[] | undefined {
  const out: Tf[] = [], re = /\s*,?\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/y;
  let at = 0;
  const text = s.trim();
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) return undefined;
    at = re.lastIndex;
    const raw = m[2]!.trim(), a = raw === "" ? [] : raw.split(/\s*,\s*|\s+/).map(Number);
    if (!a.every(Number.isFinite)) return undefined;
    const f = m[1] as Tf["f"];
    if (f === "matrix" && a.length === 6) out.push({ f, a });
    else if (f === "translate" && (a.length === 1 || a.length === 2)) out.push({ f, a: [a[0]!, a[1] ?? 0] });
    else if (f === "scale" && (a.length === 1 || a.length === 2)) out.push({ f, a: [a[0]!, a[1] ?? a[0]!] });
    else if (f === "rotate" && (a.length === 1 || a.length === 3)) out.push({ f, a: [a[0]!, a[1] ?? 0, a[2] ?? 0] });
    else if ((f === "skewX" || f === "skewY") && a.length === 1) out.push({ f, a });
    else return undefined;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Paths: SVG path data as absolute moves, lines, curves and closes

/** `ops`: one letter a segment (M, L, C, Q, Z); `pts`: their coordinates in order (M and L two, Q four, C six). */
export interface PathData { ops: string; pts: number[] }
const ARGS: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/** An elliptical arc (SVG's A) as cubic curves, appended. */
function arc(out: PathData, x0: number, y0: number, rxIn: number, ryIn: number, rotation: number, large: boolean, sweep: boolean, x: number, y: number): void {
  let rx = Math.abs(rxIn), ry = Math.abs(ryIn);
  if (x0 === x && y0 === y) return;
  if (!rx || !ry) { out.ops += "L"; out.pts.push(x, y); return; }
  const phi = rad(rotation), cosP = Math.cos(phi), sinP = Math.sin(phi);
  const dx = (x0 - x) / 2, dy = (y0 - y) / 2, x1 = cosP * dx + sinP * dy, y1 = -sinP * dx + cosP * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1, den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (co * rx * y1) / ry, cy1 = (-co * ry * x1) / rx;
  const cx = cosP * cx1 - sinP * cy1 + (x0 + x) / 2, cy = sinP * cx1 + cosP * cy1 + (y0 + y) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number): number => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
  const start = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let delta = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && delta > 0) delta -= 2 * Math.PI; else if (sweep && delta < 0) delta += 2 * Math.PI;
  const parts = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9)), step = delta / parts, k = (4 / 3) * Math.tan(step / 4);
  const at = (t: number): [number, number, number, number] => {
    const c = Math.cos(t), s = Math.sin(t);
    return [cx + rx * c * cosP - ry * s * sinP, cy + rx * c * sinP + ry * s * cosP, -rx * s * cosP - ry * c * sinP, -rx * s * sinP + ry * c * cosP];
  };
  for (let i = 0; i < parts; i++) {
    const a = at(start + i * step), b = at(start + (i + 1) * step), last = i === parts - 1;
    out.ops += "C";
    out.pts.push(a[0] + k * a[2], a[1] + k * a[3], b[0] - k * b[2], b[1] - k * b[3], last ? x : b[0], last ? y : b[1]);
  }
}

const PATHS = new Map<string, PathData | undefined>();
/** SVG path data (`d`). Undefined when it is not: a path with an error in it is not drawn at all, so that every
 *  end shows the same (SVG itself draws up to the error). The result is shared: do not change it. */
export function parsePath(d: string): PathData | undefined {
  if (PATHS.has(d)) return PATHS.get(d);
  if (PATHS.size > 4000) PATHS.clear();
  const out = readPath(d);
  PATHS.set(d, out);
  return out;
}
function readPath(d: string): PathData | undefined {
  const out: PathData = { ops: "", pts: [] };
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, prev = "";
  const skip = (): void => { while (i < d.length && (d[i] === " " || d[i] === "," || d[i] === "\n" || d[i] === "\t" || d[i] === "\r")) i++; };
  const num = (): number | undefined => { skip(); NUMBER.lastIndex = i; const m = NUMBER.exec(d); if (!m) return undefined; i = NUMBER.lastIndex; return Number(m[0]); };
  const flag = (): number | undefined => { skip(); const c = d[i]; if (c !== "0" && c !== "1") return undefined; i++; return c === "1" ? 1 : 0; };
  for (;;) {
    skip();
    if (i >= d.length) break;
    const c = d[i]!;
    if (/[a-zA-Z]/.test(c)) { if (ARGS[c.toUpperCase()] === undefined) return undefined; cmd = c; i++; }
    else if (!cmd || cmd === "Z" || cmd === "z") return undefined;
    if (!out.ops && cmd !== "M" && cmd !== "m") return undefined;
    const up = cmd.toUpperCase(), rel = cmd !== up, a: number[] = [];
    for (let k = 0; k < ARGS[up]!; k++) { const v = up === "A" && (k === 3 || k === 4) ? flag() : num(); if (v === undefined) return undefined; a.push(v); }
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (up) {
      case "M": x = a[0]! + ox; y = a[1]! + oy; sx = x; sy = y; out.ops += "M"; out.pts.push(x, y); cmd = rel ? "l" : "L"; break;
      case "L": x = a[0]! + ox; y = a[1]! + oy; out.ops += "L"; out.pts.push(x, y); break;
      case "H": x = a[0]! + ox; out.ops += "L"; out.pts.push(x, y); break;
      case "V": y = a[0]! + oy; out.ops += "L"; out.pts.push(x, y); break;
      case "C": out.ops += "C"; out.pts.push(a[0]! + ox, a[1]! + oy, a[2]! + ox, a[3]! + oy, a[4]! + ox, a[5]! + oy); px = a[2]! + ox; py = a[3]! + oy; x = a[4]! + ox; y = a[5]! + oy; break;
      case "S": { const c1x = prev === "C" || prev === "S" ? 2 * x - px : x, c1y = prev === "C" || prev === "S" ? 2 * y - py : y; out.ops += "C"; out.pts.push(c1x, c1y, a[0]! + ox, a[1]! + oy, a[2]! + ox, a[3]! + oy); px = a[0]! + ox; py = a[1]! + oy; x = a[2]! + ox; y = a[3]! + oy; break; }
      case "Q": out.ops += "Q"; out.pts.push(a[0]! + ox, a[1]! + oy, a[2]! + ox, a[3]! + oy); px = a[0]! + ox; py = a[1]! + oy; x = a[2]! + ox; y = a[3]! + oy; break;
      case "T": { const cx = prev === "Q" || prev === "T" ? 2 * x - px : x, cy = prev === "Q" || prev === "T" ? 2 * y - py : y; out.ops += "Q"; out.pts.push(cx, cy, a[0]! + ox, a[1]! + oy); px = cx; py = cy; x = a[0]! + ox; y = a[1]! + oy; break; }
      case "A": { const tx = a[5]! + ox, ty = a[6]! + oy; arc(out, x, y, a[0]!, a[1]!, a[2]!, a[3] === 1, a[4] === 1, tx, ty); x = tx; y = ty; break; }
      case "Z": out.ops += "Z"; x = sx; y = sy; break;
    }
    prev = up;
    if (out.pts.length > 400000) return undefined;
  }
  return out.pts.every(Number.isFinite) ? out : undefined;
}

/** A path as SVG path data. */
export function pathString(p: PathData): string {
  let s = "", k = 0;
  for (const op of p.ops) {
    const n = op === "Z" ? 0 : op === "C" ? 6 : op === "Q" ? 4 : 2;
    s += op;
    for (let j = 0; j < n; j++) s += (j ? " " : "") + n3(p.pts[k + j]!);
    k += n;
  }
  return s;
}

/** What a 2D context and a Path2D both have: enough to trace a path. */
export interface PathSink { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number): void; quadraticCurveTo(a: number, b: number, x: number, y: number): void; closePath(): void }
export function tracePath(p: PathData, to: PathSink): void {
  const q = p.pts;
  let k = 0;
  for (const op of p.ops) {
    if (op === "M") { to.moveTo(q[k]!, q[k + 1]!); k += 2; }
    else if (op === "L") { to.lineTo(q[k]!, q[k + 1]!); k += 2; }
    else if (op === "C") { to.bezierCurveTo(q[k]!, q[k + 1]!, q[k + 2]!, q[k + 3]!, q[k + 4]!, q[k + 5]!); k += 6; }
    else if (op === "Q") { to.quadraticCurveTo(q[k]!, q[k + 1]!, q[k + 2]!, q[k + 3]!); k += 4; }
    else to.closePath();
  }
}

/** A circle's quarter as a cubic curve: how far the control points stand out. */
const KAPPA = 0.5522847498307936;
function ellipsePath(cx: number, cy: number, rx: number, ry: number): PathData {
  const kx = rx * KAPPA, ky = ry * KAPPA;
  return { ops: "MCCCCZ", pts: [cx + rx, cy, cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry, cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy, cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry, cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy] };
}
function rectPath(x: number, y: number, w: number, h: number, rxIn: number, ryIn: number): PathData {
  const rx = Math.min(Math.max(0, rxIn), w / 2), ry = Math.min(Math.max(0, ryIn), h / 2);
  if (!rx || !ry) return { ops: "MLLLZ", pts: [x, y, x + w, y, x + w, y + h, x, y + h] };
  const kx = rx * (1 - KAPPA), ky = ry * (1 - KAPPA);
  return { ops: "MLCLCLCLCZ", pts: [x + rx, y, x + w - rx, y, x + w - kx, y, x + w, y + ky, x + w, y + ry, x + w, y + h - ry, x + w, y + h - ky, x + w - kx, y + h, x + w - rx, y + h,
    x + rx, y + h, x + kx, y + h, x, y + h - ky, x, y + h - ry, x, y + ry, x, y + ky, x + kx, y, x + rx, y] };
}

// ---------------------------------------------------------------------------------------------------------------
// The scene: what every end draws

export interface Style {
  fill: Paint; stroke: Paint; fillOpacity: number; strokeOpacity: number; strokeWidth: number;
  cap: "butt" | "round" | "square"; join: "miter" | "round" | "bevel"; miter: number; dash: number[]; dashOffset: number; rule: "nonzero" | "evenodd";
}
interface Common { id?: string; tf: Tf[]; opacity: number; clip?: string }
/** Any of SVG's shapes, as the path it is. */
export interface ShapeNode extends Common, Style { type: "shape"; d: PathData }
/** One line of text in the end's own font: `x`, `y` is where its baseline starts, is centred or ends. */
export interface TextNode extends Common, Style { type: "text"; x: number; y: number; text: string; size: number; weight: number; anchor: "start" | "middle" | "end" }
export interface ImageNode extends Common { type: "image"; href: string; x: number; y: number; width: number; height: number; fit: "meet" | "slice" | "none" }
export interface GroupNode extends Common { type: "g"; children: SceneNode[] }
export type SceneNode = ShapeNode | TextNode | ImageNode | GroupNode;

export interface Stop { offset: number; color: Rgba }
/** Both in the canvas's own coordinates (SVG's gradientUnits="userSpaceOnUse"). */
export type Gradient = { type: "linear"; x1: number; y1: number; x2: number; y2: number; stops: Stop[] } | { type: "radial"; cx: number; cy: number; r: number; fx: number; fy: number; stops: Stop[] };
export interface Clip { d: PathData; tf: Tf[]; rule: "nonzero" | "evenodd" }
export interface Scene {
  /** min-x, min-y, width, height, as SVG's viewBox. */
  viewBox: [number, number, number, number];
  nodes: SceneNode[]; gradients: Record<string, Gradient>; clips: Record<string, Clip>;
  /** How many nodes it has, groups counted. */
  count: number;
  /** What was wrong with what the app wrote: those nodes are left out, the rest is drawn. */
  issues: Issue[];
}

const DEFAULT_STYLE: Style = { fill: [0, 0, 0, 1], stroke: null, fillOpacity: 1, strokeOpacity: 1, strokeWidth: 1, cap: "butt", join: "miter", miter: 4, dash: [], dashOffset: 0, rule: "nonzero" };
const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
export const NODE_TYPES = [...SHAPES, "text", "image", "g"];

const numOf = (v: Json | undefined): number | undefined => (fin(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
function numbers(v: Json | undefined): number[] | undefined {
  if (Array.isArray(v)) return v.every(fin) ? (v as number[]) : undefined;
  if (typeof v !== "string") return undefined;
  const parts = v.trim() === "" || v.trim() === "none" ? [] : v.trim().split(/\s*,\s*|\s+/).map(Number);
  return parts.every(Number.isFinite) ? parts : undefined;
}
function weightOf(v: Json | undefined): number | undefined {
  if (v === undefined) return 400;
  if (v === "normal") return 400;
  if (v === "bold") return 700;
  const n = numOf(v);
  return n !== undefined && n >= 1 && n <= 1000 ? n : undefined;
}

/** The viewBox an app gave, or undefined when it is not four numbers with a width and a height. */
export function viewBoxOf(v: Json | undefined): [number, number, number, number] | undefined {
  const a = numbers(v);
  return a && a.length === 4 && a[2]! > 0 && a[3]! > 0 ? [a[0]!, a[1]!, a[2]!, a[3]!] : undefined;
}

/** The scene of a Canvas whose properties have been resolved (bindings read, functions called): `viewBox`, `nodes`,
 *  `defs`. Colours that are a tone's name or `currentColor` are the palette's. */
export function canvasScene(c: { viewBox?: Json | undefined; nodes?: Json | undefined; defs?: Json | undefined }, palette: Palette): Scene {
  const issues: Issue[] = [], say = (path: string, message: string): void => { if (issues.length < 50) issues.push({ path, message }); };
  const viewBox = viewBoxOf(c.viewBox) ?? [0, 0, 100, 100];
  if (!viewBoxOf(c.viewBox)) say("/viewBox", "must be four numbers: min-x, min-y, width, height (width and height more than 0)");
  const scene: Scene = { viewBox, nodes: [], gradients: {}, clips: {}, count: 0, issues };

  const shape = (o: Obj, at: string): PathData | undefined => {
    const n = (k: string, or?: number): number | undefined => { const v = o[k] === undefined ? or : numOf(o[k]); if (v === undefined) say(`${at}/${k}`, o[k] === undefined ? `"${k}" is missing` : "must be a number"); return v; };
    switch (o.type) {
      case "path": { const p = typeof o.d === "string" ? parsePath(o.d) : undefined; if (!p) say(`${at}/d`, "must be SVG path data (M, L, H, V, C, S, Q, T, A, Z and numbers), starting with M"); return p; }
      case "rect": {
        const x = n("x", 0), y = n("y", 0), w = n("width"), h = n("height"), rx0 = o.rx === undefined ? undefined : n("rx"), ry0 = o.ry === undefined ? undefined : n("ry");
        if (x === undefined || y === undefined || w === undefined || h === undefined || (o.rx !== undefined && rx0 === undefined) || (o.ry !== undefined && ry0 === undefined)) return undefined;
        return w > 0 && h > 0 ? rectPath(x, y, w, h, rx0 ?? ry0 ?? 0, ry0 ?? rx0 ?? 0) : { ops: "", pts: [] };
      }
      case "circle": { const cx = n("cx", 0), cy = n("cy", 0), r = n("r"); return cx === undefined || cy === undefined || r === undefined ? undefined : r > 0 ? ellipsePath(cx, cy, r, r) : { ops: "", pts: [] }; }
      case "ellipse": { const cx = n("cx", 0), cy = n("cy", 0), rx = n("rx"), ry = n("ry"); return cx === undefined || cy === undefined || rx === undefined || ry === undefined ? undefined : rx > 0 && ry > 0 ? ellipsePath(cx, cy, rx, ry) : { ops: "", pts: [] }; }
      case "line": { const x1 = n("x1", 0), y1 = n("y1", 0), x2 = n("x2", 0), y2 = n("y2", 0); return x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined ? undefined : { ops: "ML", pts: [x1, y1, x2, y2] }; }
      default: {
        const pts = numbers(o.points);
        if (!pts || pts.length % 2 || pts.length < 4) { say(`${at}/points`, "must be pairs of numbers, at least two points (\"0,0 10,5 20,0\" or [0, 0, 10, 5, 20, 0])"); return undefined; }
        return { ops: "M" + "L".repeat(pts.length / 2 - 1) + (o.type === "polygon" ? "Z" : ""), pts };
      }
    }
  };

  const styleOf = (o: Obj, from: Style, at: string): Style => {
    const s: Style = { ...from };
    const paint = (k: "fill" | "stroke"): void => { if (o[k] === undefined) return; const p = parsePaint(o[k], palette); if (p === undefined) say(`${at}/${k}`, "must be a colour (#rrggbb, rgb(), a colour's name, a tone, currentColor), none or url(#id)"); else s[k] = p; };
    const num = (k: string, set: (v: number) => void, least = -Infinity, most = Infinity): void => { if (o[k] === undefined) return; const v = numOf(o[k]); if (v === undefined) say(`${at}/${k}`, "must be a number"); else set(Math.max(least, Math.min(most, v))); };
    const one = <T extends string>(k: string, of: readonly T[], set: (v: T) => void): void => { if (o[k] === undefined) return; if (of.includes(o[k] as T)) set(o[k] as T); else say(`${at}/${k}`, `must be one of ${of.join(", ")}`); };
    paint("fill"); paint("stroke");
    num("fill-opacity", (v) => { s.fillOpacity = v; }, 0, 1); num("stroke-opacity", (v) => { s.strokeOpacity = v; }, 0, 1); num("stroke-width", (v) => { s.strokeWidth = v; }, 0);
    num("stroke-miterlimit", (v) => { s.miter = v; }, 1); num("stroke-dashoffset", (v) => { s.dashOffset = v; });
    one("stroke-linecap", ["butt", "round", "square"] as const, (v) => { s.cap = v; }); one("stroke-linejoin", ["miter", "round", "bevel"] as const, (v) => { s.join = v; }); one("fill-rule", ["nonzero", "evenodd"] as const, (v) => { s.rule = v; });
    if (o["stroke-dasharray"] !== undefined) {
      const d = numbers(o["stroke-dasharray"]);
      if (!d || d.some((x) => x < 0)) say(`${at}/stroke-dasharray`, "must be numbers, none negative (\"4 2\" or [4, 2])");
      // SVG: an odd count is the list twice; all zero is no dashes.
      else s.dash = d.every((x) => x === 0) ? [] : d.length % 2 ? [...d, ...d] : d;
    }
    return s;
  };

  const common = (o: Obj, at: string): Common | undefined => {
    const out: Common = { tf: [], opacity: 1 };
    if (o.id !== undefined) { if (typeof o.id === "string" && o.id !== "") out.id = o.id; else say(`${at}/id`, "must be a text"); }
    if (o.transform !== undefined) {
      const t = typeof o.transform === "string" ? parseTransform(o.transform) : undefined;
      if (!t) { say(`${at}/transform`, "must be an SVG transform list: translate(x y), rotate(deg cx cy), scale(x y), skewX(deg), skewY(deg), matrix(a b c d e f)"); return undefined; }
      out.tf = t;
    }
    if (o.opacity !== undefined) { const v = numOf(o.opacity); if (v === undefined) say(`${at}/opacity`, "must be a number"); else out.opacity = clamp01(v); }
    if (o["clip-path"] !== undefined && o["clip-path"] !== "none") {
      const m = typeof o["clip-path"] === "string" ? /^url\(\s*#([^)\s]+)\s*\)$/.exec(o["clip-path"].trim()) : null;
      if (!m) say(`${at}/clip-path`, "must be url(#id), the id of a clipPath in \"defs\"");
      else if (!scene.clips[m[1]!]) say(`${at}/clip-path`, `no clipPath in "defs" has the id "${m[1]}"`);
      else out.clip = m[1]!;
    }
    return out;
  };

  const nodeOf = (v: Json, from: Style, at: string, depth: number): SceneNode | undefined => {
    if (!isObj(v) || typeof v.type !== "string" || !NODE_TYPES.includes(v.type)) { say(at, `must be a node with a "type": ${NODE_TYPES.join(", ")}`); return undefined; }
    if (scene.count >= MAX_CANVAS_NODES) { if (scene.count === MAX_CANVAS_NODES) { scene.count++; say(at, `more than ${MAX_CANVAS_NODES} nodes: the rest is not drawn`); } return undefined; }
    const base = common(v, at);
    if (!base) return undefined;
    if (v.type === "g") {
      if (depth >= MAX_CANVAS_DEPTH) { say(at, `groups nested more than ${MAX_CANVAS_DEPTH} deep`); return undefined; }
      if (v.children !== undefined && !Array.isArray(v.children)) { say(`${at}/children`, "must be a list of nodes"); return undefined; }
      scene.count++;
      const style = styleOf(v, from, at), children: SceneNode[] = [];
      (Array.isArray(v.children) ? v.children : []).forEach((k, i) => { const n = nodeOf(k, style, `${at}/children/${i}`, depth + 1); if (n) children.push(n); });
      return { type: "g", ...base, children };
    }
    if (v.type === "image") {
      const n = (k: string, or?: number): number | undefined => { const x = v[k] === undefined ? or : numOf(v[k]); if (x === undefined) say(`${at}/${k}`, v[k] === undefined ? `"${k}" is missing` : "must be a number"); return x; };
      const x = n("x", 0), y = n("y", 0), width = n("width"), height = n("height");
      if (typeof v.href !== "string" || !v.href) { say(`${at}/href`, "must be a picture's address (https://… or data:image/…)"); return undefined; }
      if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
      const par = typeof v.preserveAspectRatio === "string" ? v.preserveAspectRatio.trim() : "xMidYMid meet";
      if (!["xMidYMid meet", "xMidYMid", "xMidYMid slice", "none"].includes(par)) { say(`${at}/preserveAspectRatio`, "must be \"xMidYMid meet\" (fit inside), \"xMidYMid slice\" (fill and cut) or \"none\" (stretch)"); return undefined; }
      scene.count++;
      return { type: "image", ...base, href: v.href, x, y, width: Math.max(0, width), height: Math.max(0, height), fit: par === "none" ? "none" : par.endsWith("slice") ? "slice" : "meet" };
    }
    const style = styleOf(v, from, at);
    if (v.type === "text") {
      const x = v.x === undefined ? 0 : numOf(v.x), y = v.y === undefined ? 0 : numOf(v.y), size = v["font-size"] === undefined ? 16 : numOf(v["font-size"]), weight = weightOf(v["font-weight"]);
      const text = typeof v.text === "string" ? v.text : fin(v.text) || typeof v.text === "boolean" ? String(v.text) : undefined;
      const anchor = v["text-anchor"] ?? "start";
      if (x === undefined || y === undefined) { say(`${at}/${x === undefined ? "x" : "y"}`, "must be a number"); return undefined; }
      if (size === undefined || size <= 0) { say(`${at}/font-size`, "must be a number more than 0"); return undefined; }
      if (weight === undefined) { say(`${at}/font-weight`, "must be normal, bold or a number from 1 to 1000"); return undefined; }
      if (text === undefined) { say(`${at}/text`, v.text === undefined ? "\"text\" is missing" : "must be a text"); return undefined; }
      if (anchor !== "start" && anchor !== "middle" && anchor !== "end") { say(`${at}/text-anchor`, "must be start, middle or end"); return undefined; }
      scene.count++;
      // One line: what would break it is a space.
      return { type: "text", ...base, ...style, x, y, text: text.replace(/\s+/g, " "), size, weight, anchor };
    }
    const d = shape(v, at);
    if (!d) return undefined;
    scene.count++;
    return { type: "shape", ...base, ...style, d };
  };

  // defs first: nodes name them.
  const defs = c.defs === undefined ? [] : Array.isArray(c.defs) ? c.defs : (say("/defs", "must be a list"), []);
  defs.forEach((def, i) => {
    const at = `/defs/${i}`;
    if (!isObj(def) || typeof def.id !== "string" || !def.id) { say(at, "must have an \"id\""); return; }
    if (def.type === "clipPath") {
      const kids = Array.isArray(def.children) ? def.children : [];
      const k = kids[0];
      if (kids.length !== 1 || !isObj(k) || typeof k.type !== "string" || !SHAPES.has(k.type)) { say(`${at}/children`, "must be one shape (several outlines: one path with several M … Z)"); return; }
      const d = shape(k, `${at}/children/0`), tf = k.transform === undefined ? [] : typeof k.transform === "string" ? parseTransform(k.transform) : undefined;
      if (!tf) say(`${at}/children/0/transform`, "must be an SVG transform list");
      if (d && tf) scene.clips[def.id] = { d, tf, rule: k["clip-rule"] === "evenodd" ? "evenodd" : "nonzero" };
      return;
    }
    if (def.type !== "linearGradient" && def.type !== "radialGradient") { say(`${at}/type`, "must be linearGradient, radialGradient or clipPath"); return; }
    if (def.gradientUnits !== "userSpaceOnUse") { say(`${at}/gradientUnits`, "must be \"userSpaceOnUse\": a gradient's points are in the canvas's own coordinates"); return; }
    const stops: Stop[] = [];
    let last = 0;
    for (const [j, st] of (Array.isArray(def.stops) ? def.stops : []).entries()) {
      const o = isObj(st) ? st : {}, raw = typeof o.offset === "string" && o.offset.trim().endsWith("%") ? Number(o.offset.trim().slice(0, -1)) / 100 : numOf(o.offset);
      const col = parsePaint(o["stop-color"] ?? "black", palette), op = o["stop-opacity"] === undefined ? 1 : numOf(o["stop-opacity"]);
      if (raw === undefined || !Number.isFinite(raw) || !Array.isArray(col) || op === undefined) { say(`${at}/stops/${j}`, "must have an \"offset\" (0 to 1) and a \"stop-color\""); continue; }
      last = Math.max(last, clamp01(raw));
      stops.push({ offset: last, color: [col[0], col[1], col[2], col[3] * clamp01(op)] });
    }
    if (!stops.length) { say(`${at}/stops`, "must be a list of at least one stop"); return; }
    const n = (k: string, or: number): number => { const v = def[k] === undefined ? or : numOf(def[k]); if (v === undefined) say(`${at}/${k}`, "must be a number"); return v ?? or; };
    if (def.type === "linearGradient") scene.gradients[def.id] = { type: "linear", x1: n("x1", 0), y1: n("y1", 0), x2: n("x2", viewBox[2]), y2: n("y2", 0), stops };
    else { const cx = n("cx", 0), cy = n("cy", 0); scene.gradients[def.id] = { type: "radial", cx, cy, r: Math.max(0, n("r", 0)), fx: n("fx", cx), fy: n("fy", cy), stops }; }
  });

  if (c.nodes !== undefined && c.nodes !== null && !Array.isArray(c.nodes)) say("/nodes", "must be a list of nodes");
  (Array.isArray(c.nodes) ? c.nodes : []).forEach((v, i) => { const n = nodeOf(v, DEFAULT_STYLE, `/nodes/${i}`, 0); if (n) scene.nodes.push(n); });
  // A gradient a node names must be there: SVG paints nothing for one that is not.
  const check = (list: SceneNode[]): void => {
    for (const n of list) {
      if (n.type === "g") check(n.children);
      else if (n.type !== "image") for (const k of ["fill", "stroke"] as const) if (typeof n[k] === "string" && !scene.gradients[n[k] as string]) { say("/nodes", `no gradient in "defs" has the id "${n[k]}"`); n[k] = null; }
    }
  };
  check(scene.nodes);
  if (scene.count > MAX_CANVAS_NODES) scene.count = MAX_CANVAS_NODES;
  return scene;
}

// ---------------------------------------------------------------------------------------------------------------
// What a point is on

/** How wide a line of text is taken to be, in the same unit as its size: an estimate that is the same on every
 *  end (no end is asked to measure). Full-width characters count one size, the others about half. */
export function textWidth(text: string, size: number, weight = 400): number {
  let w = 0;
  for (const ch of text) { const c = ch.codePointAt(0)!; w += c >= 0x2e80 ? 1 : c === 0x20 ? 0.3 : (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) ? 0.62 : 0.52; }
  return w * size * (weight >= 600 ? 1.06 : 1);
}
/** The box a text is taken to fill: x, y, width, height. */
export function textBox(n: TextNode): [number, number, number, number] {
  const w = textWidth(n.text, n.size, n.weight);
  return [n.anchor === "middle" ? n.x - w / 2 : n.anchor === "end" ? n.x - w : n.x, n.y - n.size * 0.85, w, n.size * 1.1];
}

const FLAT = new WeakMap<PathData, number[][]>();
/** A path's outlines as straight pieces (curves cut into 16), each a list of x, y; whether it is closed does not
 *  matter for what is inside it. */
export function flatten(p: PathData): number[][] {
  let out = FLAT.get(p);
  if (out) return out;
  out = [];
  const q = p.pts, STEPS = 16;
  let k = 0, cur: number[] | undefined, x = 0, y = 0, sx = 0, sy = 0;
  for (const op of p.ops) {
    if (op === "M") { x = sx = q[k]!; y = sy = q[k + 1]!; cur = [x, y]; out.push(cur); k += 2; continue; }
    if (!cur) { cur = [x, y]; out.push(cur); }
    if (op === "L") { x = q[k]!; y = q[k + 1]!; cur.push(x, y); k += 2; }
    else if (op === "C") {
      for (let i = 1; i <= STEPS; i++) { const t = i / STEPS, u = 1 - t; cur.push(u * u * u * x + 3 * u * u * t * q[k]! + 3 * u * t * t * q[k + 2]! + t * t * t * q[k + 4]!, u * u * u * y + 3 * u * u * t * q[k + 1]! + 3 * u * t * t * q[k + 3]! + t * t * t * q[k + 5]!); }
      x = q[k + 4]!; y = q[k + 5]!; k += 6;
    } else if (op === "Q") {
      for (let i = 1; i <= STEPS; i++) { const t = i / STEPS, u = 1 - t; cur.push(u * u * x + 2 * u * t * q[k]! + t * t * q[k + 2]!, u * u * y + 2 * u * t * q[k + 1]! + t * t * q[k + 3]!); }
      x = q[k + 2]!; y = q[k + 3]!; k += 4;
    } else { cur.push(sx, sy); x = sx; y = sy; cur = undefined; }
  }
  FLAT.set(p, out);
  return out;
}

/** Whether a point is inside a path's fill. */
export function inFill(p: PathData, x: number, y: number, rule: "nonzero" | "evenodd"): boolean {
  let winding = 0, crossings = 0;
  for (const line of flatten(p)) {
    const n = line.length / 2;
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      // Every outline is taken as closed, as a fill takes it.
      const x1 = line[2 * i]!, y1 = line[2 * i + 1]!, j = (i + 1) % n, x2 = line[2 * j]!, y2 = line[2 * j + 1]!;
      if (y1 <= y ? y2 > y : y2 <= y) {
        const at = x1 + ((y - y1) / (y2 - y1)) * (x2 - x1);
        if (at > x) { crossings++; winding += y2 > y1 ? 1 : -1; }
      }
    }
  }
  return rule === "evenodd" ? crossings % 2 === 1 : winding !== 0;
}
/** Whether a point is within `half` of a path's line (joins and ends taken as round; dashes as a whole line). */
export function onStroke(p: PathData, x: number, y: number, half: number): boolean {
  const h2 = half * half;
  for (const line of flatten(p)) {
    const n = line.length / 2;
    if (n === 1 && (line[0]! - x) ** 2 + (line[1]! - y) ** 2 <= h2) return true;
    for (let i = 0; i + 1 < n; i++) {
      const x1 = line[2 * i]!, y1 = line[2 * i + 1]!, dx = line[2 * i + 2]! - x1, dy = line[2 * i + 3]! - y1, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len)) : 0;
      if ((x1 + t * dx - x) ** 2 + (y1 + t * dy - y) ** 2 <= h2) return true;
    }
  }
  return false;
}

/** The id a point is on: of the node painted last there that has an id, or is inside a group that has one (the
 *  nearest such group). Nodes with no id around them let the point through to what is under them. A node counts
 *  where it is painted: its fill if it has one, its line if it has one (SVG's `visiblePainted`), however faint.
 *  `x`, `y` are in the viewBox's coordinates. Null: on nothing. */
export function hitTest(scene: Scene, x: number, y: number): string | null {
  const inClip = (id: string | undefined, px: number, py: number): boolean => {
    if (!id) return true;
    const c = scene.clips[id];
    if (!c) return true;
    const inv = invert(matrixOf(c.tf));
    if (!inv) return false;
    const [cx, cy] = applyTo(inv, px, py);
    return inFill(c.d, cx, cy, c.rule);
  };
  const walk = (list: SceneNode[], px: number, py: number, owner: string | undefined): string | null => {
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i]!, inv = n.tf.length ? invert(matrixOf(n.tf)) : IDENTITY;
      if (!inv) continue;
      const [lx, ly] = n.tf.length ? applyTo(inv, px, py) : [px, py];
      if (!inClip(n.clip, lx, ly)) continue;
      const id = n.id ?? owner;
      if (n.type === "g") { const hit = walk(n.children, lx, ly, id); if (hit !== null) return hit; continue; }
      if (id === undefined) continue;
      let on = false;
      if (n.type === "image") on = lx >= n.x && lx <= n.x + n.width && ly >= n.y && ly <= n.y + n.height;
      else if (n.type === "text") { const [bx, by, bw, bh] = textBox(n); on = (n.fill !== null || n.stroke !== null) && lx >= bx && lx <= bx + bw && ly >= by && ly <= by + bh; }
      else on = (n.fill !== null && inFill(n.d, lx, ly, n.rule)) || (n.stroke !== null && n.strokeWidth > 0 && onStroke(n.d, lx, ly, n.strokeWidth / 2));
      if (on) return id;
    }
    return null;
  };
  return walk(scene.nodes, x, y, undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Transitions

export type Easing = "linear" | "ease" | "ease-in" | "ease-out" | "ease-in-out";
export interface Transition { duration: number; easing: Easing }
/** A Canvas's `transition` property: undefined when there is none (or it lasts no time). */
export function transitionOf(v: Json | undefined): Transition | undefined {
  if (!isObj(v) || !fin(v.duration) || v.duration <= 0) return undefined;
  const e = v.easing;
  return { duration: Math.min(10000, v.duration), easing: e === "linear" || e === "ease-in" || e === "ease-out" || e === "ease-in-out" ? e : "ease" };
}
const BEZIER: Record<Easing, [number, number, number, number]> = { linear: [0, 0, 1, 1], ease: [0.25, 0.1, 0.25, 1], "ease-in": [0.42, 0, 1, 1], "ease-out": [0, 0, 0.58, 1], "ease-in-out": [0.42, 0, 0.58, 1] };
/** CSS's timing functions: how far along a change is when `t` (0 to 1) of its time has passed. */
export function ease(easing: Easing, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (easing === "linear") return t;
  const [x1, y1, x2, y2] = BEZIER[easing], at = (a: number, b: number, u: number): number => 3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
  let lo = 0, hi = 1;
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (at(x1, x2, mid) < t) lo = mid; else hi = mid; }
  return at(y1, y2, (lo + hi) / 2);
}

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const mixPaint = (a: Paint, b: Paint, t: number): Paint => (Array.isArray(a) && Array.isArray(b) ? [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t), mix(a[3], b[3], t)] : b);
function mixTf(a: Tf[], b: Tf[], t: number): Tf[] {
  if (a.length === b.length && a.every((x, i) => x.f === b[i]!.f)) return b.map((x, i) => ({ f: x.f, a: x.a.map((v, j) => mix(a[i]!.a[j]!, v, t)) }));
  const ma = matrixOf(a), mb = matrixOf(b);
  return [{ f: "matrix", a: mb.map((v, i) => mix(ma[i]!, v, t)) }];
}
const mixPath = (a: PathData, b: PathData, t: number): PathData => (a.ops === b.ops ? { ops: b.ops, pts: b.pts.map((v, i) => mix(a.pts[i]!, v, t)) } : b);

/** The scene `t` of the way (0 to 1, already eased) from one to another. A node moves from where the node with its
 *  id was: its numbers, its colours, its transform (function by function when both lists have the same functions,
 *  else as matrices) and its outline (when both have the same segments). Anything else is the new scene's at once:
 *  nodes with no id, new ones, a text's words, a different kind of outline. */
export function tween(from: Scene, to: Scene, t: number): Scene {
  if (t >= 1) return to;
  const old = new Map<string, SceneNode>();
  const index = (list: SceneNode[]): void => { for (const n of list) { if (n.id !== undefined && !old.has(n.id)) old.set(n.id, n); if (n.type === "g") index(n.children); } };
  index(from.nodes);
  const style = (a: Style, b: Style): Style => ({ fill: mixPaint(a.fill, b.fill, t), stroke: mixPaint(a.stroke, b.stroke, t), fillOpacity: mix(a.fillOpacity, b.fillOpacity, t), strokeOpacity: mix(a.strokeOpacity, b.strokeOpacity, t),
    strokeWidth: mix(a.strokeWidth, b.strokeWidth, t), cap: b.cap, join: b.join, miter: b.miter, dash: a.dash.length === b.dash.length ? b.dash.map((v, i) => mix(a.dash[i]!, v, t)) : b.dash, dashOffset: mix(a.dashOffset, b.dashOffset, t), rule: b.rule });
  const node = (b: SceneNode): SceneNode => {
    const a = b.id === undefined ? undefined : old.get(b.id);
    if (b.type === "g") { const children = b.children.map(node); return a && a.type === "g" ? { ...b, tf: mixTf(a.tf, b.tf, t), opacity: mix(a.opacity, b.opacity, t), children } : { ...b, children }; }
    if (!a || a.type !== b.type) return b;
    const base = { tf: mixTf(a.tf, b.tf, t), opacity: mix(a.opacity, b.opacity, t) };
    if (b.type === "image") { const o = a as ImageNode; return { ...b, ...base, x: mix(o.x, b.x, t), y: mix(o.y, b.y, t), width: mix(o.width, b.width, t), height: mix(o.height, b.height, t) }; }
    if (b.type === "text") { const o = a as TextNode; return { ...b, ...base, ...style(o, b), x: mix(o.x, b.x, t), y: mix(o.y, b.y, t), size: mix(o.size, b.size, t) }; }
    const o = a as ShapeNode;
    return { ...b, ...base, ...style(o, b), d: mixPath(o.d, b.d, t) };
  };
  return { ...to, nodes: to.nodes.map(node) };
}

/** A canvas's scenes over time: the newest one, reached from what was showing over the transition's time. The end
 *  asks for `frame(now)` at every frame while `moving(now)`. */
export class Tween {
  private from: Scene | undefined;
  private to: Scene | undefined;
  private start = 0;
  private how: Transition | undefined;
  /** A new scene. Returns whether frames have to be drawn until it is reached. */
  set(scene: Scene, how: Transition | undefined, now: number): boolean {
    // The scene it already has: a screen drawn again for another reason must not start the way there anew.
    if (scene === this.to) return this.moving(now);
    this.from = how && this.to ? this.frame(now) : undefined;
    this.to = scene; this.how = how; this.start = now;
    return this.moving(now);
  }
  moving(now: number): boolean { return !!this.from && !!this.how && now - this.start < this.how.duration; }
  frame(now: number): Scene | undefined {
    if (!this.to || !this.from || !this.how) return this.to;
    const t = (now - this.start) / this.how.duration;
    if (t >= 1) { this.from = undefined; return this.to; }
    return tween(this.from, this.to, ease(this.how.easing, t));
  }
  /** The scene being reached: what a point is tested against. */
  get target(): Scene | undefined { return this.to; }
}

// ---------------------------------------------------------------------------------------------------------------
// A finger or a mouse, from down to up

/** What a Canvas writes where its `pointer` is bound. Coordinates are the viewBox's. `target`: the id the pointer
 *  went down on (hitTest), which it keeps until it is up. */
export interface PointerState extends Obj { x: number; y: number; startX: number; startY: number; phase: "down" | "move" | "up" | "cancel"; kind: "tap" | "drag" | "longpress"; target: string | null }
/** The Canvas's action properties, in the order they are run. */
export type CanvasEvent = "onTap" | "onLongPress" | "onDragStart" | "onDrag" | "onDragEnd";
export interface GestureStep { pointer: PointerState; events: CanvasEvent[] }
/** How long a press is before it is a long one. */
export const LONG_PRESS_MS = 500;
/** How far a pointer moves, in the screen's own unit, before it is a drag. */
export const DRAG_SLOP = 8;
/** The least time between two `onDrag` that go to the daemon (those that only change this screen are not held). */
export const DRAG_SEND_MS = 50;

/** Pictures fetched once and shared by every canvas of a screen. The key is the address the picture is really taken
 *  from (the daemon's, with the instance and the app in it), never the address the app wrote: two instances behind a
 *  hub can each have a `http://cam.local/snap.jpg` of their own. Everyone watching is told when one has arrived, so a
 *  second canvas that shows the same picture draws it too. */
export class Pictures<T> {
  private readonly known = new Map<string, T | null>();
  private readonly watchers = new Set<() => void>();
  constructor(private readonly most = 200) {}
  /** The picture, or undefined while it is on its way or after it failed. `load` is started once for a key. */
  get(key: string, load: () => Promise<T>): T | undefined {
    const have = this.known.get(key);
    if (have !== undefined) return have ?? undefined;
    this.known.set(key, null);
    void load().then((value) => {
      if (this.known.size > this.most) this.known.clear();
      this.known.set(key, value);
      for (const tell of [...this.watchers]) tell();
    }, () => { /* left out of the drawing */ });
    return undefined;
  }
  /** What is there now, without fetching. */
  peek(key: string): T | undefined { return this.known.get(key) ?? undefined; }
  /** `tell` is called when any picture arrives. Returns how to stop. */
  watch(tell: () => void): () => void { this.watchers.add(tell); return () => { this.watchers.delete(tell); }; }
}

/** One pointer at a time. The end calls down, move, up or cancel with viewBox coordinates, and `long` when
 *  LONG_PRESS_MS have passed since down with the pointer still there. Each answers what to write to `pointer` and
 *  which actions to run, or undefined when there is nothing to do. */
export class Gesture {
  private p: PointerState | undefined;
  private held = false;
  get active(): boolean { return this.p !== undefined; }
  down(x: number, y: number, target: string | null): GestureStep {
    this.held = false;
    this.p = { x, y, startX: x, startY: y, phase: "down", kind: "tap", target };
    return { pointer: { ...this.p }, events: [] };
  }
  /** `slop`: DRAG_SLOP in viewBox units (it depends on how large the canvas is drawn). */
  move(x: number, y: number, slop: number): GestureStep | undefined {
    const p = this.p;
    if (!p) return undefined;
    const events: CanvasEvent[] = [];
    if (p.kind !== "drag" && Math.hypot(x - p.startX, y - p.startY) > slop) { p.kind = "drag"; events.push("onDragStart"); }
    p.x = x; p.y = y; p.phase = "move";
    if (p.kind === "drag") events.push("onDrag");
    return { pointer: { ...p }, events };
  }
  long(): GestureStep | undefined {
    const p = this.p;
    if (!p || p.kind !== "tap" || this.held) return undefined;
    this.held = true; p.kind = "longpress";
    return { pointer: { ...p }, events: ["onLongPress"] };
  }
  up(x: number, y: number): GestureStep | undefined {
    const p = this.p;
    if (!p) return undefined;
    this.p = undefined;
    return { pointer: { ...p, x, y, phase: "up" }, events: p.kind === "drag" ? ["onDragEnd"] : p.kind === "tap" ? ["onTap"] : [] };
  }
  cancel(): GestureStep | undefined {
    const p = this.p;
    if (!p) return undefined;
    this.p = undefined;
    return { pointer: { ...p, phase: "cancel" }, events: p.kind === "drag" ? ["onDragEnd"] : [] };
  }
}

/** Whether an action is a function run on this screen (A2UI's functionCall), not an event for the daemon. */
export const isLocalAction = (action: Json | undefined): boolean => isObj(action) && isObj(action.functionCall);

/** `onDrag` that goes to the daemon: one at a time, and no more often than DRAG_SEND_MS. What is held back is not
 *  sent later: the next move, or `onDragEnd`, carries where the pointer is by then. */
export class DragGate {
  private last = -Infinity;
  private busy = false;
  /** Whether one may go now. If so, call `done` when its answer is back. */
  pass(now: number): boolean {
    if (this.busy || now - this.last < DRAG_SEND_MS) return false;
    this.last = now; this.busy = true;
    return true;
  }
  done(): void { this.busy = false; }
}

/** What an action of a Canvas gets besides its own context: where the pointer is, and what it went down on. */
export const pointerParams = (p: PointerState): Obj => ({ x: p.x, y: p.y, startX: p.startX, startY: p.startY, target: p.target });

/** How large a Canvas is drawn: as wide as there is room (no wider than its `width`), its viewBox's shape, and no
 *  taller than `maxHeight` (then narrower, the same shape). */
export function canvasSize(viewBox: readonly number[], available: number, width: Json | undefined, maxHeight: number): { width: number; height: number } {
  let w = Math.max(1, Math.min(available, fin(width) && width > 0 ? width : Infinity));
  let h = (w * viewBox[3]!) / viewBox[2]!;
  if (h > maxHeight) { h = maxHeight; w = (h * viewBox[2]!) / viewBox[3]!; }
  return { width: w, height: h };
}

/** Where a point of the drawn canvas is in the viewBox: the canvas is drawn `width` by `height`, its content as
 *  large as fits, in the middle (SVG's xMidYMid meet). */
export function toViewBox(viewBox: readonly number[], width: number, height: number, px: number, py: number): { x: number; y: number; scale: number } {
  const scale = Math.min(width / viewBox[2]!, height / viewBox[3]!) || 1;
  return { x: viewBox[0]! + (px - (width - viewBox[2]! * scale) / 2) / scale, y: viewBox[1]! + (py - (height - viewBox[3]! * scale) / 2) / scale, scale };
}

// ---------------------------------------------------------------------------------------------------------------
// The scene as an SVG document

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));
const tfString = (list: readonly Tf[]): string => list.map((t) => `${t.f}(${t.a.map(n3).join(" ")})`).join(" ");

/** The scene as an SVG document: the same picture, in the standard's own words. `font`: the font family texts are
 *  in; `href`: where a picture's address is taken from (a file fetched before), "" to leave the picture out. */
export function sceneSvg(scene: Scene, o: { font?: string; href?: (url: string) => string; width?: number; height?: number } = {}): string {
  const [vx, vy, vw, vh] = scene.viewBox;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="${n3(vx)} ${n3(vy)} ${n3(vw)} ${n3(vh)}" width="${n3(o.width ?? vw)}" height="${n3(o.height ?? vh)}">`;
  const defs: string[] = [];
  for (const [id, g] of Object.entries(scene.gradients)) {
    const stops = g.stops.map((st) => `<stop offset="${n3(st.offset)}" stop-color="${cssColor([st.color[0], st.color[1], st.color[2], 1])}"${st.color[3] < 1 ? ` stop-opacity="${n3(st.color[3])}"` : ""}/>`).join("");
    defs.push(g.type === "linear" ? `<linearGradient id="${esc(id)}" gradientUnits="userSpaceOnUse" x1="${n3(g.x1)}" y1="${n3(g.y1)}" x2="${n3(g.x2)}" y2="${n3(g.y2)}">${stops}</linearGradient>`
      : `<radialGradient id="${esc(id)}" gradientUnits="userSpaceOnUse" cx="${n3(g.cx)}" cy="${n3(g.cy)}" r="${n3(g.r)}" fx="${n3(g.fx)}" fy="${n3(g.fy)}">${stops}</radialGradient>`);
  }
  for (const [id, c] of Object.entries(scene.clips)) defs.push(`<clipPath id="${esc(id)}"><path d="${pathString(c.d)}"${c.tf.length ? ` transform="${tfString(c.tf)}"` : ""}${c.rule === "evenodd" ? ' clip-rule="evenodd"' : ""}/></clipPath>`);
  if (defs.length) s += `<defs>${defs.join("")}</defs>`;
  const paint = (name: "fill" | "stroke", p: Paint, opacity: number): string => {
    if (p === null) return ` ${name}="none"`;
    if (typeof p === "string") return ` ${name}="url(#${esc(p)})"${opacity < 1 ? ` ${name}-opacity="${n3(opacity)}"` : ""}`;
    const a = p[3] * opacity;
    return ` ${name}="${cssColor([p[0], p[1], p[2], 1])}"${a < 1 ? ` ${name}-opacity="${n3(a)}"` : ""}`;
  };
  const common = (n: SceneNode): string => `${n.id !== undefined ? ` id="${esc(n.id)}"` : ""}${n.tf.length ? ` transform="${tfString(n.tf)}"` : ""}${n.opacity < 1 ? ` opacity="${n3(n.opacity)}"` : ""}${n.clip ? ` clip-path="url(#${esc(n.clip)})"` : ""}`;
  const style = (n: Style): string => {
    let out = paint("fill", n.fill, n.fillOpacity) + (n.rule === "evenodd" ? ' fill-rule="evenodd"' : "");
    if (n.stroke !== null && n.strokeWidth > 0) {
      out += paint("stroke", n.stroke, n.strokeOpacity) + ` stroke-width="${n3(n.strokeWidth)}"`;
      if (n.cap !== "butt") out += ` stroke-linecap="${n.cap}"`;
      if (n.join !== "miter") out += ` stroke-linejoin="${n.join}"`; else if (n.miter !== 4) out += ` stroke-miterlimit="${n3(n.miter)}"`;
      if (n.dash.length) out += ` stroke-dasharray="${n.dash.map(n3).join(" ")}"${n.dashOffset ? ` stroke-dashoffset="${n3(n.dashOffset)}"` : ""}`;
    }
    return out;
  };
  const draw = (n: SceneNode): string => {
    if (n.type === "g") return `<g${common(n)}>${n.children.map(draw).join("")}</g>`;
    if (n.type === "shape") return n.d.ops ? `<path${common(n)} d="${pathString(n.d)}"${style(n)}/>` : "";
    if (n.type === "text") return `<text${common(n)} x="${n3(n.x)}" y="${n3(n.y)}" font-size="${n3(n.size)}"${o.font ? ` font-family="${esc(o.font)}"` : ""}${n.weight !== 400 ? ` font-weight="${n3(n.weight)}"` : ""}${n.anchor !== "start" ? ` text-anchor="${n.anchor}"` : ""}${style(n)}>${esc(n.text)}</text>`;
    const href = o.href ? o.href(n.href) : n.href;
    return href && n.width > 0 && n.height > 0 ? `<image${common(n)} x="${n3(n.x)}" y="${n3(n.y)}" width="${n3(n.width)}" height="${n3(n.height)}" preserveAspectRatio="${n.fit === "none" ? "none" : n.fit === "slice" ? "xMidYMid slice" : "xMidYMid meet"}" xlink:href="${esc(href)}"/>` : "";
  };
  for (const n of scene.nodes) s += draw(n);
  return s + "</svg>";
}

/** Every picture a scene shows. */
export function sceneImages(scene: Scene): string[] {
  const out = new Set<string>();
  const walk = (list: SceneNode[]): void => { for (const n of list) { if (n.type === "g") walk(n.children); else if (n.type === "image") out.add(n.href); } };
  walk(scene.nodes);
  return [...out];
}
