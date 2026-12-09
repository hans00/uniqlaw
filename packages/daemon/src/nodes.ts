// Main daemon side of computer nodes (docs §18.1): every paired computer is a ComputerLink in the manager; a node
// dials in over a WebSocket (`/api/nodes/link`, authenticated with its `uqn_` token before the upgrade) and the
// link carries requests both ways. The node's task table is the source of truth: on every (re)connect the hub asks
// it about each task still open here, so a dropped link or a restart of either side loses no result.
import type { ServerWebSocket } from "bun";
import {
  COMPUTER_NAME, NODE_PROTOCOL, parseFrame, type ChannelManager, type ComputerLink, type ConsoleDevice, type Logger, type NodeFrame, type NodeOp, type RemoteWorkerInfo, type StateStore, type ComputerProfile,
} from "@uniqlaw/core";

export interface NodeSocketData { kind: "node"; deviceId: string }

const REQUEST_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 10_000;

/** A device name as a computer name: lowercase, [a-z0-9._-], at most 32 characters. */
export function computerNameOf(deviceName: string): string {
  const n = deviceName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 32).replace(/-+$/, "");
  return COMPUTER_NAME.test(n) ? n : "computer";
}

class NodeLink implements ComputerLink {
  private ws?: ServerWebSocket<NodeSocketData>;
  /** Connected but not yet said hello. */
  private pendingSocket?: ServerWebSocket<NodeSocketData>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private list: RemoteWorkerInfo[] = [];
  private offered: { profiles: ComputerProfile[]; roots: string[] } = { profiles: [], roots: [] };
  /** Requests from the node in flight (an approval waiting for a human), aborted when the link goes. */
  private readonly inbound = new Set<AbortController>();

  constructor(readonly deviceId: string, readonly name: string, private readonly hub: NodeHub) {}

  online() { return !!this.ws; }
  workers() { return this.list; }
  offers() { return this.offered; }

  open(ws: ServerWebSocket<NodeSocketData>) {
    if (this.ws && this.ws !== ws) { try { this.ws.close(4000, "replaced by a newer connection"); } catch { /* gone */ } this.dropped(); }
    this.ws = undefined; // online only after its hello
    clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => { try { ws.close(4001, "no hello"); } catch { /* gone */ } }, HELLO_TIMEOUT_MS);
    this.pendingSocket = ws;
  }

  close(ws: ServerWebSocket<NodeSocketData>) {
    if (ws === this.pendingSocket) { this.pendingSocket = undefined; clearTimeout(this.helloTimer); }
    if (ws !== this.ws) return;
    this.ws = undefined;
    this.dropped();
    this.hub.log.info("computer offline", { computer: this.name });
    this.hub.emitState();
  }

  private dropped() {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`computer "${this.name}" went offline`)); this.pending.delete(id); }
    for (const ac of this.inbound) ac.abort();
    this.inbound.clear();
  }

  async message(ws: ServerWebSocket<NodeSocketData>, raw: string | Buffer) {
    const f = parseFrame(raw);
    if (!f) return;
    if (f.t === "hello") {
      if (ws !== this.pendingSocket) return;
      clearTimeout(this.helloTimer);
      if (f.v !== NODE_PROTOCOL) { ws.close(4002, `protocol ${f.v} is not supported (main speaks ${NODE_PROTOCOL}); update UniQlaw on one side`); return; }
      this.pendingSocket = undefined;
      this.ws = ws;
      this.list = Array.isArray(f.workers) ? f.workers : [];
      this.offered = { profiles: Array.isArray(f.profiles) ? f.profiles.slice(0, 50) : [], roots: Array.isArray(f.roots) ? f.roots.map(String).slice(0, 50) : [] };
      this.send({ t: "welcome", v: NODE_PROTOCOL, computer: this.name });
      this.hub.log.info("computer online", { computer: this.name, version: f.version });
      this.hub.emitState();
      void this.sync();
      return;
    }
    if (ws !== this.ws) return;
    if (f.t === "ping") { this.send({ t: "pong" }); return; }
    if (f.t === "res") {
      const p = this.pending.get(f.id);
      if (!p) return;
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      if (f.ok) p.resolve(f.result); else p.reject(new Error(f.error ?? "failed on the computer"));
      return;
    }
    if (f.t === "evt") {
      if (f.type === "task.done") this.hub.manager.computerTaskResult(this.name, f.data.mainTaskId, f.data.ok, String(f.data.text ?? ""));
      else if (f.type === "workers") { this.list = Array.isArray(f.data.workers) ? f.data.workers : this.list; this.hub.emitState(); }
      this.send({ t: "ack", seq: f.seq });
      return;
    }
    if (f.t === "req") {
      const ac = new AbortController();
      this.inbound.add(ac);
      try {
        const result = await this.serve(f.op, f.args, ac.signal);
        this.send({ t: "res", id: f.id, ok: true, result });
      } catch (e) {
        this.send({ t: "res", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
      } finally { this.inbound.delete(ac); }
    }
  }

  /** Requests a node may make: only these. */
  private async serve(op: NodeOp, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (op === "approval.ask") {
      const options = Array.isArray(args.options) ? args.options.map(String).slice(0, 10) : ["Allow", "Deny"];
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 0, 0), 24 * 3600_000);
      const choice = await this.hub.manager.askComputerApproval(this.name, String(args.mainTaskId ?? ""), {
        title: String(args.title ?? "Permission request").slice(0, 200), body: String(args.body ?? "").slice(0, 4000), options, timeoutMs,
        ...(typeof args.worker === "string" ? { worker: args.worker.slice(0, 64) } : {}),
      }, signal);
      return { choice };
    }
    throw new Error(`unknown request "${op}"`);
  }

  private send(f: NodeFrame) { try { this.ws?.send(JSON.stringify(f)); } catch { /* closed */ } }

  request<T>(op: NodeOp, args: Record<string, unknown>): Promise<T> {
    if (!this.ws) return Promise.reject(new Error(`computer "${this.name}" is offline`));
    const id = `m${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`computer "${this.name}" did not answer ${op} in ${REQUEST_TIMEOUT_MS / 1000}s`)); }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ t: "req", id, op, args });
    });
  }

  /** After a (re)connect: ask about every task still open here. */
  private async sync() {
    for (const taskId of this.hub.manager.openComputerTasks(this.name)) {
      try {
        const s = await this.taskState(taskId);
        if (s.state === "completed" || s.state === "failed") this.hub.manager.computerTaskResult(this.name, taskId, s.state === "completed", s.text ?? "");
        else if (s.state === "unknown") this.hub.manager.computerTaskResult(this.name, taskId, false, `the computer "${this.name}" has no record of this task (it never arrived, or the computer's state was reset)`);
      } catch (e) { this.hub.log.warn("computer task sync failed", { computer: this.name, taskId, e: String(e) }); }
    }
  }

  async startWorker(o: { name: string; profile?: string; cwd?: string; from: string }) {
    const r = await this.request<{ worker: string; cwd: string; profile: string; created: boolean }>("worker.start", o);
    void this.refreshWorkers();
    return r;
  }
  async ask(o: { worker: string; message: string; mainTaskId: string; hop: number; from: string }) { await this.request("worker.ask", o); }
  async stopWorker(o: { name: string; forget: boolean }) {
    const r = await this.request<{ forgotten: boolean }>("worker.stop", o);
    void this.refreshWorkers();
    return r;
  }
  taskState(mainTaskId: string) { return this.request<{ state: "unknown" | "working" | "completed" | "failed"; text?: string }>("task.get", { mainTaskId }); }
  private async refreshWorkers() {
    try { this.list = (await this.request<{ workers: RemoteWorkerInfo[] }>("workers.list", {})).workers; this.hub.emitState(); } catch { /* offline */ }
  }
  /** Revoked: close and forget. */
  kick(reason: string) { try { (this.ws ?? this.pendingSocket)?.close(4003, reason); } catch { /* gone */ } }
}

/** The main daemon's paired computers. */
export class NodeHub {
  private readonly links = new Map<string, NodeLink>();

  constructor(readonly manager: ChannelManager, readonly log: Logger, private readonly store: StateStore) {
    for (const d of manager.nodeDevices.list()) this.ensure(d);
  }

  /** The link for a paired device (registers it with the manager the first time). Its computer name is chosen
   *  once, at first sight, and kept (kv `node-name:<deviceId>`): tasks and `worker:x@<name>` refer to it. */
  private ensure(d: ConsoleDevice): NodeLink {
    let l = this.links.get(d.id);
    if (l) return l;
    let name = this.store.get(`node-name:${d.id}`);
    if (!name) {
      const taken = new Set(this.store.entries("node-name:").map(([, v]) => v));
      name = computerNameOf(d.name);
      for (let i = 2; taken.has(name); i++) name = `${computerNameOf(d.name).slice(0, 28)}-${i}`;
      this.store.set(`node-name:${d.id}`, name);
    }
    l = new NodeLink(d.id, name, this);
    this.links.set(d.id, l);
    this.manager.addComputer(l);
    return l;
  }

  /** The device behind a `uqn_` token, or undefined (checked before the WebSocket upgrade). */
  verify(token: string, ip?: string): ConsoleDevice | undefined {
    return token.startsWith("uqn_") ? this.manager.nodeDevices.verify(token, ip ? { ip } : undefined) : undefined;
  }

  revoke(id: string): boolean {
    const ok = this.manager.nodeDevices.revoke(id);
    const l = this.links.get(id);
    if (l) { l.kick("pairing revoked"); this.links.delete(id); this.manager.removeComputer(l.name); }
    // The name stays reserved (an old `worker:x@<name>` must never reach a newly paired computer).
    return ok;
  }

  list() {
    return this.manager.nodeDevices.list().map((d) => {
      const l = this.ensure(d);
      return { id: d.id, name: d.name, computer: l.name, online: l.online(), approvedBy: d.approvedBy, lastSeenAt: d.lastSeenAt, ...(d.lastIp ? { lastIp: d.lastIp } : {}), workers: l.workers() };
    });
  }

  emitState() { /* live UIs: the console's Computers page comes with C3 */ }

  readonly websocket = {
    open: (ws: ServerWebSocket<NodeSocketData>) => {
      const d = this.manager.nodeDevices.get(ws.data.deviceId);
      if (!d) { ws.close(4003, "not paired"); return; }
      this.ensure(d).open(ws);
    },
    message: (ws: ServerWebSocket<NodeSocketData>, msg: string | Buffer) => { void this.links.get(ws.data.deviceId)?.message(ws, msg); },
    close: (ws: ServerWebSocket<NodeSocketData>) => { this.links.get(ws.data.deviceId)?.close(ws); },
  };
}
