// Node side of a computer (docs §18): this instance dials out to its main daemon over a WebSocket and serves the
// main daemon's requests (start / ask / stop workers, task state). Workers run here as ordinary §8.6 workers; their
// approvals go back over the link through a virtual "uplink" platform, so the human at the top of the main agent's
// chain answers them. The node opens no port for this.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NODE_PROTOCOL, UPLINK_PLATFORM, WORKER_PREFIX, parseFrame,
  type ChannelManager, type ChoiceRequest, type Logger, type MsgRef, type NodeFrame, type NodeOp, type PlatformAdapter, type PlatformCapabilities,
  type RemoteWorkerInfo, type RuntimeEvent, type ComputerProfile, type StateStore, type Target,
} from "@uniqlaw/core";

/** `.uniqlaw/node.json` (0600), written by `uniqlaw node pair`: where the main daemon is and this node's token. */
export interface NodeConfig { main: string; token: string; computer?: string; allowInsecure?: boolean }

export const nodeConfigPath = (stateDir: string) => join(stateDir, "node.json");

export function readNodeConfig(stateDir: string): NodeConfig | undefined {
  const p = nodeConfigPath(stateDir);
  if (!existsSync(p)) return undefined;
  const c = JSON.parse(readFileSync(p, "utf8")) as NodeConfig;
  if (typeof c.main !== "string" || typeof c.token !== "string" || !c.token.startsWith("uqn_")) throw new Error(`${p}: expected { main, token } from \`uniqlaw node pair\``);
  return c;
}

export function writeNodeConfig(stateDir: string, c: NodeConfig) {
  const p = nodeConfigPath(stateDir);
  writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
}

const isLoopbackHost = (h: string) => h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);

/** ws(s)://…/api/nodes/link for a main daemon URL; plain ws only to a loopback main (or when allowed explicitly). */
export function linkUrl(main: string, allowInsecure = false): string {
  const u = new URL(main);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`main daemon URL must be http(s): ${main}`);
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname) && !allowInsecure) {
    throw new Error(`refusing plain http to ${u.hostname}: the node token would travel unencrypted. Put TLS in front of the main daemon (https://…), or set "allowInsecure": true in node.json for a trusted network`);
  }
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/+$/, "") + "/api/nodes/link";
  u.search = ""; u.hash = "";
  return u.toString();
}

const REQUEST_TIMEOUT_MS = 30_000;
const FROM = "uplink";

export class NodeUplink {
  private ws?: WebSocket;
  private ready = false;
  private stopped = false;
  private retryMs = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private seq = 0;
  private reqSeq = 0;
  /** Events not yet acknowledged by the main daemon (sent again after a reconnect). In memory: see NodeFrame. */
  private readonly unacked = new Map<number, NodeFrame>();
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly onEvent = (ev: RuntimeEvent) => this.watch(ev);
  private workersTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastPong = 0;
  /** What the main daemon calls this computer (from its welcome). */
  computer?: string;
  readonly platform: UplinkPlatform;

  constructor(private readonly o: { manager: ChannelManager; store: StateStore; log: Logger; config: NodeConfig; version: string; name: string;
    /** Test hook: WebSocket constructor. */ WebSocketImpl?: typeof WebSocket;
    /** Worker profiles this computer offers (settings.workers.profiles, else all). */ profiles?: ComputerProfile[];
    /** Heartbeat interval; the link counts as dead after 2.5 intervals without a pong (default 20 s). */ heartbeatMs?: number }) {
    this.platform = new UplinkPlatform(this);
  }

  online() { return this.ready; }

  start() {
    this.o.manager.events.on("event", this.onEvent);
    this.connect();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.workersTimer);
    clearInterval(this.heartbeat);
    this.o.manager.events.off("event", this.onEvent);
    try { this.ws?.close(1000, "node stopping"); } catch { /* gone */ }
    this.dropped();
  }

  private connect() {
    if (this.stopped) return;
    let url: string;
    try { url = linkUrl(this.o.config.main, this.o.config.allowInsecure); } catch (e) { this.o.log.error("node: cannot connect", { e: String(e) }); return; }
    const WS = this.o.WebSocketImpl ?? WebSocket;
    // Bun's WebSocket takes headers; the token never goes into the URL (it would end up in logs).
    const ws = new WS(url, { headers: { authorization: `Bearer ${this.o.config.token}` } } as unknown as string[]);
    this.ws = ws;
    ws.onopen = () => {
      this.send({ t: "hello", v: NODE_PROTOCOL, name: this.o.name, version: this.o.version, workers: this.workers(), profiles: this.o.profiles ?? [], roots: this.o.manager.workerRoots() });
    };
    ws.onmessage = (m) => { void this.message(typeof m.data === "string" ? m.data : Buffer.from(m.data as ArrayBuffer)); };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const was = this.ready;
      this.ws = undefined;
      this.dropped();
      if (was) this.o.log.info("node: link down", { code: ev.code, reason: ev.reason });
      if (ev.code === 4003) { this.o.log.error("node: the main daemon refused this computer (pairing revoked?); run `uniqlaw node pair` again", { reason: ev.reason }); return; }
      if (ev.code === 4002) this.o.log.error("node: protocol mismatch", { reason: ev.reason });
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  /** Give up on a socket that stopped answering: close it and reconnect now (its close may never come). */
  private abandon(ws: WebSocket | undefined) {
    if (!ws || this.ws !== ws) return;
    this.ws = undefined;
    try { ws.close(4004, "heartbeat lost"); } catch { /* gone */ }
    this.dropped();
    this.retryTimer = setTimeout(() => this.connect(), 0);
  }

  private dropped() {
    this.ready = false;
    clearInterval(this.heartbeat);
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("link to the main daemon is down")); this.pending.delete(id); }
  }

  private send(f: NodeFrame): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(f)); return true; } catch { return false; }
  }

  private async message(raw: string | Buffer) {
    const f = parseFrame(raw);
    if (!f) return;
    if (f.t === "welcome") {
      this.ready = true;
      this.retryMs = 1000;
      this.computer = f.computer;
      this.o.log.info("node: linked to the main daemon", { computer: f.computer });
      // A link that dies silently (sleep, network change) never closes: no pong for 2.5 beats → reconnect.
      const beat = this.o.heartbeatMs ?? 20_000;
      const ws = this.ws;
      this.lastPong = Date.now();
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (this.ws !== ws) return;
        if (Date.now() - this.lastPong > beat * 2.5) { this.o.log.warn("node: no answer from the main daemon; reconnecting"); this.abandon(ws); return; }
        this.send({ t: "ping" });
      }, beat);
      for (const e of [...this.unacked.values()]) this.send(e);
      return;
    }
    if (f.t === "ack") { this.unacked.delete(f.seq); return; }
    if (f.t === "pong") { this.lastPong = Date.now(); return; }
    if (f.t === "res") {
      const p = this.pending.get(f.id);
      if (!p) return;
      this.pending.delete(f.id); clearTimeout(p.timer);
      if (f.ok) p.resolve(f.result); else p.reject(new Error(f.error ?? "failed on the main daemon"));
      return;
    }
    if (f.t === "req") {
      try { this.send({ t: "res", id: f.id, ok: true, result: await this.serve(f.op, f.args) }); }
      catch (e) { this.send({ t: "res", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) }); }
    }
  }

  /** What the main daemon may ask of this node: only these. */
  private async serve(op: NodeOp, a: Record<string, unknown>): Promise<unknown> {
    const m = this.o.manager;
    switch (op) {
      case "worker.start": {
        const r = await m.startWorker(FROM, { name: String(a.name), ...(typeof a.profile === "string" ? { profile: a.profile } : {}), ...(typeof a.cwd === "string" ? { cwd: a.cwd } : {}) });
        this.workersChanged();
        return { worker: r.worker.slice(WORKER_PREFIX.length), cwd: r.cwd, profile: r.profile, created: r.created };
      }
      case "worker.ask": {
        const mainTaskId = String(a.mainTaskId);
        if (!/^[\w-]{8,64}$/.test(mainTaskId)) throw new Error("bad task id");
        // Applied once: a request sent again after a reconnect finds the task it already started.
        if (this.o.store.get(`uplink-task:${mainTaskId}`)) return { accepted: true };
        const hop = Number(a.hop);
        const r = await m.ask(FROM, `${WORKER_PREFIX}${String(a.worker)}`, String(a.message), false, "worker",
          { rootTarget: { platform: UPLINK_PLATFORM, chatId: mainTaskId }, ...(Number.isInteger(hop) && hop > 0 ? { hop } : {}) });
        this.o.store.set(`uplink-task:${mainTaskId}`, r.taskId);
        this.o.store.set(`uplink-ntask:${r.taskId}`, mainTaskId);
        this.workersChanged();
        return { accepted: true };
      }
      case "worker.stop": {
        const r = await m.stopWorker(String(a.name), a.forget === true);
        this.workersChanged();
        return { forgotten: r.forgotten };
      }
      case "workers.list": return { workers: this.workers() };
      case "task.get": {
        const nodeTask = this.o.store.get(`uplink-task:${String(a.mainTaskId)}`);
        const t = nodeTask ? this.o.store.getTask(nodeTask) : undefined;
        if (!t) return { state: "unknown" };
        if (t.state === "submitted" || t.state === "working") return { state: "working" };
        return { state: t.state === "completed" ? "completed" : "failed", text: t.result ?? "" };
      }
      default: throw new Error(`unknown request "${op}"`);
    }
  }

  /** A task the main daemon handed us finished: report it (sent again until acknowledged). */
  private watch(ev: RuntimeEvent) {
    if (ev.type === "bus" && ev.mode === "result" && ev.taskId) {
      const mainTaskId = this.o.store.get(`uplink-ntask:${ev.taskId}`);
      const t = mainTaskId ? this.o.store.getTask(ev.taskId) : undefined;
      if (!mainTaskId || !t || (t.state !== "completed" && t.state !== "failed" && t.state !== "canceled")) return;
      this.event({ type: "task.done", data: { mainTaskId, ok: t.state === "completed", text: t.result ?? "" } });
      this.workersChanged();
    }
  }

  private event(e: { type: "task.done"; data: { mainTaskId: string; ok: boolean; text: string } } | { type: "workers"; data: { workers: RemoteWorkerInfo[] } }) {
    const f = { t: "evt", seq: ++this.seq, ...e } as NodeFrame;
    if (e.type === "task.done") this.unacked.set((f as { seq: number }).seq, f);
    if (this.ready) this.send(f);
  }

  private workersChanged() {
    clearTimeout(this.workersTimer);
    this.workersTimer = setTimeout(() => this.event({ type: "workers", data: { workers: this.workers() } }), 500);
  }

  workers(): RemoteWorkerInfo[] {
    const agents = new Map(this.o.manager.listAgents().map((a) => [a.name, a]));
    return this.o.manager.listWorkers().map((w) => {
      const a = agents.get(w.key);
      return { name: w.key.slice(WORKER_PREFIX.length), profile: w.profile, cwd: w.cwd, state: a?.state ?? "closed", ...(a?.heldBy ? { heldBy: a.heldBy } : {}) };
    });
  }

  request<T>(op: NodeOp, args: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.ready) return Promise.reject(new Error("link to the main daemon is down"));
    const id = `n${++this.reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the main daemon did not answer ${op}`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      if (!this.send({ t: "req", id, op, args })) { clearTimeout(timer); this.pending.delete(id); reject(new Error("link to the main daemon is down")); }
    });
  }
}

/** The main daemon as this node's operator: approvals asked here are answered there. Not a chat platform. */
export class UplinkPlatform implements PlatformAdapter {
  readonly name = UPLINK_PLATFORM;
  readonly capabilities: PlatformCapabilities = { edit: false, delete: false, reactions: false, buttons: true, typing: false, maxMessageLength: 100_000 };
  constructor(private readonly link: NodeUplink) {}
  async start() {}
  async stop() {}
  /** Notices to "the operators" of a node (C1: logged only; relaying them to the main daemon's chats is C2). */
  async send(_t: Target, _markdown: string): Promise<MsgRef | undefined> { return undefined; }
  async askChoice(target: Target, req: ChoiceRequest): Promise<number | null> {
    // While the link is down nobody can answer here yet (asking the person at this computer is C2): deny.
    if (!this.link.online()) return null;
    try {
      const r = await this.link.request<{ choice: number | null }>("approval.ask",
        { mainTaskId: target.chatId, title: req.title, ...(req.body ? { body: req.body } : {}), options: req.options, timeoutMs: req.timeoutMs },
        req.timeoutMs > 0 ? req.timeoutMs + 30_000 : 7 * 24 * 3600_000); // 0 = wait for a human indefinitely
      return typeof r.choice === "number" && r.choice >= 0 && r.choice < req.options.length ? r.choice : null;
    } catch { return null; }
  }
  operatorTargets(): Target[] { return [{ platform: UPLINK_PLATFORM, chatId: "operators" }]; }
  parseTarget(): Target | undefined { return undefined; }
  channelKeyForTarget(t: Target): string { return `${UPLINK_PLATFORM}:${t.chatId}`; }
}
