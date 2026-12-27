// What a screen that shows an app keeps (docs/design/apps.md §4.3, §4.6), the same on the console, the phone and the
// desktop: the app as the daemon sent it, what the person has typed or moved since (kept apart, so a fresh copy from
// the daemon does not wipe a half-filled form), the events applied in order, and what an action sends. Relative
// imports only.
import { PatchError, absolute, actionMessage, applyPatch, failedChecks, getAt, resolve, setAt, ctxOf, type Component, type Ctx, type Json, type Obj, type PatchOp, type Surface, type TreeNode } from "./apps-model.ts";
import { surfaceOf } from "./apps-catalog.ts";

export interface AppSummary { id: string; name: string; icon?: string; description?: string; /** The app's own colour (#rrggbb), and a line about how things are now. */ accent?: string; status?: string; tier: "ui" | "html"; rev: number; pinned: boolean; order?: number; error?: string }
/** GET /api/apps/<id>. */
export interface AppDoc extends AppSummary {
  catalog: string; session: string;
  actions: Record<string, { type: "state" | "http" | "tool" | "agent" | "command" | "script" | "mcp" }>;
  ui: Component[]; data: Json; seq: number;
  /** Where a Map's pictures come from (the settings' `apps.mapTiles`): an address with {z}, {x}, {y}, and the
   *  credit to show on the map. */
  tiles?: { url: string; credit: string };
}
/** What running an action answers. */
export type RunResult = { ok: true; run: string; toast?: string; session?: string; seq?: number } | { ok: false; run?: string; error: string };
export type AppEvent =
  | { type: "app"; op: "data"; app: string; seq: number; patch: PatchOp[]; at: number }
  | { type: "app"; op: "def" | "removed"; app: string; rev: number; at: number }
  | { type: "app"; op: "action"; app: string; name: string; run: string; state: "start" | "ok" | "error"; error?: string; device?: string; toast?: { text: string; tone?: string }; at: number };

/** How often a screen says it still shows the app, given how long the daemon keeps an open without hearing. */
export const renewEvery = (ttlMs: number): number => Math.max(2000, Math.floor(ttlMs / 2));

export class AppState {
  doc: AppDoc;
  surface: Surface;
  /** What the person changed here and the daemon has not said otherwise about: pointer → value. `sent`: the
   *  action it was for has worked, so the daemon knows; without, it is still on its way, or a form's field that
   *  only a later button sends. */
  private local = new Map<string, { value: Json; sent?: boolean }>();

  private awaited: { seq: number; done: () => void }[] = [];

  /** Done once this copy has the data as it was at `seq`, or after `ms`. An action's answer and the change it made
   *  come two ways (the call, the stream) and in either order: who answers a page with the data waits for this. */
  reached(seq: number, ms = 1500): Promise<void> {
    if (this.doc.seq >= seq) return Promise.resolve();
    return new Promise((ok) => {
      const w = { seq, done: () => { clearTimeout(timer); ok(); } };
      const timer = setTimeout(() => { this.awaited = this.awaited.filter((x) => x !== w); ok(); }, ms);
      this.awaited.push(w);
    });
  }
  private caughtUp(): void {
    if (!this.awaited.length) return;
    const now = this.awaited.filter((w) => this.doc.seq >= w.seq);
    this.awaited = this.awaited.filter((w) => this.doc.seq < w.seq);
    for (const w of now) w.done();
  }

  constructor(doc: AppDoc) { this.doc = doc; this.surface = surfaceOf(doc.ui, doc.data, doc.id); this.redraw(); }

  /** A fresh copy from the daemon, after something was missed (a reconnect, a refresh, a new definition). What the
   *  daemon was told and what it has changed since give way to it; what is still only here (a form being filled
   *  in, a change on its way) stays on top. */
  load(doc: AppDoc): void {
    const before = this.doc.data;
    for (const [path, o] of [...this.local]) if (o.sent || JSON.stringify(getAt(before, path) ?? null) !== JSON.stringify(getAt(doc.data, path) ?? null)) this.local.delete(path);
    this.doc = doc;
    this.redraw();
    this.caughtUp();
  }

  private redraw(): void {
    let data = this.doc.data;
    for (const [path, o] of this.local) data = setAt(data, path, o.value);
    this.surface = surfaceOf(this.doc.ui, data, this.doc.id);
  }

  /** An event from the daemon. "data": drawn again from what it carried. "reload": fetch the app again (a number
   *  was missed, the definition changed, or the patch does not fit what we have). "removed": it is gone. */
  apply(ev: AppEvent): "none" | "data" | "reload" | "removed" {
    if (ev.app !== this.doc.id) return "none";
    if (ev.op === "removed") return "removed";
    if (ev.op === "def") return "reload";
    if (ev.op !== "data") return "none";
    if (ev.seq <= this.doc.seq) return "none";
    if (ev.seq !== this.doc.seq + 1) return "reload";
    try { this.doc = { ...this.doc, data: applyPatch(this.doc.data, ev.patch), seq: ev.seq }; }
    catch (e) { if (e instanceof PatchError) return "reload"; throw e; }
    // What the daemon now says about a place wins over what was set here.
    for (const op of ev.patch) for (const path of "from" in op ? [op.path, op.from] : [op.path]) this.forget(path);
    this.redraw();
    this.caughtUp();
    return "data";
  }

  private forget(path: string): void {
    const p = path === "" ? "/" : path;
    for (const k of [...this.local.keys()]) if (p === "/" || k === p || k.startsWith(`${p}/`) || p.startsWith(`${k}/`)) this.local.delete(k);
  }

  /** An input's new value, on this screen only (A2UI: inputs write the local data model). Returns where it went,
   *  or undefined when the property is not bound to the data. */
  write(node: TreeNode, prop: string, value: Json): string | undefined {
    const bound = node.component[prop];
    if (typeof bound !== "object" || bound === null || Array.isArray(bound) || typeof bound["@path"] !== "string") return undefined;
    const path = absolute(bound["@path"], node.scope);
    this.put(path, value);
    return path;
  }

  /** A value set here. It is the newest: it goes over what was set here at the same place, in it or around it. */
  private put(path: string, value: Json): void {
    for (const k of [...this.local.keys()]) if (k === path || k.startsWith(`${path}/`)) this.local.delete(k);
    this.local.set(path, { value });
    this.redraw();
  }

  /** The action a change at this place was for has worked. It keeps showing until the daemon says something about
   *  the place, or sends a fresh copy. */
  sent(path: string): void { const o = this.local.get(path); if (o) o.sent = true; }

  /** Take back what was set here at a place (the action it was for did not work): the daemon's value shows again. */
  revert(path: string): void { if (this.local.delete(path)) this.redraw(); }

  ctx(node: TreeNode): Ctx { return ctxOf(this.surface, node); }
  /** A property's value, bindings read and functions called. */
  value(node: TreeNode, prop: string): Json | undefined { return resolve(node.component[prop], this.ctx(node)); }
  checks(node: TreeNode): string[] { return failedChecks(this.surface, node); }

  /** What to send for a component's action: the action's name in the manifest and its parameters (the context,
   *  resolved against the data as it is on this screen, plus `more`, e.g. an input's new value). */
  request(node: TreeNode, action: Json | undefined, more: Obj = {}): { name: string; params: Obj; agent: boolean } | { openUrl: string } | { local: string } | undefined {
    if (typeof action === "object" && action !== null && !Array.isArray(action) && typeof action.functionCall === "object" && action.functionCall !== null) {
      // A function of the catalog, run here (A2UI's functionCall): nothing goes to the daemon.
      const f = action.functionCall as Obj, name = f["@call"];
      const resolved = resolve(f.args, this.ctx(node)), args: Obj = typeof resolved === "object" && resolved !== null && !Array.isArray(resolved) ? resolved : {};
      if (name === "openUrl") return typeof args.url === "string" && /^https?:\/\//i.test(args.url) ? { openUrl: args.url } : undefined;
      if (typeof args.path !== "string" || (name !== "setValue" && name !== "toggleValue" && name !== "adjustValue")) return undefined;
      // The Foundation catalog's three that write the data model: on this screen, as an input's value is.
      const path = absolute(args.path, node.scope), now = this.at(path);
      let value: Json;
      if (name === "setValue") { if (args.value === undefined) return undefined; value = args.value; }
      else if (name === "toggleValue") value = now !== true;
      else {
        if (typeof args.delta !== "number") return undefined;
        value = (typeof now === "number" ? now : 0) + args.delta;
        if (typeof args.min === "number") value = Math.max(args.min, value);
        if (typeof args.max === "number") value = Math.min(args.max, value);
      }
      this.put(path, value);
      return { local: path };
    }
    const m = actionMessage(this.surface, node, action, new Date());
    if (!m) return undefined;
    const a = m.action as Obj, name = String(a.name);
    return { name, params: { ...(a.context as Obj), ...more }, agent: this.doc.actions[name]?.type === "agent" };
  }

  /** The data at a pointer, as this screen shows it. */
  at(path: string): Json | undefined { return getAt(this.surface.data, path); }
}

/** Text for a value that a component shows as it is. */
export function show(v: Json | undefined): string {
  return v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
}
export const num = (v: Json | undefined, or = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : or);
