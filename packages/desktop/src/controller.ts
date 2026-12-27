// The window's logic (the Rust window only draws, window/src/lib.rs): which page to show, the node's status
// (polled), the chat with each main agent (history, then live events), and what the person's intents do. Before
// there is a daemon to talk to: first-run setup, or a Start button.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CHAT_FILES_MAX } from "@uniqlaw/core";
import type { DeskRef, Desks, DeskState, NodeClient, NodeStatus } from "./client.ts";
import type { DeskScreen } from "./desk-screen.ts";
import { EN, isLang, resolveLang, tr, type Lang, type T } from "./i18n.ts";
import { isPicture, type ReceivedFiles } from "./received-files.ts";
import { addEntries, applyEvent, emptyChat, updateEntries, linkLabel, rows, shownReplies, type ChatState, type RowReply } from "./model.ts";
import { clampWidth, FONT_SIZES, INFO_WIDTH, SIDE_WIDTH, type Prefs } from "./prefs.ts";
import { isImage } from "./sent-files.ts";
import { buildView, currentOf, emptyView, linksOf, NO_DESK, type DeskV, type DeskViewV, type ThemeSetting, type ViewState } from "./view.ts";
import type { OpenWebview } from "./app-webview.ts";
import { APPS_INTENTS, AppsController, type AppRowsCommand, type AppsIntent } from "./apps-controller.ts";

/** What the window reports (window/src/lib.rs `wire`). */
export type Intent =
  | { t: "select"; id: string } | { t: "send"; link: string; text: string }
  | { t: "answer"; kind: "approval" | "choice"; id: string; index: number }
  | { t: "access"; link: string; on: boolean } | { t: "pair"; main: string; name: string } | { t: "cancelPair" }
  | { t: "unpair"; link: string } | { t: "atLogin"; on: boolean } | { t: "kill" }
  | { t: "setup"; roots: string; atLogin: boolean; level?: string } | { t: "level"; level: string } | { t: "start" } | { t: "dismissError" }
  | { t: "theme"; value: ThemeSetting } | { t: "showInternal"; on: boolean }
  /** Files for the next message: chosen in the desktop's file chooser (paths: given, by tests). */
  | { t: "attach"; paths?: string[] } | { t: "unattach"; index: number }
  /** The next message replies to a message of the open chat (key: its MsgV key); quote: only the part selected. */
  | { t: "reply"; key: string } | { t: "quote"; key: string; text: string } | { t: "cancelReply" }
  /** A click on a reply's quote: to the message it answers. */
  | { t: "jump"; key: string }
  /** A worker's session instead of the chat (read-only), and back. */
  | { t: "openWorker"; name: string } | { t: "closeWorker" }
  /** An agent's desktop instead of the chat, and back; what to do with the one shown. */
  | { t: "openDesk"; id: string } | { t: "closeDesk" } | { t: "desk"; action: "take" | "release" | "start" | "show" }
  /** A file the agent sent: download it (then open it), or open it again. */
  | { t: "file"; id: string }
  /** A click on a link in a message's words (the window copies a clicked piece of code itself). */
  | { t: "openUrl"; url: string }
  /** Column widths after a drag (kept). */
  | { t: "layout"; side: number; info: number }
  /** value: "system" or a language; family: "" = the system's UI font. */
  | { t: "lang"; value: string } | { t: "font"; family: string } | { t: "fontSize"; size: number }
  /** Apps (docs/design/apps.md §5.3): Chats | Apps, an app chosen, its title bar, and what is done to its rows. */
  | AppsIntent;

/** A command for the window. */
export type Command = { t: "state"; state: ViewState } | { t: "raise" } | AppRowsCommand
  /** Text of a message that wasn't sent, back into the open chat's message box. */
  | { t: "unsent"; text: string } | { t: "askKill" } | { t: "open"; panel: "settings" | "info" | "" };

/** Start at login (an autostart entry for the app, which runs the node daemon). */
export interface AtLogin { get(): Promise<boolean>; set(on: boolean): Promise<void> }

/** The addresses a click in a message opens. */
export const OPENED_URL = /^(https?:\/\/|mailto:)[^\s]+$/i;

export interface ControllerDeps {
  /** The node daemon's API, or why there is none. */
  locate(): Promise<{ client: NodeClient } | { error: string }>;
  /** First run of an install: no node project yet. */
  needsSetup(): boolean;
  /** `level`: how much this computer's agents may do by themselves (its own permissions.json, docs §10.5). */
  setup(roots: string, atLogin: boolean, level?: string): Promise<void>;
  /** Starts the node daemon (through the resident app when there is one) and waits for its API. */
  startDaemon(): Promise<NodeClient>;
  setupInfo(): { dir: string; agents: string[] };
  atLogin: AtLogin;
  /** Where avatars are written for the window to load. */
  avatarDir: string;
  send(c: Command): void;
  /** The desktop's file chooser (pick-files.ts): the paths chosen, none if cancelled. */
  pickFiles?(title: string): Promise<string[]>;
  /** Brings a desktop's screen to the window (desk-screen.ts). */
  openScreen?(o: { url: string; headers: Record<string, string>; onEnd(why: string): void }): Promise<DeskScreen>;
  /** Files the agent sent into a chat: saved to Downloads, pictures cached (received-files.ts). */
  received?: ReceivedFiles;
  /** Files sent from here, remembered to draw sent pictures (sent-files.ts). */
  sentFiles?: { remember(paths: string[]): void; imageOf(name: string): string | undefined };
  /** The desktop's language (i18n.ts systemLang); default English. */
  systemLang?: Lang;
  /** The system's UI font per language and the families to pick from (fonts.ts). */
  fonts?: { system(lang: Lang): Promise<string | undefined>; list(): Promise<string[]> };
  /** The system's UI font already found (before the window started). */
  systemFont?: { lang: Lang; family: string };
  /** The app's own settings (prefs.ts). */
  prefs: { get(): Prefs; set(p: Prefs): void };
  /** Apps: where their pictures and map tiles are written for the window (default: next to the avatars), a map
   *  tile's bytes from its server, and the system's opener for an address (http, https, geo; a link in a message). */
  appCacheDir?: string;
  fetchTile?(url: string): Promise<Uint8Array>;
  openUrl?(url: string): Promise<boolean>;
  /** Opens an HTML app's own window (app-webview.ts); none: such apps open in the browser only. */
  openWebview?: OpenWebview;
  pollMs?: number;
  log?(s: string): void;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A desktop of the open chat's: its main agent's, or one on this computer. */
interface Desk extends DeskState { id: string; ref: DeskRef; worker?: string }
/** How often desktops are asked for, unless one is shown. */
const DESKS_MS = 10_000;

/** A reply being written: what chatSend gets, and what the window shows above the box. */
interface Replying { key: string; who: string; snippet: string; author: string; fromBot: boolean }

export class Controller {
  private client?: NodeClient;
  private mode: "boot" | "setup" | "unavailable" | "app" = "boot";
  private unavailable = "";
  private status?: NodeStatus;
  private statusError?: string;
  private chats = new Map<string, ChatState>();
  private loading = new Set<string>();
  private unread = new Map<string, number>();
  private avatars = new Map<string, string>();
  private avatarHash = new Map<string, string>();
  private picked = "";
  private problem?: string;
  private busy = false;
  private atLoginOn = false;
  private atLoginError?: string;
  /** This computer's permission level: as saved, and as the running daemon has it (they differ until it reloaded). */
  private level = "";
  private levelRunning = "";
  private levelError?: string;
  private pairReset = 0;
  /** Text that failed to send in a chat that isn't open: back in its box when it is opened. */
  private unsent = new Map<string, string>();
  /** Whether each chat's link was up at the last status. */
  private wasLinked = new Map<string, boolean>();
  /** Files the agent sent being downloaded, or that failed; pictures already asked for. */
  private fileStates = new Map<string, "loading" | "error">();
  private picturesAsked = new Set<string>();
  /** Replies sent from here (this run): drawn on their message when the transcript lacks them. */
  private sentReplies: { link: string; text: string; at: number; reply: RowReply }[] = [];
  private lastPairing = "";
  private timer?: ReturnType<typeof setInterval>;
  private events?: AbortController;
  private sent = "";
  private scheduled = false;
  private stopped = false;
  private prefs: Prefs;
  /** Files picked for the next message, per chat. */
  private attached = new Map<string, string[]>();
  /** The desktop's colour scheme, for theme "system" (unknown: dark). */
  private system?: "light" | "dark";
  /** The message the next one replies to, per chat. */
  private replying = new Map<string, Replying>();
  private jump = { key: "", index: -1, tick: 0 };
  private jumpTimer: ReturnType<typeof setTimeout> | undefined;
  /** The worker whose session is open, and its transcript. */
  private worker?: { name: string; chat: ChatState };
  /** Counts openings, so a load for an earlier one is dropped. */
  private workerGen = 0;
  private workerLoading = false;
  private workerAgain = false;
  /** This app to the daemons whose desktops it shows. */
  private readonly viewer = crypto.randomUUID().replaceAll("-", "");
  private desks: Desk[] = [];
  private deskHint = "";
  /** The link the desktops are of, and when they are asked for next. */
  private desksOf?: string;
  private desksAt = 0;
  private desksLoading = false;
  /** The desktop shown: how it was last seen, its screen, or why there is none. */
  private desk?: { seen: Desk; screen?: DeskScreen; opening?: boolean; error?: string };
  /** The system's UI font by language; the last one found (kept when a language has none). */
  private systemFonts = new Map<Lang, string>();
  private lastSystemFont = "";
  private fontList: string[] = [];
  /** The main agent's apps (Chats | Apps). */
  private readonly apps: AppsController;

  constructor(private readonly d: ControllerDeps) {
    this.prefs = d.prefs.get();
    if (d.systemFont) { this.systemFonts.set(d.systemFont.lang, d.systemFont.family); this.lastSystemFont = d.systemFont.family; }
    this.apps = new AppsController({
      client: () => this.client, link: () => this.currentId(), t: () => this.t, lang: () => this.lang(),
      dark: () => (this.prefs.theme === "system" ? this.system ?? "dark" : this.prefs.theme) === "dark",
      font: () => this.prefs.font || (this.systemFonts.get(this.lang()) ?? this.lastSystemFont),
      linked: () => !!linksOf(this.status).find((l) => l.id === this.currentId())?.linked,
      agent: () => { const l = linksOf(this.status).find((x) => x.id === this.currentId()); return l ? linkLabel(l) : ""; },
      send: (c) => d.send(c), render: () => this.render(), cacheDir: d.appCacheDir ?? join(d.avatarDir, "apps"),
      ...(d.pickFiles ? { pickFiles: d.pickFiles } : {}), ...(d.fetchTile ? { fetchTile: d.fetchTile } : {}), ...(d.openUrl ? { openUrl: d.openUrl } : {}),
      ...(d.openWebview ? { openWebview: d.openWebview } : {}),
      main: () => linksOf(this.status).find((l) => l.id === this.currentId())?.main ?? "",
    });
  }

  /** Shows an app in the window (the tray's pinned apps): of the main agent `link` when given, else the one open. */
  async openApp(id: string, link?: string) {
    // A window just opened for this doesn't know the main agents yet: kept until it does (not for long: what the
    // tray asked a minute ago is no longer wanted).
    this.wantApp = { id, ...(link !== undefined ? { link } : {}), until: Date.now() + 30_000 };
    this.d.send({ t: "open", panel: "" });
    await this.openWanted();
  }
  private wantApp?: { id: string; link?: string; until: number };
  private async openWanted() {
    const w = this.wantApp;
    if (!w) return;
    if (Date.now() > w.until) { this.wantApp = undefined; return; }
    // The app is another agent's than the one the window is on: only once that agent is known here.
    if (!this.client || !this.status || (w.link !== undefined && !linksOf(this.status).some((l) => l.id === w.link))) return;
    this.wantApp = undefined;
    if (w.link !== undefined && w.link !== this.currentId()) { this.picked = w.link; this.unread.delete(w.link); this.closeWorker(); this.closeDesk(); }
    await this.apps.openApp(w.id);
    this.render();
  }

  private lang(): Lang { return resolveLang(isLang(this.prefs.lang) ? this.prefs.lang : "system", this.d.systemLang ?? "en"); }
  private get t(): T { const l = this.lang(); return l === "en" ? EN : tr(l); }

  /** The system's UI font for the app's language, found once per language. */
  private async systemFont() {
    const lang = this.lang();
    if (!this.d.fonts || this.systemFonts.has(lang)) return;
    const f = await this.d.fonts.system(lang).catch(() => undefined);
    if (!f) return;
    this.systemFonts.set(lang, f);
    this.lastSystemFont = f;
    this.render();
  }

  /** The desktop's colour scheme changed (or became known). */
  setSystemScheme(s: "light" | "dark" | undefined) { this.system = s; this.render(); }

  private setPrefs(p: Partial<Prefs>) {
    this.prefs = { ...this.prefs, ...p };
    try { this.d.prefs.set(this.prefs); } catch (e) { this.problem = this.t("Settings not saved: {error}", { error: msg(e) }); }
    this.render();
  }

  async start() {
    if (this.d.fonts) {
      void this.systemFont();
      void this.d.fonts.list().then((l) => { this.fontList = l; this.render(); }, () => {});
    }
    this.atLoginOn = await this.d.atLogin.get().catch(() => false);
    const r = await this.d.locate();
    if ("client" in r) await this.useClient(r.client);
    else if (this.d.needsSetup()) { this.mode = "setup"; this.render(); }
    else { this.mode = "unavailable"; this.unavailable = r.error; this.render(); }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.jumpTimer);
    this.events?.abort();
    this.desk?.screen?.close();
    this.apps.stop();
  }

  private async useClient(client: NodeClient) {
    this.client = client;
    this.mode = "app";
    this.problem = undefined;
    await this.refresh();
    void this.loadLevel();
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.refresh(), this.d.pollMs ?? 1500);
    this.events?.abort();
    this.events = new AbortController();
    void client.events((ev) => this.onEvent(ev), this.events.signal);
  }

  /** This computer's permission level, from its daemon (one from before the setting has no such answer: no row). */
  private async loadLevel() {
    const c = this.client;
    if (!c) return;
    try {
      const r = await c.level();
      if (c !== this.client) return;
      const changed = r.level !== this.level || r.running !== this.levelRunning;
      this.level = r.level; this.levelRunning = r.running;
      if (changed) this.render();
    } catch { /* an older daemon, or one that is reloading: asked again */ }
  }

  /** The status, then whatever follows from it: chats to load, avatars, the pairing form to clear. */
  async refresh() {
    if (!this.client || this.stopped) return;
    // A saved level the daemon doesn't run with yet: it is reloading (or waits for turns to end); ask until it has.
    if (this.level !== this.levelRunning || !this.level) void this.loadLevel();
    try { this.status = await this.client.status(); this.statusError = undefined; }
    catch (e) {
      // The daemon reloaded (a changed permission level does that) or was started again: its API is at another
      // port then. Found again, the app goes on with it.
      const again = await this.d.locate().catch(() => undefined);
      if (again && "client" in again && again.client.base !== this.client.base) return this.useClient(again.client);
      this.status = undefined; this.statusError = msg(e);
    }
    const p = this.status?.pairing;
    const pairing = p ? `${p.state}${p.state === "waiting" ? p.code : ""}` : "";
    if (p?.state === "paired" && this.lastPairing.startsWith("waiting")) this.pairReset++;
    this.lastPairing = pairing;
    // The open worker: gone from this computer, its view closes; else its new rows.
    if (this.worker && this.status) {
      if (!this.status.workers.some((w) => w.name === this.worker!.name)) this.closeWorker();
      else void this.loadWorker();
    }
    void this.loadDesks();
    let appsBack = false;
    for (const l of linksOf(this.status)) {
      if (!this.chats.has(l.id)) this.chats.set(l.id, emptyChat());
      // Back after the link was down: what happened meanwhile (events then were not sent here).
      const back = l.linked && this.wasLinked.get(l.id) === false;
      if (back && l.id === this.currentId()) appsBack = true;
      this.wasLinked.set(l.id, l.linked);
      if (l.linked && (this.chats.get(l.id)!.lastId === 0 || back)) void this.load(l.id, back);
      const hash = l.identity?.avatar ?? "";
      if (hash !== (this.avatarHash.get(l.id) ?? "")) void this.loadAvatar(l.id, hash);
    }
    this.apps.sync(appsBack);
    void this.openWanted();
    this.render();
  }

  // ── the agents' own desktops (docs §18.6p) ──

  private async loadDesks(now = false) {
    const c = this.client, links = linksOf(this.status), link = this.currentId();
    if (!c || !links.length) return;
    if (this.desksOf !== link) { this.desksOf = link; this.desks = []; this.deskHint = ""; now = true; }
    if (this.desksLoading || (!now && !this.desk && Date.now() < this.desksAt)) return;
    this.desksLoading = true;
    this.desksAt = Date.now() + DESKS_MS;
    try {
      const up = links.find((l) => l.id === link)?.linked;
      const [main, here] = await Promise.all([up ? c.desks(this.viewer, link).catch((e: unknown) => ({ failed: msg(e) })) : undefined, c.desks(this.viewer).catch(() => undefined)]);
      if (this.currentId() !== link) { this.desksAt = 0; return; }
      // An older main daemon says so itself; other failures pass (the link is down, …).
      this.deskHint = !main ? this.deskHint : "failed" in main ? (/too old/.test(main.failed) ? this.t("The main agent's UniQlaw is too old to show its desktop here.") : this.deskHint)
        : main.allowed === false ? this.t("Not shown to this computer. On the main agent's side, set computers.desktop.fromComputers to true.") : "";
      const was = (where: string) => this.desks.filter((d) => d.id.startsWith(where));
      this.desks = [...(main && !("failed" in main) ? this.desksIn(main, link) : was("main|")), ...(here ? this.desksIn(here) : was("here|"))];
      if (this.desk) {
        const d = this.desks.find((x) => x.id === this.desk!.seen.id);
        if (d) this.desk.seen = d;
        else if (main && !("failed" in main)) this.closeDesk();
        void this.showScreen();
      }
      this.render();
    } finally { this.desksLoading = false; }
  }
  private desksIn(s: Desks, link?: string): Desk[] {
    const one = (d: DeskState, desktop?: string, worker?: string): Desk => ({ ...d, id: `${link === undefined ? "here" : "main"}|${desktop ?? ""}`, ref: { ...(link === undefined ? {} : { link }), ...(desktop ? { desktop } : {}) }, ...(worker ? { worker } : {}) });
    return [...(s.desktop ? [one(s.desktop)] : []), ...(s.workers ?? []).map((w) => one(w, w.desktop, w.worker))];
  }
  private deskRow(d: Desk): DeskV {
    const t = this.t, name = d.worker ? t("Desktop of worker {name}", { name: d.worker }) : t("The agent's desktop");
    return { id: d.id, state: d.state, name: d.ref.link === undefined ? t("{name} on this computer", { name }) : name,
      note: d.hold ? (d.hold.mine ? t("You operate it") : t("{name} operates it", { name: d.hold.by })) : d.state === "running" ? t("Running") : d.state === "starting" ? t("Starting…") : d.state === "error" ? d.error ?? "" : t("Not running") };
  }
  private deskView(): DeskViewV {
    const k = this.desk;
    if (!k) return NO_DESK;
    const d = k.seen;
    return { ...this.deskRow(d), error: k.error ?? d.error ?? "", mine: !!d.hold?.mine, held: d.hold && !d.hold.mine ? d.hold.by : "", socket: k.screen?.socket ?? "" };
  }
  /** The screen of the desktop shown, once it runs; after it ended by itself, only when asked again. */
  private async showScreen() {
    const k = this.desk, c = this.client;
    if (!k || !c || !this.d.openScreen || k.screen || k.opening || k.error !== undefined || k.seen.state !== "running") return;
    k.opening = true;
    try {
      const s = await this.d.openScreen({ ...c.deskScreen(this.viewer, k.seen.ref), onEnd: (why) => { delete k.screen; k.error = why || this.t("The connection to the desktop ended."); this.render(); } });
      if (this.desk === k && !this.stopped) k.screen = s; else s.close();
    } catch (e) { k.error = msg(e); } finally { k.opening = false; }
    this.render();
  }
  private closeDesk() {
    const k = this.desk;
    if (!k) return;
    this.desk = undefined;
    // Given back at once, not when the daemon notices that the viewer is gone.
    const back = k.seen.hold?.mine ? this.client?.controlDesk("release", this.viewer, k.seen.ref) : undefined;
    void Promise.resolve(back).catch(() => undefined).then(() => k.screen?.close());
  }
  private async deskAct(action: "take" | "release" | "start" | "show") {
    const k = this.desk, c = this.client;
    if (!k || !c) return;
    delete k.error;
    if (action !== "show") {
      try {
        const s = await c.controlDesk(action, this.viewer, k.seen.ref);
        const d = this.desksIn(s, k.seen.ref.link).find((x) => x.id === k.seen.id);
        // Closed while it was being taken over: nobody is there to operate it.
        if (this.desk !== k) { if (d?.hold?.mine) await c.controlDesk("release", this.viewer, k.seen.ref).catch(() => undefined); return; }
        if (d) { k.seen = d; this.desks = this.desks.map((x) => (x.id === d.id ? d : x)); }
      } catch (e) { this.problemOf(k, msg(e)); }
    }
    this.render();
    await this.showScreen();
  }
  /** With the screen still there, an error passes; without it, it says why. */
  private problemOf(k: NonNullable<Controller["desk"]>, why: string) {
    k.error = why;
    if (k.screen) setTimeout(() => { if (k.screen && k.error === why) { delete k.error; this.render(); } }, 6000);
  }

  private async loadAvatar(link: string, hash: string) {
    this.avatarHash.set(link, hash);
    if (!hash) { this.avatars.delete(link); this.render(); return; }
    try {
      const a = await this.client!.avatar(link);
      if (!a || this.avatarHash.get(link) !== hash) return;
      const ext = a.type.includes("png") ? "png" : a.type.includes("svg") ? "svg" : a.type.includes("webp") ? "webp" : "jpg";
      mkdirSync(this.d.avatarDir, { recursive: true });
      const file = join(this.d.avatarDir, `${link || "first"}-${hash.replace(/[^\w-]/g, "").slice(0, 32)}.${ext}`);
      writeFileSync(file, a.body);
      this.avatars.set(link, file);
      this.render();
    } catch { this.avatarHash.delete(link); /* next refresh tries again */ }
  }

  /** New rows of a main agent's chat. Replies arriving in a chat that is not open count as unread. */
  private async load(link: string, again = false) {
    if (!this.client || this.loading.has(link)) return;
    this.loading.add(link);
    try {
      const before = this.chats.get(link) ?? emptyChat();
      // Again (the link was down): the recent rows, ones already here too (a tool row may have its result since).
      const r = await this.client.chatHistory(again ? 0 : before.lastId, link);
      const now = this.chats.get(link) ?? emptyChat();
      const next = { ...(again ? updateEntries(now, r.entries) : addEntries(now, r.entries)), ...(now.lastId === 0 || again ? { choices: r.choices } : {}) };
      if (now.lastId > 0 && link !== this.currentId()) {
        const replies = shownReplies(r.entries.filter((e) => e.id > now.lastId));
        if (replies) this.unread.set(link, (this.unread.get(link) ?? 0) + replies);
      }
      this.chats.set(link, next);
      this.render();
    } catch { /* link down: the next event or refresh loads it */ } finally { this.loading.delete(link); }
  }

  /** New rows of the open worker's session (one load at a time; asked again meanwhile: once more after). */
  private async loadWorker() {
    const w = this.worker;
    if (!this.client || !w) return;
    if (this.workerLoading) { this.workerAgain = true; return; }
    this.workerLoading = true;
    const gen = this.workerGen;
    try {
      const r = await this.client.sessionTranscript(`worker:${w.name}`, w.chat.lastId);
      // Closed, or opened again, while it loaded.
      if (this.worker && gen === this.workerGen) { this.worker = { name: w.name, chat: addEntries(this.worker.chat, r.entries) }; this.render(); }
    } catch { /* the next event or refresh loads it */ } finally {
      this.workerLoading = false;
      if (this.workerAgain) { this.workerAgain = false; void this.loadWorker(); }
    }
  }

  private onEvent(ev: { type: string; channelKey?: string; [k: string]: unknown }) {
    if (ev.type === "app") { this.apps.onEvent(ev); return; }
    const key = String(ev.channelKey ?? "");
    if (key.startsWith("worker:")) {
      if (!this.worker || key !== `worker:${this.worker.name}`) return;
      const r = applyEvent(this.worker.chat, ev);
      this.worker = { name: this.worker.name, chat: r.state };
      this.render();
      if (r.reload) void this.loadWorker();
      return;
    }
    if (!key.startsWith("computer:")) return;
    const link = String(ev.link ?? "");
    const r = applyEvent(this.chats.get(link) ?? emptyChat(), ev);
    this.chats.set(link, r.state);
    this.render();
    if (r.reload) void this.load(link);
  }

  private currentId() { return currentOf(linksOf(this.status), this.picked); }

  /** Runs an action; its error shows in the window. A status it returns is shown at once. */
  private async act(f: () => Promise<unknown>) {
    this.busy = true; this.problem = undefined; this.render();
    try {
      const r = await f();
      if (r && typeof r === "object" && "access" in r && "workers" in r) { this.status = r as NodeStatus; this.render(); }
      await this.refresh();
    } catch (e) { this.problem = msg(e); }
    finally { this.busy = false; this.render(); }
  }

  async handle(i: Intent) {
    const c = this.client;
    if (APPS_INTENTS.has(i.t)) { await this.apps.handle(i as AppsIntent); return; }
    switch (i.t) {
      case "select": {
        this.picked = i.id; this.unread.delete(i.id); this.closeWorker(); this.closeDesk(); this.render(); void this.loadDesks(); this.apps.sync();
        const text = this.unsent.get(i.id);
        if (text !== undefined) { this.unsent.delete(i.id); this.d.send({ t: "unsent", text }); }
        return;
      }
      case "dismissError": this.problem = undefined; this.render(); return;
      case "theme": this.setPrefs({ theme: i.value === "light" || i.value === "dark" ? i.value : "system" }); return;
      case "showInternal": this.setPrefs({ showInternal: i.on }); return;
      case "lang": this.setPrefs({ lang: isLang(i.value) ? i.value : "system" }); void this.systemFont(); return;
      case "font": this.setPrefs({ font: String(i.family ?? "").slice(0, 200) }); return;
      case "fontSize": if (FONT_SIZES.includes(i.size)) this.setPrefs({ fontSize: i.size }); return;
      case "layout": {
        const side = clampWidth(i.side, SIDE_WIDTH, this.prefs.sideWidth);
        const info = clampWidth(i.info, INFO_WIDTH, this.prefs.infoWidth);
        if (side !== this.prefs.sideWidth || info !== this.prefs.infoWidth) this.setPrefs({ sideWidth: side, infoWidth: info });
        return;
      }
      case "reply": this.startReply(i.key); return;
      case "jump": this.jumpTo(i.key); return;
      case "quote": this.startReply(i.key, i.text); return;
      case "cancelReply": this.replying.delete(this.currentId()); this.render(); return;
      case "openWorker": {
        this.closeDesk();
        if (this.worker?.name === i.name) { this.render(); return; }
        this.worker = { name: i.name, chat: emptyChat() };
        this.workerGen++;
        this.render();
        await this.loadWorker();
        return;
      }
      case "openDesk": {
        const d = this.desks.find((x) => x.id === i.id);
        if (!d || this.desk?.seen.id === i.id) return;
        this.closeDesk();
        this.desk = { seen: d };
        this.render();
        await this.showScreen();
        return;
      }
      case "closeDesk": this.closeDesk(); this.render(); return;
      case "desk": await this.deskAct(i.action); return;
      case "closeWorker": this.closeWorker(); this.render(); return;
      case "file": await this.openFile(i.id); return;
      case "openUrl": {
        // What the words are is the agent's to say, what is opened is not: web addresses and mail only, the links
        // the web console and the phone make (md-parse.ts SAFE_URL); never a file or a program's own scheme.
        if (!OPENED_URL.test(i.url) || !this.d.openUrl) return;
        if (!(await this.d.openUrl(i.url).catch(() => false))) { this.problem = this.t("Nothing on this computer opens it."); this.render(); }
        return;
      }
      case "send": {
        if (!c) return;
        const files = this.attached.get(i.link) ?? [];
        if (!i.text.trim() && !files.length) return;
        // Out of the box while they upload (a second Send doesn't send them again); back if the send fails. The reply
        // it quotes too.
        const r = this.replying.get(i.link);
        this.attached.delete(i.link);
        this.replying.delete(i.link);
        let sent = false;
        await this.act(async () => {
          await c.chatSend(i.text, i.link, files, r ? { snippet: r.snippet, author: r.author, fromBot: r.fromBot, messageId: r.key } : undefined);
          sent = true;
        });
        if (sent) {
          this.d.sentFiles?.remember(files);
          // What it replied to, in case the main daemon doesn't keep it (older ones drop it).
          if (r) {
            this.sentReplies.push({ link: i.link, text: i.text, at: Date.now(), reply: { author: r.author, fromBot: r.fromBot, snippet: r.snippet, messageId: r.key } });
            if (this.sentReplies.length > 200) this.sentReplies.shift();
          }
        }
        else {
          if (files.length) this.attached.set(i.link, [...new Set([...files, ...(this.attached.get(i.link) ?? [])])].slice(0, CHAT_FILES_MAX));
          if (r && !this.replying.has(i.link)) this.replying.set(i.link, r);
          this.render();
          // The window cleared its box on Send: the words go back (the open chat's box, or when that chat is opened).
          if (i.text.trim()) {
            if (this.currentId() === i.link) this.d.send({ t: "unsent", text: i.text });
            else this.unsent.set(i.link, [i.text, this.unsent.get(i.link)].filter(Boolean).join("\n"));
          }
        }
        return;
      }
      case "attach": {
        const link = this.currentId();
        let paths = i.paths;
        if (!paths) {
          if (!this.d.pickFiles) return;
          try { paths = await this.d.pickFiles(this.t("Send files")); } catch (e) { this.problem = msg(e); this.render(); return; }
        }
        const all = [...new Set([...(this.attached.get(link) ?? []), ...paths])];
        if (all.length > CHAT_FILES_MAX) this.problem = this.t("At most {n} files per message.", { n: CHAT_FILES_MAX });
        this.attached.set(link, all.slice(0, CHAT_FILES_MAX));
        this.render();
        return;
      }
      case "unattach": {
        const link = this.currentId();
        this.attached.set(link, (this.attached.get(link) ?? []).filter((_, k) => k !== i.index));
        this.render();
        return;
      }
      case "answer":
        if (!c) return;
        if (i.kind === "approval") return this.act(() => c.answer(i.id, i.index));
        return this.act(async () => {
          const link = this.currentId();
          await c.chatChoice(i.id, i.index, link);
          const s = this.chats.get(link);
          if (s) this.chats.set(link, { ...s, choices: s.choices.filter((x) => x.id !== i.id) });
        });
      case "access": if (c) await this.act(() => c.setAccess(i.on ? "connect" : "disconnect", i.link)); return;
      case "pair": if (c) await this.act(() => c.pair(i.main, i.name || undefined)); return;
      case "cancelPair": if (c) await this.act(() => c.cancelPair()); return;
      case "unpair": {
        if (!c) return;
        const l = linksOf(this.status).find((x) => x.id === i.link);
        await this.act(() => c.unpair(i.link || l?.main || ""));
        return;
      }
      case "kill": if (c) await this.act(() => c.kill()); return;
      case "atLogin": {
        this.busy = true; this.atLoginError = undefined; this.render();
        try { await this.d.atLogin.set(i.on); this.atLoginOn = i.on; } catch (e) { this.atLoginError = msg(e); }
        this.busy = false; this.render();
        return;
      }
      case "level": {
        if (!c || !i.level || i.level === this.level) return;
        this.busy = true; this.levelError = undefined; this.render();
        try {
          const r = await c.setLevel(i.level);
          this.level = r.level; this.levelRunning = r.running;
          // The daemon reloads by itself; one that can't (started by hand, without a restart handler) says so.
          if (r.reload === "unavailable") this.levelError = this.t("Saved, but UniQlaw could not reload by itself. Quit it and start it again for the level to apply.");
        } catch (e) { this.levelError = msg(e); }
        this.busy = false; this.render();
        return;
      }
      case "setup": {
        this.busy = true; this.problem = undefined; this.render();
        try { await this.d.setup(i.roots, i.atLogin, i.level); if (i.atLogin) this.atLoginOn = true; await this.useClient(await this.d.startDaemon()); }
        catch (e) { this.problem = msg(e); }
        this.busy = false; this.render();
        return;
      }
      case "start": {
        this.busy = true; this.problem = undefined; this.render();
        try { await this.useClient(await this.d.startDaemon()); } catch (e) { this.problem = msg(e); }
        this.busy = false; this.render();
        return;
      }
    }
  }

  private closeWorker() { if (this.worker) { this.worker = undefined; this.workerGen++; } }

  /** Reply to a message of the open chat: the whole of it, or the part quoted. */
  private startReply(key: string, quote?: string) {
    if (this.worker) return;
    const link = this.currentId();
    const chat = this.chats.get(link);
    const r = chat && rows(chat).find((x) => x.key === key);
    // Not to one's own message; not to a reply still being written.
    if (!r || (r.kind !== "agent" && r.kind !== "other") || r.kind === "agent" && r.live) return;
    // A file with no caption: its name is what the reply quotes.
    const snippet = (quote ?? (r.text || (r.kind === "agent" && r.file ? `📎 ${r.file.name}` : ""))).trim().slice(0, 1000);
    if (!snippet) return;
    const l = linksOf(this.status).find((x) => x.id === link);
    const agent = l ? linkLabel(l) : "";
    // The agent reads "Replying to you" for its own message (fromBot); a person's message names them.
    this.replying.set(link, {
      key, snippet, fromBot: r.kind === "agent",
      who: r.kind === "agent" ? agent : r.who,
      author: (r.kind === "agent" ? l?.identity?.name ?? agent : r.who).slice(0, 64),
    });
    this.render();
  }

  /** Shows the message a quote answers and lights it a moment (like Telegram); nothing when it isn't loaded. */
  private jumpTo(key: string) {
    const index = this.page().messages.findIndex((m) => m.key === key);
    if (!key || index < 0) return;
    this.jump = { key, index, tick: this.jump.tick + 1 };
    clearTimeout(this.jumpTimer);
    this.jumpTimer = setTimeout(() => { this.jump = { ...this.jump, key: "" }; this.render(); }, 1500);
    this.render();
  }

  /** The state for the window (also what tests read). */
  view(): ViewState {
    const p = this.prefs;
    const page = this.page();
    const app = page.view === "app";
    const r = app && !page.workerView.name ? this.replying.get(page.current) : undefined;
    const system = this.systemFonts.get(this.lang()) ?? this.lastSystemFont;
    const fonts = [...new Set([...this.fontList, ...[p.font, system].filter((f) => f && !this.fontList.includes(f))])];
    return { ...page, theme: p.theme === "system" ? this.system ?? "dark" : p.theme, themeSetting: p.theme, showInternal: p.showInternal,
      attachments: app ? (this.attached.get(page.current) ?? []).map((path) => ({ name: basename(path), path, image: isImage(path) })) : [],
      replying: r ? { key: r.key, who: r.who, text: r.snippet } : { key: "", who: "", text: "" }, jump: { ...this.jump },
      ...(app ? { desks: this.desks.map((d) => this.deskRow(d)), deskHint: this.deskHint, desk: this.deskView() } : {}),
      lang: this.lang(), langSetting: isLang(p.lang) ? p.lang : "system", fontFamily: p.font || system, fontSetting: p.font, fonts,
      fontSize: p.fontSize, sideWidth: p.sideWidth, infoWidth: p.infoWidth };
  }

  private page(): ViewState {
    if (this.mode === "setup") {
      const s = this.d.setupInfo();
      return { ...emptyView(), view: "setup", busy: this.busy, error: this.problem ?? "", setupDir: s.dir,
        setupAgents: s.agents.length ? this.t("Coding agents: {list}", { list: s.agents.join(", ") }) : this.t("No claude or codex found. Install one, then restart UniQlaw.") };
    }
    if (this.mode === "unavailable" || this.mode === "boot") {
      return { ...emptyView(), view: "unavailable", busy: this.busy, error: this.problem ?? "", unavailableMessage: this.unavailable };
    }
    const v = buildView({ ...(this.status ? { status: this.status } : {}), ...(this.statusError ? { statusError: this.statusError } : {}), chats: this.chats,
      current: this.picked, unread: this.unread, avatars: this.avatars, ...(this.problem ? { problem: this.problem } : {}), busy: this.busy, showInternal: this.prefs.showInternal,
      lang: this.lang(), ...(this.worker ? { worker: this.worker } : {}), sentReply: (text: string, at: number) => this.sentReplyOf(text, at), ...(this.d.sentFiles ? { imageOf: (n: string) => this.d.sentFiles!.imageOf(n) } : {}),
      fileOf: (id: string) => this.fileOf(id),
      atLogin: this.atLoginOn, ...(this.atLoginError ? { atLoginError: this.atLoginError } : {}), pairReset: this.pairReset });
    Object.assign(v, { level: this.level, levelPending: !!this.level && this.level !== this.levelRunning, levelError: this.levelError ?? "" });
    // Apps only where the chats are (not while pairing).
    return v.view === "app" ? { ...v, ...this.apps.viewState() } : v;
  }

  /** The reply a message of the open chat had when it was sent from here (the same text, sent around then). */
  private sentReplyOf(text: string, at: number): RowReply | undefined {
    const link = this.currentId();
    return this.sentReplies.findLast((x) => x.link === link && x.text === text && Math.abs(x.at - at) < 120_000)?.reply;
  }

  /** A file the agent sent, as the chat shows it: downloading, failed, saved (with its picture once fetched). */
  private fileOf(id: string): { state: "" | "loading" | "saved" | "error"; picture?: string } {
    const r = this.d.received;
    const picture = r?.picture(id);
    const state = this.fileStates.get(id) ?? (r?.savedPath(id) ? "saved" : "");
    return { state, ...(picture ? { picture } : {}) };
  }

  /** The open chat's file with this id (only files of the chat on screen are fetched). */
  private chatFileRow(id: string) {
    const link = this.currentId();
    const row = rows(this.chats.get(link) ?? emptyChat()).find((r) => r.kind === "agent" && r.file?.id === id);
    return row?.kind === "agent" && row.file ? { link, file: row.file } : undefined;
  }

  /** A click on a file: open it if it was saved, else download it into Downloads, then open it. */
  private async openFile(id: string) {
    const r = this.d.received;
    const c = this.client;
    if (!r || !c) return;
    const done = r.savedPath(id);
    if (done) { r.open(done); return; }
    const f = this.chatFileRow(id);
    if (!f || this.fileStates.get(id) === "loading") return;
    this.fileStates.set(id, "loading");
    this.render();
    try {
      const body = await c.chatFile(id, f.link);
      const path = r.save(id, f.file.name, body);
      this.fileStates.delete(id);
      if (isPicture(f.file.name, body.length) && !r.picture(id)) r.keepPicture(id, body);
      r.open(path);
    } catch (e) {
      this.fileStates.set(id, "error");
      this.problem = this.t("Couldn't download {name}: {error}", { name: f.file.name, error: msg(e) });
    }
    this.render();
  }

  /** Pictures the agent sent into the open chat: fetched once each, to be drawn there. */
  private fetchPictures() {
    const r = this.d.received;
    const c = this.client;
    if (!r || !c || this.worker) return;
    const link = this.currentId();
    for (const row of rows(this.chats.get(link) ?? emptyChat())) {
      if (row.kind !== "agent" || !row.file || !isPicture(row.file.name, row.file.size)) continue;
      const id = row.file.id;
      if (this.picturesAsked.has(id) || r.picture(id)) continue;
      this.picturesAsked.add(id);
      void c.chatFile(id, link).then((body) => { r.keepPicture(id, body); this.render(); }, () => { /* drawn as a file card only */ });
    }
  }

  /** Sends the state when it changed (at most once per tick). */
  render() {
    if (this.scheduled || this.stopped || this.mode === "boot") return;
    this.fetchPictures();
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const state = this.view();
      const json = JSON.stringify(state);
      if (json === this.sent) return;
      this.sent = json;
      this.d.send({ t: "state", state });
    });
  }
}
