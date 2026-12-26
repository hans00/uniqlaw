/** @jsxImportSource preact */
// An app's components drawn in the console (docs/design/apps.md §4.3): the catalog uniqlaw:apps/v1 as Preact elements,
// in the console's own theme. The composite components never get here (apps-catalog.ts rewrites them); what the
// tree is, what a binding reads and what an action sends come from the shared modules, so this file only draws.
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { buildTree, type Json, type Obj, type TreeNode } from "./apps-model.ts";
import { NOT_DRAWN, appSchemas } from "./apps-catalog.ts";
import { drawLater } from "./apps-render2.tsx";
import { chartGeometry, dialValueAt, gaugeGeometry, grouped, ringGeometry, snap, type ChartType } from "./apps-geometry.ts";
import { iconPath } from "./apps-icons.ts";
import { num, show, type AppState } from "./apps-state.ts";
import { t } from "./i18n.ts";
import { Md } from "./md.tsx";

/** What the page gives the renderer. */
export interface AppHost {
  state: AppState;
  /** Run a component's action. `revert`: a place in the data to put back if it fails. Resolves to whether it worked. */
  act(node: TreeNode, action: Json | undefined, more?: Obj, o?: { revert?: string }): Promise<boolean>;
  /** An input changed: keep it on this screen, and draw again. Returns where it went. */
  write(node: TreeNode, prop: string, value: Json): string | undefined;
  /** Where an image is fetched from (the daemon fetches what is not its own), or undefined when it can't be shown. */
  image(url: string): string | undefined;
  /** The same for a video or a sound. */
  media(url: string): string | undefined;
  /** Hand a picked file to the daemon; what comes back is the value its action takes. */
  upload(file: File): Promise<Json>;
  /** Where a map's pictures come from, and the credit to show. */
  tiles: { url: string; credit: string };
}
interface P { n: TreeNode; host: AppHost }

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const TONES = new Set(["neutral", "info", "success", "warning", "error"]);
const tone = (v: Json | undefined): string => (typeof v === "string" && TONES.has(v) ? v : "neutral");
const JUSTIFY: Record<string, string> = { start: "flex-start", end: "flex-end", center: "center", spaceBetween: "space-between", spaceAround: "space-around", spaceEvenly: "space-evenly", stretch: "stretch" };
const ALIGN: Record<string, string> = { start: "flex-start", end: "flex-end", center: "center", stretch: "stretch" };
const css = (o: Record<string, string | number | undefined>): string => Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}:${v}`).join(";");
const a11y = (n: TreeNode, host: AppHost): string | undefined => { const a = host.state.value(n, "@accessibility"); return isObj(a) && typeof a.label === "string" ? a.label : undefined; };

/** The whole app: its tree from "root". */
export function AppSurface({ host }: { host: AppHost }) {
  const { root, issues } = useMemo(() => buildTree(host.state.surface, appSchemas()), [host.state.surface]);
  if (!root) return <p class="error">{issues[0]?.message ?? t("This app has nothing to show.")}</p>;
  return <div class="a-surface"><Node n={root} host={host} /></div>;
}

const kids = (n: TreeNode, host: AppHost, slot?: string): ComponentChildren => n.children.filter((c) => slot === undefined || c.slot === slot).map((c) => <Node key={c.key} n={c} host={host} />);
const child = (n: TreeNode, slot: string): TreeNode | undefined => n.children.find((c) => c.slot === slot);

export function Node({ n, host }: P): JSX.Element {
  const el = draw(n, host);
  const weight = n.component.weight;
  return typeof weight === "number" ? <div class="a-weight" style={`flex:${weight} 1 0;min-width:0`}>{el}</div> : el;
}

function draw(n: TreeNode, host: AppHost): JSX.Element {
  const c = n.component, v = (prop: string) => host.state.value(n, prop);
  switch (n.type) {
    case "Row": return <div class="a-row" style={css({ "justify-content": JUSTIFY[String(c.justify ?? "start")], "align-items": ALIGN[String(c.align ?? "stretch")] })}>{kids(n, host)}</div>;
    case "Column": return <div class="a-col" style={css({ "justify-content": JUSTIFY[String(c.justify ?? "start")], "align-items": ALIGN[String(c.align ?? "stretch")] })}>{kids(n, host)}</div>;
    case "List": return <div class={`a-list ${c.direction === "horizontal" ? "across" : ""}`} style={css({ "align-items": ALIGN[String(c.align ?? "stretch")] })} role="list">{n.children.map((k) => <div role="listitem" key={k.key}><Node n={k} host={host} /></div>)}</div>;
    case "Card": return <div class="card a-card">{kids(n, host)}</div>;
    case "Grid": {
      const gap = num(c.gap, 10), cols = Math.max(1, num(c.columns, 2)), min = num(c.minColumnWidth, 0);
      return <div class={`a-grid ${c.look === "pad" ? "pad" : ""}`} style={`gap:${gap}px;grid-template-columns:repeat(auto-fit,minmax(max(${min}px,calc((100% - ${(cols - 1) * gap}px) / ${cols})),1fr))`}>{kids(n, host)}</div>;
    }
    case "Spacer": return <div class="a-spacer" style={typeof c.size === "number" ? `flex:0 0 ${c.size}px;width:${c.size}px;height:${c.size}px` : "flex:1 1 0"} aria-hidden="true" />;
    case "Divider": return c.axis === "vertical" ? <div class="a-vr" role="separator" aria-orientation="vertical" /> : <hr class="a-hr" />;
    case "Tabs": return <Tabs n={n} host={host} />;
    case "Modal": return <Modal n={n} host={host} />;
    case "Accordion": return <div class="a-accordion">{(Array.isArray(c.items) ? c.items : []).map((item, i) => {
      const k = child(n, `items/${i}/child`);
      return <details key={i} open={isObj(item) && item.open === true}><summary>{show(host.state.value(n, "items") && isObj(item) ? resolveIn(host, n, item.title) : "")}</summary>{k && <Node n={k} host={host} />}</details>;
    })}</div>;
    case "Text": { const s = show(v("text")); return c.variant === "caption" ? <div class="a-text caption muted small"><Md text={s} /></div> : <div class="a-text"><Md text={s} /></div>; }
    case "Markdown": return <div class="a-text"><Md text={show(v("text"))} /></div>;
    case "Image": return <Picture n={n} host={host} />;
    case "Icon": return <Icon name={v("name")} label={a11y(n, host)} />;
    case "Button": return <Button n={n} host={host} />;
    case "TextField": return <TextField n={n} host={host} />;
    case "CheckBox": return <label class="a-check"><input type="checkbox" checked={v("value") === true} onChange={(e) => change(host, n, (e.target as HTMLInputElement).checked)} /><span>{show(v("label"))}</span></label>;
    case "ChoicePicker": return <ChoicePicker n={n} host={host} />;
    case "Slider": return <Slider n={n} host={host} />;
    case "DateTimeInput": return <DateTime n={n} host={host} />;
    case "Switch": return <Switch n={n} host={host} />;
    case "Tile": return <Tile n={n} host={host} />;
    case "SegmentedControl": {
      const options = Array.isArray(c.options) ? c.options.filter(isObj) : [], now = v("value");
      return <Field label={show(v("label"))}><div class="a-segments" role="radiogroup">{options.map((o) => (
        <button type="button" role="radio" aria-checked={now === o.value} class={now === o.value ? "on" : ""} onClick={() => { if (now !== o.value) change(host, n, o.value as Json); }}>{show(resolveIn(host, n, o.label))}</button>))}</div></Field>;
    }
    case "NumberInput": return <NumberInput n={n} host={host} />;
    case "Search": return <Search n={n} host={host} />;
    case "Dial": return <Dial n={n} host={host} />;
    case "Stat": return <Stat n={n} host={host} />;
    case "Badge": return <span class={`a-badge tone-${tone(v("tone"))}`}>{show(v("text"))}</span>;
    case "Progress": {
      const max = num(c.max, 100), value = Math.min(max, Math.max(0, num(v("value")))), label = show(v("label")), pct = Math.round((value / max) * 100);
      if (c.variant === "ring") {
        const g = ringGeometry(value, max, 64);
        return <div class={`a-ring tone-${tone(c.tone)}`} role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={label || undefined}>
          <svg viewBox="0 0 64 64" width="64" height="64"><path d={g.track} class="track" stroke-width={g.stroke} fill="none" />{g.done && <path d={g.done} class="value" stroke-width={g.stroke} fill="none" stroke-linecap="round" />}
            <text x="32" y="32" text-anchor="middle" dominant-baseline="central" class="a-ring-text">{pct}%</text></svg>
          {label && <span class="small muted">{label}</span>}</div>;
      }
      return <div class={`a-progress tone-${tone(c.tone)}`}>{label && <div class="a-progress-head"><span>{label}</span><span class="muted small">{pct}%</span></div>}
        <div class="a-bar" role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={label || undefined}><i style={`width:${pct}%`} /></div></div>;
    }
    case "Gauge": return <Gauge n={n} host={host} />;
    case "Chart": return <Chart n={n} host={host} />;
    case "Table": return <Table n={n} host={host} />;
    case "Banner": return <Banner n={n} host={host} />;
  }
  const later = drawLater(n, host);
  if (later) return later;
  return <div class="a-placeholder muted small" role="note">{NOT_DRAWN.web.includes(n.type) ? t("{component} can't be shown on this device yet.", { component: n.type }) : t("Unknown component: {component}", { component: n.type })}</div>;
}

/** A value that sits inside a list of a component's property (an option's label, a tab's title). */
const resolveIn = (host: AppHost, n: TreeNode, value: Json | undefined): Json | undefined => {
  if (!isObj(value) && typeof value !== "string") return value;
  // Read it through a property of its own, so bindings and functions work as anywhere else.
  const probe: TreeNode = { ...n, component: { ...n.component, __v: value as Json } };
  return host.state.value(probe, "__v");
};

/** An input's new value: shown here at once, and sent with the component's `action` when it has one. */
function change(host: AppHost, n: TreeNode, value: Json, prop = "value"): void {
  const at = host.write(n, prop, value);
  if (n.component.action !== undefined) void host.act(n, n.component.action, { value }, at !== undefined ? { revert: at } : {});
}

function Field({ label, children, hint }: { label?: string; children: ComponentChildren; hint?: ComponentChildren }) {
  if (!label && !hint) return <>{children}</>;
  return <div class="a-field">{label && <span class="a-label">{label}</span>}{children}{hint}</div>;
}
const Problems = ({ list }: { list: string[] }) => (list.length ? <span class="error small">{list.join(" ")}</span> : null);

export function Icon({ name, label, size = 20 }: { name: Json | undefined; label?: string; size?: number }) {
  const d = iconPath(name);
  if (!d) return <span class="a-icon" aria-hidden="true" style={`width:${size}px;height:${size}px`} />;
  return <svg class="a-icon" viewBox="0 0 24 24" width={size} height={size} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"}><path d={d} fill="currentColor" /></svg>;
}

function Tabs({ n, host }: P) {
  const [at, setAt] = useState(0);
  const tabs = Array.isArray(n.component.tabs) ? n.component.tabs.filter(isObj) : [];
  const shown = Math.min(at, tabs.length - 1), body = child(n, `tabs/${shown}/child`);
  return <div class="a-tabs">
    <div class="a-tablist" role="tablist">{tabs.map((tab, i) => <button type="button" role="tab" aria-selected={i === shown} class={i === shown ? "on" : ""} onClick={() => setAt(i)}>{show(resolveIn(host, n, tab.title))}</button>)}</div>
    <div role="tabpanel">{body && <Node key={body.key} n={body} host={host} />}</div>
  </div>;
}

function Modal({ n, host }: P) {
  const [open, setOpen] = useState(false);
  const trigger = child(n, "trigger"), content = child(n, "content");
  useEffect(() => { if (!open) return; const f = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, [open]);
  return <>
    <span class="a-modal-trigger" onClickCapture={(e) => { e.stopPropagation(); e.preventDefault(); setOpen(true); }}>{trigger && <Node n={trigger} host={host} />}</span>
    {open && <div class="a-modal-back" onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
      <div class="card a-modal" role="dialog" aria-modal="true"><button type="button" class="ghost a-modal-close" aria-label={t("Close")} onClick={() => setOpen(false)}>✕</button>{content && <Node n={content} host={host} />}</div>
    </div>}
  </>;
}

function Picture({ n, host }: P) {
  const url = show(host.state.value(n, "url")), every = num(n.component.refresh, 0);
  const [tick, setTick] = useState(0);
  useEffect(() => { if (every <= 0) return; const h = setInterval(() => setTick((x) => x + 1), Math.max(1, every) * 1000); return () => clearInterval(h); }, [every, url]);
  const src = url ? host.image(url) : undefined;
  const alt = show(host.state.value(n, "description")) || a11y(n, host) || "";
  if (!src) return <div class={`a-image v-${String(n.component.variant ?? "mediumFeature")} a-placeholder muted small`}>{alt || t("No picture")}</div>;
  return <img class={`a-image v-${String(n.component.variant ?? "mediumFeature")}`} style={`object-fit:${n.component.fit === "scaleDown" ? "scale-down" : String(n.component.fit ?? "cover")}`}
    src={every > 0 && !src.startsWith("data:") ? `${src}${src.includes("?") ? "&" : "?"}t=${tick}` : src} alt={alt} loading="lazy" />;
}

function Button({ n, host }: P) {
  const c = n.component;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const stop = () => { if (timer.current !== undefined) { clearInterval(timer.current); timer.current = undefined; } };
  useEffect(() => { const f = () => { if (document.visibilityState === "hidden") stop(); }; document.addEventListener("visibilitychange", f); return () => { document.removeEventListener("visibilitychange", f); stop(); }; }, []);
  const failed = host.state.checks(n);
  const confirm = show(host.state.value(n, "confirm"));
  const go = async () => { setBusy(true); try { await host.act(n, c.action); } finally { setBusy(false); } };
  const press = () => { if (confirm) setAsking(true); else void go(); };
  const color = typeof c.color === "string" && /^#[0-9a-fA-F]{6}$/.test(c.color) ? c.color : undefined;
  const cls = `a-button ${c.variant === "primary" ? "primary" : c.variant === "borderless" ? "ghost" : ""} ${host.state.value(n, "active") === true ? "on" : ""} ${color ? "swatch" : ""} ${busy ? "busy" : ""}`;
  // Held down, it repeats (a remote's volume and arrows); a single click still runs it once.
  const hold = c.repeat === true && !confirm ? {
    onPointerDown: (e: PointerEvent) => { if (e.button !== 0) return; stop(); void host.act(n, c.action); timer.current = setInterval(() => void host.act(n, c.action), Math.max(50, num(c.repeatMs, 250))); },
    // Anything that can end the press without a pointerup stops it too: it must not keep sending.
    onPointerUp: stop, onPointerLeave: stop, onPointerCancel: stop, onBlur: stop, onContextMenu: stop,
    onKeyDown: (e: KeyboardEvent) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) void host.act(n, c.action); },
  } : { onClick: press };
  if (asking) return <span class="a-confirm" role="alertdialog"><span>{confirm}</span><button type="button" class="primary" onClick={() => { setAsking(false); void go(); }}>{t("Yes")}</button><button type="button" onClick={() => setAsking(false)}>{t("Cancel")}</button></span>;
  return <button type="button" class={cls} style={color ? `--swatch:${color}` : undefined} disabled={failed.length > 0} title={failed.join(" ") || undefined} aria-label={a11y(n, host)} aria-pressed={c.active !== undefined ? host.state.value(n, "active") === true : undefined} {...hold}>{kids(n, host)}</button>;
}

function TextField({ n, host }: P) {
  const c = n.component, value = show(host.state.value(n, "value"));
  const [touched, setTouched] = useState(false);
  const failed = touched ? host.state.checks(n) : [];
  const set = (e: Event) => { host.write(n, "value", c.variant === "number" && (e.target as HTMLInputElement).value !== "" ? Number((e.target as HTMLInputElement).value) : (e.target as HTMLInputElement).value); };
  const done = () => { setTouched(true); if (c.action !== undefined) void host.act(n, c.action, { value: host.state.value(n, "value") ?? "" }); };
  const common = { value, placeholder: show(host.state.value(n, "placeholder")) || undefined, onInput: set, onBlur: () => setTouched(true), onChange: done, "aria-invalid": failed.length ? true : undefined };
  return <label class="a-field"><span class="a-label">{show(host.state.value(n, "label"))}</span>
    {c.variant === "longText" ? <textarea rows={3} {...common} /> : <input type={c.variant === "number" ? "number" : c.variant === "obscured" ? "password" : "text"} {...common} onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) (e.target as HTMLInputElement).blur(); }} />}
    <Problems list={failed} /></label>;
}

function ChoicePicker({ n, host }: P) {
  const c = n.component;
  const [filter, setFilter] = useState("");
  const options = (Array.isArray(c.options) ? c.options.filter(isObj) : []).map((o) => ({ value: String(o.value), label: show(resolveIn(host, n, o.label)) }));
  const now = host.state.value(n, "value"), picked = new Set(Array.isArray(now) ? now.map(String) : typeof now === "string" ? [now] : []);
  const many = c.variant === "multipleSelection", chips = c.displayStyle === "chips";
  const pick = (value: string) => {
    const next = many ? (picked.has(value) ? [...picked].filter((x) => x !== value) : [...picked, value]) : [value];
    change(host, n, next);
  };
  const shown = options.filter((o) => !filter || o.label.toLowerCase().includes(filter.toLowerCase()));
  return <fieldset class="a-choice">{c.label !== undefined && <legend class="a-label">{show(host.state.value(n, "label"))}</legend>}
    {c.filterable === true && <input type="search" value={filter} placeholder={t("Filter…")} onInput={(e) => setFilter((e.target as HTMLInputElement).value)} />}
    <div class={chips ? "chips" : "a-options"}>{shown.map((o) => chips
      ? <button type="button" class={`chip ${picked.has(o.value) ? "on" : ""}`} aria-pressed={picked.has(o.value)} onClick={() => pick(o.value)}>{o.label}</button>
      : <label class="a-check"><input type={many ? "checkbox" : "radio"} checked={picked.has(o.value)} onChange={() => pick(o.value)} /><span>{o.label}</span></label>)}</div>
    <Problems list={host.state.checks(n)} /></fieldset>;
}

function Slider({ n, host }: P) {
  const c = n.component, min = num(host.state.value(n, "min"), 0), max = num(host.state.value(n, "max"), 100), value = num(host.state.value(n, "value"), min);
  const step = typeof c.steps === "number" && c.steps > 0 ? (max - min) / c.steps : (max - min) / 100 < 1 && Number.isInteger(min) && Number.isInteger(max) && max - min >= 10 ? 1 : (max - min) / 100;
  const label = show(host.state.value(n, "label"));
  const at = useRef<string | undefined>(undefined);
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return <div class={`a-field a-slider ${c.track === "warmth" ? "warmth" : ""}`}>{label && <div class="a-progress-head"><span class="a-label">{label}</span><span class="a-slider-value">{Math.round(value * 100) / 100}</span></div>}
    <input type="range" min={min} max={max} step={step || "any"} value={value} style={`--pct:${pct}%`} aria-label={label || a11y(n, host)}
      onInput={(e) => { at.current = host.write(n, "value", Number((e.target as HTMLInputElement).value)); }}
      onChange={(e) => { if (c.action !== undefined) void host.act(n, c.action, { value: Number((e.target as HTMLInputElement).value) }, at.current !== undefined ? { revert: at.current } : {}); }} /></div>;
}

function DateTime({ n, host }: P) {
  const c = n.component, date = c.enableDate !== false, time = c.enableTime === true;
  const type = date && time ? "datetime-local" : time ? "time" : "date";
  const raw = show(host.state.value(n, "value"));
  // An ISO value, cut to what the field takes.
  const value = type === "date" ? raw.slice(0, 10) : type === "time" ? (raw.includes("T") ? raw.slice(11, 16) : raw.slice(0, 5)) : raw.slice(0, 16);
  const cut = (s: unknown) => (typeof s === "string" ? (type === "date" ? s.slice(0, 10) : type === "time" ? s.slice(-8, -3) : s.slice(0, 16)) : undefined);
  return <label class="a-field"><span class="a-label">{show(host.state.value(n, "label"))}</span>
    <input type={type} value={value} min={cut(host.state.value(n, "min"))} max={cut(host.state.value(n, "max"))} onChange={(e) => change(host, n, (e.target as HTMLInputElement).value)} /></label>;
}

function Switch({ n, host }: P) {
  const [asking, setAsking] = useState(false);
  const on = host.state.value(n, "value") === true, label = show(host.state.value(n, "label")), confirm = show(host.state.value(n, "confirm"));
  if (asking) return <span class="a-confirm" role="alertdialog"><span>{confirm}</span><button type="button" class="primary" onClick={() => { setAsking(false); change(host, n, !on); }}>{t("Yes")}</button><button type="button" onClick={() => setAsking(false)}>{t("Cancel")}</button></span>;
  const icon = n.component.icon, text = show(host.state.value(n, "text"));
  return <div class={`a-switch-row ${on ? "on" : ""}`}>{icon !== undefined && <span class="a-bubble" aria-hidden="true"><Icon name={host.state.value(n, "icon")} size={22} /></span>}
    {label && <span class="a-tile-text"><strong>{label}</strong><span class="muted small">{on ? t("On") : t("Off")}{text && ` · ${text}`}</span></span>}
    <button type="button" role="switch" aria-checked={on} aria-label={label || a11y(n, host)} class={`a-switch ${on ? "on" : ""}`} onClick={() => { if (confirm) setAsking(true); else change(host, n, !on); }}><i /></button></div>;
}

/** The head of a card: what it is, how it is; pressed as a whole when it has an action. */
function Tile({ n, host }: P) {
  const [asking, setAsking] = useState(false);
  const v = (p: string) => show(host.state.value(n, p));
  const c = n.component, on = host.state.value(n, "active") === true, confirm = v("confirm"), text = v("text"), value = v("value");
  if (asking) return <span class="a-confirm" role="alertdialog"><span>{confirm}</span><button type="button" class="primary" onClick={() => { setAsking(false); void host.act(n, c.action); }}>{t("Yes")}</button><button type="button" onClick={() => setAsking(false)}>{t("Cancel")}</button></span>;
  const inner = <>{c.icon !== undefined && <span class="a-bubble" aria-hidden="true"><Icon name={host.state.value(n, "icon")} size={22} /></span>}
    <span class="a-tile-text"><strong>{v("label")}</strong>{text && <span class="muted small">{text}</span>}</span>
    {value && <span class="a-tile-value">{value}</span>}</>;
  const cls = `a-tile tone-${tone(c.tone)} ${on ? "on" : ""}`;
  return c.action !== undefined ? <button type="button" class={`${cls} can`} aria-pressed={c.active !== undefined ? on : undefined} onClick={() => { if (confirm) setAsking(true); else void host.act(n, c.action); }}>{inner}</button> : <div class={cls}>{inner}</div>;
}

function NumberInput({ n, host }: P) {
  const c = n.component, min = num(c.min, -Infinity), max = num(c.max, Infinity), step = num(c.step, 1), value = num(host.state.value(n, "value"), Number.isFinite(min) ? min : 0);
  const set = (x: number) => { const next = Number.isFinite(min) ? snap(x, min, max, step) : Math.min(max, x); if (next !== value) change(host, n, next); };
  const label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  return <Field label={label}><div class="a-number">
    <button type="button" aria-label={t("Less")} disabled={value <= min} onClick={() => set(value - step)}>−</button>
    <input type="number" value={value} min={Number.isFinite(min) ? min : undefined} max={Number.isFinite(max) ? max : undefined} step={step} aria-label={label || a11y(n, host)}
      onChange={(e) => { const x = Number((e.target as HTMLInputElement).value); if (Number.isFinite(x)) set(x); }} />{unit && <span class="muted">{unit}</span>}
    <button type="button" aria-label={t("More")} disabled={value >= max} onClick={() => set(value + step)}>+</button></div></Field>;
}

function Search({ n, host }: P) {
  const c = n.component, value = show(host.state.value(n, "value"));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const set = (s: string, wait: number) => {
    host.write(n, "value", s);
    clearTimeout(timer.current);
    if (c.action !== undefined) timer.current = setTimeout(() => void host.act(n, c.action, { value: s }), wait);
  };
  return <div class="a-search"><input type="search" value={value} placeholder={show(host.state.value(n, "placeholder")) || t("Search…")} aria-label={a11y(n, host) ?? t("Search")}
    onInput={(e) => set((e.target as HTMLInputElement).value, num(c.delayMs, 400))} />{value && <button type="button" class="ghost" aria-label={t("Clear")} onClick={() => set("", 0)}>✕</button>}</div>;
}

const DIAL = 180;
function Dial({ n, host }: P) {
  const c = n.component, min = num(c.min, 0), max = num(c.max, 100), step = num(c.step, 1), value = num(host.state.value(n, "value"), min);
  const g = gaugeGeometry(value, min, max, DIAL);
  const ref = useRef<SVGSVGElement>(null), dragging = useRef(false), at = useRef<string | undefined>(undefined), last = useRef(value);
  const move = (e: PointerEvent) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !box.width) return;
    const next = dialValueAt(((e.clientX - box.left) / box.width) * DIAL, ((e.clientY - box.top) / box.height) * DIAL, DIAL, min, max, step);
    if (next !== last.current) { last.current = next; at.current = host.write(n, "value", next); }
  };
  const send = (x: number) => { if (c.action !== undefined) void host.act(n, c.action, { value: x }, at.current !== undefined ? { revert: at.current } : {}); };
  const key = (e: KeyboardEvent) => {
    const d = e.key === "ArrowUp" || e.key === "ArrowRight" ? step : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -step : 0;
    if (!d) return;
    e.preventDefault();
    const next = snap(value + d, min, max, step);
    if (next !== value) { last.current = next; at.current = host.write(n, "value", next); send(next); }
  };
  const label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  return <div class="a-dial">
    <svg ref={ref} viewBox={`0 0 ${DIAL} ${DIAL}`} width={DIAL} height={DIAL} role="slider" tabIndex={0} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-label={label || a11y(n, host)} onKeyDown={key}
      onPointerDown={(e) => { dragging.current = true; (e.currentTarget as Element).setPointerCapture?.(e.pointerId); move(e); }} onPointerMove={(e) => { if (dragging.current) move(e); }}
      onPointerUp={() => { if (dragging.current) { dragging.current = false; send(last.current); } }} onPointerCancel={() => { dragging.current = false; }}>
      <path d={g.track} class="track" stroke-width={g.stroke} fill="none" stroke-linecap="round" />
      {g.value && <path d={g.value} class="value" stroke-width={g.stroke} fill="none" stroke-linecap="round" />}
      <circle cx={g.knob.x} cy={g.knob.y} r={g.stroke * 0.75} class="knob" />
      <text x={DIAL / 2} y={DIAL / 2} text-anchor="middle" dominant-baseline="central" class="a-dial-value">{value}{unit && <tspan class="a-dial-unit" dx="2">{unit}</tspan>}</text>
      {label && <text x={DIAL / 2} y={DIAL / 2 + 30} text-anchor="middle" class="a-dial-label">{label}</text>}
    </svg></div>;
}

function Gauge({ n, host }: P) {
  const c = n.component, min = num(c.min, 0), max = num(c.max, 100), value = num(host.state.value(n, "value"), min);
  const segments = (Array.isArray(c.segments) ? c.segments.filter(isObj) : []).map((s) => ({ to: num(s.to), tone: tone(s.tone) }));
  const g = gaugeGeometry(value, min, max, 140, segments);
  const now = segments.find((s) => value <= s.to)?.tone ?? "neutral", label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  return <div class="a-gauge" role="meter" aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-label={label || undefined}>
    <svg viewBox="0 0 140 140" width="140" height="140">
      <path d={g.track} class="track" stroke-width={g.stroke} fill="none" stroke-linecap="round" />
      {g.segments.map((s) => <path d={s.d} class={`segment tone-${s.tone}`} stroke-width={g.stroke / 3} fill="none" />)}
      {g.value && <path d={g.value} class={`value tone-${now}`} stroke-width={g.stroke} fill="none" stroke-linecap="round" />}
      <text x="70" y="70" text-anchor="middle" dominant-baseline="central" class="a-dial-value">{Math.round(value * 10) / 10}{unit && <tspan class="a-dial-unit" dx="2">{unit}</tspan>}</text>
      {label && <text x="70" y="96" text-anchor="middle" class="a-dial-label">{label}</text>}
    </svg></div>;
}

function Stat({ n, host }: P) {
  const v = (p: string) => host.state.value(n, p);
  const trend = v("trend"), spark = v("sparkline"), delta = show(v("delta"));
  // One line: a list of numbers. (A list of objects would draw one line a key, all alike.)
  const nums = Array.isArray(spark) ? spark.filter((x): x is number => typeof x === "number") : [];
  const g = nums.length > 1 ? chartGeometry({ type: "sparkline", data: nums }, 96, 28) : undefined;
  const moved = trend === "up" || trend === "down" || trend === "flat" ? trend : undefined;
  const ARROW = { up: "M7 14l5-5 5 5z", down: "M7 10l5 5 5-5z", flat: "M6 11h12v2H6z" };
  return <div class={`a-stat tone-${tone(n.component.tone)}`}>
    <span class="a-stat-head">{n.component.label !== undefined && <span class="a-label">{show(v("label"))}</span>}
      {n.component.icon !== undefined && <span class="a-bubble small" aria-hidden="true"><Icon name={v("icon")} size={16} /></span>}</span>
    <span class="a-stat-value">{show(v("value"))}{n.component.unit !== undefined && <span class="a-stat-unit">{show(v("unit"))}</span>}</span>
    {(moved || delta) && <span class={`a-trend ${moved ?? "flat"}`}>{moved && <svg viewBox="0 0 24 24" width="14" height="14" role="img" aria-label={moved}><path d={ARROW[moved]} fill="currentColor" /></svg>}{delta}</span>}
    {g && <svg class="a-spark" viewBox="0 0 96 28" preserveAspectRatio="none" aria-hidden="true">{g.paths.map((p) => <><path d={`${p.d} L 96 28 L 0 28 Z`} class="spark-area" /><path d={p.d} fill="none" class="series s0" vector-effect="non-scaling-stroke" /></>)}</svg>}
  </div>;
}

function Chart({ n, host }: P) {
  const c = n.component, data = host.state.value(n, "data"), type = String(c.type) as ChartType, height = num(c.height, type === "sparkline" ? 40 : 200);
  // Drawn at the width it has on the page, so the axis text keeps its size on a phone and on a wide screen.
  const box = useRef<HTMLElement>(null);
  const [room, setRoom] = useState(480);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (w > 0) setRoom((old) => (Math.abs(old - w) > 1 ? w : old)); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const width = type === "pie" ? Math.min(height, room) : Math.max(120, room);
  const series = Array.isArray(c.series) ? c.series.filter(isObj).map((s) => ({ key: String(s.key), ...(s.label !== undefined ? { label: show(resolveIn(host, n, s.label)) } : {}) })) : undefined;
  const g = chartGeometry({ type, data, ...(typeof c.x === "string" ? { x: c.x } : {}), ...(series ? { series } : {}) }, width, height);
  const empty = !g.paths.length && !g.bars.length && !g.points.length && !g.slices.length;
  const title = show(host.state.value(n, "title"));
  const legend = type === "pie" ? g.slices.map((s) => ({ i: s.series, label: s.label })) : g.series.length > 1 ? g.series.map((s) => ({ i: s.index, label: s.label })) : [];
  return <figure class={`a-chart t-${type}`} ref={box}>{title && <figcaption>{title}</figcaption>}
    {empty ? <div class="a-placeholder muted small" style={`height:${height}px`}>{t("No data yet")}</div> : <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={title || type}>
      {g.yTicks.map((tk) => <><line x1={g.plot.x} x2={g.plot.x + g.plot.width} y1={tk.at} y2={tk.at} class="grid" /><text x={g.plot.x - 6} y={tk.at} text-anchor="end" dominant-baseline="central" class="tick">{tk.label}</text></>)}
      {/* A label at the right edge ends there: centred, half of it would be outside the picture. */}
      {g.xTicks.map((tk) => <text x={tk.at} y={g.plot.y + g.plot.height + 14} text-anchor={tk.at > g.plot.x + g.plot.width - 12 ? "end" : "middle"} class="tick">{tk.label}</text>)}
      {g.bars.map((b) => <rect x={b.x} y={b.y} width={b.width} height={b.height} class={`series fill s${b.series % 8}`}><title>{`${b.label}: ${b.value}`}</title></rect>)}
      {g.paths.map((p) => <path d={p.d} class={`series ${p.fill ? "area" : "line"} s${p.series % 8}`} fill={p.fill ? undefined : "none"} />)}
      {type !== "sparkline" && g.points.map((p) => <circle cx={p.x} cy={p.y} r={type === "scatter" ? 4 : 3} class={`series fill s${p.series % 8}`}><title>{`${p.label}: ${p.value}`}</title></circle>)}
      {g.slices.map((s) => <path d={s.d} class={`series fill s${s.series % 8}`}><title>{`${s.label}: ${s.value} (${Math.round(s.share * 100)}%)`}</title></path>)}
    </svg>}
    {legend.length > 0 && <div class="a-legend">{legend.map((l) => <span><i class={`s${l.i % 8}`} />{l.label}</span>)}</div>}
  </figure>;
}

function Table({ n, host }: P) {
  const c = n.component;
  const [sort, setSort] = useState<{ key: string; down: boolean } | undefined>(undefined);
  const columns = (Array.isArray(c.columns) ? c.columns.filter(isObj) : []).map((col): Obj & { key: string; label: string } => ({ ...col, key: String(col.key), label: col.label !== undefined ? show(resolveIn(host, n, col.label)) : String(col.key) }));
  const all = host.state.value(n, "rows"), rows = (Array.isArray(all) ? all : []).map((row, index) => ({ row, index }));
  if (sort) rows.sort((a, b) => {
    const x = isObj(a.row) ? a.row[sort.key] : undefined, y = isObj(b.row) ? b.row[sort.key] : undefined;
    const d = typeof x === "number" && typeof y === "number" ? x - y : show(x).localeCompare(show(y), undefined, { numeric: true });
    return sort.down ? -d : d;
  });
  if (!rows.length) return <p class="muted a-empty">{show(host.state.value(n, "empty")) || t("Nothing here yet.")}</p>;
  const cell = (col: (typeof columns)[number], value: Json | undefined) => {
    if (col.kind === "badge") return value === undefined || value === null || value === "" ? null : <span class={`a-badge tone-${tone(isObj(col.tones) ? col.tones[show(value)] : undefined)}`}>{show(value)}</span>;
    if (col.kind === "progress") { const max = num(col.max, 100), pct = Math.round((Math.min(max, Math.max(0, num(value))) / max) * 100); return <div class="a-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i style={`width:${pct}%`} /></div>; }
    return col.kind === "number" && typeof value === "number" ? grouped(value) : show(value);
  };
  const clickable = c.action !== undefined;
  return <div class="table-wrap a-table"><table>
    <thead><tr>{columns.map((col) => {
      const on = sort?.key === col.key, style = `text-align:${col.align === "end" || (col.align === undefined && col.kind === "number") ? "right" : col.align === "center" ? "center" : "left"}`;
      return <th style={style} aria-sort={on ? (sort!.down ? "descending" : "ascending") : undefined}>{col.sortable === true
        ? <button type="button" class="linkish" onClick={() => setSort(on ? (sort!.down ? undefined : { key: col.key, down: true }) : { key: col.key, down: false })}>{col.label}{on ? (sort!.down ? " ▼" : " ▲") : ""}</button> : col.label}</th>;
    })}</tr></thead>
    <tbody>{rows.map(({ row, index }) => <tr key={index} class={clickable ? "clickable" : ""} tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? () => void host.act(n, c.action, { row: row as Json, index }) : undefined} onKeyDown={clickable ? (e) => { if (e.key === "Enter") void host.act(n, c.action, { row: row as Json, index }); } : undefined}>
      {columns.map((col) => <td style={`text-align:${col.align === "end" || (col.align === undefined && col.kind === "number") ? "right" : col.align === "center" ? "center" : "left"}`}>{cell(col, isObj(row) ? row[col.key] : undefined)}</td>)}</tr>)}</tbody>
  </table></div>;
}

function Banner({ n, host }: P) {
  const [gone, setGone] = useState(false);
  const text = show(host.state.value(n, "text")), title = show(host.state.value(n, "title")), kind = tone(n.component.tone ?? "info");
  if (gone || (!text && !title)) return <></>;
  return <div class={`a-banner tone-${kind}`} role={kind === "error" || kind === "warning" ? "alert" : "status"}>
    <div>{title && <strong>{title}</strong>}{text && <Md text={text} />}</div>
    {n.component.dismissible === true && <button type="button" class="ghost" aria-label={t("Dismiss")} onClick={() => setGone(true)}>✕</button>}</div>;
}
