// The node's own control API (docs §18.6d), as the desktop app uses it: status, Connect / Disconnect, the kill
// switch, approvals asked at this computer, and the chat with the main agent (relayed over the node link). The app
// is a non-browser loopback caller, like the CLI, so it is trusted without a token unless web.token is set.
import { resolveSecret, type SecretRef } from "@uniqlaw/core";
import type { AppDoc, AppSummary } from "@uniqlaw/console/apps-state";
import { isAlive, loadSettings, readRuntime } from "@uniqlaw/daemon";

export interface NodeWorker { name: string; profile: string; cwd: string; state: string; heldBy?: string; /** The link whose main daemon started it. */ link?: string }
export interface NodeApproval { id: string; title: string; body?: string; options: string[]; createdAt: number; link?: string }
/** A main daemon this computer is paired with (docs §18.8); id "" is the first. */
export interface NodeLink { id: string; main: string; computer?: string; linked: boolean;
  /** Whether that main agent may act here (each has its own Connect / Disconnect). */ access?: "connected" | "disconnected"; identity?: { name: string; emoji?: string; avatar?: string } }
/** Pairing this computer from the app (first run). */
export type PairingState =
  | { state: "idle" } | { state: "waiting"; main: string; name: string; code: string; expiresAt?: number }
  | { state: "failed"; error: string } | { state: "paired"; computer: string };
export interface NodeStatus {
  /** The first link's main daemon and name here; `linked`: every link is up. */
  main: string; computer?: string; linked: boolean; access: "connected" | "disconnected";
  links?: NodeLink[];
  workers: NodeWorker[]; approvals: NodeApproval[];
  /** The main agent (once the link has been up): name, emoji, and the avatar's hash when it has one. */
  identity?: { name: string; emoji?: string; avatar?: string };
  /** false: not paired yet (`pairing` says how far); the rest is empty then. A pairing with one more main daemon
   *  shows in `pairing` too. */
  paired?: boolean; pairing?: PairingState;
}
export interface LevelState { level: string; running: string; levels: string[] }
export interface ChatEntry { id: number; kind: string; text: string; at: number; meta?: Record<string, unknown> }
export interface ChatChoice { id: string; title: string; body?: string; options: string[]; expiresAt?: number }
/** A desktop of an agent's own, as its daemon tells it (ComputerUse.state). */
export interface DeskState { state: "none" | "stopped" | "running" | "starting" | "error"; error?: string; hold: { by: string; mine: boolean } | null }
export interface Desks { desktop: DeskState | null; workers?: (DeskState & { worker: string; desktop: string })[]; /** false: the main daemon doesn't show it to this computer. */ allowed?: boolean }
/** Whose: a main daemon's (by link), or this computer's own; `desktop`: a worker's, else the one they share. */
export interface DeskRef { link?: string; desktop?: string }

/** A file sent for a FilePicker: what its action gets as `value`. */
export interface AppFile { file: string; name: string; size: number; type: string }

/** A live event from the node's /api/events (the chat session's, and the apps': `type: "app"`, with `link`). */
export type LiveEvent = { type: string; channelKey?: string; [k: string]: unknown };

export class NodeClient {
  constructor(readonly base: string, private readonly token?: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = this.token ? { authorization: `Bearer ${this.token}` } : {};
    const res = await this.fetchImpl(`${this.base}${path}`, body === undefined ? { headers } : {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as { ok?: boolean; error?: string };
    if (!j.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    return j as T;
  }

  async status(): Promise<NodeStatus> {
    const s = await this.call<NodeStatus>("/api/node");
    return s.paired === false ? { main: "", linked: false, access: "connected", workers: [], approvals: [], paired: false, pairing: s.pairing ?? { state: "idle" } } : s;
  }
  pair(main: string, name?: string) { return this.call<{ pairing: PairingState }>("/api/node", { action: "pair", main, ...(name ? { name } : {}) }); }
  cancelPair() { return this.call<{ pairing: PairingState }>("/api/node", { action: "cancel-pair" }); }
  /** Forget a main daemon (its workers here stop). */
  unpair(link: string) { return this.call<{ removed: { id: string; main: string } }>("/api/node", { action: "unpair", link }); }
  /** Connect / Disconnect one main agent (`link`), or all of them. */
  setAccess(action: "connect" | "disconnect", link?: string) { return this.call<NodeStatus>("/api/node", { action, ...(link !== undefined ? { link } : {}) }); }
  kill() { return this.call<NodeStatus>("/api/node", { action: "kill" }); }
  /** Whether agents can use a desktop here, and whether that was stopped (undefined: they can't). */
  async computerUse(): Promise<"on" | "halted" | undefined> {
    const s = await this.call<{ halted: unknown; drivers: string[]; desktop: unknown }>("/api/computer").catch(() => undefined);
    return s && (s.drivers.length || s.desktop) ? (s.halted ? "halted" : "on") : undefined;
  }
  controlComputerUse(action: "halt" | "resume") { return this.call("/api/computer/control", { action, fromLabel: "desktop-app" }); }
  // ── the agents' own desktops (docs §18.6p); `viewer` is this app, for as long as it runs ──
  desks(viewer: string, link?: string) { return this.call<Desks>(link === undefined ? `/api/computer?viewer=${viewer}` : `/api/node/desktop?viewer=${viewer}&link=${encodeURIComponent(link)}`); }
  controlDesk(action: "take" | "release" | "start", viewer: string, d: DeskRef) {
    return this.call<Desks>(d.link === undefined ? "/api/computer/control" : "/api/node/desktop", { action, viewer, ...d, ...(d.link === undefined ? { fromLabel: "desktop-app" } : {}) });
  }
  /** The address of a desktop's screen (a WebSocket). */
  deskScreen(viewer: string, d: DeskRef): { url: string; headers: Record<string, string> } {
    const q = new URLSearchParams({ viewer, ...d });
    return { url: `${this.base.replace(/^http/, "ws")}${d.link === undefined ? "/api/computer/screen" : "/api/node/desktop/screen"}?${q}`, headers: this.token ? { authorization: `Bearer ${this.token}` } : {} };
  }
  /** This computer's permission level (docs §10.5): what its file says, and what the running daemon started with. */
  level() { return this.call<LevelState>("/api/permissions/level"); }
  /** Saves it; the daemon then reloads by itself (`reload`: requested), unless it can't or has it already. */
  setLevel(level: string) { return this.call<LevelState & { reload: "requested" | "unneeded" | "unavailable"; reloadError?: string }>("/api/permissions/level", { level, fromLabel: "desktop-app" }); }
  answer(id: string, choice: number) { return this.call<{ ok: true }>("/api/node", { action: "answer", id, choice }); }
  /** The main agent's avatar, or undefined when it has none. */
  async avatar(link?: string): Promise<{ type: string; body: Uint8Array } | undefined> {
    const res = await this.fetchImpl(`${this.base}/api/node/identity/avatar${link !== undefined ? `?link=${encodeURIComponent(link)}` : ""}`, this.token ? { headers: { authorization: `Bearer ${this.token}` } } : {});
    if (!res.ok) return undefined;
    return { type: res.headers.get("content-type") ?? "image/png", body: new Uint8Array(await res.arrayBuffer()) };
  }
  /** The chat with a main agent: `link` picks which (default: the first link's). */
  chatHistory(after = 0, link?: string) { return this.call<{ key: string; entries: ChatEntry[]; choices: ChatChoice[] }>(`/api/node/chat?after=${after}${link !== undefined ? `&link=${encodeURIComponent(link)}` : ""}`); }
  /** files: paths on this computer (sent with the message, at most 4); reply: the message it quotes. */
  chatSend(text: string, link?: string, files: string[] = [], reply?: { snippet: string; author: string; fromBot: boolean; messageId?: string }) {
    return this.call<{ key: string }>("/api/node/chat", { text, ...(link !== undefined ? { link } : {}), ...(files.length ? { files: files.map((path) => ({ path })) } : {}), ...(reply ? { reply } : {}) });
  }
  /** A file the main agent sent into the chat (send_file), fetched through this computer's link. */
  async chatFile(id: string, link?: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.base}/api/node/chat/file?id=${encodeURIComponent(id)}${link !== undefined ? `&link=${encodeURIComponent(link)}` : ""}`,
      this.token ? { headers: { authorization: `Bearer ${this.token}` } } : {});
    if (!res.ok) {
      let error = `HTTP ${res.status}`;
      try { error = ((await res.json()) as { error?: string }).error ?? error; } catch { /* not JSON */ }
      throw new Error(error);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
  // ── the main agent's apps (docs/design/apps.md §5.3), through this computer's link; `link` picks the agent ──
  private app<T>(what: string, args: Record<string, unknown>, link?: string) { return this.call<T>("/api/node/apps", { do: what, ...args, ...(link !== undefined ? { link } : {}) }); }
  apps(link?: string) { return this.call<{ apps: AppSummary[] }>(`/api/node/apps${link !== undefined ? `?link=${encodeURIComponent(link)}` : ""}`); }
  /** This screen shows the app (its sources run meanwhile); said again with `sub` before `ttlMs` is over. */
  /** An HTML app also gets `view`: the ticket its files are read with (`appViewUrl`). `ticket`: the one this screen
   *  had, to keep it (the main daemon forgot this screen when the link dropped). */
  appOpen(id: string, sub?: string, link?: string, ticket?: string) {
    return this.app<{ sub: string; ttlMs: number; app: AppDoc; view?: { ticket: string; url: string } }>("open", { id, ...(sub ? { sub } : {}), ...(ticket ? { ticket } : {}) }, link);
  }
  /** Where an HTML app's page is loaded from: this computer's own port, which brings the files over the link. No
   *  token in it or with it: the ticket is the right to read. */
  appViewUrl(id: string, ticket: string, link?: string) { return `${this.base}/api/node/apps/view/${link || "_"}/${id}/${ticket}/index.html`; }
  /** What an HTML app's page says to the agent (as data), and the data it keeps itself. */
  appMessage(id: string, text: string, link?: string) { return this.app<{ session: string }>("message", { id, text }, link); }
  appState(id: string, data: unknown, link?: string) { return this.app<{ seq: number }>("state", { id, data }, link); }
  appClose(id: string, sub: string, link?: string) { return this.app<object>("close", { id, sub }, link); }
  appGet(id: string, link?: string) { return this.app<{ app: AppDoc }>("get", { id }, link); }
  /** Runs an action as this computer. A run that failed throws what the daemon said. */
  appAction(id: string, name: string, params: Record<string, unknown>, link?: string) { return this.app<{ run: string; toast?: string; session?: string; seq?: number }>("action", { id, name, params }, link); }
  appSay(id: string, text: string, link?: string) { return this.app<object>("say", { id, text }, link); }
  appPin(id: string, pinned: boolean, link?: string) { return this.app<{ pinned: boolean }>("pin", { id, pinned }, link); }
  appDelete(id: string, link?: string) { return this.app<object>("delete", { id }, link); }
  /** A picture an app shows, fetched by the main daemon. */
  async appImage(id: string, url: string, link?: string): Promise<{ type: string; body: Uint8Array }> {
    const q = new URLSearchParams({ id, url, ...(link !== undefined ? { link } : {}) });
    const res = await this.fetchImpl(`${this.base}/api/node/apps/image?${q}`, this.token ? { headers: { authorization: `Bearer ${this.token}` } } : {});
    if (!res.ok) {
      let error = `HTTP ${res.status}`;
      try { error = ((await res.json()) as { error?: string }).error ?? error; } catch { /* not JSON */ }
      throw new Error(error);
    }
    return { type: res.headers.get("content-type") ?? "application/octet-stream", body: new Uint8Array(await res.arrayBuffer()) };
  }
  /** A file on this computer for a FilePicker: sent to the main daemon, which names it for the action. */
  async appFile(id: string, path: string, link?: string) {
    return (await this.call<{ file: AppFile }>("/api/node/apps/file", { id, path, ...(link !== undefined ? { link } : {}) })).file;
  }
  /** A session's transcript on this computer (a worker's: `worker:<name>`), entries after id `after`. */
  sessionTranscript(key: string, after = 0) { return this.call<{ key: string; entries: ChatEntry[] }>(`/api/sessions/${encodeURIComponent(key)}/transcript?after=${after}`); }
  chatChoice(id: string, index: number, link?: string) { return this.call<{ ok: boolean }>("/api/node/chat/choice", { id, index, ...(link !== undefined ? { link } : {}) }); }

  /** Follow /api/events until the signal aborts; reconnects after a drop. */
  async events(on: (ev: LiveEvent) => void, signal: AbortSignal, retryMs = 2000): Promise<void> {
    while (!signal.aborted) {
      try {
        const res = await this.fetchImpl(`${this.base}/api/events`, { headers: { accept: "text/event-stream", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let cut: number;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, cut); buf = buf.slice(cut + 2);
            const data = frame.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
            if (!data) continue;
            try { const ev = JSON.parse(data) as LiveEvent; if (ev && typeof ev.type === "string") on(ev); } catch { /* not JSON */ }
          }
        }
      } catch { /* dropped: retry */ }
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}

/** The node daemon of a project: its loopback API and, when web.token is set, the token (like the CLI). */
export async function locateNode(projectDir: string): Promise<NodeClient> {
  const rt = readRuntime(projectDir);
  if (!rt || !isAlive(rt.pid)) throw new Error(`no UniQlaw daemon is running for ${projectDir} (start it: \`uniqlaw start\`)`);
  if (!rt.webPort) throw new Error("the daemon has its HTTP API off (web.enabled=false); the desktop app needs it");
  const ref = loadSettings(projectDir).web.token;
  return new NodeClient(`http://127.0.0.1:${rt.webPort}`, ref ? await resolveSecret(ref as SecretRef) : undefined);
}
