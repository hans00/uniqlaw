/** @jsxImportSource preact */
// The catalog's later components in the console (docs/design/apps.md §4.3, the second stage): video and sound, a
// timeline, an avatar, a QR code, a rating, a date range, a colour, a file, a month, a map. As in apps-render.tsx,
// the numbers come from the shared modules and this file only draws.
import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Obj, TreeNode } from "./apps-model.ts";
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

