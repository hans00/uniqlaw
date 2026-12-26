// A Canvas's scene as the elements react-native-svg draws (docs/design/apps.md §4.10). What the scene is, and what
// a point of it is on, is the shared module's; this file only says which element a node is and with which
// properties, as plain data, so that it can be tested without a phone. app-render.tsx makes the elements of it.
import { cssColor, matrixOf, pathString, type Paint, type Scene, type SceneNode, type Style } from "../../../packages/console/src/app/apps-canvas.ts";

/** One element: its kind (react-native-svg's component of that name), its properties, what is in it. */
export interface SvgEl { el: "G" | "Path" | "Text" | "Image" | "LinearGradient" | "RadialGradient" | "ClipPath" | "Stop"; props: Record<string, string | number | number[] | { uri: string }>; kids?: SvgEl[]; text?: string }

function paint(out: SvgEl["props"], name: "fill" | "stroke", p: Paint, opacity: number): void {
  if (p === null) { out[name] = "none"; return; }
  if (typeof p === "string") { out[name] = `url(#${p})`; if (opacity < 1) out[`${name}Opacity`] = opacity; return; }
  out[name] = cssColor([p[0], p[1], p[2], 1]);
  if (p[3] * opacity < 1) out[`${name}Opacity`] = Math.round(p[3] * opacity * 1000) / 1000;
}
function style(out: SvgEl["props"], n: Style): void {
  paint(out, "fill", n.fill, n.fillOpacity);
  if (n.rule === "evenodd") out.fillRule = "evenodd";
  if (n.stroke === null || !(n.strokeWidth > 0)) return;
  paint(out, "stroke", n.stroke, n.strokeOpacity);
  out.strokeWidth = n.strokeWidth;
  if (n.cap !== "butt") out.strokeLinecap = n.cap;
  if (n.join !== "miter") out.strokeLinejoin = n.join; else if (n.miter !== 4) out.strokeMiterlimit = n.miter;
  if (n.dash.length) { out.strokeDasharray = n.dash; if (n.dashOffset) out.strokeDashoffset = n.dashOffset; }
}
function common(n: SceneNode): SvgEl["props"] {
  const out: SvgEl["props"] = {};
  // As a matrix: the numbers the shared module works with, not a text another parser reads its own way.
  if (n.tf.length) out.transform = matrixOf(n.tf).map((v) => Math.round(v * 1e6) / 1e6);
  if (n.opacity < 1) out.opacity = n.opacity;
  if (n.clip) out.clipPath = `url(#${n.clip})`;
  return out;
}

/** One node. `image`: where a picture is on this phone, or undefined while it is not here yet (it is left out). */
export function nodeEl(n: SceneNode, image: (href: string) => string | undefined): SvgEl | undefined {
  const props = common(n);
  if (n.type === "g") return { el: "G", props, kids: n.children.map((k) => nodeEl(k, image)).filter((k): k is SvgEl => k !== undefined) };
  if (n.type === "image") {
    const uri = image(n.href);
    if (!uri || !(n.width > 0) || !(n.height > 0)) return undefined;
    return { el: "Image", props: { ...props, x: n.x, y: n.y, width: n.width, height: n.height, preserveAspectRatio: n.fit === "none" ? "none" : n.fit === "slice" ? "xMidYMid slice" : "xMidYMid meet", href: { uri } } };
  }
  style(props, n);
  if (n.type === "text") return { el: "Text", props: { ...props, x: n.x, y: n.y, fontSize: n.size, fontWeight: String(Math.round(n.weight / 100) * 100), textAnchor: n.anchor }, text: n.text };
  return n.d.ops ? { el: "Path", props: { ...props, d: pathString(n.d) } } : undefined;
}

/** The scene's gradients and clip paths, for the Svg's Defs. */
export function defEls(scene: Scene): SvgEl[] {
  const out: SvgEl[] = [];
  for (const [id, g] of Object.entries(scene.gradients)) {
    const kids: SvgEl[] = g.stops.map((s) => ({ el: "Stop", props: { offset: s.offset, stopColor: cssColor([s.color[0], s.color[1], s.color[2], 1]), stopOpacity: s.color[3] } }));
    out.push(g.type === "linear" ? { el: "LinearGradient", props: { id, gradientUnits: "userSpaceOnUse", x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2 }, kids }
      : { el: "RadialGradient", props: { id, gradientUnits: "userSpaceOnUse", cx: g.cx, cy: g.cy, r: g.r, fx: g.fx, fy: g.fy }, kids });
  }
  for (const [id, c] of Object.entries(scene.clips)) out.push({ el: "ClipPath", props: { id }, kids: [{ el: "Path", props: { d: pathString(c.d), ...(c.tf.length ? { transform: matrixOf(c.tf) } : {}), ...(c.rule === "evenodd" ? { clipRule: "evenodd" } : {}) } }] });
  return out;
}

/** The name a picture of a canvas is kept under on this phone: the same picture, the same name. */
export function pictureName(uri: string): string {
  let a = 0x811c9dc5, b = 0x1000193;
  for (let i = 0; i < uri.length; i++) { a = Math.imul(a ^ uri.charCodeAt(i), 0x01000193) >>> 0; b = Math.imul(b + uri.charCodeAt(i), 0x85ebca6b) >>> 0; }
  return `canvas-${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

/** A scene's top nodes in a few parts, in order: each part is drawn as a picture of its own (see `CanvasLayer`), so
 *  the parts a change is not in are not painted again. Few parts, since each one is a picture as large as the canvas. */
export function canvasLayers<T>(items: T[], most = 8, least = 24): T[][] {
  const size = Math.max(least, Math.ceil(items.length / most)), out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
