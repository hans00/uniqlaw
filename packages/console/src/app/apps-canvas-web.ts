// A Canvas's scene painted on a browser's 2D context (docs/design/apps.md §4.10). What the scene is, and what a
// point of it is on, is apps-canvas.ts; this file only paints.
import { matrixOf, textBox, tracePath, type Gradient, type Paint, type PathSink, type Rgba, type Scene, type SceneNode, type Style } from "./apps-canvas.ts";

/** What of CanvasRenderingContext2D is used: a test paints on a recorder with these. */
export interface Ctx2D extends PathSink {
  save(): void; restore(): void; beginPath(): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  getTransform(): { a: number; b: number; c: number; d: number; e: number; f: number };
  clip(rule?: "nonzero" | "evenodd"): void; fill(rule?: "nonzero" | "evenodd"): void; stroke(): void;
  rect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void; strokeText(text: string, x: number, y: number): void;
  setLineDash(d: number[]): void;
  createLinearGradient(x1: number, y1: number, x2: number, y2: number): { addColorStop(offset: number, color: string): void };
  createRadialGradient(x1: number, y1: number, r1: number, x2: number, y2: number, r2: number): { addColorStop(offset: number, color: string): void };
  drawImage(image: unknown, x: number, y: number, w: number, h: number): void;
  globalAlpha: number; fillStyle: unknown; strokeStyle: unknown; lineWidth: number; lineCap: string; lineJoin: string; miterLimit: number; lineDashOffset: number;
  font: string; textAlign: string; textBaseline: string;
}
export interface PaintOptions {
  /** The canvas's size in its own pixels, and how many of them a CSS pixel is. */
  width: number; height: number; ratio: number;
  font: string;
  /** A picture that is loaded, with its own size; undefined while it is not. */
  image(href: string): { source: unknown; width: number; height: number } | undefined;
  /** Another surface of the same size to paint a see-through group on (it is painted there whole, then laid over
   *  as one, as SVG does); without, such a group's children are each made see-through. */
  layer?(): { ctx: Ctx2D; source: unknown } | undefined;
}

const rgba = (c: Rgba, alpha: number): string => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.round(c[3] * alpha * 1000) / 1000})`;

/** Paint the scene: cleared, then every node in order, the viewBox as large as fits, in the middle. */
export function paintScene(ctx: Ctx2D, scene: Scene, o: PaintOptions): void {
  const [vx, vy, vw, vh] = scene.viewBox, scale = Math.min(o.width / vw, o.height / vh);
  const base: [number, number, number, number, number, number] = [scale, 0, 0, scale, (o.width - vw * scale) / 2 - vx * scale, (o.height - vh * scale) / 2 - vy * scale];
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, o.width, o.height);
  ctx.setTransform(...base);
  ctx.save();
  ctx.beginPath(); ctx.rect(vx, vy, vw, vh); ctx.clip();
  for (const n of scene.nodes) paintNode(ctx, scene, n, o, 1);
  ctx.restore();
}

function gradient(ctx: Ctx2D, g: Gradient, alpha: number): unknown {
  const out = g.type === "linear" ? ctx.createLinearGradient(g.x1, g.y1, g.x2, g.y2) : ctx.createRadialGradient(g.fx, g.fy, 0, g.cx, g.cy, g.r);
  for (const s of g.stops) out.addColorStop(s.offset, rgba(s.color, alpha));
  return out;
}
function paintOf(ctx: Ctx2D, scene: Scene, p: Paint, alpha: number): unknown {
  if (p === null) return undefined;
  if (typeof p === "string") { const g = scene.gradients[p]; return g ? gradient(ctx, g, alpha) : undefined; }
  return rgba(p, alpha);
}
function strokeStyle(ctx: Ctx2D, s: Style): void {
  ctx.lineWidth = s.strokeWidth; ctx.lineCap = s.cap; ctx.lineJoin = s.join; ctx.miterLimit = s.miter;
  ctx.setLineDash(s.dash); ctx.lineDashOffset = s.dashOffset;
}

function paintNode(ctx: Ctx2D, scene: Scene, n: SceneNode, o: PaintOptions, alpha: number): void {
  if (n.opacity <= 0) return;
  ctx.save();
  if (n.tf.length) ctx.transform(...matrixOf(n.tf));
  const clip = n.clip ? scene.clips[n.clip] : undefined;
  if (clip) {
    // The outline is laid down under the clip's own transform; the cut itself has none.
    const m = ctx.getTransform();
    if (clip.tf.length) ctx.transform(...matrixOf(clip.tf));
    ctx.beginPath(); tracePath(clip.d, ctx);
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.clip(clip.rule);
  }
  // SVG's opacity is of the node as a whole: what overlaps inside it (a group's children, a shape's fill under
  // its own line) must not show through itself.
  const whole = n.opacity < 1 && (n.type === "g" ? n.children.length > 1 || (n.children[0]?.type === "g") : n.type !== "image" && n.fill !== null && n.stroke !== null && n.strokeWidth > 0);
  const layer = whole ? o.layer?.() : undefined;
  if (layer) {
    const m = ctx.getTransform();
    layer.ctx.setTransform(1, 0, 0, 1, 0, 0);
    layer.ctx.clearRect(0, 0, o.width, o.height);
    layer.ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    paintInner(layer.ctx, scene, n, { ...o, layer: () => undefined }, 1);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha * n.opacity;
    ctx.drawImage(layer.source, 0, 0, o.width, o.height);
    ctx.globalAlpha = 1;
  } else paintInner(ctx, scene, n, o, alpha * n.opacity);
  ctx.restore();
}

function paintInner(ctx: Ctx2D, scene: Scene, n: SceneNode, o: PaintOptions, alpha: number): void {
  if (n.type === "g") { for (const k of n.children) paintNode(ctx, scene, k, o, alpha); return; }
  if (n.type === "image") {
    const img = o.image(n.href);
    if (!img || !(n.width > 0) || !(n.height > 0) || !(img.width > 0) || !(img.height > 0)) return;
    let w = n.width, h = n.height;
    if (n.fit !== "none") { const k = n.fit === "slice" ? Math.max(n.width / img.width, n.height / img.height) : Math.min(n.width / img.width, n.height / img.height); w = img.width * k; h = img.height * k; }
    ctx.save();
    if (n.fit === "slice") { ctx.beginPath(); ctx.rect(n.x, n.y, n.width, n.height); ctx.clip(); }
    ctx.globalAlpha = alpha;
    ctx.drawImage(img.source, n.x + (n.width - w) / 2, n.y + (n.height - h) / 2, w, h);
    ctx.restore();
    return;
  }
  const fill = paintOf(ctx, scene, n.fill, alpha * n.fillOpacity), stroke = n.strokeWidth > 0 ? paintOf(ctx, scene, n.stroke, alpha * n.strokeOpacity) : undefined;
  if (n.type === "text") {
    ctx.font = `${Math.round(n.weight)} ${n.size}px ${o.font}`;
    ctx.textAlign = n.anchor === "middle" ? "center" : n.anchor === "end" ? "right" : "left";
    ctx.textBaseline = "alphabetic";
    if (fill !== undefined) { ctx.fillStyle = fill; ctx.fillText(n.text, n.x, n.y); }
    if (stroke !== undefined) { ctx.strokeStyle = stroke; strokeStyle(ctx, n); ctx.strokeText(n.text, n.x, n.y); }
    return;
  }
  if (!n.d.ops) return;
  ctx.beginPath(); tracePath(n.d, ctx);
  if (fill !== undefined) { ctx.fillStyle = fill; ctx.fill(n.rule); }
  if (stroke !== undefined) { ctx.strokeStyle = stroke; strokeStyle(ctx, n); ctx.stroke(); }
}

/** What a screen reader is told a canvas shows: its texts, in order. */
export function sceneText(scene: Scene): string {
  const out: string[] = [];
  const walk = (list: SceneNode[]): void => { for (const n of list) { if (n.type === "g") walk(n.children); else if (n.type === "text" && n.text.trim() && textBox(n)[2] > 0) out.push(n.text.trim()); } };
  walk(scene.nodes);
  return out.join(" · ");
}
