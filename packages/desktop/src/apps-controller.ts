// Apps in the window (docs/design/apps.md §5.3): every main agent's apps in the left column, a group for each agent,
// and one of them on the right. Which chat is open does not matter here: an app is reached through its own agent's link.
// The apps live on the main daemon; this side reaches them through the node daemon's loopback API, which relays
// over the link (client.ts `app…`). What an app holds is the shared `AppState`; what the window draws is the flat
// rows of app-view.ts, sent apart from the rest of the state (`appRows`), with the count of the last intent seen.
// What the person does comes back as intents about a row: this file does what the console's renderer does in its
// components (packages/console/src/app/apps-render.tsx, pages/apps.tsx): write the value on this screen, run the
// component's action with `{value}`, keep it when that worked and take it back when it did not.
// An HTML app (§4.4) is not drawn here: its page shows in a window of its own (app-webview.ts), and this file is
// the host of its bridge; the app's place in the window says so, with a way to bring that window back.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { accentFor, addMonths, dialValueAt, hexToHsv, hsvToHex, hueAt, isHex, monthKey, monthOf, snap } from "@uniqlaw/console/apps-geometry";
import { createBridge, type Bridge, type BridgeHost, type BridgeJson } from "@uniqlaw/console/apps-bridge";
import { iconPath } from "@uniqlaw/console/apps-icons";
import type { Json, Obj, TreeNode } from "@uniqlaw/console/apps-model";
import { AppState, num, renewEvery, show, type AppDoc, type AppEvent, type AppSummary } from "@uniqlaw/console/apps-state";
import { DRAG_SLOP, DragGate, Gesture, LONG_PRESS_MS, hitTest, isLocalAction, pointerParams, type GestureStep } from "@uniqlaw/console/apps-canvas";
import { vegaTap } from "@uniqlaw/console/apps-vega";
import { appRows, dateShape, emptyUi, DIAL, HUE, NO_APP, type AppGroupV, type AppHeadV, type AppItemV, type AppRowsView, type AppsV, type AppUi, type RowV } from "./app-view.ts";
import type { OpenWebview, WebviewOut, WebviewWindow } from "./app-webview.ts";
import type { NodeClient } from "./client.ts";
import type { Lang, T } from "./i18n.ts";

/** What the window reports about apps (window/src/lib.rs, window/src/apps.rs). `n` counts the intents about rows. */
export type AppsIntent =
  /** selectApp: `link` is the app's main agent (without it: the first agent that has an app of that id). */
  | { t: "mode"; value: string } | { t: "selectApp"; id: string; link?: string } | { t: "appAct"; action: string } | { t: "appTell"; text: string }
  | { t: "appInput"; key: string; part: string; value: string | number | boolean; n: number } | { t: "appCommit"; key: string; n: number }
  | { t: "appPress"; key: string; n: number } | { t: "appPick"; key: string; what: string; index: number; value: string; n: number }
  | { t: "appPoint"; key: string; x: number; y: number; phase: string; n: number }
  /** A pointer on a Canvas, in its viewBox's coordinates; scale: how many of the window's pixels one of them is. */
  | { t: "appCanvas"; key: string; x: number; y: number; scale: number; phase: string; n: number }
  /** How wide the window draws an app (its cards are laid out for that width). */
  | { t: "appWidth"; width: number };
export const APPS_INTENTS = new Set(["mode", "selectApp", "appAct", "appTell", "appInput", "appCommit", "appPress", "appPick", "appPoint", "appCanvas", "appWidth"]);

/** The app's rows for the window; ack: the last intent about a row this was made after. */
export type AppRowsCommand = { t: "appRows"; rows: RowV[]; ack: number };

/** A main agent this computer is paired with: its link's id, its name, whether its link is up, its avatar's file
 *  ("": none) and the address of its daemon (its console is there; "": not known). */
export interface AppsLink { id: string; name: string; linked: boolean; avatar?: string; main?: string }

export interface AppsDeps {
  client(): NodeClient | undefined;
  /** The main agents, in the order the chats are listed. */
  links(): AppsLink[];
  /** The node daemon has said which agents there are (so none is none, not "not known yet"). Default: when there
   *  is one. */
  known?(): boolean;
  t(): T; lang(): Lang;
  /** Whether the window is in its dark theme (an app's own colour is adjusted to read on it). Default: dark. */
  dark?(): boolean;
  /** The font the window's texts are in (a Canvas's texts are in it too). */
  font?(): string;
  send(c: AppRowsCommand): void;
  /** The rest of the window's state changed. */
  render(): void;
  /** Where pictures and map tiles are written for the window to load. */
  cacheDir: string;
  pickFiles?(title: string): Promise<string[]>;
  /** A map tile's bytes (window.ts: fetched with a User-Agent that names the app). Without it maps have no tiles. */
  fetchTile?(url: string): Promise<Uint8Array>;
  /** Opens an address with the system (http, https or geo only get here). False: nothing took it. */
  openUrl?(url: string): Promise<boolean>;
  /** Opens an HTML app's own window (app-webview.ts). Without it, or when it gives none, such an app can only be
   *  opened in the browser. */
  openWebview?: OpenWebview;
  now?(): Date;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
type Timer = ReturnType<typeof setTimeout>;
/** A fetched picture or tile. */
interface Kept { file?: string; state: "loading" | "done" | "failed"; tick: number }
/** Tiles on disk are used again for a week (OpenStreetMap's tile policy asks for at least that). */
const TILE_KEEP_MS = 7 * 86_400_000;
/** How long after a slider last moved without the pointer letting go (the keyboard) its action runs. */
const SLIDER_SETTLE_MS = 700;
/** How long between two frames of a Canvas that is on its way to its next scene. */
const FRAME_MS = 16;
const LIST_EVERY_MS = 30_000;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/svg+xml": "svg" };

/** An HTML app's own window. phase: "opening" until its process says it is up; "closed": the person closed it, or
 *  left Apps; "none": this computer can't show one (no binary, or it ended before it was up). */
interface Html {
  /** Whether the window should be up. While it should not, the app is not held open at the main daemon either. */
  want: boolean;
  phase: "opening" | "shown" | "closed" | "none";
  ticket?: string; win?: WebviewWindow; bridge?: Bridge;
  /** The window's title as it was last set, and the theme its page was last told. */
  title?: string; dark?: boolean;
  /** The page as it was last loaded (its rev), and when a refused address was last said. */
  rev?: number; refusedAt: number;
}
const newHtml = (): Html => ({ want: true, phase: "opening", refusedAt: 0 });
/** The app's window as it opens. */
const HTML_WINDOW = { width: 520, height: 720 };

interface Shown {
  id: string; link: string; name: string;
  /** Set for an HTML app. */
  html?: Html;
  state?: AppState; sub?: string; renew?: Timer; ui: AppUi;
  error?: string; loading: boolean; note?: string;
  /** Where an input's value went on this screen, by row: taken back if its action fails. */
  at: Map<string, string | undefined>;
  /** Actions waiting: a Search's pause, a slider that settled. */
  timers: Map<string, Timer>;
  /** A pointer that is down on a Canvas, by row. */
  gestures: Map<string, { gesture: Gesture; gate: DragGate }>;
  /** Pictures fetched again every so often, by address. */
  refresh: Map<string, { every: number; timer: Timer }>;
  /** Rows changed since their action last ran (a text box is left twice: Enter, then the focus). */
  dirty: Set<string>;
}

/** A main agent's apps as last listed. at: when they were last asked for (0: not yet, or to be asked again). */
interface Listed { apps: AppSummary[]; error: string; at: number; loading: boolean; again: boolean }

export class AppsController {
  mode: "chats" | "apps" = "chats";
  /** Each main agent's apps, by link. A link that is down keeps what was last listed. */
  private lists = new Map<string, Listed>();
  /** How wide the window draws an app, once it has said. */
  private width = 0;
  private shown?: Shown;
  private toasts: { id: number; text: string; tone: "info" | "error"; timer: Timer }[] = [];
  private toastId = 0;
  private ack = 0;
  private view?: AppRowsView;
  private sentRows = "";
  private scheduled = false;
  /** The next frame of a Canvas in a transition; the theme the rows were last drawn in. */
  private frame: Timer | undefined;
  private drawnDark: boolean | undefined;
  private stopped = false;
  private pictures = new Map<string, Kept>();
  private tiles = new Map<string, Kept>();
  private fetching = 0;
  private waiting: (() => Promise<void>)[] = [];

  constructor(private readonly d: AppsDeps) {}

  private get t(): T { return this.d.t(); }
  private now(): Date { return this.d.now?.() ?? new Date(); }

  stop() {
    this.stopped = true;
    clearTimeout(this.frame); this.frame = undefined;
    // On the way out there is no time to wait for an app's window: ended at once (by its own handle).
    const win = this.shown?.html?.win;
    this.leave();
    win?.kill();
    for (const x of this.toasts) clearTimeout(x.timer);
  }

  // ── the list ──

  private listed(link: string): Listed {
    let l = this.lists.get(link);
    if (!l) this.lists.set(link, l = { apps: [], error: "", at: 0, loading: false, again: false });
    return l;
  }
  private linkOf(id: string): AppsLink | undefined { return this.d.links().find((l) => l.id === id); }
  private agentOf(link: string): string { return this.linkOf(link)?.name || this.t("the agent"); }
  private summary(s: { id: string; link: string }): AppSummary | undefined { return this.lists.get(s.link)?.apps.find((a) => a.id === s.id); }

  /** After every status: each agent's list, asked for now and then; `back`: the links that just came back. */
  sync(back: Iterable<string> = []) {
    if (this.mode !== "apps" || this.stopped) return;
    const links = this.d.links(), backs = new Set(back), s = this.shown;
    // An agent this computer is no longer paired with: its apps go, and the one of them that is shown (its window
    // too, for an HTML app), also when it was the last one. Without a status (none yet, or the node daemon on its
    // way back) nothing is known, and nothing is dropped.
    if (this.d.known?.() ?? links.length > 0) {
      for (const id of [...this.lists.keys()]) if (!links.some((l) => l.id === id)) this.lists.delete(id);
      if (s && !links.some((l) => l.id === s.link)) { this.leave(); this.shown = undefined; this.view = undefined; this.drawRows(); this.d.render(); }
    }
    for (const l of links) if (l.linked && (backs.has(l.id) || Date.now() - this.listed(l.id).at > LIST_EVERY_MS)) void this.loadList(l.id);
    // The main daemon forgot this screen when the link dropped: say again that it shows the app.
    if (this.shown && backs.has(this.shown.link)) { this.shown.sub = undefined; void this.open(this.shown); }
  }

  private async loadList(link: string) {
    const c = this.d.client(), li = this.listed(link);
    if (!c) return;
    if (li.loading) { li.again = true; return; }
    li.loading = true;
    li.at = Date.now();
    try {
      const r = await c.apps(link);
      // Pinned first, as the daemon orders them among themselves.
      li.apps = [...r.apps.filter((a) => a.pinned), ...r.apps.filter((a) => !a.pinned)];
      li.error = "";
      const s = this.shown;
      if (s && s.link === link) { const a = li.apps.find((x) => x.id === s.id); if (a) { s.name = a.name; if (s.html) this.titleHtml(s, s.html); } }
    } catch (e) { li.error = msg(e); }
    finally {
      li.loading = false;
      if (li.again) { li.again = false; void this.loadList(link); }
    }
    this.d.render();
  }

  /** Every list is asked for again at the next sync. */
  private stale() { for (const l of this.lists.values()) l.at = 0; }

  setMode(mode: string) {
    const next = mode === "apps" ? "apps" : "chats";
    if (next === this.mode) return;
    this.mode = next;
    if (next === "apps") { this.stale(); this.sync(); if (this.shown) void this.open(this.shown); }
    else this.leave();
    this.d.render();
  }

  /** Opens the window's Apps at an app (the tray's pinned apps), of the main agent `link`. */
  async openApp(id: string, link?: string) {
    if (this.mode !== "apps") { this.mode = "apps"; this.stale(); }
    this.sync();
    await this.select(id, link);
    this.d.render();
  }

  // ── the app shown ──

  /** No screen shows the app any more: its sources may stop. The app stays chosen. */
  private leave() {
    const s = this.shown;
    if (!s) return;
    clearTimeout(s.renew); s.renew = undefined;
    for (const x of s.timers.values()) clearTimeout(x);
    s.timers.clear();
    s.gestures.clear();
    for (const x of s.refresh.values()) clearInterval(x.timer);
    s.refresh.clear();
    if (s.sub) { const sub = s.sub; s.sub = undefined; void this.d.client()?.appClose(s.id, sub, s.link).catch(() => undefined); }
    this.closeHtml(s);
  }

  /** Shows an app of the main agent `link`; without a link, of the first agent that lists an app of that id (else
   *  of the agent whose app is shown, else of the first agent). */
  async select(id: string, link?: string) {
    // None: back to all of them.
    if (!id) { this.leave(); this.shown = undefined; this.view = undefined; this.drawRows(); this.d.render(); return; }
    const links = this.d.links();
    link ??= links.find((l) => this.lists.get(l.id)?.apps.some((a) => a.id === id))?.id ?? this.shown?.link ?? links[0]?.id ?? "";
    if (this.shown?.id === id && this.shown.link === link) {
      const s = this.shown;
      // Chosen again: an HTML app's window comes back (or to the front).
      if (s.html && !s.html.want) { s.html.want = true; s.html.phase = "opening"; this.drawRows(); }
      if (!s.sub && !s.loading) await this.open(s); else s.html?.win?.send({ t: "raise" });
      return;
    }
    this.leave();
    const a = this.summary({ id, link });
    const s: Shown = { id, link, name: a?.name ?? id, ui: emptyUi(), loading: true, at: new Map(), timers: new Map(), gestures: new Map(), refresh: new Map(), dirty: new Set() };
    this.shown = s;
    this.view = undefined;
    this.drawRows();
    this.d.render();
    if (a?.tier === "html") s.html = newHtml();
    await this.open(s);
  }

  /** Says that this screen shows the app (again, before the time the daemon keeps that is over). The answer is the
   *  app as it is now, which catches up with anything the events missed. */
  private async open(s: Shown) {
    const c = this.d.client();
    clearTimeout(s.renew); s.renew = undefined;
    if (this.shown !== s || this.mode !== "apps" || this.stopped) return;
    // An HTML app whose window is closed is shown by no screen: nothing to hold open.
    if (s.html && !s.html.want) return;
    // No node to ask yet (the window has just started): asked again shortly.
    if (!c) { s.renew = setTimeout(() => void this.open(s), 1000); return; }
    try {
      const r = await c.appOpen(s.id, s.sub, s.link, s.html?.ticket);
      if (this.shown !== s || this.mode !== "apps" || this.stopped || (s.html && !s.html.want)) { void c.appClose(s.id, r.sub, s.link).catch(() => undefined); return; }
      s.sub = r.sub; s.loading = false; s.error = undefined;
      if (!s.state || r.app.seq !== s.state.doc.seq || r.app.rev !== s.state.doc.rev) this.take(s, r.app);
      s.renew = setTimeout(() => void this.open(s), renewEvery(r.ttlMs));
      // An HTML app: its page, in a window of its own, read with the ticket this open gave. (An app can become
      // one, or stop being one, when its agent rewrites it.)
      if (r.view) { s.html ??= newHtml(); this.showHtml(s, s.html, r.view.ticket); }
      else if (s.html) { this.closeHtml(s); s.html = undefined; this.drawRows(); }
    } catch (e) {
      if (this.shown !== s) return;
      s.loading = false;
      if (/there is no app/.test(msg(e))) { this.gone(s); return; }
      s.error = msg(e);
      s.renew = setTimeout(() => void this.open(s), 5000);
    }
    this.d.render();
  }

  private take(s: Shown, doc: AppDoc) {
    if (s.state) s.state.load(doc); else s.state = new AppState(doc);
    const h = s.html;
    s.name = doc.name;
    if (h) {
      this.titleHtml(s, h);
      // A page that was rewritten is loaded again; data that changed is told to the page that is there.
      if (h.win && h.rev !== undefined && h.rev !== doc.rev) h.win.send({ t: "reload" }); else h.bridge?.dataChanged();
      h.rev = doc.rev;
    }
    this.drawRows();
  }

  private async reload(s: Shown) {
    const c = this.d.client();
    if (!c) return;
    try {
      const r = await c.appGet(s.id, s.link);
      if (this.shown === s) {
        s.error = undefined; this.take(s, r.app);
        // It became an HTML app, or stopped being one: opened again as what it is now.
        if ((r.app.tier === "html") !== !!s.html) { if (s.html) { this.closeHtml(s); s.html = undefined; } else s.html = newHtml(); this.drawRows(); void this.open(s); }
      }
    }
    catch (e) { if (this.shown !== s) return; if (/there is no app/.test(msg(e))) this.gone(s); else s.error = msg(e); }
    this.d.render();
  }

  private gone(s: Shown) {
    if (this.shown !== s) return;
    this.leave();
    this.shown = undefined;
    this.view = undefined;
    const li = this.lists.get(s.link);
    if (li) li.apps = li.apps.filter((a) => a.id !== s.id);
    this.toast(this.t("“{name}” was deleted.", { name: s.name }));
    this.drawRows();
    this.d.render();
  }

  /** An event of the node's stream (`type: "app"`), from the main daemon of `link`. */
  onEvent(ev: { type: string; link?: unknown; [k: string]: unknown }) {
    const link = String(ev.link ?? "");
    if (ev.type !== "app" || this.mode !== "apps" || !this.linkOf(link)) return;
    const e = ev as unknown as AppEvent, s = this.shown;
    if (e.op === "def" || e.op === "removed") void this.loadList(link);
    if (!s || !s.state || s.link !== link || e.app !== s.id || e.op === "action") return;
    const r = s.state.apply(e);
    if (r === "data") { this.drawRows(); s.html?.bridge?.dataChanged(); }
    else if (r === "reload") void this.reload(s);
    else if (r === "removed") this.gone(s);
  }

  // ── an HTML app's own window ──

  /** The page's window for this ticket: started if it is not up, started again if the ticket is another. */
  private showHtml(s: Shown, h: Html, ticket: string) {
    if (h.win && h.ticket === ticket) return;
    if (h.win) { const old = h.win; h.win = undefined; h.bridge = undefined; void old.close(); }
    h.ticket = ticket; h.rev = s.state?.doc.rev;
    const c = this.d.client();
    let win: WebviewWindow | undefined;
    try { win = c && this.d.openWebview?.({ url: c.appViewUrl(s.id, ticket, s.link), title: s.name, ...HTML_WINDOW, on: (m) => this.fromPage(s, h, win, m) }); } catch { win = undefined; }
    if (!win) { this.noHtml(s, h); return; }
    const w = win;
    h.win = w; h.phase = "opening"; h.title = s.name; h.dark = this.d.dark?.() ?? true;
    h.bridge = createBridge(this.hostOf(s), (m) => w.send({ t: "deliver", data: m }), { name: "uniqlaw-desktop", version: "1" });
    void w.exited.then(() => {
      if (h.win !== w) return; // closed from here, or by the person
      h.win = undefined; h.bridge = undefined;
      // It ended by itself: before it was up, this computer can't show one (no WebKitGTK, no display).
      if (h.phase === "opening") { this.noHtml(s, h); return; }
      if (this.shown === s) { this.leave(); this.toast(this.t("The app's window closed unexpectedly."), "error"); this.drawRows(); }
    });
    this.drawRows();
    this.d.render();
  }

  /** The window is named after the app, also once the app is renamed. */
  private titleHtml(s: Shown, h: Html) {
    if (!h.win || h.title === s.name) return;
    h.title = s.name;
    h.win.send({ t: "title", text: s.name });
  }

  /** No window can show the page here: the app is not held open, and its place says where else it opens. */
  private noHtml(s: Shown, h: Html) {
    h.phase = "none";
    if (this.shown === s) this.leave();
    this.drawRows();
    this.d.render();
  }

  /** The app's window goes (another app is chosen, Apps is left, the app is deleted, this window closes). */
  private closeHtml(s: Shown) {
    const h = s.html;
    if (!h) return;
    const win = h.win;
    h.win = undefined; h.bridge = undefined; h.want = false;
    if (h.phase !== "none") h.phase = "closed";
    if (win) void win.close();
    this.drawRows();
  }

  private fromPage(s: Shown, h: Html, win: WebviewWindow | undefined, m: WebviewOut) {
    if (!win || h.win !== win) return;
    switch (m.t) {
      case "ready": h.phase = "shown"; this.drawRows(); this.d.render(); return;
      case "message": h.bridge?.receive(m.data); return;
      case "refused": {
        // A page is kept inside its own folder; said once in a while, not for every try.
        if (Date.now() - h.refusedAt < 5000) return;
        h.refusedAt = Date.now();
        this.toast(this.t("The app tried to open {url}, which is outside it. That was not opened.", { url: m.url.length > 80 ? `${m.url.slice(0, 79)}…` : m.url }), "error");
        return;
      }
      case "closed": if (this.shown === s) { this.leave(); this.drawRows(); this.d.render(); } else { h.win = undefined; h.bridge = undefined; void win.close(); } return;
    }
  }

  /** What the page may ask of its host (the shared bridge, packages/console/src/app/apps-bridge.ts): its own
   *  actions, words for its agent, its own data, an address opened outside. All of it as this computer. */
  private hostOf(s: Shown): BridgeHost {
    const client = (): NodeClient => { const c = this.d.client(); if (!c) throw new Error(this.t("Not connected.")); return c; };
    return {
      context: () => ({ theme: (this.d.dark?.() ?? true) ? "dark" : "light", locale: this.d.lang(), platform: "desktop", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      data: () => (s.state?.doc.data ?? {}) as BridgeJson,
      action: async (name, args) => {
        // (The page is answered with the data: what the action changed comes by the stream, so wait for it.)
        try { const r = await client().appAction(s.id, name, args, s.link); if (r.seq !== undefined) await s.state?.reached(r.seq); return { ok: true, ...(r.toast ? { toast: r.toast } : {}) }; }
        catch (e) { return { ok: false, error: msg(e) }; }
      },
      message: async (text) => { await client().appMessage(s.id, text, s.link); },
      setState: async (data) => { await client().appState(s.id, data, s.link); },
      openLink: async (url) => { if (!(await this.openUrl(url))) throw new Error(this.t("Nothing on this computer opens it.")); },
    };
  }

  /** The main daemon's console at this app, for the browser: where an HTML app opens when no window here can. */
  private consoleUrl(s: Shown): string | undefined {
    const main = this.linkOf(s.link)?.main ?? "";
    return /^https?:\/\/[^/]/i.test(main) ? `${main.replace(/[?#].*$/, "").replace(/\/+$/, "")}/#apps/${encodeURIComponent(s.id)}` : undefined;
  }

  /** What the app's place in the window shows for an HTML app: where its page is, and a way to it. */
  private htmlRows(s: Shown, h: Html): RowV[] {
    const t = this.t, rows: RowV[] = [{ key: "html#root", kind: "column", holds: true, enabled: true, row: 0, col: 0, gap: 12, children: [] }];
    const add = (r: Omit<RowV, "row" | "col" | "enabled">) => { rows[0]!.children!.push(rows.length); rows.push({ enabled: true, row: rows[0]!.children!.length - 1, col: 0, ...r }); };
    const line = (key: string, text: string) => add({ key, kind: "text", text, variant: "body" });
    const button = (key: string, text: string) => {
      add({ key, kind: "button", holds: true, variant: "primary", hint: "", label: text, step: 250, children: [rows.length + 1] });
      rows.push({ key: `${key}#t`, kind: "text", enabled: true, row: 0, col: 0, valign: "center", text, variant: "body", plain: true, tone: "onAccent", align: "center" });
    };
    if (h.phase === "none") {
      const url = this.consoleUrl(s);
      line("html#none", `${t("This app is a web page of its own. This computer can't show it in a window: the web view (WebKitGTK) is missing or did not start.")} ${url ? t("It opens in the browser instead.") : t("Open it in the web console or on the phone.")}`);
      if (url) button("html#browser", t("Open in the browser"));
    } else if (h.phase === "closed") {
      line("html#closed", t("Shown in its own window, which is closed now."));
      button("html#open", t("Open it again"));
    } else {
      line("html#shown", h.phase === "opening" ? t("Opening its own window…") : t("Shown in its own window."));
      if (h.phase === "shown") button("html#raise", t("Bring it back"));
    }
    return rows;
  }

  private async htmlPress(s: Shown, h: Html, key: string) {
    switch (key.replace(/#t$/, "")) {
      case "html#raise": h.win?.send({ t: "raise" }); return;
      case "html#open": if (h.want) return; h.want = true; h.phase = "opening"; this.drawRows(); await this.open(s); return;
      case "html#browser": { const url = this.consoleUrl(s); if (!url || !(await this.openUrl(url))) this.toast(this.t("Nothing on this computer opens it."), "error"); return; }
    }
  }

  private toast(text: string, tone: "info" | "error" = "info") {
    const id = ++this.toastId;
    const timer = setTimeout(() => { this.toasts = this.toasts.filter((x) => x.id !== id); this.d.render(); }, tone === "error" ? 7000 : 3500);
    this.toasts = [...this.toasts.slice(-3), { id, text, tone, timer }];
    this.d.render();
  }

  /** What the rest of the window's state says about apps. */
  viewState(): AppsV {
    const t = this.t, s = this.shown, links = this.d.links();
    const dark = this.d.dark?.() ?? true;
    // The theme changed: a Canvas is drawn in the theme's colours.
    if (this.drawnDark !== dark) { this.drawnDark = dark; if (this.view?.canvases.size) this.drawRows(); }
    // The theme changed: an HTML app's page is told.
    if (s?.html?.win && s.html.dark !== dark) { s.html.dark = dark; s.html.bridge?.contextChanged(); }
    // A group for each main agent, in the chats' order. One whose link is down stays, with the apps it last listed:
    // they can't be opened until the link is back (`available`), and the group says why.
    const appGroups = links.map((l): AppGroupV => {
      const li = this.lists.get(l.id), name = l.name || t("the agent");
      const note = !l.linked ? t("Not connected to {name}: its apps show when the link is back.", { name }) : li?.error ? li.error
        : li?.apps.length ? "" : li?.at && !li.loading ? t("No apps yet. Ask {name} in the chat to make one.", { name }) : t("Loading…");
      return { link: l.id, name: l.name, avatar: l.avatar ?? "", available: l.linked, note };
    });
    // An HTML app is marked: it opens a window of its own, which is heavier than the others.
    const apps = links.flatMap((l) => (this.lists.get(l.id)?.apps ?? []).map((a): AppItemV => ({ id: a.id, link: l.id, name: a.name, icon: iconPath(a.icon) ?? "", status: a.error ?? a.status ?? a.description ?? "",
      pinned: a.pinned, problem: !!a.error, accent: accentFor(a.accent, dark)?.accent ?? "", tag: a.tier === "html" ? t("Web page") : "" })));
    // What the app's place says while none is shown and there is none to show: the one agent's reason, else that
    // nothing is known yet.
    const hint = apps.length ? t("Choose an app on the left.") : appGroups.length === 1 ? appGroups[0]!.note : appGroups.length ? "" : t("Loading…");
    const doc = s?.state?.doc, listed = s && this.summary(s), own = s ? accentFor(doc?.accent ?? listed?.accent, dark) : undefined;
    const app: AppHeadV = s ? { accent: own?.accent ?? "", accentFg: own?.fg ?? "", id: s.id, link: s.link, name: s.name, status: doc?.status ?? doc?.description ?? "", pinned: doc?.pinned ?? listed?.pinned ?? false,
      agent: this.agentOf(s.link), note: s.note ?? "", error: s.error ?? doc?.error ?? this.view?.problem ?? "", loading: s.loading } : NO_APP;
    return { mode: this.mode, apps, appGroups, app, appToasts: this.toasts.map((x) => ({ text: x.text, tone: x.tone })), appsHint: hint, tooDeep: t("Nested too deep to show here.") };
  }

  // ── rows ──

  /** The rows again (at most once a tick); sent when they changed, or when an intent was seen since. */
  private drawRows() {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const s = this.shown;
      let rows: RowV[] = [];
      if (s?.html) { rows = this.htmlRows(s, s.html); this.view = undefined; }
      else if (s?.state) {
        const day = this.now(), pad = (n: number) => String(n).padStart(2, "0");
        this.view = appRows(s.state, s.ui, { t: this.t, lang: this.d.lang(), today: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`,
          image: (url) => this.pictures.get(`${s.link ?? ""}\n${s.id}\n${url}`)?.file, tile: (url) => this.tiles.get(url)?.file, ...(this.width ? { width: this.width } : {}),
          dark: this.d.dark?.() ?? true, now: day.getTime(), ...(this.d.font?.() ? { font: this.d.font!() } : {}) });
        // A Canvas on its way to its next scene: the next frame.
        if (this.view.moving && !this.frame) this.frame = setTimeout(() => { this.frame = undefined; this.drawRows(); }, FRAME_MS);
        rows = this.view.rows;
        for (const url of this.view.images) this.fetchPicture(s, url);
        for (const url of this.view.tiles) this.fetchTile(url);
        this.keepRefreshing(s, this.view.refresh);
      } else this.view = undefined;
      const json = JSON.stringify(rows), key = `${this.ack}\n${json}`;
      if (key === this.sentRows) return;
      const same = this.sentRows.slice(this.sentRows.indexOf("\n") + 1) === json;
      this.sentRows = key;
      // Unchanged rows after an intent: nothing to draw, and the window's own value is the newest.
      if (!same) this.d.send({ t: "appRows", rows, ack: this.ack });
    });
  }

  private queue(f: () => Promise<void>) {
    const run = () => { this.fetching++; void f().finally(() => { this.fetching--; this.waiting.shift()?.(); }); };
    if (this.fetching < 3) run(); else this.waiting.push(async () => run());
  }

  private keep(dir: string, name: string, body: Uint8Array): string {
    const folder = join(this.d.cacheDir, dir);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, name);
    writeFileSync(file, body);
    return file;
  }

  /** A picture an app shows: fetched once (by the main daemon, through the link), or decoded when the app carries
   *  it in its data. `again`: a camera's snapshot, fetched anew. */
  private fetchPicture(s: Shown, url: string, again = false) {
    const key = `${s.link ?? ""}\n${s.id}\n${url}`, had = this.pictures.get(key); // per main agent: two can have an app of one name
    if (had && (had.state === "loading" || !again)) return;
    const tick = (had?.tick ?? 0) + 1, name = (type: string) => `${createHash("sha1").update(key).digest("hex").slice(0, 24)}-${tick}.${EXT[type.split(";")[0]!.trim()] ?? "img"}`;
    this.pictures.set(key, { ...(had?.file ? { file: had.file } : {}), state: "loading", tick });
    const done = (file: string | undefined) => {
      if (had?.file && file && had.file !== file) rmSync(had.file, { force: true });
      this.pictures.set(key, { ...(file ? { file } : had?.file ? { file: had.file } : {}), state: file ? "done" : "failed", tick });
      if (this.shown === s) this.drawRows();
    };
    const data = /^data:(image\/(?:png|jpeg|gif|webp|bmp));base64,(.*)$/is.exec(url);
    if (data) { try { done(this.keep("pictures", name(data[1]!.toLowerCase()), Buffer.from(data[2]!, "base64"))); } catch { done(undefined); } return; }
    const c = this.d.client();
    if (!c || !/^https?:\/\//i.test(url)) { done(undefined); return; }
    this.queue(async () => {
      try { const r = await c.appImage(s.id, url, s.link); done(this.keep("pictures", name(r.type), r.body)); }
      catch { done(undefined); }
    });
  }

  private keepRefreshing(s: Shown, list: { url: string; every: number }[]) {
    for (const [url, x] of s.refresh) if (!list.some((r) => r.url === url && r.every === x.every)) { clearInterval(x.timer); s.refresh.delete(url); }
    for (const r of list) if (!s.refresh.has(r.url)) s.refresh.set(r.url, { every: r.every, timer: setInterval(() => { if (this.shown === s && this.mode === "apps") this.fetchPicture(s, r.url, true); }, r.every * 1000) });
  }

  /** A map tile: from the tile server itself, as its policy asks (not through the daemon), once; kept on disk. */
  private fetchTile(url: string) {
    if (this.tiles.has(url) || !this.d.fetchTile || !/^https?:\/\//i.test(url)) return;
    const name = `${createHash("sha1").update(url).digest("hex").slice(0, 32)}.png`, file = join(this.d.cacheDir, "tiles", name);
    try { if (existsSync(file) && Date.now() - statSync(file).mtimeMs < TILE_KEEP_MS) { this.tiles.set(url, { file, state: "done", tick: 0 }); queueMicrotask(() => this.drawRows()); return; } } catch { /* fetched again */ }
    this.tiles.set(url, { state: "loading", tick: 0 });
    this.queue(async () => {
      try { const body = await this.d.fetchTile!(url); this.tiles.set(url, { file: this.keep("tiles", name, body), state: "done", tick: 0 }); this.drawRows(); }
      catch { this.tiles.set(url, { state: "failed", tick: 0 }); }
    });
  }

  // ── what the person does ──

  /** A pointer on a Canvas (design §4.10): what it is on, what it is doing, the app's `pointer` and its actions. */
  private pointer(s: Shown, st: AppState, node: TreeNode, i: { x: number; y: number; scale: number; phase: string }) {
    const key = node.key, timer = `${key}|long`, scene = this.view?.canvases.get(key);
    let g = s.gestures.get(key);
    if (!g) { g = { gesture: new Gesture(), gate: new DragGate() }; s.gestures.set(key, g); }
    const { gesture, gate } = g;
    const run = (step: GestureStep | undefined) => {
      if (!step) return;
      const c = node.component;
      if (node.type === "VegaChart") {
        // A chart is only looked at: a touch on a mark makes it say what it stands for, another puts that away.
        const chart = this.view?.charts.get(key);
        if (chart && step.events.includes("onTap")) { const on = vegaTap(chart, s.ui.charts.get(key), step.pointer.target); if (on === null) s.ui.charts.delete(key); else s.ui.charts.set(key, on); }
        return;
      }
      if (isObj(c.pointer) && typeof c.pointer["@path"] === "string") st.write(node, "pointer", step.pointer);
      for (const name of step.events) {
        const action = c[name];
        if (action === undefined) continue;
        // What only changes this screen runs every time; what goes to the main daemon while dragging is held to a pace.
        if (name === "onDrag" && !isLocalAction(action)) { if (gate.pass(this.now().getTime())) void this.act(node, action, pointerParams(step.pointer)).finally(() => gate.done()); }
        else void this.act(node, action, pointerParams(step.pointer));
      }
    };
    const stop = () => { clearTimeout(s.timers.get(timer)); s.timers.delete(timer); };
    if (i.phase === "down") {
      if (gesture.active || !scene) return;
      run(gesture.down(i.x, i.y, hitTest(scene, i.x, i.y)));
      stop();
      s.timers.set(timer, setTimeout(() => { s.timers.delete(timer); if (this.shown === s) { run(gesture.long()); this.drawRows(); } }, LONG_PRESS_MS));
    } else if (i.phase === "move") run(gesture.move(i.x, i.y, DRAG_SLOP / (i.scale > 0 ? i.scale : 1)));
    else { stop(); run(i.phase === "up" ? gesture.up(i.x, i.y) : gesture.cancel()); }
  }

  /** Runs a component's action. `revert`: where its value went on this screen, taken back if the run fails. */
  private async act(node: TreeNode, action: Json | undefined, more: Obj = {}, revert?: string): Promise<boolean> {
    const s = this.shown, st = s?.state, c = this.d.client();
    if (!s || !st || !c) return false;
    const req = st.request(node, action, more);
    if (!req) return false;
    if ("openUrl" in req) { void this.openUrl(req.openUrl); return true; }
    if ("local" in req) { this.drawRows(); return true; }
    try {
      const r = await c.appAction(s.id, req.name, req.params, s.link);
      if (revert !== undefined) st.sent(revert);
      if (this.shown !== s) return true;
      if (r.toast) this.toast(r.toast);
      // The reply to an agent action is in the app's own conversation, which this window doesn't show.
      if (req.agent || r.session) { s.note = this.t("Sent to {name}. The reply is in this app's conversation, which the web console and the phone show; what the app shows here changes when {name} is done.", { name: this.agentOf(s.link) }); this.d.render(); }
      return true;
    } catch (e) {
      if (revert !== undefined) st.revert(revert);
      if (this.shown === s) { this.toast(msg(e), "error"); this.drawRows(); }
      return false;
    }
  }

  /** An input's new value: shown here at once, and sent with the component's `action` when it has one. */
  private change(node: TreeNode, value: Json, prop = "value") {
    const st = this.shown?.state;
    if (!st) return;
    const at = st.write(node, prop, value);
    if (node.component.action !== undefined) void this.act(node, node.component.action, { value }, at);
  }

  private async openUrl(url: string): Promise<boolean> {
    if (!/^(https?:\/\/|geo:)/i.test(url) || !this.d.openUrl) return false;
    return this.d.openUrl(url).catch(() => false);
  }

  async handle(i: AppsIntent): Promise<void> {
    const c = this.d.client(), s = this.shown, t = this.t;
    switch (i.t) {
      case "mode": this.setMode(i.value); return;
      case "selectApp": await this.select(i.id, i.link); return;
      case "appWidth": { const w = Math.round(i.width); if (w > 0 && w !== this.width) { this.width = w; this.drawRows(); } return; }
      case "appTell": {
        if (!c || !s || !i.text.trim()) return;
        try { await c.appSay(s.id, i.text.trim(), s.link); s.note = t("Sent to {name}. The reply is in this app's conversation, which the web console and the phone show; what the app shows here changes when {name} is done.", { name: this.agentOf(s.link) }); }
        catch (e) { this.toast(msg(e), "error"); }
        this.d.render();
        return;
      }
      case "appAct": {
        if (!s) return;
        if (i.action === "dismissNote") { s.note = undefined; this.d.render(); return; }
        if (!c) return;
        try {
          if (i.action === "refresh") { s.loading = true; this.d.render(); await Promise.all([this.reload(s), this.loadList(s.link)]); s.loading = false; }
          else if (i.action === "pin") { const pinned = !(s.state?.doc.pinned ?? this.summary(s)?.pinned ?? false); await c.appPin(s.id, pinned, s.link); await Promise.all([this.reload(s), this.loadList(s.link)]); }
          else if (i.action === "delete") { await c.appDelete(s.id, s.link); this.gone(s); await this.loadList(s.link); }
        } catch (e) { s.loading = false; this.toast(msg(e), "error"); }
        this.d.render();
        return;
      }
    }
    this.ack = Math.max(this.ack, i.n);
    if (s?.html) { if (i.t === "appPress") await this.htmlPress(s, s.html, i.key); this.drawRows(); this.d.render(); return; }
    const st = s?.state, node = this.view?.nodes.get(i.key) ?? this.view?.nodes.get(i.key.replace(/#(tabs|close|\d+)$/, ""));
    if (!s || !st || !node) { this.drawRows(); return; }
    const ui = s.ui, key = node.key, cmp = node.component, v = (prop: string) => st.value(node, prop);
    switch (i.t) {
      case "appInput": this.input(s, st, node, i.part, i.value); break;
      case "appCommit": this.commit(s, st, node); break;
      case "appPress": {
        if (node.type === "Tile") { if (cmp.action === undefined) break; if (show(v("confirm"))) ui.asking.add(key); else void this.act(node, cmp.action); break; }
        if (node.type !== "Button" || st.checks(node).length) break;
        if (show(v("confirm")) && cmp.repeat !== true) ui.asking.add(key);
        else void this.act(node, cmp.action);
        break;
      }
      case "appPoint": {
        if (node.type === "Dial") {
          const min = num(cmp.min, 0), max = num(cmp.max, 100), step = num(cmp.step, 1), next = dialValueAt(i.x, i.y, DIAL, min, max, step);
          if (next !== num(v("value"), min)) s.at.set(key, st.write(node, "value", next));
          if (i.phase === "up" && cmp.action !== undefined) void this.act(node, cmp.action, { value: num(v("value"), min) }, s.at.get(key));
        } else if (node.type === "ColorPicker") {
          const now = hexToHsv(show(v("value"))), next = hsvToHex({ h: hueAt(i.x, i.y, HUE), s: now.s < 0.15 ? 1 : now.s, v: now.v < 0.15 ? 1 : now.v });
          ui.typed.delete(`${key}|value`);
          s.at.set(key, st.write(node, "value", next));
          if (i.phase === "up" && cmp.action !== undefined) void this.act(node, cmp.action, { value: next }, s.at.get(key));
        }
        break;
      }
      case "appCanvas": if (node.type === "Canvas" || node.type === "VegaChart") this.pointer(s, st, node, i); break;
      case "appPick": await this.pick(s, st, node, i);
    }
    this.drawRows();
  }

  private input(s: Shown, st: AppState, node: TreeNode, part: string, value: string | number | boolean) {
    const ui = s.ui, key = node.key, cmp = node.component, text = String(value);
    switch (node.type) {
      case "TextField": {
        ui.typed.set(`${key}|value`, text); s.dirty.add(key);
        if (cmp.variant !== "number") st.write(node, "value", text);
        else if (text === "") st.write(node, "value", "");
        else if (Number.isFinite(Number(text))) st.write(node, "value", Number(text));
        return;
      }
      case "Search": {
        if (st.write(node, "value", text) === undefined) ui.typed.set(`${key}|value`, text);
        clearTimeout(s.timers.get(key));
        if (cmp.action !== undefined) s.timers.set(key, setTimeout(() => { s.timers.delete(key); if (this.shown === s) void this.act(node, cmp.action, { value: text }); }, num(cmp.delayMs, 400)));
        return;
      }
      case "Slider": {
        if (typeof value !== "number") return;
        s.at.set(key, st.write(node, "value", value)); s.dirty.add(key);
        // The keyboard moves it without a pointer to let go: its action runs once it has settled.
        clearTimeout(s.timers.get(key));
        s.timers.set(key, setTimeout(() => { s.timers.delete(key); if (this.shown === s) { this.commit(s, st, node); this.drawRows(); } }, SLIDER_SETTLE_MS));
        return;
      }
      case "CheckBox": this.change(node, value === true); return;
      case "ChoicePicker": if (part === "filter") ui.filters.set(key, text); return;
      case "DateTimeInput": case "NumberInput": case "ColorPicker": case "DateRange": ui.typed.set(`${key}|${part}`, text); s.dirty.add(key); return;
    }
  }

  /** A text box is left (or Enter), a slider let go: what it holds is its value now, and its action runs. */
  private commit(s: Shown, st: AppState, node: TreeNode) {
    const ui = s.ui, key = node.key, cmp = node.component, t = this.t, dirty = s.dirty.delete(key), typed = (part = "value") => ui.typed.get(`${key}|${part}`);
    switch (node.type) {
      case "TextField": {
        ui.touched.add(key); ui.typed.delete(`${key}|value`);
        if (dirty && cmp.action !== undefined) void this.act(node, cmp.action, { value: st.value(node, "value") ?? "" });
        return;
      }
      case "Slider": {
        clearTimeout(s.timers.get(key)); s.timers.delete(key);
        if (dirty && cmp.action !== undefined) void this.act(node, cmp.action, { value: num(st.value(node, "value")) }, s.at.get(key));
        return;
      }
      case "DateTimeInput": {
        const text = typed()?.trim(), shape = dateShape(cmp);
        if (text === undefined) return;
        if (text !== "" && !shape.ok.test(text)) { ui.problems.set(key, t("Write it as {format}.", { format: shape.hint })); return; }
        ui.problems.delete(key); ui.typed.delete(`${key}|value`);
        if (dirty) this.change(node, text);
        return;
      }
      case "NumberInput": {
        const text = typed(), x = Number(text);
        ui.typed.delete(`${key}|value`);
        if (text !== undefined && text.trim() !== "" && Number.isFinite(x)) this.setNumber(st, node, x);
        return;
      }
      case "ColorPicker": {
        const text = typed()?.trim();
        ui.typed.delete(`${key}|value`);
        if (text !== undefined && isHex(text) && text.toLowerCase() !== show(st.value(node, "value")).toLowerCase()) this.change(node, text.toLowerCase());
        return;
      }
      case "DateRange": {
        const day = /^\d{4}-\d{2}-\d{2}$/, start = (typed("start") ?? show(st.value(node, "start")).slice(0, 10)).trim(), end = (typed("end") ?? show(st.value(node, "end")).slice(0, 10)).trim();
        if (!dirty) return;
        if ((start && !day.test(start)) || (end && !day.test(end))) { ui.problems.set(key, t("Write it as {format}.", { format: "YYYY-MM-DD" })); return; }
        if (start && end && start > end) { ui.problems.set(key, t("The first day is after the last.")); return; }
        ui.problems.delete(key);
        let at: string | undefined;
        if (typed("start") !== undefined) at = st.write(node, "start", start);
        if (typed("end") !== undefined) at = st.write(node, "end", end) ?? at;
        ui.typed.delete(`${key}|start`); ui.typed.delete(`${key}|end`);
        if (cmp.action !== undefined && start && end) void this.act(node, cmp.action, { start, end, value: { start, end } }, at);
        return;
      }
    }
  }

  private setNumber(st: AppState, node: TreeNode, x: number) {
    const c = node.component, min = num(c.min, -Infinity), max = num(c.max, Infinity), step = num(c.step, 1), value = num(st.value(node, "value"), Number.isFinite(min) ? min : 0);
    const next = Number.isFinite(min) ? snap(x, min, max, step) : Math.min(max, x);
    if (next !== value) this.change(node, next);
  }

  private async pick(s: Shown, st: AppState, node: TreeNode, i: { key: string; what: string; index: number; value: string }) {
    const ui = s.ui, key = node.key, cmp = node.component, t = this.t, v = (prop: string) => st.value(node, prop);
    switch (i.what) {
      case "tab": ui.tabs.set(key, i.index); return;
      case "fold": {
        const item = Array.isArray(cmp.items) ? cmp.items[i.index] : undefined, k = `${key}#${i.index}`;
        ui.folds.set(k, !(ui.folds.get(k) ?? (isObj(item) && item.open === true)));
        return;
      }
      case "open": ui.modal = key; return;
      case "close": ui.modal = undefined; return;
      case "dismiss": ui.dismissed.add(key); return;
      case "yes": case "no": {
        if (!ui.asking.delete(key) || i.what === "no") return;
        if (node.type === "Button" || node.type === "Tile") void this.act(node, cmp.action);
        else if (node.type === "Switch") this.change(node, v("value") !== true);
        return;
      }
      case "switch": {
        if (node.type !== "Switch") return;
        if (show(v("confirm"))) ui.asking.add(key); else this.change(node, v("value") !== true);
        return;
      }
      case "option": {
        if (node.type === "SegmentedControl") {
          const o = (Array.isArray(cmp.options) ? cmp.options.filter(isObj) : []).find((x) => String(x.value) === i.value);
          if (o && v("value") !== o.value) this.change(node, o.value as Json);
        } else if (node.type === "ChoicePicker") {
          const now = v("value"), picked = Array.isArray(now) ? now.map(String) : typeof now === "string" ? [now] : [];
          this.change(node, cmp.variant === "multipleSelection" ? (picked.includes(i.value) ? picked.filter((x) => x !== i.value) : [...picked, i.value]) : [i.value]);
        }
        return;
      }
      case "less": case "more": {
        const by = i.what === "more" ? 1 : -1, step = num(cmp.step, 1);
        if (node.type === "NumberInput") { ui.typed.delete(`${key}|value`); this.setNumber(st, node, num(v("value"), num(cmp.min, 0)) + by * step); }
        else if (node.type === "Dial") {
          const min = num(cmp.min, 0), max = num(cmp.max, 100), value = num(v("value"), min), next = snap(value + by * step, min, max, step);
          if (next !== value) this.change(node, next);
        }
        return;
      }
      case "clear": {
        if (node.type !== "Search") return;
        ui.typed.delete(`${key}|value`); st.write(node, "value", "");
        clearTimeout(s.timers.get(key)); s.timers.delete(key);
        if (cmp.action !== undefined) void this.act(node, cmp.action, { value: "" });
        return;
      }
      case "sort": {
        const col = (Array.isArray(cmp.columns) ? cmp.columns.filter(isObj) : [])[i.index], now = ui.sorts.get(key);
        if (!col || col.sortable !== true) return;
        const k = String(col.key);
        if (now?.key !== k) ui.sorts.set(key, { key: k, down: false }); else if (!now.down) ui.sorts.set(key, { key: k, down: true }); else ui.sorts.delete(key);
        return;
      }
      case "row": {
        const all = v("rows"), row = Array.isArray(all) ? all[i.index] : undefined;
        if (row !== undefined && cmp.action !== undefined) void this.act(node, cmp.action, { row, index: i.index });
        return;
      }
      case "star": {
        if (node.type !== "Rating") return;
        const max = Math.min(10, Math.max(1, Math.round(num(cmp.max, 5)))), next = Math.min(max, Math.max(0, i.index));
        this.change(node, next);
        return;
      }
      case "swatch": { if (node.type === "ColorPicker" && isHex(i.value)) { ui.typed.delete(`${key}|value`); this.change(node, i.value); } return; }
      case "month": {
        if (node.type !== "Calendar") return;
        const day = this.now(), shown = monthOf(v("month")) ?? ui.months.get(key) ?? { year: day.getFullYear(), month: day.getMonth() + 1 }, next = addMonths(shown.year, shown.month, i.index < 0 ? -1 : 1);
        ui.months.set(key, next);
        st.write(node, "month", monthKey(next.year, next.month));
        return;
      }
      case "day": { if (node.type === "Calendar" && cmp.action !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(i.value)) void this.act(node, cmp.action, { date: i.value, value: i.value }); return; }
      case "marker": {
        const m = this.view?.maps.get(key)?.markers.find((x) => x.index === i.index);
        if (m && cmp.action !== undefined) void this.act(node, cmp.action, { id: m.id, label: m.label, lat: m.lat, lon: m.lon, index: m.index, value: m.id });
        return;
      }
      case "openMap": {
        const view = this.view?.maps.get(key);
        if (!view) return;
        const lat = view.center.lat.toFixed(5), lon = view.center.lon.toFixed(5);
        // The system's maps app when it has one, else the map's own site.
        if (!(await this.openUrl(`geo:${lat},${lon}?z=${view.zoom}`)) && !(await this.openUrl(`https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=${view.zoom}/${lat}/${lon}`))) this.toast(t("Nothing on this computer opens a map."), "error");
        return;
      }
      case "openMedia": {
        const url = show(v("url"));
        if ((node.type === "Video" || node.type === "AudioPlayer") && /^https?:\/\//i.test(url) && !(await this.openUrl(url))) this.toast(t("Nothing on this computer opens it."), "error");
        return;
      }
      case "file": {
        if (node.type !== "FilePicker" || ui.files.get(key)?.phase === "sending") return;
        const c = this.d.client();
        if (!this.d.pickFiles || !c) { this.toast(t("No file chooser found on this desktop."), "error"); return; }
        let path: string | undefined;
        try { path = (await this.d.pickFiles(show(v("label")) || t("Choose a file")))[0]; } catch (e) { this.toast(msg(e), "error"); return; }
        if (!path || this.shown !== s) return;
        const name = basename(path);
        ui.files.set(key, { name, phase: "sending" });
        this.drawRows();
        try {
          const sent = await c.appFile(s.id, path, s.link);
          // Another app was chosen meanwhile: its action of the same name must not get this file.
          if (this.shown !== s) { ui.files.set(key, { name, phase: "error" }); return; }
          const ok = await this.act(node, cmp.action, { value: sent as unknown as Json });
          ui.files.set(key, { name, phase: ok ? "done" : "error" });
        } catch (e) { ui.files.set(key, { name, phase: "error", error: msg(e) }); }
        return;
      }
    }
  }

  /** The pinned apps of every agent, for whoever lists them (tests). */
  pinned(): AppSummary[] { return [...this.lists.values()].flatMap((l) => l.apps.filter((a) => a.pinned)); }
}
