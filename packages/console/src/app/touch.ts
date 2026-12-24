// Fingers on a remote desktop shown on a small screen (docs §22): pinch to zoom and drag to look around; with the
// desktop taken over a tap clicks, holding is a right click, one finger drags and two scroll. No DOM here: the page
// passes touches in and sends on what comes out.

export interface Pt { x: number; y: number }
/** Where the picture is: `z` times as large as the box it is shown in, moved by x, y. */
export interface ViewAt { z: number; x: number; y: number }
export interface TouchOut {
  view(v: ViewAt): void;
  click(p: Pt, button: 1 | 2): void;
  /** One finger drags in the desktop, its button held. */
  drag(p: Pt, phase: "down" | "move" | "up"): void;
  /** Pixels, as a mouse wheel tells them: positive goes down / right. */
  wheel(p: Pt, dx: number, dy: number): void;
}

const MOVED = 10, PINCHED = 24, HOLD_MS = 500, DOUBLE_MS = 300, MAX_ZOOM = 8;
const mid = (l: Pt[]): Pt => (l.length < 2 ? l[0]! : { x: (l[0]!.x + l[1]!.x) / 2, y: (l[0]!.y + l[1]!.y) / 2 });
const apart = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

export class TouchView {
  view: ViewAt = { z: 1, x: 0, y: 0 };
  /** Taken over: fingers act in the desktop. */
  control = false;
  private mode: "none" | "one" | "pan" | "drag" | "two" | "scroll" | "pinch" | "done" = "none";
  private from: Pt = { x: 0, y: 0 };
  private last: Pt = { x: 0, y: 0 };
  private dist = 0;
  private hold: ReturnType<typeof setTimeout> | undefined;
  private tapped: { at: number; p: Pt } | undefined;

  constructor(private readonly out: TouchOut, private box: { w: number; h: number }) {}

  /** The box changed (the phone was turned, the keyboard came). */
  resize(w: number, h: number) {
    const { z, x, y } = this.view, kx = w / (this.box.w || w), ky = h / (this.box.h || h);
    this.box = { w, h };
    this.look({ z, x: x * kx, y: y * ky });
  }
  private look(v: ViewAt) {
    const z = Math.min(Math.max(v.z, 1), MAX_ZOOM), { w, h } = this.box;
    const x = Math.min(Math.max(v.x, w * (1 - z)), 0), y = Math.min(Math.max(v.y, h * (1 - z)), 0);
    this.view = { z, x, y };
    this.out.view(this.view);
  }
  /** `p` stays where it is. */
  zoom(z: number, p: Pt) {
    const to = Math.min(Math.max(z, 1), MAX_ZOOM), k = to / this.view.z;
    this.look({ z: to, x: p.x - (p.x - this.view.x) * k, y: p.y - (p.y - this.view.y) * k });
  }
  private pan(dx: number, dy: number): { dx: number; dy: number } {
    const { x, y, z } = this.view;
    this.look({ z, x: x + dx, y: y + dy });
    // What the picture couldn't move by.
    return { dx: dx - (this.view.x - x), dy: dy - (this.view.y - y) };
  }

  /** `l`: every finger on the screen now. */
  start(l: Pt[]) {
    clearTimeout(this.hold);
    if (l.length === 1) {
      this.mode = "one"; this.from = this.last = l[0]!;
      if (this.control) this.hold = setTimeout(() => { if (this.mode === "one") { this.mode = "done"; if (this.control) this.out.click(this.from, 2); } }, HOLD_MS);
      return;
    }
    this.letGo();
    if (l.length > 2) { this.mode = "done"; return; }
    this.mode = "two"; this.from = this.last = mid(l); this.dist = apart(l[0]!, l[1]!);
  }
  move(l: Pt[]) {
    if (!l.length || this.mode === "none" || this.mode === "done") return;
    const p = mid(l), dx = p.x - this.last.x, dy = p.y - this.last.y;
    if (this.mode === "one") {
      if (apart(p, this.from) < MOVED) return;
      clearTimeout(this.hold);
      this.mode = this.control ? "drag" : "pan";
      if (this.control) this.out.drag(this.from, "down");
    }
    if (this.mode === "drag") { this.last = p; this.out.drag(p, "move"); return; }
    if (this.mode === "pan") { this.last = p; this.pan(dx, dy); return; }
    if (l.length < 2) return;
    const d = apart(l[0]!, l[1]!);
    if (this.mode === "two") {
      if (Math.abs(d - this.dist) >= PINCHED) { this.mode = "pinch"; this.dist = d; }
      else if (apart(p, this.from) >= MOVED) this.mode = "scroll";
      else return;
    }
    this.last = p;
    if (this.mode === "pinch") { this.pan(dx, dy); this.zoom(this.view.z * (d / (this.dist || d || 1)), p); this.dist = d; return; }
    // Look around first; at the edge of the picture it goes on as scrolling in the desktop.
    const rest = this.pan(dx, dy);
    if (this.control && (rest.dx || rest.dy)) this.out.wheel(p, -rest.dx, -rest.dy);
  }
  /** `left`: the fingers still there. `cancelled`: the system took them away. */
  end(left: Pt[], cancelled = false) {
    clearTimeout(this.hold);
    if (this.mode === "one" && !cancelled) this.tap(this.from);
    this.letGo();
    // One finger of two let go: the other does nothing until it is lifted too.
    this.mode = left.length ? "done" : "none";
  }
  /** Not taken over any more, or the page goes: no button stays pressed. */
  stop() { clearTimeout(this.hold); this.letGo(); this.mode = "done"; }
  private letGo() { if (this.mode === "drag") this.out.drag(this.last, "up"); }
  private tap(p: Pt) {
    if (this.control) { this.out.click(p, 1); return; }
    const t = this.tapped, now = Date.now();
    if (t && now - t.at < DOUBLE_MS && apart(t.p, p) < 40) { this.tapped = undefined; this.zoom(this.view.z > 1 ? 1 : 2.5, p); }
    else this.tapped = { at: now, p };
  }
}
