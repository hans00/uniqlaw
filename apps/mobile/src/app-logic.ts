// What the phone's own renderer of apps (app-render.tsx) decides without drawing anything: sizes, steps, dates,
// addresses. No react-native import, so it is tested as it is (docs/design/apps.md §4.3, §5.4).
import { LOOK, MAX_ZOOM, WIDE_IN_CARD, accentFor, cardColumns, cardRows, flowsAsCards, snap, type LatLon } from "../../../packages/console/src/app/apps-geometry.ts";
import { iconPath } from "../../../packages/console/src/app/apps-icons.ts";

export type Tone = "neutral" | "info" | "success" | "warning" | "error";
const TONES = new Set(["neutral", "info", "success", "warning", "error"]);
export const toneOf = (v: unknown): Tone => (typeof v === "string" && TONES.has(v) ? (v as Tone) : "neutral");
/** The colour of a tone, from the theme's own where it has one (the console's --ok and --info otherwise). */
export function toneColor(tone: Tone, c: { muted: string; accent: string; warn: string; danger: string; dark: boolean }): string {
  return tone === "info" ? (c.dark ? "#60a5fa" : "#1d4ed8") : tone === "success" ? (c.dark ? "#4ade80" : "#15803d") : tone === "warning" ? c.warn : tone === "error" ? c.danger : c.muted;
}
/** A chart's series colours, as the console's: the first is the theme's accent. */
export const seriesColor = (i: number, accent: string): string => [accent, "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6", "#10b981", "#ec4899", "#64748b"][((i % 8) + 8) % 8]!;

/** An app's icon in a list or a title: its emoji, the path of a name of the icon set, else the name's first letter. */
export function appIcon(a: { icon?: string; name: string }): { emoji?: string; path?: string; letter: string } {
  const named = a.icon && /^[A-Za-z][A-Za-z0-9]*$/.test(a.icon);
  const path = named ? iconPath(a.icon) : undefined;
  return { ...(a.icon && !named ? { emoji: a.icon } : {}), ...(path ? { path } : {}), letter: [...a.name.trim()][0]?.toUpperCase() ?? "?" };
}

/** How many columns a Grid has in `width`: as many as asked for, fewer when they would be narrower than
 *  `minColumnWidth` (the console's auto-fit), and the width of one. */
export function gridColumns(width: number, columns: number, minColumnWidth: number, gap: number): { count: number; width: number } {
  const want = Math.max(1, Math.floor(columns));
  let count = want;
  if (minColumnWidth > 0) count = Math.max(1, Math.min(want, Math.floor((width + gap) / (minColumnWidth + gap))));
  return { count, width: Math.max(0, Math.floor((width - (count - 1) * gap) / count)) };
}

/** A Slider's step: `steps` equal parts; else whole numbers for a whole range of ten or more, else a hundredth. */
export function sliderStep(min: number, max: number, steps: unknown): number {
  if (typeof steps === "number" && steps > 0) return (max - min) / steps;
  return Number.isInteger(min) && Number.isInteger(max) && max - min >= 10 ? 1 : (max - min) / 100;
}

/** A ChoicePicker's value after an option was pressed. */
export function pick(picked: string[], value: string, many: boolean): string[] {
  return many ? (picked.includes(value) ? picked.filter((x) => x !== value) : [...picked, value]) : [value];
}

/** A Table's rows in the order a sorted column gives, each with its place in the data. */
export function sortRows<T>(rows: T[], sort: { key: string; down: boolean } | undefined): { row: T; index: number }[] {
  const out = rows.map((row, index) => ({ row, index }));
  if (!sort) return out;
  const cell = (r: T): unknown => (typeof r === "object" && r !== null && !Array.isArray(r) ? (r as Record<string, unknown>)[sort.key] : undefined);
  const text = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));
  return out.sort((a, b) => {
    const x = cell(a.row), y = cell(b.row);
    const d = typeof x === "number" && typeof y === "number" ? x - y : text(x).localeCompare(text(y), undefined, { numeric: true });
    return sort.down ? -d : d;
  });
}
/** A sortable column's header was pressed: up, then down, then as the data is. */
export function nextSort(sort: { key: string; down: boolean } | undefined, key: string): { key: string; down: boolean } | undefined {
  return sort?.key === key ? (sort.down ? undefined : { key, down: true }) : { key, down: false };
}

// Dates and times as the console's inputs write them: "2026-12-26", "08:30", "2026-12-26T08:30" (local time).
export type DateKind = "date" | "time" | "datetime";
export const dateKind = (enableDate: unknown, enableTime: unknown): DateKind => (enableDate !== false && enableTime === true ? "datetime" : enableTime === true ? "time" : "date");
const p2 = (n: number): string => String(n).padStart(2, "0");
export function dateText(kind: DateKind, d: Date): string {
  const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, time = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return kind === "date" ? day : kind === "time" ? time : `${day}T${time}`;
}
/** The moment a value stands for, to start a picker at; `now` for what can't be read. */
export function dateOf(kind: DateKind, raw: string, now: Date): Date {
  const day = /(\d{4})-(\d{2})-(\d{2})/.exec(raw), time = /(?:^|T)(\d{2}):(\d{2})/.exec(raw);
  const d = new Date(now.getTime());
  d.setSeconds(0, 0);
  if (day && kind !== "time") d.setFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
  if (time && kind !== "date") d.setHours(Number(time[1]), Number(time[2]));
  else if (kind === "date") d.setHours(0, 0);
  return d;
}
/** What is shown for a value: its part that the kind has, or "" when there is none. */
export function dateShown(kind: DateKind, raw: string): string {
  const day = /\d{4}-\d{2}-\d{2}/.exec(raw)?.[0] ?? "", time = /(?:^|T)(\d{2}:\d{2})/.exec(raw)?.[1] ?? "";
  return kind === "date" ? day : kind === "time" ? time : day && time ? `${day} ${time}` : day;
}
/** A range is sent once both ends are there and in order. */
export const rangeReady = (r: { start: string; end: string }): boolean => !!r.start && !!r.end && r.start <= r.end;

// Where the phone gets what an app names: the daemon fetches pictures and media (it is the one that can reach a
// camera on its own network), with this phone's token.
export type Fetched = { uri: string; headers?: Record<string, string> };
export function fetched(kind: "image" | "media", url: string, o: { base: string; prefix: string; app: string; token: string; tick?: number }): Fetched | undefined {
  if (kind === "image" && /^data:image\/(png|jpeg|gif|webp|avif|bmp);/i.test(url)) return { uri: url };
  if (!/^https?:\/\//i.test(url)) return undefined;
  return { uri: `${o.base}${o.prefix}/api/apps/${encodeURIComponent(o.app)}/${kind}?url=${encodeURIComponent(url)}${o.tick ? `&t=${o.tick}` : ""}`, headers: { authorization: `Bearer ${o.token}` } };
}
export const uploadPath = (prefix: string, app: string, name: string): string => `${prefix}/api/apps/${encodeURIComponent(app)}/files?name=${encodeURIComponent(name)}`;
/** A picked file's name, safe to put in an address and to show. */
export const fileName = (name: string | null | undefined, uri: string): string => (name?.trim() || decodeURIComponent(uri.split("/").pop() ?? "") || "file").replace(/[/\\]/g, "_").slice(0, 200);

/** A place in whatever maps app the phone has. */
export function mapsLink(p: LatLon, label = ""): string {
  const at = `${p.lat},${p.lon}`;
  return `geo:${at}?q=${at}${label ? `(${encodeURIComponent(label)})` : ""}`;
}
export const zoomBy = (zoom: number, by: number): number => Math.max(1, Math.min(MAX_ZOOM, Math.round(zoom) + by));
/** Tiles are asked for with a User-Agent that names the app (OpenStreetMap's tile policy). */
export const tileAgent = (version: string): string => `UniQlaw/${version} (phone app)`;

/** mm:ss (h:mm:ss from an hour) for a player. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${p2(m)}:${p2(s % 60)}` : `${m}:${p2(s % 60)}`;
}

// The look (docs/design/apps.md §4.3): what is laid out how, from the numbers and rules the console shares.

/** Two colours mixed: `share` of `a` over `b` (the console's color-mix). Colours it can't read give `b`. */
export function blend(a: string, b: string, share: number): string {
  const rgb = (hex: string): number[] | undefined => {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex)?.[1];
    if (!m) return undefined;
    const full = m.length === 3 ? [...m].map((x) => x + x).join("") : m;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  };
  const x = rgb(a), y = rgb(b), k = Math.min(1, Math.max(0, share));
  if (!x || !y) return b;
  return `#${x.map((v, i) => Math.round(v * k + y[i]! * (1 - k)).toString(16).padStart(2, "0")).join("")}`;
}
/** The surfaces of the look: a part set into a card (a nested card, a slider's bar, a plain button), and the same
 *  tinted with the accent (something that is on). `card` is what they lie on. */
export const surfaces = (c: { fg: string; card: string; accent: string; dark: boolean }): { tile: string; tint: string } =>
  ({ tile: blend(c.fg, c.card, c.dark ? 0.07 : 0.05), tint: blend(c.accent, c.card, c.dark ? 0.2 : 0.14) });

/** A component as the layout sees it: what it is and what is in it. */
export interface Kind { type: string; children: readonly Kind[] }
const holds = (n: Kind, kinds: readonly string[]): boolean => n.children.some((k) => kinds.includes(k.type) || holds(k, kinds));

/** A column's children as rows of cards (the console's grid of cards), or undefined when it is a plain column: not
 *  at the top of the app or of a tab, fewer than two cards, or no width yet. Each row lists the children's indexes
 *  with the width each takes; a card with a table, a chart or a map in it takes two places where there are two. */
export function flowRows(kids: readonly Kind[], top: boolean, width: number, gap: number = LOOK.gap): { index: number; width: number }[][] | undefined {
  if (width <= 0 || !flowsAsCards(kids.map((k) => k.type), top)) return undefined;
  const columns = cardColumns(width, gap), one = (width - (columns - 1) * gap) / columns;
  return cardRows(kids.map((k) => ({ card: k.type === "Card", wide: k.type === "Card" && holds(k, WIDE_IN_CARD) })), columns)
    .map((row) => row.map((x) => ({ index: x.index, width: Math.floor(x.span * one + (x.span - 1) * gap) })));
}
/** How many columns a Grid of cards has in an app this wide, whatever it asked for: two under 860, one under 520
 *  unless a card holds one Stat and nothing else (numbers stay side by side). Undefined: as the Grid says. */
export function cardGridColumns(kids: readonly Kind[], surface: number): number | undefined {
  if (surface <= 0 || surface > 860 || !kids.some((k) => k.type === "Card")) return undefined;
  const loneStat = kids.some((k) => k.type === "Card" && k.children.length === 1 && k.children[0]!.type === "Stat");
  return surface <= 520 && !loneStat ? 1 : 2;
}
/** Whether a card of such a grid takes the whole row: the last one, when it would be alone on its row. */
export const fillsRow = (index: number, count: number, columns: number): boolean => columns > 1 && index === count - 1 && count % columns === 1;
/** How much of a table's width a column takes against the others: words need more room than a number or a mark. */
export const columnWeight = (kind: unknown): number => (kind === "badge" ? 0.8 : kind === "number" || kind === "progress" ? 1 : 1.3);
/** What a button is drawn as: a round patch of its colour, a round key for a lone icon, a tall tile when it holds a
 *  column (an icon over a word), else a plain button. */
export function buttonShape(kinds: readonly string[], color: boolean): "swatch" | "icon" | "tile" | "plain" {
  return color ? "swatch" : kinds.length === 1 && kinds[0] === "Icon" ? "icon" : kinds.includes("Column") ? "tile" : "plain";
}
/** Where a slider's bar is filled to, 0 to 1. */
export const sliderShare = (value: number, min: number, max: number): number => (max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0);
/** The value under a finger at `x` of a bar `width` wide. */
export const sliderAt = (x: number, width: number, min: number, max: number, step: number): number =>
  (width > 0 && max > min ? snap(min + Math.min(1, Math.max(0, x / width)) * (max - min), min, max, step) : min);
/** Whether a finger that moved by (dx, dy) is moving a slider, not scrolling the page. */
export const slides = (dx: number, dy: number): boolean => Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy);
/** The list of apps: how many tiles side by side (two on a phone), and how wide one is. */
export function listColumns(width: number, gap = 12, min = 168): { count: number; width: number } {
  const count = Math.max(2, Math.floor((width + gap) / (min + gap)));
  return { count, width: Math.max(0, Math.floor((width - (count - 1) * gap) / count)) };
}
/** The theme inside an app that has a colour of its own: its accent (made readable in light and in dark), and what
 *  is written on it. Without one, or with one that is no colour, the phone's theme as it is. */
export function ownColors<T extends { accent: string; accentFg: string; dark: boolean }>(c: T, hex: unknown): T {
  const own = accentFor(hex, c.dark);
  return own ? { ...c, accent: own.accent, accentFg: own.fg } : c;
}

/** Whether this phone says "Copied" by itself after a copy (Android 13 and later show what was copied): then the app
 *  does not say it a second time (copied.tsx). */
export const saysCopied = (os: string, version: string | number): boolean => os === "android" && Number(version) >= 33;
