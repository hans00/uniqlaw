// An app's components drawn with the phone's own views (docs/design/apps.md §4.3, §5.4): the catalog
// uniqlaw:apps/v1, in the app's theme. The composite components never get here (apps-catalog.ts rewrites them).
// What the tree is, what a binding reads, what an action sends and every number of a drawing come from the modules
// the console shares (packages/console/src/app/apps-*.ts), so this file only draws. It follows the console's
// renderer (apps-render.tsx) case by case, and its look (styles.css from "Apps: the look"): the sizes are LOOK's,
// what flows as a grid of cards and what a button is drawn as are app-logic.ts's.
import { createContext, createElement, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { Alert, AppState as PhoneState, Image, Linking, Modal as Sheet, Platform, Pressable, ScrollView, StyleSheet, Switch as Toggle, Text, TextInput, View, useWindowDimensions, type GestureResponderEvent, type ImageStyle, type LayoutChangeEvent, type ViewStyle } from "react-native";
import Svg, { Circle, ClipPath, Defs, G, Image as SvgImage, Line, LinearGradient, Path, RadialGradient, Rect, Stop, Text as SvgText } from "react-native-svg";
import { File, Paths } from "expo-file-system";
import Slider from "@react-native-community/slider";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { VideoView, useVideoPlayer } from "expo-video";
import { buildTree, type Json, type Obj, type TreeNode } from "../../../packages/console/src/app/apps-model.ts";
import { vegaCanvas, vegaChart, vegaTap } from "../../../packages/console/src/app/apps-vega.ts";
import { appSchemas } from "../../../packages/console/src/app/apps-catalog.ts";
import { DRAG_SLOP, DragGate, Gesture, LONG_PRESS_MS, Pictures, Tween, canvasScene, canvasSize, hitTest, isLocalAction, pointerParams, sceneImages, toViewBox, transitionOf, viewBoxOf, type CanvasEvent, type GestureStep, type Palette } from "../../../packages/console/src/app/apps-canvas.ts";
import { canvasLayers, defEls, nodeEl, pictureName, type SvgEl } from "./app-canvas.ts";
import { LOOK, OSM_CREDIT, OSM_TILES, addMonths, calendarMarks, calendarWeeks, chartGeometry, dayKey, dialValueAt, gaugeGeometry, grouped, hexToHsv, hsvToHex, hueAt, hueRing, initials, isHex, mapPan, mapView, monthKey, monthOf, pinPath, ringGeometry, snap, starPath,
  tileUrl, timelineItems, weekdayOrder, TILE, type ChartType, type LatLon } from "../../../packages/console/src/app/apps-geometry.ts";
import { iconPath } from "../../../packages/console/src/app/apps-icons.ts";
import { qrCode, qrPath } from "../../../packages/console/src/app/apps-qr.ts";
import { num, show, type AppState } from "../../../packages/console/src/app/apps-state.ts";
import pkg from "../package.json";
import { blend, buttonShape, cardGridColumns, clock, columnWeight, dateKind, dateOf, dateShown, dateText, fileName, fillsRow, flowRows, gridColumns, mapsLink, nextSort, pick, rangeReady, seriesColor, sliderAt, sliderShare, sliderStep, slides, sortRows, surfaces, tileAgent, toneColor, toneOf, zoomBy, type DateKind, type Fetched } from "./app-logic.ts";
import { locale, t } from "./i18n.ts";
import { Md } from "./md.tsx";
import { useColors, type Colors } from "./theme.ts";

/** What the screen gives the renderer. */
export interface AppHost {
  state: AppState;
  /** Run a component's action. `revert`: a place in the data to put back if it fails. Resolves to whether it worked. */
  act(node: TreeNode, action: Json | undefined, more?: Obj, o?: { revert?: string }): Promise<boolean>;
  /** An input changed: keep it on this screen, and draw again. Returns where it went. */
  write(node: TreeNode, prop: string, value: Json): string | undefined;
  /** Where a picture or a video or sound is fetched from, or undefined when it can't be shown. */
  source(kind: "image" | "media", url: string, tick?: number): Fetched | undefined;
  /** Hand a file of this phone to the daemon: what it answers stands for the file in an action's parameters. */
  upload(uri: string, name: string): Promise<Json>;
  toast(text: string, tone?: "info" | "error"): void;
  /** While a finger moves something of the app (a dial, a map), the page must not scroll. */
  hold(on: boolean): void;
  /** Where a map's pictures come from, and the credit shown on it. */
  tiles: { url: string; credit: string };
  /** Whether the app's screen is the one in front. */
  shown: boolean;
}
interface P { n: TreeNode; host: AppHost }

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const JUSTIFY: Record<string, ViewStyle["justifyContent"]> = { start: "flex-start", end: "flex-end", center: "center", spaceBetween: "space-between", spaceAround: "space-around", spaceEvenly: "space-evenly", stretch: "flex-start" };
const ALIGN: Record<string, ViewStyle["alignItems"]> = { start: "flex-start", end: "flex-end", center: "center", stretch: "stretch" };
const a11y = (n: TreeNode, host: AppHost): string | undefined => { const a = host.state.value(n, "@accessibility"); return isObj(a) && typeof a.label === "string" ? a.label : undefined; };
/** The colour text and icons have where they stand (a primary button's is not the page's). */
const Ink = createContext<string | undefined>(undefined);
/** Components that take the room they are given in a row; the others are as wide as what they hold. */
/** Whether what is drawn lies on a card (a card in it is then a flat tile, and the parts set into it take the card's
 *  tint, not the page's). */
const InCard = createContext(false);
/** A remote's round pad: its buttons are round keys. */
const InPad = createContext(false);
/** A button that is a tall tile: the column in it is centred, its icon and word close together. */
const InKey = createContext(false);
/** How wide the app is on this screen. */
const Room = createContext(0);
/** The colour of a part set into what it lies on: a slider's bar, a plain button, a field. */
function useTile(): string { const c = useColors(), inCard = useContext(InCard); return inCard ? surfaces(c).tile : blend(c.fg, c.bg, c.dark ? 0.09 : 0.07); }
/** The same, tinted with the accent: something that is on. */
function useTint(): string { const c = useColors(), inCard = useContext(InCard); return inCard ? surfaces(c).tint : blend(c.accent, c.bg, c.dark ? 0.2 : 0.14); }
const WIDE = new Set(["Tile", "TextField", "Slider", "Search", "Chart", "VegaChart", "Table", "Map", "Canvas", "Calendar", "Markdown", "Card", "Column", "List", "Grid", "Tabs", "Accordion", "Banner", "Video", "AudioPlayer", "Timeline", "ChoicePicker", "DateTimeInput", "DateRange", "ColorPicker"]);

/** The whole app: its tree from "root". */
export function AppSurface({ host }: { host: AppHost }) {
  const c = useColors();
  const { root, issues } = useMemo(() => buildTree(host.state.surface, appSchemas()), [host.state.surface]);
  const [room, onLayout] = useWidth();
  if (!root) return <Text style={{ color: c.danger, fontSize: 15 }}>{issues[0]?.message ?? t("This app has nothing to show.")}</Text>;
  return <View onLayout={onLayout}><Room.Provider value={room}><Node n={root} host={host} top /></Room.Provider></View>;
}

const kids = (n: TreeNode, host: AppHost): ReactNode => n.children.map((k) => <Node key={k.key} n={k} host={host} />);
const child = (n: TreeNode, slot: string): TreeNode | undefined => n.children.find((k) => k.slot === slot);

/** `top`: the component is the whole app, or the whole of a tab. */
export function Node({ n, host, inRow, top }: P & { inRow?: boolean; top?: boolean }) {
  const el = <Draw n={n} host={host} top={top === true} />;
  const weight = n.component.weight;
  if (typeof weight === "number") return <View style={{ flexGrow: weight, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{el}</View>;
  if (inRow) return <View style={WIDE.has(n.type) ? { flexGrow: 1, flexShrink: 1, flexBasis: 140, minWidth: 0 } : { flexShrink: 1, maxWidth: "100%" }}>{el}</View>;
  return el;
}

function Draw({ n, host, top }: P & { top: boolean }) {
  const c = useColors(), ink = useContext(Ink) ?? c.fg, inKey = useContext(InKey);
  const o = n.component, v = (prop: string) => host.state.value(n, prop);
  switch (n.type) {
    case "Row": return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, justifyContent: JUSTIFY[String(o.justify ?? "start")], alignItems: ALIGN[String(o.align ?? "stretch")] }}>{n.children.map((k) => <Node key={k.key} n={k} host={host} inRow />)}</View>;
    case "Column": return <Column n={n} host={host} top={top} />;
    case "List": return o.direction === "horizontal"
      ? <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole="list" contentContainerStyle={{ gap: 8, alignItems: ALIGN[String(o.align ?? "stretch")] }}>{kids(n, host)}</ScrollView>
      : <View accessibilityRole="list" style={{ gap: 8, alignItems: ALIGN[String(o.align ?? "stretch")] }}>{kids(n, host)}</View>;
    case "Card": return <Card n={n} host={host} />;
    case "Grid": return <Grid n={n} host={host} />;
    case "Spacer": return typeof o.size === "number" ? <View accessible={false} style={{ width: o.size, height: o.size }} /> : <View accessible={false} style={{ flex: 1 }} />;
    case "Divider": return o.axis === "vertical" ? <View style={{ width: StyleSheet.hairlineWidth, alignSelf: "stretch", backgroundColor: c.line }} /> : <View style={{ height: StyleSheet.hairlineWidth, alignSelf: "stretch", backgroundColor: c.line, marginVertical: 2 }} />;
    case "Tabs": return <Tabs n={n} host={host} />;
    case "Modal": return <Modal n={n} host={host} />;
    case "Accordion": return <Accordion n={n} host={host} />;
    case "Text": return inKey ? <Text numberOfLines={2} style={{ color: ink, fontSize: 13, fontWeight: "500", textAlign: "center" }}>{show(v("text"))}</Text> : o.variant === "caption" ? <Caption text={show(v("text"))} color={useContextInk(ink, c)} /> : <Md text={show(v("text"))} color={ink} />;
    case "Markdown": return <Md text={show(v("text"))} color={ink} />;
    case "Image": return <Picture n={n} host={host} />;
    case "Icon": return <Icon name={v("name")} label={a11y(n, host)} color={ink} />;
    case "Button": return <Button n={n} host={host} />;
    case "TextField": return <TextField n={n} host={host} />;
    case "CheckBox": return <Check on={v("value") === true} label={show(v("label"))} onPress={() => change(host, n, v("value") !== true)} />;
    case "ChoicePicker": return <ChoicePicker n={n} host={host} />;
    case "Slider": return <SliderInput n={n} host={host} />;
    case "DateTimeInput": return <DateTime n={n} host={host} />;
    case "Switch": return <Switch n={n} host={host} />;
    case "SegmentedControl": {
      const options = Array.isArray(o.options) ? o.options.filter(isObj) : [], now = v("value");
      return <Field label={show(v("label"))}><Pills role="radio" items={options.map((opt) => show(resolveIn(host, n, opt.label)))} at={options.findIndex((opt) => opt.value === now)}
        onPick={(i) => { if (now !== options[i]!.value) change(host, n, options[i]!.value as Json); }} /></Field>;
    }
    case "Tile": return <Tile n={n} host={host} />;
    case "NumberInput": return <NumberInput n={n} host={host} />;
    case "Search": return <Search n={n} host={host} />;
    case "Dial": return <Dial n={n} host={host} />;
    case "Stat": return <Stat n={n} host={host} />;
    case "Badge": { const col = toneColor(toneOf(v("tone")), c); return <View style={[s.badge, { backgroundColor: blend(col, c.card, 0.14) }]}><Text style={{ color: col, fontSize: 13, fontWeight: "600" }}>{show(v("text"))}</Text></View>; }
    case "Progress": return <Progress n={n} host={host} />;
    case "Gauge": return <Gauge n={n} host={host} />;
    case "Chart": return <Chart n={n} host={host} />;
    case "Table": return <Table n={n} host={host} />;
    case "Banner": return <Banner n={n} host={host} />;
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
    case "Map": return <MapBox n={n} host={host} />;
    case "Canvas": return <CanvasBox n={n} host={host} />;
    case "VegaChart": return <VegaChartBox n={n} host={host} />;
  }
  return <Placeholder text={t("Unknown component: {component}", { component: n.type })} />;
}
/** A caption on the page is muted; on a coloured button it keeps the button's ink. */
const useContextInk = (ink: string, c: Colors): string => (ink === c.fg ? c.muted : ink);

function Caption({ text, color }: { text: string; color: string }) {
  return <Text style={{ color, fontSize: 13, lineHeight: 18 }}>{text}</Text>;
}
function Placeholder({ text, height }: { text: string; height?: number }) {
  const c = useColors();
  return <View accessibilityRole="text" style={[s.placeholder, { borderColor: c.line }, height ? { height } : null]}><Text style={{ color: c.muted, fontSize: 13, textAlign: "center" }}>{text}</Text></View>;
}

/** A value that sits inside a list of a component's property (an option's label, a tab's title). */
const resolveIn = (host: AppHost, n: TreeNode, value: Json | undefined): Json | undefined => {
  if (!isObj(value) && typeof value !== "string") return value;
  const probe: TreeNode = { ...n, component: { ...n.component, __v: value as Json } };
  return host.state.value(probe, "__v");
};

/** An input's new value: shown here at once, and sent with the component's `action` when it has one. */
function change(host: AppHost, n: TreeNode, value: Json, prop = "value"): void {
  const at = host.write(n, prop, value);
  if (n.component.action !== undefined) void host.act(n, n.component.action, { value }, at !== undefined ? { revert: at } : {});
}

function Field({ label, children }: { label?: string; children: ReactNode }) {
  const c = useColors();
  if (!label) return <>{children}</>;
  return <View style={{ gap: 4 }}><Text style={{ color: c.muted, fontSize: 13 }}>{label}</Text>{children}</View>;
}
function Problems({ list }: { list: string[] }) {
  const c = useColors();
  return list.length ? <Text accessibilityLiveRegion="polite" style={{ color: c.danger, fontSize: 13 }}>{list.join(" ")}</Text> : null;
}

export function Icon({ name, label, size = 22, color }: { name: unknown; label?: string; size?: number; color: string }) {
  const d = iconPath(name);
  if (!d) return <View accessible={false} style={{ width: size, height: size }} />;
  return <Svg width={size} height={size} viewBox="0 0 24 24" accessible={!!label} accessibilityRole={label ? "image" : undefined} accessibilityLabel={label}><Path d={d} fill={color} /></Svg>;
}

/** A column. At the top of the app or of a tab, with two cards or more, it is a grid of cards: as many side by side
 *  as the screen has room for (one on a phone held upright), anything that is not a card on a row of its own. */
function Column({ n, host, top }: P & { top: boolean }) {
  const o = n.component, key = useContext(InKey), room = useContext(Room);
  const rows = flowRows(n.children, top, room);
  if (rows) return <View style={{ gap: LOOK.gap }}>{rows.map((row, i) => {
    const first = n.children[row[0]!.index]!;
    if (row.length === 1 && first.type !== "Card") return <Node key={first.key} n={first} host={host} />;
    return <View key={`r${i}`} style={{ flexDirection: "row", gap: LOOK.gap, alignItems: "stretch" }}>{row.map((x) => { const k = n.children[x.index]!; return <View key={k.key} style={{ width: x.width }}><Node n={k} host={host} /></View>; })}</View>;
  })}</View>;
  return <View style={{ gap: key ? 6 : top ? LOOK.gap : 10, justifyContent: JUSTIFY[String(o.justify ?? "start")], alignItems: key ? "center" : ALIGN[String(o.align ?? "stretch")] }}>{kids(n, host)}</View>;
}

/** A card: a raised tile on the page; inside another card, a flat tinted one. */
function Card({ n, host }: P) {
  const c = useColors(), inner = useContext(InCard);
  return <View style={inner ? [s.innerCard, { backgroundColor: surfaces(c).tile }] : [s.card, { backgroundColor: c.card }, c.dark ? { borderWidth: StyleSheet.hairlineWidth, borderColor: c.line } : s.raised]}>
    <InCard.Provider value>{kids(n, host)}</InCard.Provider></View>;
}

/** The round patch behind an icon. */
function Bubble({ name, ink, bg, size = LOOK.bubble, icon = 22 }: { name: unknown; ink: string; bg: string; size?: number; icon?: number }) {
  return <View accessible={false} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}><Icon name={name} size={icon} color={ink} /></View>;
}

/** One pill with the chosen part raised: tabs, a segmented control. */
function Pills({ items, at, role, onPick }: { items: string[]; at: number; role: "tab" | "radio"; onPick(i: number): void }) {
  const c = useColors(), tile = useTile();
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole={role === "tab" ? "tablist" : "radiogroup"} style={{ flexGrow: 0, alignSelf: "flex-start", maxWidth: "100%", borderRadius: 22, backgroundColor: tile }} contentContainerStyle={{ padding: 4, gap: 2 }}>
    {items.map((text, i) => <Pressable key={i} accessibilityRole={role} accessibilityState={role === "tab" ? { selected: i === at } : { checked: i === at }} onPress={() => onPick(i)}
      style={[s.pill, i === at ? { backgroundColor: c.dark ? blend(c.fg, c.card, 0.18) : c.card, elevation: 1 } : null]}>
      <Text style={{ color: i === at ? c.fg : c.muted, fontSize: 15, fontWeight: i === at ? "600" : "400" }}>{text}</Text></Pressable>)}
  </ScrollView>;
}

function Grid({ n, host }: P) {
  const c = useColors(), o = n.component, gap = num(o.gap, 10), room = useContext(Room);
  const [width, onLayout] = useWidth();
  // A remote's arrows: a round pad with round keys.
  if (o.look === "pad") return <View style={[s.pad, { backgroundColor: surfaces(c).tile }]}><InPad.Provider value>{n.children.map((k) => <View key={k.key} style={s.padCell}><Node n={k} host={host} /></View>)}</InPad.Provider></View>;
  const cards = cardGridColumns(n.children, room);
  const g = gridColumns(width, cards ?? num(o.columns, 2), cards ? 0 : num(o.minColumnWidth, 0), gap);
  return <View onLayout={onLayout} style={{ flexDirection: "row", flexWrap: "wrap", gap }}>
    {width > 0 && n.children.map((k, i) => <View key={k.key} style={{ width: cards && fillsRow(i, n.children.length, g.count) ? width : g.width }}><Node n={k} host={host} /></View>)}</View>;
}

function Tabs({ n, host }: P) {
  const [at, setAt] = useState(0);
  const tabs = Array.isArray(n.component.tabs) ? n.component.tabs.filter(isObj) : [];
  const shown = Math.min(at, tabs.length - 1), body = child(n, `tabs/${shown}/child`);
  return <View style={{ gap: LOOK.gap }}>
    <Pills role="tab" items={tabs.map((tab) => show(resolveIn(host, n, tab.title)))} at={shown} onPick={setAt} />
    {body ? <Node key={body.key} n={body} host={host} top /> : null}
  </View>;
}

function Modal({ n, host }: P) {
  const c = useColors();
  const [open, setOpen] = useState(false);
  const trigger = child(n, "trigger"), content = child(n, "content");
  return <>
    {/* The trigger is a button of the app; here it only opens the sheet. */}
    <Pressable accessibilityRole="button" onPress={() => setOpen(true)}><View pointerEvents="none">{trigger ? <Node n={trigger} host={host} /> : null}</View></Pressable>
    <Sheet visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
      <Pressable accessible={false} style={s.back} onPress={() => setOpen(false)}>
        <Pressable accessible={false} onPress={() => {}} style={[s.sheet, { backgroundColor: c.card, borderColor: c.line }]}><InCard.Provider value>
          <Pressable accessibilityRole="button" accessibilityLabel={t("Close")} hitSlop={10} onPress={() => setOpen(false)} style={{ alignSelf: "flex-end", padding: 4 }}><Text style={{ color: c.muted, fontSize: 18 }}>✕</Text></Pressable>
          <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 10 }}>{content ? <Node n={content} host={host} /> : null}</ScrollView>
        </InCard.Provider></Pressable>
      </Pressable>
    </Sheet>
  </>;
}

function Accordion({ n, host }: P) {
  const c = useColors();
  const items = Array.isArray(n.component.items) ? n.component.items : [];
  const [open, setOpen] = useState<Record<number, boolean>>(() => Object.fromEntries(items.map((it, i) => [i, isObj(it) && it.open === true])));
  return <View style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: c.line, borderRadius: 10, overflow: "hidden" }}>{items.map((item, i) => {
    const k = child(n, `items/${i}/child`);
    return <View key={i} style={{ borderTopWidth: i ? StyleSheet.hairlineWidth : 0, borderColor: c.line }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: !!open[i] }} onPress={() => setOpen((x) => ({ ...x, [i]: !x[i] }))} android_ripple={{ color: c.line }} style={s.summary}>
        <Text style={{ color: c.fg, fontSize: 15, fontWeight: "600", flex: 1 }}>{show(isObj(item) ? resolveIn(host, n, item.title) : "")}</Text><Text style={{ color: c.muted }}>{open[i] ? "▾" : "▸"}</Text></Pressable>
      {open[i] && k ? <View style={{ paddingHorizontal: 12, paddingBottom: 12 }}><Node n={k} host={host} /></View> : null}
    </View>;
  })}</View>;
}

const IMAGE: Record<string, ImageStyle> = { icon: { width: 24, height: 24 }, avatar: { width: 40, height: 40, borderRadius: 20 }, smallFeature: { width: 96, height: 96 }, mediumFeature: { alignSelf: "stretch", height: 200 }, largeFeature: { alignSelf: "stretch", height: 320 }, header: { alignSelf: "stretch", height: 160 } };
function Picture({ n, host }: P) {
  const c = useColors();
  const url = show(host.state.value(n, "url")), every = num(n.component.refresh, 0);
  const [tick, setTick] = useState(0);
  const [failed, setFailed] = useState("");
  useEffect(() => { if (every <= 0 || !host.shown) return; const h = setInterval(() => setTick((x) => x + 1), Math.max(1, every) * 1000); return () => clearInterval(h); }, [every, url, host.shown]);
  const src = url ? host.source("image", url, every > 0 ? tick : undefined) : undefined;
  const alt = show(host.state.value(n, "description")) || a11y(n, host) || "";
  const box = IMAGE[String(n.component.variant ?? "mediumFeature")] ?? IMAGE.mediumFeature!;
  if (!src || failed === url) return <View style={[box, s.placeholder, { borderColor: c.line }]}><Text style={{ color: c.muted, fontSize: 13 }}>{alt || t("No picture")}</Text></View>;
  const fit = n.component.fit === "contain" || n.component.fit === "scaleDown" ? "contain" : n.component.fit === "fill" ? "stretch" : n.component.fit === "none" ? "center" : "cover";
  return <Image accessible={!!alt} accessibilityLabel={alt} source={src} resizeMode={fit} fadeDuration={0} onError={() => setFailed(url)} style={[{ borderRadius: 6, backgroundColor: c.chip }, box]} />;
}

function Button({ n, host }: P) {
  const c = useColors(), o = n.component, tile = useTile(), tint = useTint(), pad = useContext(InPad);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const stop = () => { if (timer.current !== undefined) { clearInterval(timer.current); timer.current = undefined; } };
  // Anything that can end the press without a release stops it too: it must not keep sending.
  useEffect(() => { const sub = PhoneState.addEventListener("change", (v) => { if (v !== "active") stop(); }); return () => { sub.remove(); stop(); }; }, []);
  useEffect(() => { if (!host.shown) stop(); }, [host.shown]);
  const failed = host.state.checks(n);
  const confirm = show(host.state.value(n, "confirm"));
  const go = async () => { setBusy(true); try { await host.act(n, o.action); } finally { setBusy(false); } };
  const press = () => { if (confirm) Alert.alert(confirm, undefined, [{ text: t("Cancel"), style: "cancel" }, { text: t("Yes"), onPress: () => void go() }]); else void go(); };
  const color = isHex(o.color) ? o.color : undefined, on = host.state.value(n, "active") === true, primary = o.variant === "primary", bare = o.variant === "borderless";
  const repeat = o.repeat === true && !confirm;
  const ink = color ? undefined : primary ? c.accentFg : on ? c.accent : c.fg;
  // Tinted by default, filled for the main one, bare for the quiet one; what is on takes the accent's tint.
  const shape = buttonShape(n.children.map((k) => k.type), !!color);
  const form = pad ? (primary ? s.padOk : s.padKey) : shape === "swatch" ? s.swatch : shape === "icon" ? (primary ? s.roundBig : s.round) : shape === "tile" ? s.key : s.button;
  const back = color ?? (primary ? c.accent : on ? tint : bare || pad ? "transparent" : tile);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={a11y(n, host) ?? (failed.length ? failed.join(" ") : undefined)} accessibilityState={{ disabled: failed.length > 0, busy, ...(o.active !== undefined ? { selected: on } : {}) }}
      disabled={failed.length > 0} android_ripple={{ color: c.line }}
      {...(repeat
        // Held down, it repeats (a remote's volume and arrows); a single tap still runs it once.
        ? { onPressIn: () => { stop(); void host.act(n, o.action); timer.current = setInterval(() => void host.act(n, o.action), Math.max(50, num(o.repeatMs, 250))); }, onPressOut: stop }
        : { onPress: press })}
      style={({ pressed }) => [form, { backgroundColor: back, opacity: failed.length ? 0.45 : pressed || busy ? 0.7 : 1 },
        shape === "swatch" && !pad ? { borderWidth: on ? 3 : StyleSheet.hairlineWidth, borderColor: on ? c.fg : c.line } : null,
        primary && (pad || shape === "icon") ? { elevation: 6, shadowColor: c.accent } : null]}>
      <Ink.Provider value={ink}><InKey.Provider value={shape === "tile" && !pad}>{kids(n, host)}</InKey.Provider></Ink.Provider>
    </Pressable>
  );
}

function TextField({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component, value = host.state.value(n, "value");
  const [touched, setTouched] = useState(false);
  // What is being typed, while it is: "1." is no number yet, and must not turn into "1" under the finger.
  const [typing, setTyping] = useState<string>();
  const failed = touched ? host.state.checks(n) : [];
  const set = (text: string) => { setTyping(text); host.write(n, "value", o.variant === "number" && text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : text); };
  const done = () => { setTouched(true); setTyping(undefined); if (o.action !== undefined) void host.act(n, o.action, { value: host.state.value(n, "value") ?? "" }); };
  const label = show(host.state.value(n, "label")), long = o.variant === "longText";
  return <View style={{ gap: 4 }}>
    {label ? <Text style={{ color: c.muted, fontSize: 13 }}>{label}</Text> : null}
    <TextInput accessibilityLabel={label || a11y(n, host)} value={typing ?? show(value)} onChangeText={set} onEndEditing={done} multiline={long} secureTextEntry={o.variant === "obscured"}
      keyboardType={o.variant === "number" ? "numeric" : "default"} placeholder={show(host.state.value(n, "placeholder"))} placeholderTextColor={c.muted} submitBehavior={long ? "newline" : "blurAndSubmit"}
      style={[s.input, { color: c.fg, backgroundColor: tile, borderColor: failed.length ? c.danger : "transparent" }, long ? { minHeight: 84, textAlignVertical: "top" } : null]} />
    <Problems list={failed} />
  </View>;
}

function Check({ on, label, onPress, radio }: { on: boolean; label: string; onPress: () => void; radio?: boolean }) {
  const c = useColors();
  return <Pressable accessibilityRole={radio ? "radio" : "checkbox"} accessibilityState={{ checked: on }} onPress={onPress} style={s.check}>
    <View style={[s.box, { borderColor: on ? c.accent : c.muted, backgroundColor: on ? c.accent : "transparent", borderRadius: radio ? 11 : 5 }]}>{on ? <Icon name="check" size={16} color={c.accentFg} /> : null}</View>
    {label ? <Text style={{ color: c.fg, fontSize: 15, flexShrink: 1 }}>{label}</Text> : null}</Pressable>;
}

function ChoicePicker({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component;
  const [filter, setFilter] = useState("");
  const options = (Array.isArray(o.options) ? o.options.filter(isObj) : []).map((x) => ({ value: String(x.value), label: show(resolveIn(host, n, x.label)) }));
  const now = host.state.value(n, "value"), picked = Array.isArray(now) ? now.map(String) : typeof now === "string" ? [now] : [];
  const many = o.variant === "multipleSelection", chips = o.displayStyle === "chips";
  const shown = options.filter((x) => !filter || x.label.toLowerCase().includes(filter.toLowerCase()));
  return <View style={{ gap: 6 }}>
    {o.label !== undefined ? <Text style={{ color: c.muted, fontSize: 13 }}>{show(host.state.value(n, "label"))}</Text> : null}
    {o.filterable === true ? <TextInput value={filter} onChangeText={setFilter} placeholder={t("Filter…")} placeholderTextColor={c.muted} style={[s.input, { color: c.fg, backgroundColor: tile, borderColor: "transparent" }]} /> : null}
    <View style={chips ? { flexDirection: "row", flexWrap: "wrap", gap: 8 } : { gap: 2 }}>{shown.map((x) => chips
      ? <Pressable key={x.value} accessibilityRole={many ? "checkbox" : "radio"} accessibilityState={{ checked: picked.includes(x.value) }} onPress={() => change(host, n, pick(picked, x.value, many))}
          style={[s.chip, { backgroundColor: picked.includes(x.value) ? c.accent : tile }]}><Text style={{ color: picked.includes(x.value) ? c.accentFg : c.fg, fontSize: 14 }}>{x.label}</Text></Pressable>
      : <Check key={x.value} radio={!many} on={picked.includes(x.value)} label={x.label} onPress={() => change(host, n, pick(picked, x.value, many))} />)}</View>
    <Problems list={host.state.checks(n)} />
  </View>;
}

/** A bar that fills, with a small handle. It follows a finger that moves along it or taps it; a finger that moves
 *  down the page scrolls the page and changes nothing. `warmth`: the bar shows warm to cool, only the handle moves. */
function BarSlider({ host, min, max, step, value, label, warmth, onMove, onDone }: { host: AppHost; min: number; max: number; step: number; value: number; label?: string | undefined; warmth?: boolean; onMove(x: number): void; onDone(x: number): void }) {
  const c = useColors(), tile = useTile();
  const [width, onLayout] = useWidth();
  const from = useRef({ px: 0, py: 0, x: 0, v: value, on: false }), last = useRef(value);
  const to = (x: number) => { const next = sliderAt(x, width, min, max, step); if (next !== last.current) { last.current = next; onMove(next); } };
  const lift = (): boolean => { const was = from.current.on; if (was) { from.current.on = false; host.hold(false); } return was; };
  const done = () => { if (last.current !== from.current.v) onDone(last.current); };
  const nudge = (by: number) => { const next = snap(value + by, min, max, step); if (next !== value) { last.current = next; onMove(next); onDone(next); } };
  const share = sliderShare(value, min, max), hw = warmth ? 10 : 6, hh = warmth ? 26 : 20, h = LOOK.sliderHeight;
  return <View onLayout={onLayout} hitSlop={{ top: 8, bottom: 8 }} accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityValue={{ min, max, now: value }} accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
    onAccessibilityAction={(e) => nudge(e.nativeEvent.actionName === "increment" ? step : -step)}
    onStartShouldSetResponder={() => true} onMoveShouldSetResponder={() => true} onResponderTerminationRequest={() => !from.current.on}
    onResponderGrant={(e) => { from.current = { px: e.nativeEvent.pageX, py: e.nativeEvent.pageY, x: e.nativeEvent.locationX, v: value, on: false }; last.current = value; }}
    onResponderMove={(e) => {
      const dx = e.nativeEvent.pageX - from.current.px, dy = e.nativeEvent.pageY - from.current.py;
      if (!from.current.on) { if (!slides(dx, dy)) return; from.current.on = true; host.hold(true); }
      to(from.current.x + dx);
    }}
    onResponderRelease={(e) => {
      const dx = e.nativeEvent.pageX - from.current.px, dy = e.nativeEvent.pageY - from.current.py;
      if (lift()) { to(from.current.x + dx); done(); } else if (Math.abs(dx) + Math.abs(dy) < 10) { to(from.current.x); done(); }
    }}
    onResponderTerminate={() => { if (lift()) done(); }}>
    <View pointerEvents="none" style={{ height: h, borderRadius: LOOK.sliderRadius, backgroundColor: tile, overflow: "hidden", justifyContent: "center" }}>
      {warmth
        ? (width > 0 ? <Svg width={width} height={h}><Defs><LinearGradient id="warmth" x1="0" y1="0" x2="1" y2="0"><Stop offset="0" stopColor="#ffb057" /><Stop offset="0.55" stopColor="#fff1dc" /><Stop offset="1" stopColor="#cfe4ff" /></LinearGradient></Defs><Rect x={0} y={0} width={width} height={h} fill="url(#warmth)" /></Svg> : null)
        : <View style={{ width: `${share * 100}%`, height: h, backgroundColor: c.accent }} />}
      <View style={{ position: "absolute", left: Math.max(2, Math.min(width - hw - 2, share * width - hw / 2)), top: (h - hh) / 2, width: hw, height: hh, borderRadius: hw / 2, backgroundColor: "#ffffff", borderWidth: StyleSheet.hairlineWidth, borderColor: "#0000002e", elevation: 2 }} />
    </View>
  </View>;
}

function SliderInput({ n, host }: P) {
  const c = useColors(), o = n.component, min = num(host.state.value(n, "min"), 0), max = Math.max(min, num(host.state.value(n, "max"), 100)), value = num(host.state.value(n, "value"), min);
  const label = show(host.state.value(n, "label"));
  const at = useRef<string | undefined>(undefined);
  return <View style={{ gap: 6 }}>
    {label ? <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}><Text style={{ color: c.muted, fontSize: 13, flexShrink: 1 }}>{label}</Text><Text style={{ color: c.fg, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{Math.round(value * 100) / 100}</Text></View> : null}
    <BarSlider host={host} min={min} max={max} step={sliderStep(min, max, o.steps)} value={value} label={label || a11y(n, host)} warmth={o.track === "warmth"}
      onMove={(x) => { at.current = host.write(n, "value", x); }}
      onDone={(x) => { if (o.action !== undefined) void host.act(n, o.action, { value: x }, at.current !== undefined ? { revert: at.current } : {}); }} />
  </View>;
}

/** Asks for a day, a time, or both one after the other. Android: the system's dialogs. */
function askDate(kind: DateKind, start: Date, o: { min?: Date; max?: Date }, done: (d: Date) => void): void {
  const open = (mode: "date" | "time", value: Date, then: (d: Date) => void) => DateTimePickerAndroid.open({ mode, value, is24Hour: true, ...(mode === "date" && o.min ? { minimumDate: o.min } : {}), ...(mode === "date" && o.max ? { maximumDate: o.max } : {}),
    onChange: (e, d) => { if (e.type === "set" && d) then(d); } });
  if (kind === "time") open("time", start, done);
  else open("date", start, (d) => { if (kind === "date") done(d); else open("time", new Date(d.getFullYear(), d.getMonth(), d.getDate(), start.getHours(), start.getMinutes()), done); });
}
function DateButton({ kind, raw, label, min, max, onPick }: { kind: DateKind; raw: string; label?: string; min?: string; max?: string; onPick: (text: string) => void }) {
  const c = useColors(), tile = useTile();
  const start = dateOf(kind, raw, new Date()), lim = { ...(min ? { min: dateOf("date", min, new Date()) } : {}), ...(max ? { max: dateOf("date", max, new Date()) } : {}) };
  if (Platform.OS !== "android") {
    return <DateTimePicker accessibilityLabel={label} mode={kind} display="compact" value={start} {...(lim.min ? { minimumDate: lim.min } : {})} {...(lim.max ? { maximumDate: lim.max } : {})} onChange={(e, d) => { if (e.type === "set" && d) onPick(dateText(kind, d)); }} />;
  }
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityValue={{ text: dateShown(kind, raw) }} onPress={() => askDate(kind, start, lim, (d) => onPick(dateText(kind, d)))} android_ripple={{ color: c.line }}
    style={[s.input, { backgroundColor: tile, borderColor: "transparent", flexDirection: "row", alignItems: "center", gap: 8 }]}>
    <Icon name={kind === "time" ? "schedule" : "calendarToday"} size={18} color={c.muted} /><Text style={{ color: dateShown(kind, raw) ? c.fg : c.muted, fontSize: 16 }}>{dateShown(kind, raw) || "—"}</Text></Pressable>;
}
function DateTime({ n, host }: P) {
  const o = n.component, kind = dateKind(o.enableDate, o.enableTime), label = show(host.state.value(n, "label"));
  const lim = (p: string) => { const x = host.state.value(n, p); return typeof x === "string" ? x : undefined; };
  const min = lim("min"), max = lim("max");
  return <Field label={label}><DateButton kind={kind} raw={show(host.state.value(n, "value"))} label={label || a11y(n, host) || ""} {...(min ? { min } : {})} {...(max ? { max } : {})} onPick={(text) => change(host, n, text)} /></Field>;
}

/** A switch. With a label it is the head of a card: what it is in a round patch, its name, whether it is on, and
 *  the toggle at the end. */
function Switch({ n, host }: P) {
  const c = useColors(), tile = useTile(), tint = useTint();
  const on = host.state.value(n, "value") === true, label = show(host.state.value(n, "label")), confirm = show(host.state.value(n, "confirm")), text = show(host.state.value(n, "text"));
  const flip = () => { if (confirm) Alert.alert(confirm, undefined, [{ text: t("Cancel"), style: "cancel" }, { text: t("Yes"), onPress: () => change(host, n, !on) }]); else change(host, n, !on); };
  const toggle = <Toggle accessibilityLabel={label || a11y(n, host)} value={on} onValueChange={flip} trackColor={{ true: c.accent, false: blend(c.fg, c.card, 0.22) }} thumbColor={Platform.OS === "android" ? "#ffffff" : undefined} />;
  if (!label) return <View style={{ flexDirection: "row", alignItems: "center", minHeight: 40 }}>{toggle}</View>;
  return <View style={s.tile}>
    {n.component.icon !== undefined ? <Bubble name={host.state.value(n, "icon")} ink={on ? c.accent : c.muted} bg={on ? tint : tile} /> : null}
    <View style={{ flex: 1, minWidth: 0 }}><Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{label}</Text>
      <Text numberOfLines={1} style={{ color: c.muted, fontSize: 13 }}>{on ? t("On") : t("Off")}{text ? ` · ${text}` : ""}</Text></View>
    {toggle}</View>;
}

/** A line that says what something is and how it is: an icon in a round patch, a name, a sentence under it, a value
 *  at the end. With an action the whole line is a button. */
function Tile({ n, host }: P) {
  const c = useColors(), tile = useTile(), tint = useTint(), o = n.component, v = (p: string) => show(host.state.value(n, p));
  const on = host.state.value(n, "active") === true, confirm = v("confirm"), text = v("text"), value = v("value"), kind = toneOf(o.tone);
  const ink = kind !== "neutral" ? toneColor(kind, c) : on ? c.accent : c.muted;
  const inner = <>
    {o.icon !== undefined ? <Bubble name={host.state.value(n, "icon")} ink={ink} bg={kind !== "neutral" ? blend(ink, c.card, 0.16) : on ? tint : tile} /> : null}
    <View style={{ flex: 1, minWidth: 0 }}><Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{v("label")}</Text>{text ? <Text style={{ color: c.muted, fontSize: 13 }}>{text}</Text> : null}</View>
    {value ? <Text style={{ color: kind !== "neutral" ? ink : c.fg, fontSize: 20, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{value}</Text> : null}
  </>;
  if (o.action === undefined) return <View style={s.tile}>{inner}</View>;
  const go = () => void host.act(n, o.action);
  return <Pressable accessibilityRole="button" accessibilityLabel={a11y(n, host)} accessibilityState={o.active !== undefined ? { selected: on } : {}} android_ripple={{ color: c.line }} style={s.tile}
    onPress={() => { if (confirm) Alert.alert(confirm, undefined, [{ text: t("Cancel"), style: "cancel" }, { text: t("Yes"), onPress: go }]); else go(); }}>{inner}</Pressable>;
}

function NumberInput({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component, min = num(o.min, -Infinity), max = num(o.max, Infinity), step = num(o.step, 1), value = num(host.state.value(n, "value"), Number.isFinite(min) ? min : 0);
  const [typing, setTyping] = useState<string>();
  const set = (x: number) => { const next = Number.isFinite(min) ? snap(x, min, max, step) : Math.min(max, x); if (next !== value) change(host, n, next); };
  const label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  // One pill: round − and + at its ends, the number between them.
  const side = (text: string, name: string, off: boolean, by: number) => <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={off} hitSlop={6} onPress={() => set(value + by)}
    style={[s.step, { backgroundColor: c.dark ? blend(c.fg, c.card, 0.18) : c.card, opacity: off ? 0.4 : 1 }]}><Text style={{ color: c.fg, fontSize: 18, lineHeight: 22 }}>{text}</Text></Pressable>;
  return <Field label={label}><View style={[s.number, { backgroundColor: tile }]}>
    {side("−", t("Less"), value <= min, -step)}
    <TextInput accessibilityLabel={label || a11y(n, host)} keyboardType="numeric" value={typing ?? String(value)} onChangeText={setTyping} selectTextOnFocus
      onEndEditing={() => { const x = Number(typing); setTyping(undefined); if (typing !== undefined && typing.trim() !== "" && Number.isFinite(x)) set(x); }}
      style={{ color: c.fg, minWidth: 56, textAlign: "center", fontSize: 16, fontWeight: "600", paddingVertical: 2, paddingHorizontal: 4 }} />
    {unit ? <Text style={{ color: c.muted, fontSize: 14, marginRight: 6 }}>{unit}</Text> : null}
    {side("+", t("More"), value >= max, step)}
  </View></Field>;
}

function Search({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component, value = show(host.state.value(n, "value"));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const set = (text: string, wait: number) => {
    host.write(n, "value", text);
    clearTimeout(timer.current);
    if (o.action !== undefined) timer.current = setTimeout(() => void host.act(n, o.action, { value: text }), wait);
  };
  return <View style={[s.input, { backgroundColor: tile, borderColor: "transparent", flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 0 }]}>
    <Icon name="search" size={18} color={c.muted} />
    <TextInput accessibilityLabel={a11y(n, host) ?? t("Search")} value={value} onChangeText={(x) => set(x, num(o.delayMs, 400))} placeholder={show(host.state.value(n, "placeholder")) || t("Search…")} placeholderTextColor={c.muted} returnKeyType="search"
      onSubmitEditing={() => set(value, 0)} style={{ flex: 1, color: c.fg, fontSize: 16, paddingVertical: 9 }} />
    {value ? <Pressable accessibilityRole="button" accessibilityLabel={t("Clear")} hitSlop={10} onPress={() => set("", 0)}><Text style={{ color: c.muted, fontSize: 16 }}>✕</Text></Pressable> : null}</View>;
}

/** A view that follows a finger: where it is in the view's own points, from the start of the touch to its end. The
 *  page under it does not scroll meanwhile. */
function useDrag(host: AppHost, on: { start?(x: number, y: number): void; move(x: number, y: number, dx: number, dy: number): void; end?(moved: boolean, x: number, y: number): void }) {
  const from = useRef({ px: 0, py: 0, x: 0, y: 0, moved: false });
  const at = (e: GestureResponderEvent) => ({ x: from.current.x + e.nativeEvent.pageX - from.current.px, y: from.current.y + e.nativeEvent.pageY - from.current.py });
  return {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    // true: the views that scroll natively let this one have the touch.
    onResponderGrant: (e: GestureResponderEvent) => { from.current = { px: e.nativeEvent.pageX, py: e.nativeEvent.pageY, x: e.nativeEvent.locationX, y: e.nativeEvent.locationY, moved: false }; host.hold(true); on.start?.(from.current.x, from.current.y); return true; },
    onResponderMove: (e: GestureResponderEvent) => { const p = at(e), dx = e.nativeEvent.pageX - from.current.px, dy = e.nativeEvent.pageY - from.current.py; if (Math.abs(dx) + Math.abs(dy) > 6) from.current.moved = true; on.move(p.x, p.y, dx, dy); },
    onResponderRelease: (e: GestureResponderEvent) => { host.hold(false); const p = at(e); on.end?.(from.current.moved, p.x, p.y); },
    onResponderTerminate: () => { host.hold(false); on.end?.(true, -1, -1); },
  };
}

const DIAL = 200;
function Dial({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component, min = num(o.min, 0), max = num(o.max, 100), step = num(o.step, 1), value = num(host.state.value(n, "value"), min);
  const g = gaugeGeometry(value, min, max, DIAL);
  const at = useRef<string | undefined>(undefined), last = useRef(value);
  const send = (x: number) => { if (o.action !== undefined) void host.act(n, o.action, { value: x }, at.current !== undefined ? { revert: at.current } : {}); };
  const to = (x: number, y: number) => { const next = dialValueAt(x, y, DIAL, min, max, step); if (next !== last.current) { last.current = next; at.current = host.write(n, "value", next); } };
  const drag = useDrag(host, { start: (x, y) => { last.current = value; to(x, y); }, move: to, end: () => { if (last.current !== value || at.current !== undefined) send(last.current); } });
  const label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  const nudge = (by: number) => { const next = snap(value + by, min, max, step); if (next !== value) { last.current = next; at.current = host.write(n, "value", next); send(next); } };
  // The unit is small, after the number; the two together are in the middle (widths by the count of their letters).
  const wide = [...String(value)].reduce((a, ch) => a + (ch === "." || ch === "-" ? 10 : 19.5), 0), unitWide = unit ? 4 + [...unit].length * 9 : 0;
  return <View style={{ alignItems: "center" }}>
    <View {...drag} accessible accessibilityRole="adjustable" accessibilityLabel={label || a11y(n, host)} accessibilityValue={{ min, max, now: value }} accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => nudge(e.nativeEvent.actionName === "increment" ? step : -step)} style={{ width: DIAL, height: DIAL }}>
      <View pointerEvents="none">
        <Svg width={DIAL} height={DIAL} viewBox={`0 0 ${DIAL} ${DIAL}`}>
          <Path d={g.track} stroke={tile} strokeWidth={g.stroke} fill="none" strokeLinecap="round" />
          {g.value ? <Path d={g.value} stroke={c.accent} strokeWidth={g.stroke} fill="none" strokeLinecap="round" /> : null}
          <Circle cx={g.knob.x} cy={g.knob.y} r={g.stroke * 0.8} fill="#ffffff" stroke="#00000040" strokeWidth={1.5} />
          <SvgText x={DIAL / 2 - unitWide / 2} y={DIAL / 2 + 12} textAnchor="middle" fontSize={34} fontWeight="700" fill={c.fg}>{String(value)}</SvgText>
          {unit ? <SvgText x={DIAL / 2 - unitWide / 2 + wide / 2 + 4} y={DIAL / 2 + 12} textAnchor="start" fontSize={15} fontWeight="500" fill={c.muted}>{unit}</SvgText> : null}
          {label ? <SvgText x={DIAL / 2} y={DIAL / 2 + 36} textAnchor="middle" fontSize={13} fill={c.muted}>{label}</SvgText> : null}
        </Svg>
      </View>
    </View>
  </View>;
}

const ARROW = { up: "M7 14l5-5 5 5z", down: "M7 10l5 5 5-5z", flat: "M6 11h12v2H6z" };
/** A number to read at a glance: a small name, the number large, what it did lately in a chip, and its line. Which
 *  way it went says nothing about good or bad: the tone does, so the chip is muted without one. */
function Stat({ n, host }: P) {
  const c = useColors(), v = (p: string) => host.state.value(n, p);
  const trend = v("trend"), spark = v("sparkline"), delta = show(v("delta")), kind = toneOf(n.component.tone), toned = kind !== "neutral";
  const col = toned ? toneColor(kind, c) : c.fg, line = toned ? toneColor(kind, c) : c.accent, chip = toned ? toneColor(kind, c) : c.muted;
  const [room, onLayout] = useWidth();
  const nums = Array.isArray(spark) ? spark.filter((x): x is number => typeof x === "number") : [];
  const g = nums.length > 1 && room > 0 ? chartGeometry({ type: "sparkline", data: nums }, room, 36) : undefined;
  const moved = trend === "up" || trend === "down" || trend === "flat" ? trend : undefined;
  return <View onLayout={onLayout} style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 28 }}>
      {n.component.label !== undefined ? <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, fontWeight: "600", letterSpacing: 0.7, textTransform: "uppercase", flexShrink: 1 }}>{show(v("label"))}</Text> : <View />}
      {n.component.icon !== undefined ? <Bubble name={v("icon")} ink={line} bg={blend(line, c.card, 0.16)} size={28} icon={16} /> : null}
    </View>
    <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={{ color: col, fontSize: 34, lineHeight: 40, fontWeight: "700", letterSpacing: -0.5, fontVariant: ["tabular-nums"] }}>{show(v("value"))}
      {n.component.unit !== undefined ? <Text style={{ fontSize: 15, fontWeight: "500", letterSpacing: 0 }}> {show(v("unit"))}</Text> : null}</Text>
    {moved || delta ? <View style={[s.trend, { backgroundColor: blend(chip, c.card, 0.14), paddingLeft: moved ? 4 : 8 }]}>
      {moved ? <Svg width={14} height={14} viewBox="0 0 24 24" accessibilityRole="image" accessibilityLabel={moved}><Path d={ARROW[moved]} fill={chip} /></Svg> : null}
      {delta ? <Text numberOfLines={1} style={{ color: chip, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>{delta}</Text> : null}</View> : null}
    {g ? <Svg width={room} height={36} viewBox={`0 0 ${room} 36`} accessible={false} style={{ marginTop: 6 }}>{g.paths.map((p, i) => <G key={i}><Path d={`${p.d} L ${room} 36 L 0 36 Z`} fill={line} opacity={0.12} /><Path d={p.d} fill="none" stroke={line} strokeWidth={2} strokeLinejoin="round" /></G>)}</Svg> : null}
  </View>;
}

function Bar({ share, color }: { share: number; color: string }) {
  const tile = useTile();
  return <View style={{ height: 10, borderRadius: 5, backgroundColor: tile, overflow: "hidden", alignSelf: "stretch" }}><View style={{ width: `${Math.round(Math.min(1, Math.max(0, share)) * 100)}%`, height: 10, borderRadius: 5, backgroundColor: color }} /></View>;
}
function Progress({ n, host }: P) {
  const c = useColors(), o = n.component, max = num(o.max, 100) || 100, value = Math.min(max, Math.max(0, num(host.state.value(n, "value")))), label = show(host.state.value(n, "label")), pct = Math.round((value / max) * 100);
  const col = o.tone !== undefined && o.tone !== "neutral" ? toneColor(toneOf(o.tone), c) : c.accent;
  const a = { accessible: true, accessibilityRole: "progressbar" as const, accessibilityLabel: label || undefined, accessibilityValue: { min: 0, max, now: value } };
  if (o.variant === "ring") {
    const g = ringGeometry(value, max, 64);
    return <View {...a} style={{ alignItems: "center", gap: 4, alignSelf: "flex-start" }}>
      <Svg width={64} height={64} viewBox="0 0 64 64"><Path d={g.track} stroke={c.line} strokeWidth={g.stroke} fill="none" />{g.done ? <Path d={g.done} stroke={col} strokeWidth={g.stroke} fill="none" strokeLinecap="round" /> : null}
        <SvgText x={32} y={37} textAnchor="middle" fontSize={14} fontWeight="600" fill={c.fg}>{`${pct}%`}</SvgText></Svg>
      {label ? <Text style={{ color: c.muted, fontSize: 13 }}>{label}</Text> : null}</View>;
  }
  return <View {...a} style={{ gap: 4 }}>{label ? <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}><Text style={{ color: c.fg, fontSize: 14, flexShrink: 1 }}>{label}</Text><Text style={{ color: c.muted, fontSize: 13 }}>{pct}%</Text></View> : null}<Bar share={value / max} color={col} /></View>;
}

function Gauge({ n, host }: P) {
  const c = useColors(), o = n.component, min = num(o.min, 0), max = num(o.max, 100), value = num(host.state.value(n, "value"), min);
  const segments = (Array.isArray(o.segments) ? o.segments.filter(isObj) : []).map((x) => ({ to: num(x.to), tone: toneOf(x.tone) }));
  const g = gaugeGeometry(value, min, max, 140, segments);
  const now = segments.find((x) => value <= x.to)?.tone, label = show(host.state.value(n, "label")), unit = show(host.state.value(n, "unit"));
  return <View accessible accessibilityRole="progressbar" accessibilityLabel={label || undefined} accessibilityValue={{ min, max, now: value }} style={{ alignItems: "center" }}>
    <Svg width={140} height={140} viewBox="0 0 140 140">
      <Path d={g.track} stroke={c.line} strokeWidth={g.stroke} fill="none" strokeLinecap="round" />
      {g.segments.map((x, i) => <Path key={i} d={x.d} stroke={toneColor(toneOf(x.tone), c)} strokeWidth={g.stroke / 3} fill="none" />)}
      {g.value ? <Path d={g.value} stroke={now && now !== "neutral" ? toneColor(now, c) : c.accent} strokeWidth={g.stroke} fill="none" strokeLinecap="round" /> : null}
      <SvgText x={70} y={78} textAnchor="middle" fontSize={24} fontWeight="700" fill={c.fg}>{`${Math.round(value * 10) / 10}${unit ? ` ${unit}` : ""}`}</SvgText>
      {label ? <SvgText x={70} y={100} textAnchor="middle" fontSize={12} fill={c.muted}>{label}</SvgText> : null}
    </Svg></View>;
}

/** The width a view was given, once it is laid out. */
function useWidth(): [number, (e: LayoutChangeEvent) => void] {
  const [w, setW] = useState(0);
  return [w, (e) => { const x = Math.round(e.nativeEvent.layout.width); setW((old) => (Math.abs(old - x) > 1 ? x : old)); }];
}

function Chart({ n, host }: P) {
  const c = useColors(), o = n.component, data = host.state.value(n, "data"), type = String(o.type) as ChartType, height = num(o.height, type === "sparkline" ? 40 : 200);
  const [room, onLayout] = useWidth();
  const width = type === "pie" ? Math.min(height, room) : Math.max(120, room);
  const series = Array.isArray(o.series) ? o.series.filter(isObj).map((x) => ({ key: String(x.key), ...(x.label !== undefined ? { label: show(resolveIn(host, n, x.label)) } : {}) })) : undefined;
  const g = useMemo(() => chartGeometry({ type, data, ...(typeof o.x === "string" ? { x: o.x } : {}), ...(series ? { series } : {}) }, width, height), [type, data, o.x, JSON.stringify(series), width, height]);
  const empty = !g.paths.length && !g.bars.length && !g.points.length && !g.slices.length;
  const title = show(host.state.value(n, "title")), col = (i: number) => seriesColor(i, c.accent);
  const legend = type === "pie" ? g.slices.map((x) => ({ i: x.series, label: x.label })) : g.series.length > 1 ? g.series.map((x) => ({ i: x.index, label: x.label })) : [];
  return <View onLayout={onLayout} style={{ gap: 6, alignItems: type === "pie" ? "center" : "stretch" }}>
    {title ? <Text style={{ color: c.muted, fontSize: 13, alignSelf: "flex-start" }}>{title}</Text> : null}
    {room === 0 ? <View style={{ height }} /> : empty ? <Placeholder text={t("No data yet")} height={height} /> : (
      <Svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} accessible accessibilityRole="image" accessibilityLabel={title || type}>
        {g.yTicks.map((tk, i) => <G key={`y${i}`}><Line x1={g.plot.x} x2={g.plot.x + g.plot.width} y1={tk.at} y2={tk.at} stroke={c.line} strokeWidth={1} /><SvgText x={g.plot.x - 6} y={tk.at + 4} textAnchor="end" fontSize={11} fill={c.muted}>{tk.label}</SvgText></G>)}
        {g.xTicks.map((tk, i) => <SvgText key={`x${i}`} x={tk.at} y={g.plot.y + g.plot.height + 14} textAnchor={tk.at > g.plot.x + g.plot.width - 12 ? "end" : "middle"} fontSize={11} fill={c.muted}>{tk.label}</SvgText>)}
        {g.bars.map((b, i) => <Rect key={`b${i}`} x={b.x} y={b.y} width={b.width} height={b.height} fill={col(b.series)} />)}
        {g.paths.map((p, i) => p.fill ? <Path key={`p${i}`} d={p.d} fill={col(p.series)} opacity={0.25} /> : <Path key={`p${i}`} d={p.d} fill="none" stroke={col(p.series)} strokeWidth={type === "sparkline" ? 1.5 : 2} strokeLinejoin="round" strokeLinecap="round" />)}
        {type !== "sparkline" ? g.points.map((p, i) => <Circle key={`c${i}`} cx={p.x} cy={p.y} r={type === "scatter" ? 4 : 3} fill={col(p.series)} stroke={c.card} strokeWidth={1} />) : null}
        {g.slices.map((x, i) => <Path key={`s${i}`} d={x.d} fill={col(x.series)} stroke={c.card} strokeWidth={1} />)}
      </Svg>)}
    {legend.length > 0 ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, alignSelf: "flex-start" }}>{legend.map((l, i) => <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}><View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: col(l.i) }} /><Text style={{ color: c.muted, fontSize: 13 }}>{l.label}</Text></View>)}</View> : null}
  </View>;
}

function Table({ n, host }: P) {
  const c = useColors(), o = n.component;
  const [sort, setSort] = useState<{ key: string; down: boolean }>();
  const columns = (Array.isArray(o.columns) ? o.columns.filter(isObj) : []).map((col): Obj & { key: string; label: string } => ({ ...col, key: String(col.key), label: col.label !== undefined ? show(resolveIn(host, n, col.label)) : String(col.key) }));
  const all = host.state.value(n, "rows"), rows = sortRows(Array.isArray(all) ? all : [], sort);
  if (!rows.length) return <Text style={{ color: c.muted, fontSize: 14 }}>{show(host.state.value(n, "empty")) || t("Nothing here yet.")}</Text>;
  const align = (col: Obj): "left" | "right" | "center" => (col.align === "end" || (col.align === undefined && col.kind === "number") ? "right" : col.align === "center" ? "center" : "left");
  const cell = (col: (typeof columns)[number], value: Json | undefined): ReactNode => {
    if (col.kind === "badge") { if (value === undefined || value === null || value === "") return null; const tc = toneColor(toneOf(isObj(col.tones) ? col.tones[show(value)] : undefined), c); return <View style={[s.badge, { backgroundColor: blend(tc, c.card, 0.14), alignSelf: "flex-start" }]}><Text style={{ color: tc, fontSize: 12, fontWeight: "600" }}>{show(value)}</Text></View>; }
    if (col.kind === "progress") { const max = num(col.max, 100) || 100; return <View style={{ justifyContent: "center", flex: 1 }}><Bar share={num(value) / max} color={c.accent} /></View>; }
    return <Text style={{ color: c.fg, fontSize: 14, textAlign: align(col), ...(col.kind === "number" ? { fontVariant: ["tabular-nums" as const] } : {}) }}>{col.kind === "number" && typeof value === "number" ? grouped(value) : show(value)}</Text>;
  };
  const clickable = o.action !== undefined;
  return <View style={{ borderRadius: 10, overflow: "hidden" }}>
    <View style={{ flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.line }}>{columns.map((col) => {
      const on = sort?.key === col.key, text = <Text style={{ color: c.muted, fontSize: 11, fontWeight: "600", letterSpacing: 0.5, textTransform: "uppercase", textAlign: align(col) }}>{col.label}{on ? (sort!.down ? " ▼" : " ▲") : ""}</Text>;
      return col.sortable === true
        ? <Pressable key={col.key} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={() => setSort(nextSort(sort, col.key))} style={[s.cell, { flex: columnWeight(col.kind) }]}>{text}</Pressable>
        : <View key={col.key} style={[s.cell, { flex: columnWeight(col.kind) }]}>{text}</View>;
    })}</View>
    {rows.map(({ row, index }) => {
      const cells = columns.map((col) => <View key={col.key} style={[s.cell, { flex: columnWeight(col.kind) }]}>{cell(col, isObj(row) ? row[col.key] : undefined)}</View>);
      const style = [{ flexDirection: "row" as const, borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line }];
      return clickable ? <Pressable key={index} accessibilityRole="button" onPress={() => void host.act(n, o.action, { row: row as Json, index })} android_ripple={{ color: c.line }} style={style}>{cells}</Pressable> : <View key={index} style={style}>{cells}</View>;
    })}
  </View>;
}

function Banner({ n, host }: P) {
  const c = useColors();
  const [gone, setGone] = useState(false);
  const text = show(host.state.value(n, "text")), title = show(host.state.value(n, "title")), kind = toneOf(n.component.tone ?? "info"), col = toneColor(kind, c);
  if (gone || (!text && !title)) return null;
  return <View accessibilityRole={kind === "error" || kind === "warning" ? "alert" : "text"} style={[s.banner, { borderColor: col, backgroundColor: blend(col, c.card, 0.1) }]}>
    <View style={{ flex: 1, gap: 4 }}>{title ? <Text style={{ color: c.fg, fontSize: 15, fontWeight: "700" }}>{title}</Text> : null}{text ? <Md text={text} /> : null}</View>
    {n.component.dismissible === true ? <Pressable accessibilityRole="button" accessibilityLabel={t("Dismiss")} hitSlop={10} onPress={() => setGone(true)}><Text style={{ color: c.muted, fontSize: 16 }}>✕</Text></Pressable> : null}</View>;
}

// ---------------------------------------------------------------------------------------------------------------
// The later components.

function Video({ n, host }: P) {
  const url = show(host.state.value(n, "url")), src = url ? host.source("media", url) : undefined;
  if (!src) return <Placeholder text={t("Nothing to play")} height={120} />;
  return <VideoBox key={src.uri} src={src} label={a11y(n, host)} />;
}
function VideoBox({ src, label }: { src: Fetched; label?: string }) {
  const player = useVideoPlayer({ uri: src.uri, ...(src.headers ? { headers: src.headers } : {}) });
  return <VideoView accessibilityLabel={label} player={player} nativeControls contentFit="contain" style={{ alignSelf: "stretch", aspectRatio: 16 / 9, backgroundColor: "#000", borderRadius: 8 }} />;
}

function Audio({ n, host }: P) {
  const url = show(host.state.value(n, "url")), src = url ? host.source("media", url) : undefined;
  if (!src) return <Placeholder text={t("Nothing to play")} />;
  return <AudioBox key={src.uri} src={src} title={show(host.state.value(n, "description"))} shown={host.shown} />;
}
function AudioBox({ src, title, shown }: { src: Fetched; title: string; shown: boolean }) {
  const c = useColors(), tile = useTile();
  const player = useAudioPlayer({ uri: src.uri, ...(src.headers ? { headers: src.headers } : {}) });
  const st = useAudioPlayerStatus(player);
  useEffect(() => { if (!shown) try { player.pause(); } catch { /* released */ } }, [shown, player]);
  const toggle = () => { if (st.playing) player.pause(); else { if (st.duration > 0 && st.currentTime >= st.duration - 0.2) void player.seekTo(0); player.play(); } };
  return <View style={{ borderRadius: LOOK.innerRadius, backgroundColor: tile, flexDirection: "row", alignItems: "center", gap: 10, padding: 10 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={st.playing ? t("Pause") : t("Play")} onPress={toggle} style={[s.round, { backgroundColor: c.accent }]}><Icon name={st.playing ? "pause" : "play"} color={c.accentFg} /></Pressable>
    <View style={{ flex: 1, gap: 2 }}>
      {title ? <Text numberOfLines={1} style={{ color: c.fg, fontSize: 14 }}>{title}</Text> : null}
      <Slider accessibilityLabel={title || t("Play")} minimumValue={0} maximumValue={Math.max(1, st.duration)} value={st.currentTime} disabled={!st.duration} minimumTrackTintColor={c.accent} maximumTrackTintColor={c.muted} thumbTintColor={c.accent} onSlidingComplete={(x) => void player.seekTo(x)} style={{ height: 28 }} />
    </View>
    <Text style={{ color: c.muted, fontSize: 12 }}>{clock(st.currentTime)} / {clock(st.duration)}</Text>
  </View>;
}

function Timeline({ n, host }: P) {
  const c = useColors(), items = timelineItems(host.state.value(n, "items"));
  if (!items.length) return <Text style={{ color: c.muted, fontSize: 14 }}>{t("Nothing here yet.")}</Text>;
  return <View accessibilityRole="list">{items.map((it, i) => {
    const col = it.tone !== "neutral" ? toneColor(toneOf(it.tone), c) : c.accent;
    return <View key={i} style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ alignItems: "center", width: 22 }}>
        {it.icon && iconPath(it.icon) ? <Icon name={it.icon} size={18} color={col} /> : <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: col, marginTop: 5 }} />}
        {i < items.length - 1 ? <View style={{ flex: 1, width: 2, backgroundColor: c.line, marginVertical: 2 }} /> : null}
      </View>
      <View style={{ flex: 1, paddingBottom: i < items.length - 1 ? 12 : 0, gap: 2 }}>
        {it.time ? <Text style={{ color: c.muted, fontSize: 12 }}>{it.time}</Text> : null}
        {it.title ? <Text style={{ color: c.fg, fontSize: 15, fontWeight: "600" }}>{it.title}</Text> : null}
        {it.text ? <Text style={{ color: c.fg, fontSize: 14, lineHeight: 20 }}>{it.text}</Text> : null}
      </View>
    </View>;
  })}</View>;
}

function Avatar({ n, host }: P) {
  const c = useColors(), size = Math.min(256, num(n.component.size, 40)), url = show(host.state.value(n, "url")), name = show(host.state.value(n, "name"));
  const [failed, setFailed] = useState("");
  const src = url && failed !== url ? host.source("image", url) : undefined, box = { width: size, height: size, borderRadius: size / 2 };
  if (src) return <Image accessible={!!name} accessibilityLabel={name} source={src} onError={() => setFailed(url)} style={[box, { backgroundColor: c.chip }]} />;
  return <View accessible={!!name} accessibilityRole="image" accessibilityLabel={name} style={[box, { backgroundColor: c.accent, alignItems: "center", justifyContent: "center" }]}><Text style={{ color: c.accentFg, fontSize: size * 0.4, fontWeight: "700" }}>{initials(name) || "?"}</Text></View>;
}

function QR({ n, host }: P) {
  const value = show(host.state.value(n, "value")), size = Math.min(640, num(n.component.size, 180));
  const d = useMemo(() => { const qr = value ? qrCode(value) : undefined; return qr ? qrPath(qr, size) : undefined; }, [value, size]);
  if (!d) return <Placeholder text={value ? t("Too long for a QR code") : t("Nothing to show")} height={size} />;
  // Dark on white whatever the theme: that is what cameras read.
  return <View accessible accessibilityRole="image" accessibilityLabel={a11y(n, host) ?? t("QR code: {text}", { text: value.length > 80 ? `${value.slice(0, 80)}…` : value })} style={{ width: size, height: size, backgroundColor: "#fff", borderRadius: 6, overflow: "hidden" }}><Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}><Path d={d} fill="#000" /></Svg></View>;
}

function Rating({ n, host }: P) {
  const c = useColors(), max = Math.max(1, Math.min(10, Math.round(num(n.component.max, 5)))), value = num(host.state.value(n, "value"), 0), label = show(host.state.value(n, "label"));
  const fixed = n.component.action === undefined && !isObj(n.component.value);
  return <Field label={label}><View accessible accessibilityRole="adjustable" accessibilityLabel={label || a11y(n, host)} accessibilityValue={{ min: 0, max, now: value }} accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
    onAccessibilityAction={(e) => { if (!fixed) change(host, n, Math.max(0, Math.min(max, value + (e.nativeEvent.actionName === "increment" ? 1 : -1)))); }} style={{ flexDirection: "row", gap: 2 }}>
    {Array.from({ length: max }, (_, i) => <Pressable key={i} disabled={fixed} hitSlop={4} onPress={() => change(host, n, value === i + 1 ? 0 : i + 1)}>
      <Svg width={30} height={30} viewBox="0 0 30 30"><Path d={starPath(15, 15, 13)} fill={i < Math.round(value) ? c.warn : "none"} stroke={i < Math.round(value) ? c.warn : c.muted} strokeWidth={1.5} strokeLinejoin="round" /></Svg></Pressable>)}
  </View></Field>;
}

function DateRange({ n, host }: P) {
  const c = useColors(), label = show(host.state.value(n, "label"));
  const start = show(host.state.value(n, "start")).slice(0, 10), end = show(host.state.value(n, "end")).slice(0, 10);
  const set = (prop: "start" | "end", day: string) => {
    const at = host.write(n, prop, day), now = { start: prop === "start" ? day : start, end: prop === "end" ? day : end };
    // Sent once both ends are there and in order.
    if (n.component.action !== undefined && rangeReady(now)) void host.act(n, n.component.action, { ...now, value: now }, at !== undefined ? { revert: at } : {});
  };
  return <Field label={label}><View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
    <View style={{ flexGrow: 1 }}><DateButton kind="date" raw={start} label={t("Start date")} {...(end ? { max: end } : {})} onPick={(d) => set("start", d)} /></View>
    <Text style={{ color: c.muted }}>–</Text>
    <View style={{ flexGrow: 1 }}><DateButton kind="date" raw={end} label={t("End date")} {...(start ? { min: start } : {})} onPick={(d) => set("end", d)} /></View>
  </View></Field>;
}

const RING = 200, RING_STROKE = 26;
function ColorPicker({ n, host }: P) {
  const c = useColors(), o = n.component, raw = show(host.state.value(n, "value")), value = isHex(raw) ? raw.toLowerCase() : "#ffffff", label = show(host.state.value(n, "label"));
  // The hue is kept apart: white and black have none, and would lose the ring's place.
  const [hue, setHue] = useState(() => hexToHsv(value).h);
  const hsv = hexToHsv(value), h = hsv.s === 0 ? hue : hsv.h;
  const at = useRef<string | undefined>(undefined), last = useRef(value);
  const ring = useMemo(() => hueRing(RING, RING_STROKE, 48), []);
  const show_ = (hex: string) => { last.current = hex; at.current = host.write(n, "value", hex); };
  const send = () => { if (o.action !== undefined) void host.act(n, o.action, { value: last.current }, at.current !== undefined ? { revert: at.current } : {}); };
  const toHue = (x: number, y: number) => { const nh = hueAt(x, y, RING); setHue(nh); show_(hsvToHex({ h: nh, s: hsv.s === 0 ? 1 : hsv.s, v: hsv.v === 0 ? 1 : hsv.v })); };
  const drag = useDrag(host, { start: toHue, move: toHue, end: send });
  const knob = { x: RING / 2 + (RING / 2 - RING_STROKE / 2) * Math.sin((h * Math.PI) / 180), y: RING / 2 - (RING / 2 - RING_STROKE / 2) * Math.cos((h * Math.PI) / 180) };
  const swatches = Array.isArray(o.swatches) ? o.swatches.filter(isHex).slice(0, 24) : [];
  const line = (name: string, now: number, make: (x: number) => string) => <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    <Text style={{ color: c.muted, fontSize: 13, width: 84 }}>{name}</Text>
    <View style={{ flex: 1 }}><BarSlider host={host} min={0} max={1} step={0.01} value={now} label={name} onMove={(x) => show_(make(x))} onDone={(x) => { show_(make(x)); send(); }} /></View></View>;
  return <Field label={label}><View style={{ gap: 8 }}>
    <View style={{ alignItems: "center" }}>
      <View {...drag} accessible accessibilityRole="adjustable" accessibilityLabel={label || a11y(n, host) || t("Colour")} accessibilityValue={{ text: value }} style={{ width: RING, height: RING }}>
        <View pointerEvents="none"><Svg width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`}>
          {ring.map((p) => <Path key={p.hue} d={p.d} stroke={p.color} strokeWidth={RING_STROKE} fill="none" />)}
          <Circle cx={RING / 2} cy={RING / 2} r={RING / 2 - RING_STROKE - 12} fill={value} stroke={c.line} strokeWidth={1} />
          <Circle cx={knob.x} cy={knob.y} r={RING_STROKE / 2 - 2} fill="none" stroke="#fff" strokeWidth={3} /><Circle cx={knob.x} cy={knob.y} r={RING_STROKE / 2} fill="none" stroke="#0006" strokeWidth={1} />
        </Svg></View>
      </View>
    </View>
    {line(t("Brightness"), hsv.v, (x) => hsvToHex({ h, s: hsv.s, v: x }))}
    {line(t("Saturation"), hsv.s, (x) => hsvToHex({ h, s: x, v: hsv.v }))}
    {swatches.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{swatches.map((hex) => <Pressable key={hex} accessibilityRole="button" accessibilityLabel={hex} accessibilityState={{ selected: hex.toLowerCase() === value }}
      onPress={() => { setHue(hexToHsv(hex).h); show_(hex.toLowerCase()); send(); }} style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: hex, borderWidth: hex.toLowerCase() === value ? 3 : 1, borderColor: hex.toLowerCase() === value ? c.accent : c.line }} />)}</View> : null}
  </View></Field>;
}

function FilePicker({ n, host }: P) {
  const c = useColors(), tile = useTile(), o = n.component, label = show(host.state.value(n, "label")), camera = o.source === "camera";
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ name: string; ok: boolean }>();
  const choose = async (): Promise<{ uri: string; name: string } | undefined> => {
    if (camera) {
      const p = await ImagePicker.requestCameraPermissionsAsync();
      if (!p.granted) throw new Error(t("The camera is not allowed for this app. Allow it in the phone's settings."));
      const r = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.85 });
      const a = r.canceled ? undefined : r.assets[0];
      return a ? { uri: a.uri, name: fileName(a.fileName, a.uri) } : undefined;
    }
    const r = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, ...(typeof o.accept === "string" && o.accept.trim() ? { type: o.accept.split(",").map((x) => x.trim()).filter((x) => x.includes("/")) } : {}) });
    const a = r.canceled ? undefined : r.assets[0];
    return a ? { uri: a.uri, name: fileName(a.name, a.uri) } : undefined;
  };
  const go = async () => {
    setBusy(true);
    try {
      const f = await choose();
      if (!f) return;
      setSent(undefined);
      const file = await host.upload(f.uri, f.name);
      setSent({ name: f.name, ok: await host.act(n, o.action, { value: file }) });
    } catch (e) { host.toast(e instanceof Error ? e.message : String(e), "error"); } finally { setBusy(false); }
  };
  return <View style={{ gap: 4, alignSelf: "flex-start" }}>
    <Pressable accessibilityRole="button" accessibilityState={{ busy }} disabled={busy} onPress={() => void go()} android_ripple={{ color: c.line }} style={[s.button, { backgroundColor: tile, opacity: busy ? 0.6 : 1 }]}>
      <Icon name={camera ? "camera" : "attachFile"} size={20} color={c.fg} /><Text style={{ color: c.fg, fontSize: 15 }}>{label || (camera ? t("Take a photo") : t("Choose a file"))}</Text></Pressable>
    {sent ? <Text accessibilityLiveRegion="polite" numberOfLines={1} style={{ color: sent.ok ? c.muted : c.danger, fontSize: 13 }}>{sent.ok ? t("{name} sent", { name: sent.name }) : t("{name} was not sent", { name: sent.name })}</Text> : null}
  </View>;
}

const firstWeekday = (): number => { try { const l = new Intl.Locale(locale) as Intl.Locale & { weekInfo?: { firstDay?: number }; getWeekInfo?: () => { firstDay?: number } }; const d = (l.getWeekInfo?.() ?? l.weekInfo)?.firstDay; return typeof d === "number" ? d % 7 : 1; } catch { return 1; } };
function Calendar({ n, host }: P) {
  const c = useColors(), o = n.component, bound = monthOf(host.state.value(n, "month")), now = new Date();
  const [own, setOwn] = useState(() => ({ year: now.getFullYear(), month: now.getMonth() + 1 }));
  const m = bound ?? own, start = useMemo(firstWeekday, []);
  const weeks = calendarWeeks(m.year, m.month, start), marks = calendarMarks(host.state.value(n, "marks")), today = dayKey(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const title = new Date(m.year, m.month - 1, 1).toLocaleDateString(locale, { year: "numeric", month: "long" });
  const dayName = (wd: number) => new Date(2023, 0, 1 + wd).toLocaleDateString(locale, { weekday: "narrow" }); // 1 January 2023 was a Sunday
  const move = (by: number) => { const to = addMonths(m.year, m.month, by); setOwn(to); host.write(n, "month", monthKey(to.year, to.month)); };
  const arrow = (by: number, name: string, icon: string) => <Pressable accessibilityRole="button" accessibilityLabel={name} hitSlop={10} onPress={() => move(by)} style={{ padding: 6 }}><Icon name={icon} color={c.fg} /></Pressable>;
  return <View style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>{arrow(-1, t("Previous month"), "chevronLeft")}<Text accessibilityRole="header" style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{title}</Text>{arrow(1, t("Next month"), "chevronRight")}</View>
    <View style={{ flexDirection: "row" }}>{weekdayOrder(start).map((wd) => <Text key={wd} style={{ flex: 1, textAlign: "center", color: c.muted, fontSize: 12 }}>{dayName(wd)}</Text>)}</View>
    {weeks.map((week, i) => <View key={i} style={{ flexDirection: "row" }}>{week.map((d) => {
      const mark = marks.get(d.date), col = mark ? toneColor(mark.tone === "neutral" || !mark.tone ? "info" : toneOf(mark.tone), c) : undefined;
      return <Pressable key={d.date} accessibilityRole="button" accessibilityLabel={mark?.label ? `${d.date}: ${mark.label}` : d.date} disabled={o.action === undefined} onPress={() => void host.act(n, o.action, { date: d.date, value: d.date })}
        style={{ flex: 1, alignItems: "center", paddingVertical: 4, minHeight: 44, opacity: d.inMonth ? 1 : 0.35 }}>
        <View style={[{ width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center" }, d.date === today ? { borderWidth: 1.5, borderColor: c.accent } : null]}><Text style={{ color: c.fg, fontSize: 14 }}>{d.day}</Text></View>
        {mark ? (mark.count > 1 ? <View style={{ minWidth: 14, height: 12, borderRadius: 6, paddingHorizontal: 3, backgroundColor: col, alignItems: "center", justifyContent: "center" }}><Text style={{ color: c.card, fontSize: 9, lineHeight: 12 }}>{mark.count}</Text></View> : <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: col }} />) : null}
      </Pressable>;
    })}</View>)}
  </View>;
}

function MapBox({ n, host }: P) {
  const c = useColors(), o = n.component, height = Math.min(900, num(o.height, 280));
  const [width, onLayout] = useWidth();
  const input = { center: host.state.value(n, "center"), zoom: host.state.value(n, "zoom"), markers: host.state.value(n, "markers"), route: host.state.value(n, "route") };
  // Where the person moved the map to; until then (and again when the data changes) it is where the app says.
  const [moved, setMoved] = useState<{ center: LatLon; zoom: number }>();
  const key = JSON.stringify(input);
  useEffect(() => { setMoved(undefined); }, [key]);
  const base = useMemo(() => mapView(input, Math.max(1, width), height), [key, width, height]);
  const [drag, setDrag] = useState<{ dx: number; dy: number }>();
  const from = moved ?? { center: base.center, zoom: base.zoom };
  const center = drag ? mapPan(from.center, from.zoom, drag.dx, drag.dy) : from.center;
  const view = useMemo(() => mapView({ ...input, center, zoom: from.zoom }, Math.max(1, width), height), [key, center.lat, center.lon, from.zoom, width, height]);
  const hit = (x: number, y: number) => view.markers.slice().reverse().find((m) => Math.abs(m.x - x) <= 18 && y <= m.y + 6 && y >= m.y - 34);
  const pan = useDrag(host, {
    move: (_x, _y, dx, dy) => setDrag({ dx, dy }),
    end: (didMove, x, y) => {
      setDrag((d) => { if (d && didMove) setMoved({ center: mapPan(from.center, from.zoom, d.dx, d.dy), zoom: from.zoom }); return undefined; });
      const m = didMove || x < 0 ? undefined : hit(x, y);
      if (m && o.action !== undefined) void host.act(n, o.action, { id: m.id, label: m.label, lat: m.lat, lon: m.lon, index: m.index, value: m.id });
    },
  });
  const agent = tileAgent(pkg.version), tiles = host.tiles.url || OSM_TILES;
  const zoom = (by: number) => setMoved({ center, zoom: zoomBy(from.zoom, by) });
  const round = (text: string, name: string, onPress: () => void) => <Pressable accessibilityRole="button" accessibilityLabel={name} onPress={onPress} style={[s.mapButton, { backgroundColor: c.card, borderColor: c.line }]}><Text style={{ color: c.fg, fontSize: 20, lineHeight: 22 }}>{text}</Text></Pressable>;
  return <View onLayout={onLayout} style={{ gap: 4 }}>
    <View style={{ height, borderRadius: 8, overflow: "hidden", backgroundColor: c.chip }}>
      {width > 0 ? <>
        <View {...pan} accessible accessibilityRole="image" accessibilityLabel={a11y(n, host) ?? t("Map")} style={StyleSheet.absoluteFill}>
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {view.tiles.map((tile) => <Image key={`${tile.z}/${tile.x}/${tile.y}/${tile.left}`} accessible={false} fadeDuration={0} source={{ uri: tileUrl(tiles, tile), headers: { "User-Agent": agent } }} style={{ position: "absolute", left: tile.left, top: tile.top, width: TILE, height: TILE }} />)}
            <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
              {view.route ? <Path d={view.route} fill="none" stroke={c.accent} strokeWidth={4} strokeLinejoin="round" strokeLinecap="round" opacity={0.85} /> : null}
              {view.markers.map((m) => <G key={m.index}><Path d={pinPath(m.x, m.y)} fill={m.tone === "neutral" ? "#475569" : toneColor(toneOf(m.tone), c)} stroke="#fff" strokeWidth={1.5} /><Circle cx={m.x} cy={m.y - 18} r={3.2} fill="#fff" /></G>)}
            </Svg>
            {view.markers.filter((m) => m.label).map((m) => <Text key={m.index} numberOfLines={1} style={[s.pinLabel, { left: m.x + 12, top: m.y - 28 }]}>{m.label}</Text>)}
          </View>
        </View>
        <View style={{ position: "absolute", right: 8, top: 8, gap: 6 }}>{round("+", t("Zoom in"), () => zoom(1))}{round("−", t("Zoom out"), () => zoom(-1))}</View>
        <Text style={s.credit}>{host.tiles.credit || OSM_CREDIT}</Text>
      </> : null}
    </View>
    <Pressable accessibilityRole="link" onPress={() => { const m = view.markers[0]; void Linking.openURL(mapsLink(m ?? center, m?.label)).catch(() => host.toast(t("No app on this phone opens a map."), "error")); }} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
      <Text style={{ color: c.accent, fontSize: 14 }}>{t("Open in a maps app")}</Text></Pressable>
  </View>;
}

const s = StyleSheet.create({
  card: { borderRadius: LOOK.cardRadius, padding: LOOK.cardPadding, gap: 12, flexGrow: 1 },
  raised: { elevation: 3, shadowColor: "#00000066" },
  innerCard: { borderRadius: LOOK.innerRadius, padding: 12, gap: 10, flexGrow: 1 },
  placeholder: { borderWidth: 1, borderStyle: "dashed", borderRadius: 6, padding: 10, alignItems: "center", justifyContent: "center" },
  button: { minHeight: 44, paddingHorizontal: 16, paddingVertical: 8, borderRadius: LOOK.buttonRadius, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, overflow: "hidden" },
  key: { minHeight: 76, paddingHorizontal: 10, paddingVertical: 14, borderRadius: 16, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  roundBig: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  swatch: { width: 34, height: 34, borderRadius: 17, overflow: "hidden" },
  pad: { width: 196, height: 196, borderRadius: 98, padding: 10, flexDirection: "row", flexWrap: "wrap", alignSelf: "center", marginVertical: 4 },
  padCell: { width: "33.333%", height: "33.333%", alignItems: "center", justifyContent: "center" },
  padKey: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  padOk: { width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  pill: { paddingHorizontal: 14, minHeight: 36, borderRadius: 18, justifyContent: "center" },
  number: { flexDirection: "row", alignItems: "center", gap: 2, alignSelf: "flex-start", borderRadius: 22, padding: 4 },
  trend: { flexDirection: "row", alignItems: "center", gap: 2, alignSelf: "flex-start", borderRadius: 10, paddingRight: 8, paddingVertical: 2, maxWidth: "100%" },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 16, minHeight: 44 },
  check: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 40 },
  box: { width: 22, height: 22, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  chip: { borderRadius: 18, paddingHorizontal: 12, paddingVertical: 7, minHeight: 36, justifyContent: "center" },
  step: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center", elevation: 1 },
  badge: { borderRadius: 10, paddingHorizontal: 10, paddingVertical: 2, alignSelf: "flex-start" },
  summary: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 12, minHeight: 44 },
  back: { flex: 1, backgroundColor: "#0008", justifyContent: "center", padding: 20 },
  sheet: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, maxHeight: "85%" },
  banner: { flexDirection: "row", gap: 10, borderLeftWidth: 4, borderRadius: 14, padding: 12, alignItems: "flex-start" },
  cell: { flex: 1, paddingHorizontal: 6, paddingVertical: 8, justifyContent: "center", minHeight: 40 },
  tile: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44 },
  round: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  mapButton: { width: 40, height: 40, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  pinLabel: { position: "absolute", fontSize: 12, color: "#111", backgroundColor: "#fffc", paddingHorizontal: 4, borderRadius: 4, maxWidth: 160, overflow: "hidden" },
  credit: { position: "absolute", right: 0, bottom: 0, fontSize: 10, color: "#333", backgroundColor: "#fffc", paddingHorizontal: 4, paddingVertical: 1 },
});

// ---- Canvas (design §4.10): the scene as react-native-svg's elements; what a touch is on comes from the shared module.

const SVG_ELS: Record<SvgEl["el"], ComponentType<any>> = { G, Path, Text: SvgText, Image: SvgImage, LinearGradient, RadialGradient, ClipPath, Stop };
function svgEl(e: SvgEl, key: string | number): ReactElement {
  return createElement(SVG_ELS[e.el], { ...e.props, key }, e.text !== undefined ? e.text : e.kids?.map((k, i) => svgEl(k, i)));
}
/** Pictures a canvas shows, on this phone: react-native-svg takes an address without the token the daemon asks
 *  for, so the daemon's are fetched into the cache first. href → file, "" while it is on its way or has failed. */
const CANVAS_PICTURES = new Pictures<string>();
function useCanvasPictures(host: AppHost, hrefs: string[]): (href: string) => string | undefined {
  const [, loaded] = useState(0);
  // Told when any picture has arrived: another canvas may have asked for the one this one shows.
  useEffect(() => CANVAS_PICTURES.watch(() => loaded((x) => x + 1)), []);
  useEffect(() => {
    for (const href of hrefs) {
      const src = host.source("image", href);
      if (!src || !src.headers) continue;
      CANVAS_PICTURES.get(src.uri, async () => {
        const file = new File(Paths.cache, pictureName(src.uri));
        if (file.exists) file.delete();
        return (await File.downloadFileAsync(src.uri, file, { headers: src.headers! })).uri;
      });
    }
  }, [hrefs.join("\n")]);
  return (href) => { const src = host.source("image", href); return !src ? undefined : src.headers ? CANVAS_PICTURES.peek(src.uri) : src.uri; };
}

/** One part of a scene, a picture of its own on top of the parts before it. react-native-svg paints a whole `Svg`
 *  again when anything in it changes, so a scene in parts paints only the part a moving node is in. */
const CanvasLayer = memo(function CanvasLayer({ els, defs, width, height, viewBox }: { els: ReactElement[]; defs: ReactElement[]; width: number; height: number; viewBox: string }) {
  return <View pointerEvents="none" style={StyleSheet.absoluteFill}>
    <Svg width={width} height={height} viewBox={viewBox}>
      {defs.length ? <Defs>{defs}</Defs> : null}
      {els}
    </Svg>
  </View>;
}, (a, b) => a.defs === b.defs && a.width === b.width && a.height === b.height && a.viewBox === b.viewBox && a.els.length === b.els.length && a.els.every((e, i) => e === b.els[i]));

/** A chart (design §4.11): its spec worked out into a Canvas's nodes. The mark that was touched says what it
 *  stands for; a touch on it again, or next to it, puts that away. */
function VegaChartBox({ n, host }: P) {
  const [active, setActive] = useState<string | null>(null);
  const spec = host.state.value(n, "spec"), height = host.state.value(n, "height"), key = JSON.stringify([spec, height]);
  const chart = useMemo(() => vegaChart(spec, { height, active }), [key, active]);
  return <CanvasBox n={n} host={host} drawn={{ component: vegaCanvas(chart), nodes: chart.nodes as Json, label: chart.label, tap: (target) => setActive((old) => vegaTap(chart, old, target)) }} />;
}
/** What a view of a Canvas draws when it is not a Canvas component's own nodes: a chart's. */
interface Drawn { component: Obj; nodes: Json; label: string; tap(target: string | null): void }

function CanvasBox({ n, host, drawn }: P & { drawn?: Drawn }) {
  const c = useColors(), ink = useContext(Ink) ?? c.fg, o = drawn ? drawn.component : n.component, [room, onLayout] = useWidth(), win = useWindowDimensions();
  const palette = useMemo<Palette>(() => ({ fg: ink, neutral: toneColor("neutral", c), info: toneColor("info", c), success: toneColor("success", c), warning: toneColor("warning", c), error: toneColor("error", c) }), [ink, c]);
  const input = { viewBox: o.viewBox, nodes: drawn ? drawn.nodes : host.state.value(n, "nodes"), defs: o.defs }, key = JSON.stringify(input);
  const scene = useMemo(() => canvasScene(input, palette), [key, palette]);
  const box = viewBoxOf(o.viewBox) ?? [0, 0, 100, 100], size = canvasSize(box, room || 1, o.width, Math.round(win.height * 0.8));
  const tween = useRef(new Tween()), frame = useRef(0), [, tick] = useState(0), last = useRef<unknown>(undefined);
  const gesture = useRef(new Gesture()), gate = useRef(new DragGate()), long = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), from = useRef({ px: 0, py: 0, x: 0, y: 0 });
  const live = useRef({ n, host, scene, size, drawn });
  live.current = { n, host, scene, size, drawn };
  // A new scene: there at once, or over the transition's time from what was showing.
  if (last.current !== scene) { last.current = scene; tween.current.set(scene, transitionOf(o.transition), Date.now()); }
  const now = Date.now(), shown = tween.current.frame(now) ?? scene, moving = tween.current.moving(now);
  useEffect(() => { if (!moving) return; frame.current = requestAnimationFrame(() => tick((x) => x + 1)); return () => cancelAnimationFrame(frame.current); });
  useEffect(() => () => { clearTimeout(long.current); if (gesture.current.active) host.hold(false); }, []);
  const picture = useCanvasPictures(host, useMemo(() => sceneImages(scene), [scene]));

  // An element is made again only when its node changed: a finger moving one piece leaves the others as they are.
  const made = useRef(new Map<string, ReactElement>());
  const els = useMemo(() => {
    const next = new Map<string, ReactElement>(), out: ReactElement[] = [], ids = new Set<string>();
    shown.nodes.forEach((node, i) => {
      const spec = nodeEl(node, picture);
      if (!spec) return;
      // A node with an id keeps its view when the list around it changes.
      const own = node.id !== undefined && !ids.has(node.id), k = own ? `#${node.id}` : String(i), at = `${k}|${JSON.stringify(spec)}`;
      if (own) ids.add(node.id!);
      const el = made.current.get(at) ?? svgEl(spec, k);
      next.set(at, el);
      out.push(el);
    });
    made.current = next;
    return canvasLayers(out);
  }, [shown, picture]);
  const defs = useMemo(() => defEls(scene).map((d, i) => svgEl(d, i)), [scene]);

  const bound = isObj(o.pointer) && typeof o.pointer["@path"] === "string";
  const drags = bound || o.onDragStart !== undefined || o.onDrag !== undefined || o.onDragEnd !== undefined, any = drags || o.onTap !== undefined || o.onLongPress !== undefined;
  const run = (step: GestureStep | undefined): void => {
    if (!step) return;
    const { n: node, host: h, drawn: own } = live.current, oo = node.component;
    if (own) { if (step.events.includes("onTap")) own.tap(step.pointer.target); return; }
    if (isObj(oo.pointer) && typeof oo.pointer["@path"] === "string") h.write(node, "pointer", step.pointer);
    for (const name of step.events as CanvasEvent[]) {
      const action = oo[name];
      if (action === undefined) continue;
      // What only changes this screen runs every time; what goes to the daemon while dragging is held to a pace.
      if (name === "onDrag" && !isLocalAction(action)) { if (gate.current.pass(Date.now())) void h.act(node, action, pointerParams(step.pointer)).finally(() => gate.current.done()); }
      else void h.act(node, action, pointerParams(step.pointer));
    }
  };
  const at = (e: GestureResponderEvent) => { const s = live.current.size; return toViewBox(box, s.width, s.height, from.current.x + e.nativeEvent.pageX - from.current.px, from.current.y + e.nativeEvent.pageY - from.current.py); };
  const end = (step: GestureStep | undefined): void => { clearTimeout(long.current); if (drags) host.hold(false); run(step); };
  const touch = any ? {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => drags,
    // A canvas that is only tapped lets the page scroll over it; one that is dragged on keeps the finger.
    onResponderTerminationRequest: () => !drags,
    onResponderGrant: (e: GestureResponderEvent) => {
      from.current = { px: e.nativeEvent.pageX, py: e.nativeEvent.pageY, x: e.nativeEvent.locationX, y: e.nativeEvent.locationY };
      if (drags) host.hold(true);
      const p = at(e);
      run(gesture.current.down(p.x, p.y, hitTest(live.current.scene, p.x, p.y)));
      clearTimeout(long.current);
      long.current = setTimeout(() => run(gesture.current.long()), LONG_PRESS_MS);
      return drags;
    },
    onResponderMove: (e: GestureResponderEvent) => { const p = at(e); run(gesture.current.move(p.x, p.y, DRAG_SLOP / p.scale)); },
    onResponderRelease: (e: GestureResponderEvent) => { const p = at(e); end(gesture.current.up(p.x, p.y)); },
    onResponderTerminate: () => end(gesture.current.cancel()),
  } : {};
  const label = a11y(n, host) ?? drawn?.label;
  return <View onLayout={onLayout} style={{ alignSelf: "stretch", alignItems: "center" }}>
    {room > 0 ? <View {...touch} accessible accessibilityRole="image" accessibilityLabel={label} style={{ width: size.width, height: size.height }}>
      {els.map((layer, i) => <CanvasLayer key={i} els={layer} defs={defs} width={size.width} height={size.height} viewBox={box.join(" ")} />)}
    </View> : null}
  </View>;
}
