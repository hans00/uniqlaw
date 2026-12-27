/** @jsxImportSource preact */
// The catalog's later components in the console (docs/design/apps.md §4.3, the second stage): video and sound, a
// timeline, an avatar, a QR code, a rating, a date range, a colour, a file, a month, a map. As in apps-render.tsx,
// the numbers come from the shared modules and this file only draws.
import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Json, Obj, TreeNode } from "./apps-model.ts";
import { DRAG_SLOP, DragGate, Gesture, LONG_PRESS_MS, Tween, canvasScene, hitTest, isLocalAction, pointerParams, toViewBox, transitionOf, viewBoxOf, type CanvasEvent, type GestureStep, type Palette, type Scene, Pictures } from "./apps-canvas.ts";
import { paintScene, sceneText, type Ctx2D } from "./apps-canvas-web.ts";
import { vegaCanvas, vegaChart, vegaTouch } from "./apps-vega.ts";
import { MAX_ZOOM, addMonths, calendarMarks, calendarWeeks, dayKey, initials, isHex, mapPan, mapView, monthKey, monthOf, pinPath, starPath, tileUrl, timelineItems, weekdayOrder, type LatLon } from "./apps-geometry.ts";
import { iconPath } from "./apps-icons.ts";
import { qrCode, qrPath } from "./apps-qr.ts";
import { num, show } from "./apps-state.ts";
import type { AppHost } from "./apps-render.tsx";
import { locale, t } from "./i18n.ts";

interface P { n: TreeNode; host: AppHost }
const TONES = new Set(["neutral", "info", "success", "warning", "error"]);
const tone = (v: unknown): string => (typeof v === "string" && TONES.has(v) ? v : "neutral");
const label = (n: TreeNode, host: AppHost): string => show(host.state.value(n, "label"));
const Labelled = ({ text, children }: { text: string; children: JSX.Element | JSX.Element[] }) => (text ? <div class="a-field"><span class="a-label">{text}</span>{children}</div> : <>{children}</>);

/** The later components by name; undefined for any other. */
export function drawLater(n: TreeNode, host: AppHost): JSX.Element | undefined {
  switch (n.type) {
    case "Video": return <Video n={n} host={host} />;
    case "AudioPlayer": return <Audio n={n} host={host} />;
    case "Timeline": return <Timeline n={n} host={host} />;
    case "Avatar": return <Avatar n={n} host={host} />;
    case "QRCode": return <QR n={n} host={host} />;
    case "Rating": return <Rating n={n} host={host} />;
    case "DateRange": return <DateRange n={n} host={host} />;
    case "ColorPicker": return <ColorPicker n={n} host={host} />;
    case "FilePicker": return <FilePicker n={n} host={host} />;
    case "Calendar": return <Calendar n={n} host={host} />;
    case "Map": return <MapView n={n} host={host} />;
    case "Canvas": return <CanvasView n={n} host={host} />;
    case "VegaChart": return <VegaChartView n={n} host={host} />;
  }
  return undefined;
}

function Video({ n, host }: P) {
  const url = show(host.state.value(n, "url")), poster = show(host.state.value(n, "posterUrl"));
  const src = url ? host.media(url) : undefined, still = poster ? host.image(poster) : undefined;
  if (!src) return <div class="a-video a-placeholder muted small">{t("Nothing to play")}</div>;
  return <video class="a-video" controls preload="metadata" playsInline src={src} {...(still ? { poster: still } : {})} />;
}

function Audio({ n, host }: P) {
  const url = show(host.state.value(n, "url")), about = show(host.state.value(n, "description"));
  const src = url ? host.media(url) : undefined;
  return <div class="a-audio">{about && <span class="a-label">{about}</span>}
    {src ? <audio controls preload="metadata" src={src} aria-label={about || undefined} /> : <span class="muted small">{t("Nothing to play")}</span>}</div>;
}

function Timeline({ n, host }: P) {
  const items = timelineItems(host.state.value(n, "items"));
  if (!items.length) return <p class="muted small">{t("Nothing yet")}</p>;
  return <ol class="a-timeline">{items.map((it, i) => (
    <li key={i} class={`tone-${tone(it.tone)}`}><i class="a-timeline-dot" aria-hidden="true" />
      <div class="a-timeline-body">{it.time && <span class="muted small">{it.time}</span>}{it.title && <strong>{it.title}</strong>}{it.text && <span class="a-timeline-text">{it.text}</span>}</div></li>))}</ol>;
}

function Avatar({ n, host }: P) {
  const url = show(host.state.value(n, "url")), name = show(host.state.value(n, "name")), size = Math.min(256, num(n.component.size, 40));
  const src = url ? host.image(url) : undefined, [broken, setBroken] = useState<string | undefined>(undefined); // the address that did not load
  const style = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px`;
  return src && broken !== src ? <img class="a-avatar" style={style} src={src} alt={name} title={name || undefined} onError={() => setBroken(src)} />
    : <span class="a-avatar" style={style} role="img" aria-label={name || t("Avatar")} title={name || undefined}>{initials(name) || "?"}</span>;
}

function QR({ n, host }: P) {
  const value = show(host.state.value(n, "value")), size = Math.min(640, num(n.component.size, 180));
  const d = useMemo(() => { const qr = value ? qrCode(value) : undefined; return qr ? qrPath(qr, size) : undefined; }, [value, size]);
  if (!d) return <div class="a-placeholder muted small" style={`width:${size}px`}>{value ? t("Too long for a QR code") : t("Nothing to show")}</div>;
  // Dark on white whatever the theme: that is what cameras read.
  return <svg class="a-qr" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t("QR code: {text}", { text: value.length > 80 ? `${value.slice(0, 80)}…` : value })}>
    <rect width={size} height={size} fill="#fff" /><path d={d} fill="#000" /></svg>;
}

function Rating({ n, host }: P) {
  const max = Math.min(10, Math.max(1, Math.round(num(n.component.max, 5)))), value = Math.min(max, Math.max(0, num(host.state.value(n, "value"), 0)));
  const set = (v: number) => { const at = host.write(n, "value", v); if (n.component.action !== undefined) void host.act(n, n.component.action, { value: v }, at !== undefined ? { revert: at } : {}); };
  const text = label(n, host);
  return <Labelled text={text}><div class="a-rating" role="radiogroup" aria-label={text || t("Rating")}>
    {Array.from({ length: max }, (_, i) => i + 1).map((star) => (
      // The same star again takes the rating back to none.
      <button key={star} type="button" class={`ghost ${star <= Math.round(value) ? "on" : ""}`} role="radio" aria-checked={Math.round(value) === star} aria-label={t("{n} of {max}", { n: star, max })} onClick={() => set(Math.round(value) === star ? 0 : star)}>
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d={starPath(12, 12.5, 10.5)} /></svg></button>))}</div></Labelled>;
}

const DAY = /^\d{4}-\d{2}-\d{2}/;
function DateRange({ n, host }: P) {
  const start = DAY.exec(show(host.state.value(n, "start")))?.[0] ?? "", end = DAY.exec(show(host.state.value(n, "end")))?.[0] ?? "";
  const set = (prop: "start" | "end", v: string) => {
    const at = host.write(n, prop, v), now = { start: prop === "start" ? v : start, end: prop === "end" ? v : end };
    // Sent once both ends are there and in order.
    if (n.component.action !== undefined && now.start && now.end && now.start <= now.end) void host.act(n, n.component.action, { ...now, value: now }, at !== undefined ? { revert: at } : {});
  };
  return <Labelled text={label(n, host)}><div class="a-daterange">
    <input type="date" value={start} max={end || undefined} aria-label={t("Start date")} onChange={(e) => set("start", (e.target as HTMLInputElement).value)} />
    <span class="muted" aria-hidden="true">–</span>
    <input type="date" value={end} min={start || undefined} aria-label={t("End date")} onChange={(e) => set("end", (e.target as HTMLInputElement).value)} /></div></Labelled>;
}

function ColorPicker({ n, host }: P) {
  const raw = show(host.state.value(n, "value")), value = isHex(raw) ? raw.toLowerCase() : "#ffffff";
  const swatches = (Array.isArray(n.component.swatches) ? n.component.swatches : []).filter(isHex).slice(0, 24);
  const set = (v: string) => { const at = host.write(n, "value", v); if (n.component.action !== undefined) void host.act(n, n.component.action, { value: v }, at !== undefined ? { revert: at } : {}); };
  const text = label(n, host);
  return <Labelled text={text}><div class="a-color">
    {/* `input` fires all the way while the colour is dragged; the action runs when the choice is made. */}
    <input type="color" value={value} aria-label={text || t("Colour")} onInput={(e) => host.write(n, "value", (e.target as HTMLInputElement).value)} onChange={(e) => set((e.target as HTMLInputElement).value)} />
    {swatches.map((s) => <button key={s} type="button" class={`a-swatch ${s.toLowerCase() === value ? "on" : ""}`} style={`background:${s}`} aria-label={s} aria-pressed={s.toLowerCase() === value} onClick={() => set(s.toLowerCase())} />)}
    <code class="muted small">{value}</code></div></Labelled>;
}

function FilePicker({ n, host }: P) {
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<{ name: string; phase: "sending" | "done" | "error"; error?: string } | undefined>(undefined);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setState({ name: file.name, phase: "sending" });
    try {
      const sent = await host.upload(file);
      const ok = await host.act(n, n.component.action, { value: sent });
      setState({ name: file.name, phase: ok ? "done" : "error" });
    } catch (e) { setState({ name: file.name, phase: "error", error: e instanceof Error ? e.message : String(e) }); }
    if (input.current) input.current.value = "";
  };
  const camera = n.component.source === "camera", text = label(n, host) || (camera ? t("Take a photo") : t("Choose a file"));
  return <div class="a-file">
    <input ref={input} type="file" hidden accept={typeof n.component.accept === "string" ? n.component.accept : camera ? "image/*" : undefined} {...(camera ? { capture: "environment" } : {})} onChange={(e) => void pick((e.target as HTMLInputElement).files?.[0])} />
    <button type="button" class="a-button" disabled={state?.phase === "sending"} onClick={() => input.current?.click()}><svg class="a-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d={iconPath(camera ? "camera" : "attachFile") ?? ""} fill="currentColor" /></svg>{text}</button>
    {state && <span class={`small ${state.phase === "error" ? "error" : "muted"}`} role="status">{state.phase === "sending" ? t("Sending {name}…", { name: state.name }) : state.phase === "done" ? t("{name} sent", { name: state.name }) : state.error || t("{name} was not sent", { name: state.name })}</span>}</div>;
}

/** The first day of the week where the console's language is spoken (Monday when the browser doesn't say). */
function weekStart(lang: string): number {
  try {
    const loc = new Intl.Locale(lang) as Intl.Locale & { weekInfo?: { firstDay?: number }; getWeekInfo?: () => { firstDay?: number } };
    const first = (loc.getWeekInfo?.() ?? loc.weekInfo)?.firstDay;
    return typeof first === "number" ? first % 7 : 1;
  } catch { return 1; }
}

function Calendar({ n, host }: P) {
  const bound = monthOf(host.state.value(n, "month")), today = new Date();
  const [own, setOwn] = useState(() => ({ year: today.getFullYear(), month: today.getMonth() + 1 }));
  const shown = bound ?? own, lang = locale(), first = weekStart(lang);
  const weeks = useMemo(() => calendarWeeks(shown.year, shown.month, first), [shown.year, shown.month, first]);
  const marks = useMemo(() => calendarMarks(host.state.value(n, "marks")), [host.state.surface, n]);
  const go = (by: number) => { const next = addMonths(shown.year, shown.month, by); setOwn(next); host.write(n, "month", monthKey(next.year, next.month)); };
  const title = new Intl.DateTimeFormat(lang, { year: "numeric", month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(shown.year, shown.month - 1, 1)));
  const dayName = (weekday: number, width: "short" | "long") => new Intl.DateTimeFormat(lang, { weekday: width, timeZone: "UTC" }).format(new Date(Date.UTC(2023, 0, 1 + weekday))); // 1 January 2023 was a Sunday
  const todayKey = dayKey(today.getFullYear(), today.getMonth() + 1, today.getDate()), can = n.component.action !== undefined;
  return <div class="a-calendar">
    <div class="a-calendar-head"><button type="button" class="ghost" aria-label={t("Previous month")} onClick={() => go(-1)}>‹</button><strong aria-live="polite">{title}</strong><button type="button" class="ghost" aria-label={t("Next month")} onClick={() => go(1)}>›</button></div>
    <table role="grid" aria-label={title}>
      <thead><tr>{weekdayOrder(first).map((w) => <th key={w} scope="col" abbr={dayName(w, "long")}>{dayName(w, "short")}</th>)}</tr></thead>
      <tbody>{weeks.map((week) => <tr key={week[0]!.date}>{week.map((d) => {
        const mark = marks.get(d.date), cls = `a-day ${d.inMonth ? "" : "out"} ${d.date === todayKey ? "today" : ""} ${mark ? `marked tone-${tone(mark.tone)}` : ""}`;
        const inner = <><span>{d.day}</span>{mark && <i class="a-day-mark" title={mark.label || undefined}>{mark.count > 1 ? mark.count : ""}</i>}</>;
        const name = mark?.label ? `${d.date}: ${mark.label}` : d.date;
        return <td key={d.date}>{can ? <button type="button" class={`ghost ${cls}`} aria-label={name} onClick={() => void host.act(n, n.component.action, { date: d.date, value: d.date })}>{inner}</button> : <span class={cls} aria-label={name}>{inner}</span>}</td>;
      })}</tr>)}</tbody></table></div>;
}

function MapView({ n, host }: P) {
  const box = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0), height = Math.min(900, num(n.component.height, 280));
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const input = { center: host.state.value(n, "center"), zoom: host.state.value(n, "zoom"), markers: host.state.value(n, "markers"), route: host.state.value(n, "route") };
  const key = JSON.stringify(input);
  // Where the person moved the map to; forgotten when the app's own view changes.
  const [moved, setMoved] = useState<{ key: string; center: LatLon; zoom: number } | undefined>(undefined);
  const mine = moved?.key === key ? moved : undefined;
  const view = useMemo(() => mapView(mine ? { ...input, center: mine.center, zoom: mine.zoom } : input, Math.max(1, width || 320), height), [key, mine?.center.lat, mine?.center.lon, mine?.zoom, width, height]);
  const drag = useRef<{ x: number; y: number; id: number } | undefined>(undefined);
  const move = (dx: number, dy: number) => setMoved({ key, center: mapPan(view.center, view.zoom, dx, dy), zoom: view.zoom });
  const zoom = (by: number) => setMoved({ key, center: view.center, zoom: Math.max(1, Math.min(MAX_ZOOM, view.zoom + by)) });
  const tiles = host.tiles;
  const open = `https://www.openstreetmap.org/?mlat=${view.center.lat.toFixed(5)}&mlon=${view.center.lon.toFixed(5)}#map=${view.zoom}/${view.center.lat.toFixed(5)}/${view.center.lon.toFixed(5)}`;
  return <div class="a-map" ref={box} style={`height:${height}px`} role="group" aria-label={t("Map")}
    onPointerDown={(e) => { if ((e.target as HTMLElement).closest("button,a")) return; drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId }; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
    onPointerMove={(e) => { const d = drag.current; if (!d || d.id !== e.pointerId) return; move(e.clientX - d.x, e.clientY - d.y); drag.current = { x: e.clientX, y: e.clientY, id: d.id }; }}
    onPointerUp={() => { drag.current = undefined; }} onPointerCancel={() => { drag.current = undefined; }} onLostPointerCapture={() => { drag.current = undefined; }}
    onKeyDown={(e) => { const by: Record<string, [number, number]> = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] }; const d = by[e.key]; if (d) { e.preventDefault(); move(d[0], d[1]); } else if (e.key === "+" || e.key === "=") zoom(1); else if (e.key === "-") zoom(-1); }} tabIndex={0}>
    {width > 0 && view.tiles.map((tl) => <img key={`${tl.z}/${tl.x}/${tl.y}/${tl.left}`} class="a-map-tile" src={tileUrl(tiles.url, tl)} style={`left:${tl.left}px;top:${tl.top}px`} alt="" draggable={false} loading="lazy" referrerpolicy="origin" />)}
    <svg class="a-map-over" width={view.width} height={height} viewBox={`0 0 ${view.width} ${height}`} aria-hidden={view.markers.length ? undefined : "true"}>
      {view.route && <path class="a-map-route" d={view.route} fill="none" />}
      {view.markers.map((m) => <g key={m.id} class={`a-map-pin tone-${tone(m.tone)} ${n.component.action !== undefined ? "can" : ""}`} role={n.component.action !== undefined ? "button" : "img"} tabIndex={n.component.action !== undefined ? 0 : undefined} aria-label={m.label || `${m.lat}, ${m.lon}`}
        onClick={() => { if (n.component.action !== undefined) void host.act(n, n.component.action, { id: m.id, label: m.label, lat: m.lat, lon: m.lon, index: m.index, value: m.id } as Obj); }}
        onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && n.component.action !== undefined) { e.preventDefault(); e.stopPropagation(); void host.act(n, n.component.action, { id: m.id, label: m.label, lat: m.lat, lon: m.lon, index: m.index, value: m.id } as Obj); } }}>
        <title>{m.label}</title><path d={pinPath(m.x, m.y)} />{m.label && <text x={m.x} y={m.y + 14} text-anchor="middle">{m.label}</text>}</g>)}
    </svg>
    <div class="a-map-zoom"><button type="button" aria-label={t("Zoom in")} disabled={view.zoom >= MAX_ZOOM} onClick={() => zoom(1)}>+</button><button type="button" aria-label={t("Zoom out")} disabled={view.zoom <= 1} onClick={() => zoom(-1)}>−</button></div>
    <div class="a-map-credit small">{tiles.credit}{tiles.credit && " · "}<a href={open} target="_blank" rel="noopener noreferrer">{t("Open in a map")}</a></div>
  </div>;
}

// ---- Canvas (design §4.10): the scene painted on a 2D context; what a point is on comes from the shared module.

const FALLBACK: Palette = { fg: "#1f2937", neutral: "#6b7280", info: "#1d4ed8", success: "#15803d", warning: "#b45309", error: "#b91c1c" };
/** The theme's colours where the canvas stands, as the browser works them out. */
function paletteOf(el: Element): Palette {
  const cs = getComputedStyle(el), v = (name: string, or: string): string => cs.getPropertyValue(name).trim() || or;
  return { fg: cs.color || FALLBACK.fg, neutral: v("--muted", FALLBACK.neutral), info: v("--info", FALLBACK.info), success: v("--ok", FALLBACK.success), warning: v("--warn", FALLBACK.warning), error: v("--danger", FALLBACK.error) };
}
const PICTURES = new Pictures<{ source: HTMLImageElement; width: number; height: number }>();

/** A chart (design §4.11): its spec worked out into a Canvas's nodes. The mark under the pointer, or the one that
 *  was touched, says what it stands for. */
function VegaChartView({ n, host }: P) {
  const [active, setActive] = useState<string | null>(null);
  const spec = host.state.value(n, "spec"), height = host.state.value(n, "height"), key = JSON.stringify([spec, height]);
  const chart = useMemo(() => vegaChart(spec, { height, active }), [key, active]), mouse = useRef(false);
  // A finger's touch on the mark that is saying something puts that away. A mouse is over a mark before it clicks
  // it, so the mark is saying it already: there a click leaves it.
  const touch = (target: string | null, tap: boolean): void => {
    if (!tap) mouse.current = true;
    setActive((old) => vegaTouch(chart, old, target, tap, mouse.current));
  };
  return <CanvasView n={n} host={host} drawn={{ component: vegaCanvas(chart), nodes: chart.nodes as Json, label: chart.label, touch }} />;
}
/** What a view of a Canvas draws when it is not a Canvas component's own nodes: a chart's. */
interface Drawn { component: Obj; nodes: Json; label: string; touch(target: string | null, tap: boolean): void }

function CanvasView({ n, host, drawn }: P & { drawn?: Drawn }) {
  const c = drawn ? drawn.component : n.component, ref = useRef<HTMLCanvasElement>(null), spare = useRef<HTMLCanvasElement | undefined>(undefined);
  const [palette, setPalette] = useState<Palette>(FALLBACK), [, loaded] = useState(0);
  const input = { viewBox: c.viewBox, nodes: drawn ? drawn.nodes : host.state.value(n, "nodes"), defs: c.defs }, key = JSON.stringify(input) + JSON.stringify(palette);
  const scene = useMemo(() => canvasScene(input, palette), [key]);
  const tween = useRef(new Tween()), frame = useRef(0), gesture = useRef(new Gesture()), gate = useRef(new DragGate()), long = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const live = useRef({ n, host, scene, drawn });
  live.current = { n, host, scene, drawn };
  const box = viewBoxOf(c.viewBox) ?? [0, 0, 100, 100], over = useRef<string | null>(null);

  const paint = (): void => {
    const el = ref.current, now = performance.now(), shown = tween.current.frame(now);
    if (!el || !shown) return;
    const ratio = window.devicePixelRatio || 1, w = Math.max(1, Math.round(el.clientWidth * ratio)), h = Math.max(1, Math.round(el.clientHeight * ratio));
    if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
    const ctx = el.getContext("2d");
    if (!ctx) return;
    paintScene(ctx as unknown as Ctx2D, shown, { width: w, height: h, ratio, font: getComputedStyle(el).fontFamily || "sans-serif",
      image: (href) => {
        // By where it is really fetched from: this instance's and this app's address for it.
        const src = live.current.host.image(href);
        return src === undefined ? undefined : PICTURES.get(src, () => new Promise((ok, no) => {
          const img = new Image();
          img.onload = () => ok({ source: img, width: img.naturalWidth, height: img.naturalHeight });
          img.onerror = () => no(new Error("no picture"));
          img.src = src;
        }));
      },
      layer: () => {
        const s = (spare.current ??= document.createElement("canvas"));
        if (s.width !== w || s.height !== h) { s.width = w; s.height = h; }
        const sctx = s.getContext("2d");
        return sctx ? { ctx: sctx as unknown as Ctx2D, source: s } : undefined;
      } });
    if (tween.current.moving(now)) frame.current = requestAnimationFrame(paint);
  };
  // A new scene: there at once, or over the transition's time from what was showing.
  useEffect(() => {
    cancelAnimationFrame(frame.current);
    // The same scene again (the screen was drawn for another reason) leaves a transition on its way as it is.
    tween.current.set(scene, transitionOf(c.transition), performance.now());
    paint();
  });
  // A picture that arrived, whichever canvas asked for it first.
  useEffect(() => PICTURES.watch(() => loaded((x) => x + 1)), []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const look = (): void => { const p = paletteOf(el); setPalette((old) => (JSON.stringify(old) === JSON.stringify(p) ? old : p)); };
    look();
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => paint());
    ro?.observe(el);
    // The theme is a class or an attribute of the page, or the system's.
    const mo = new MutationObserver(look), mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mo.observe(document.documentElement, { attributes: true });
    mq?.addEventListener?.("change", look);
    return () => { ro?.disconnect(); mo.disconnect(); mq?.removeEventListener?.("change", look); cancelAnimationFrame(frame.current); clearTimeout(long.current); };
  }, []);

  const bound = isBinding(c.pointer), handlers: CanvasEvent[] = ["onTap", "onLongPress", "onDragStart", "onDrag", "onDragEnd"];
  const drags = bound || c.onDragStart !== undefined || c.onDrag !== undefined || c.onDragEnd !== undefined, any = drags || c.onTap !== undefined || c.onLongPress !== undefined;
  const run = (step: GestureStep | undefined): void => {
    if (!step) return;
    const { n: node, host: h, drawn: own } = live.current, cc = node.component;
    if (own) { if (step.events.includes("onTap")) own.touch(step.pointer.target, true); return; }
    if (isBinding(cc.pointer)) h.write(node, "pointer", step.pointer);
    for (const name of step.events) {
      const action = cc[name];
      if (action === undefined) continue;
      // What only changes this screen runs every time; what goes to the daemon while dragging is held to a pace.
      if (name === "onDrag" && !isLocalAction(action)) { if (gate.current.pass(performance.now())) void h.act(node, action, pointerParams(step.pointer)).finally(() => gate.current.done()); }
      else void h.act(node, action, pointerParams(step.pointer));
    }
  };
  const at = (e: PointerEvent): { x: number; y: number; scale: number } => { const r = (e.currentTarget as Element).getBoundingClientRect(); return toViewBox(box, r.width, r.height, e.clientX - r.left, e.clientY - r.top); };
  const pointer = any ? {
    onPointerDown: (e: PointerEvent) => {
      if (gesture.current.active || (e.pointerType === "mouse" && e.button !== 0)) return;
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      const p = at(e);
      run(gesture.current.down(p.x, p.y, hitTest(live.current.scene, p.x, p.y)));
      clearTimeout(long.current);
      long.current = setTimeout(() => run(gesture.current.long()), LONG_PRESS_MS);
    },
    onPointerMove: (e: PointerEvent) => {
      // A mouse over a chart: the mark it is on says what it is, without a click.
      if (!gesture.current.active) { const own = live.current.drawn; if (own && e.pointerType === "mouse") { const p = at(e), on = hitTest(live.current.scene, p.x, p.y); if (on !== over.current) { over.current = on; own.touch(on, false); } } return; }
      const p = at(e); run(gesture.current.move(p.x, p.y, DRAG_SLOP / p.scale));
    },
    onPointerLeave: (e: PointerEvent) => { const own = live.current.drawn; if (own && e.pointerType === "mouse" && over.current !== null) { over.current = null; own.touch(null, false); } },
    onPointerUp: (e: PointerEvent) => { clearTimeout(long.current); const p = at(e); run(gesture.current.up(p.x, p.y)); },
    onPointerCancel: () => { clearTimeout(long.current); run(gesture.current.cancel()); },
    onContextMenu: (e: Event) => { if (c.onLongPress !== undefined) e.preventDefault(); },
  } : {};
  const width = typeof c.width === "number" ? c.width : undefined, name = accessibleName(n, host) || (drawn ? drawn.label : "");
  return <canvas ref={ref} class={`a-canvas${drawn ? " a-vega" : ""}${any ? " can" : ""}`} role="img" aria-label={name || sceneText(scene) || undefined} {...pointer}
    style={`aspect-ratio:${box[2]}/${box[3]};${width ? `max-width:${width}px;` : ""}${drags ? "touch-action:none;" : ""}`}>{sceneText(scene)}</canvas>;
}
const isBinding = (v: Json | undefined): boolean => typeof v === "object" && v !== null && !Array.isArray(v) && typeof v["@path"] === "string";
function accessibleName(n: TreeNode, host: AppHost): string {
  const a = host.state.value(n, "@accessibility");
  return typeof a === "object" && a !== null && !Array.isArray(a) && typeof a.label === "string" ? a.label : "";
}
