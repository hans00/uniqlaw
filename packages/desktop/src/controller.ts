// The window's logic (the Rust window only draws, window/src/lib.rs): which page to show, the node's status
// (polled), the chat with each main agent (history, then live events), and what the person's intents do. Before
// there is a daemon to talk to: first-run setup, or a Start button.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CHAT_FILES_MAX } from "@uniqlaw/core";
import type { NodeClient, NodeStatus } from "./client.ts";
import { addEntries, applyEvent, emptyChat, type ChatState } from "./model.ts";
import type { Prefs } from "./prefs.ts";
import { buildView, currentOf, emptyView, linksOf, type ThemeSetting, type ViewState } from "./view.ts";

/** What the window reports (window/src/lib.rs `wire`). */
export type Intent =
  | { t: "select"; id: string } | { t: "send"; link: string; text: string }
  | { t: "answer"; kind: "approval" | "choice"; id: string; index: number }
  | { t: "access"; link: string; on: boolean } | { t: "pair"; main: string; name: string } | { t: "cancelPair" }
  | { t: "unpair"; link: string } | { t: "atLogin"; on: boolean } | { t: "kill" }
  | { t: "setup"; roots: string; atLogin: boolean } | { t: "start" } | { t: "dismissError" }
  | { t: "theme"; value: ThemeSetting } | { t: "showInternal"; on: boolean }
  /** Files for the next message: chosen in the desktop's file chooser (paths: given, by tests). */
  | { t: "attach"; paths?: string[] } | { t: "unattach"; index: number };

/** A command for the window. */
export type Command = { t: "state"; state: ViewState } | { t: "raise" } | { t: "askKill" } | { t: "open"; panel: "settings" | "info" | "" };

/** Start at login (an autostart entry for the app, which runs the node daemon). */
export interface AtLogin { get(): Promise<boolean>; set(on: boolean): Promise<void> }

export interface ControllerDeps {
  /** The node daemon's API, or why there is none. */
  locate(): Promise<{ client: NodeClient } | { error: string }>;
  /** First run of an install: no node project yet. */
  needsSetup(): boolean;
  setup(roots: string, atLogin: boolean): Promise<void>;
  /** Starts the node daemon (through the resident app when there is one) and waits for its API. */
  startDaemon(): Promise<NodeClient>;
  setupInfo(): { dir: string; agents: string[] };
  atLogin: AtLogin;
  /** Where avatars are written for the window to load. */
  avatarDir: string;
  send(c: Command): void;
  /** The desktop's file chooser (pick-files.ts): the paths chosen, none if cancelled. */
  pickFiles?(): Promise<string[]>;
  /** The app's own settings (prefs.ts). */
  prefs: { get(): Prefs; set(p: Prefs): void };
  pollMs?: number;
  log?(s: string): void;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
  private pairReset = 0;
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

  constructor(private readonly d: ControllerDeps) { this.prefs = d.prefs.get(); }

  /** The desktop's colour scheme changed (or became known). */
  setSystemScheme(s: "light" | "dark" | undefined) { this.system = s; this.render(); }

  private setPrefs(p: Partial<Prefs>) {
    this.prefs = { ...this.prefs, ...p };
    try { this.d.prefs.set(this.prefs); } catch (e) { this.problem = `Settings not saved: ${msg(e)}`; }
    this.render();
  }

  async start() {
    this.atLoginOn = await this.d.atLogin.get().catch(() => false);
    const r = await this.d.locate();
    if ("client" in r) await this.useClient(r.client);
    else if (this.d.needsSetup()) { this.mode = "setup"; this.render(); }
    else { this.mode = "unavailable"; this.unavailable = r.error; this.render(); }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.events?.abort();
  }

  private async useClient(client: NodeClient) {
    this.client = client;
    this.mode = "app";
    this.problem = undefined;
    await this.refresh();
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.refresh(), this.d.pollMs ?? 1500);
    this.events?.abort();
    this.events = new AbortController();
    void client.events((ev) => this.onEvent(ev), this.events.signal);
  }

  /** The status, then whatever follows from it: chats to load, avatars, the pairing form to clear. */
  async refresh() {
    if (!this.client || this.stopped) return;
    try { this.status = await this.client.status(); this.statusError = undefined; }
    catch (e) { this.status = undefined; this.statusError = msg(e); }
    const p = this.status?.pairing;
    const pairing = p ? `${p.state}${p.state === "waiting" ? p.code : ""}` : "";
    if (p?.state === "paired" && this.lastPairing.startsWith("waiting")) this.pairReset++;
    this.lastPairing = pairing;
    for (const l of linksOf(this.status)) {
      if (!this.chats.has(l.id)) this.chats.set(l.id, emptyChat());
      if (l.linked && this.chats.get(l.id)!.lastId === 0) void this.load(l.id);
      const hash = l.identity?.avatar ?? "";
      if (hash !== (this.avatarHash.get(l.id) ?? "")) void this.loadAvatar(l.id, hash);
    }
    this.render();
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
  private async load(link: string) {
    if (!this.client || this.loading.has(link)) return;
    this.loading.add(link);
    try {
      const before = this.chats.get(link) ?? emptyChat();
      const r = await this.client.chatHistory(before.lastId, link);
      const now = this.chats.get(link) ?? emptyChat();
      const next = { ...addEntries(now, r.entries), ...(now.lastId === 0 ? { choices: r.choices } : {}) };
      if (now.lastId > 0 && link !== this.currentId()) {
        const replies = r.entries.filter((e) => e.id > now.lastId && e.kind === "assistant").length;
        if (replies) this.unread.set(link, (this.unread.get(link) ?? 0) + replies);
      }
      this.chats.set(link, next);
      this.render();
    } catch { /* link down: the next event or refresh loads it */ } finally { this.loading.delete(link); }
  }

  private onEvent(ev: { type: string; channelKey?: string; [k: string]: unknown }) {
    if (!String(ev.channelKey ?? "").startsWith("computer:")) return;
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
    switch (i.t) {
      case "select": this.picked = i.id; this.unread.delete(i.id); this.render(); return;
      case "dismissError": this.problem = undefined; this.render(); return;
      case "theme": this.setPrefs({ theme: i.value === "light" || i.value === "dark" ? i.value : "system" }); return;
      case "showInternal": this.setPrefs({ showInternal: i.on }); return;
      case "send": {
        if (!c) return;
        const files = this.attached.get(i.link) ?? [];
        if (!i.text.trim() && !files.length) return;
        // Out of the box while they upload (a second Send doesn't send them again); back if the send fails.
        this.attached.delete(i.link);
        let sent = false;
        await this.act(async () => { await c.chatSend(i.text, i.link, files); sent = true; });
        if (!sent && files.length) { this.attached.set(i.link, [...new Set([...files, ...(this.attached.get(i.link) ?? [])])].slice(0, CHAT_FILES_MAX)); this.render(); }
        return;
      }
      case "attach": {
        const link = this.currentId();
        let paths = i.paths;
        if (!paths) {
          if (!this.d.pickFiles) return;
          try { paths = await this.d.pickFiles(); } catch (e) { this.problem = msg(e); this.render(); return; }
        }
        const all = [...new Set([...(this.attached.get(link) ?? []), ...paths])];
        if (all.length > CHAT_FILES_MAX) this.problem = `At most ${CHAT_FILES_MAX} files per message.`;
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
      case "setup": {
        this.busy = true; this.problem = undefined; this.render();
        try { await this.d.setup(i.roots, i.atLogin); if (i.atLogin) this.atLoginOn = true; await this.useClient(await this.d.startDaemon()); }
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

  /** The state for the window (also what tests read). */
  view(): ViewState {
    const t = this.prefs.theme;
    const page = this.page();
    return { ...page, theme: t === "system" ? this.system ?? "dark" : t, themeSetting: t, showInternal: this.prefs.showInternal,
      attachments: page.view === "app" ? (this.attached.get(page.current) ?? []).map((p) => basename(p)) : [] };
  }

  private page(): ViewState {
    if (this.mode === "setup") {
      const s = this.d.setupInfo();
      return { ...emptyView(), view: "setup", busy: this.busy, error: this.problem ?? "", setupDir: s.dir,
        setupAgents: s.agents.length ? `Coding agents found: ${s.agents.join(", ")} (they use their own login on this computer).` : "No claude or codex command found. Install one later; UniQlaw picks it up after a restart." };
    }
    if (this.mode === "unavailable" || this.mode === "boot") {
      return { ...emptyView(), view: "unavailable", busy: this.busy, error: this.problem ?? "", unavailableMessage: this.unavailable };
    }
    return buildView({ ...(this.status ? { status: this.status } : {}), ...(this.statusError ? { statusError: this.statusError } : {}), chats: this.chats,
      current: this.picked, unread: this.unread, avatars: this.avatars, ...(this.problem ? { problem: this.problem } : {}), busy: this.busy, showInternal: this.prefs.showInternal,
      atLogin: this.atLoginOn, ...(this.atLoginError ? { atLoginError: this.atLoginError } : {}), pairReset: this.pairReset });
  }

  /** Sends the state when it changed (at most once per tick). */
  render() {
    if (this.scheduled || this.stopped || this.mode === "boot") return;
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
