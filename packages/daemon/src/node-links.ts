// A computer paired with several main daemons (docs §18.8): one NodeUplink per main daemon, all serving the same
// workers.roots. Each main daemon sees and drives only the workers it started here; a worker's relayed tools
// (agent_ask to `main:<agent>`, notify, send_file, approvals) and its model proxy go to the main daemon that owns it.
// Connect / Disconnect is per link (the person at this computer takes control back from one main daemon); the kill
// switch disconnects every link and stops every worker.
import { MAIN_AGENT_PREFIX, UPLINK_PLATFORM, WORKER_PREFIX,
  type ChannelManager, type ChoiceRequest, type ComputerProfile, type Logger, type MsgRef, type NodeAccess, type PlatformAdapter,
  type PlatformCapabilities, type StateStore, type Target, type ToolRelay } from "@uniqlaw/core";
import type { ComputerUse } from "./computer.ts";
import { LINK_RECORD, NodeUplink, chatLink, linkOwner, ownerLink, purgeLinkState, rootOwner, sameMain, type ApprovalEvent, type NodeLinkConfig } from "./node-uplink.ts";

export interface NodeLinksOptions {
  manager: ChannelManager; store: StateStore; log: Logger; version: string;
  /** This computer's name when a main daemon has not named it (the host name). */
  hostname: string;
  profiles?: ComputerProfile[]; heartbeatMs?: number;
  /** Computer use here, for the main daemons' consoles. */ computer?: ComputerUse;
  /** Test hook: WebSocket constructor. */ WebSocketImpl?: typeof WebSocket;
}

export class NodeLinks {
  private readonly links = new Map<string, NodeUplink>();
  private started = false;
  private readonly approvalListeners: ((e: ApprovalEvent) => void)[] = [];
  readonly platform: PlatformAdapter;
  readonly relay: ToolRelay;

  constructor(private readonly o: NodeLinksOptions) {
    this.platform = new LinksPlatform(this);
    this.relay = {
      notify: (from, target, text) => this.linkFor(from).relay.notify(from, target, text),
      trigger: (from, to, prompt, hop, replyTo) => this.linkFor(from).relay.trigger(from, to, prompt, hop, replyTo),
      sendFile: (from, f) => this.linkFor(from).relay.sendFile(from, f),
      ask: async (from, to, message, hop) => {
        let u: NodeUplink;
        try { u = this.linkFor(from); } catch (e) { return { ok: false, text: e instanceof Error ? e.message : String(e) }; }
        return u.relay.ask(from, to, message, hop);
      },
      // A worker's own output goes to the main daemon that started it (a worker none started: to the only one).
      workerOutput: (worker, o) => {
        let u: NodeUplink;
        try { u = this.linkFor(worker); } catch { return false; }
        return u.relay.workerOutput(worker, o);
      },
    };
  }

  /** A paired main daemon: its link (started with the others). */
  add(cfg: NodeLinkConfig): NodeUplink {
    if (this.links.has(cfg.id)) throw new Error(`link "${cfg.id}" exists already`);
    const u = new NodeUplink({ manager: this.o.manager, store: this.o.store, log: this.o.log.child(cfg.id ? `link:${cfg.id}` : "link"), config: cfg,
      version: this.o.version, name: cfg.computer ?? this.o.hostname, onAgents: () => this.agentsChanged(), sole: () => this.links.size <= 1,
      ...(this.o.profiles ? { profiles: this.o.profiles } : {}), ...(this.o.heartbeatMs ? { heartbeatMs: this.o.heartbeatMs } : {}),
      ...(this.o.computer ? { computer: this.o.computer } : {}),
      ...(this.o.WebSocketImpl ? { WebSocketImpl: this.o.WebSocketImpl } : {}) });
    u.onApproval((e) => { for (const f of this.approvalListeners) { try { f(e); } catch { /* a listener's problem */ } } });
    this.links.set(cfg.id, u);
    this.o.store.set(`${LINK_RECORD}${cfg.id}`, cfg.main);
    if (this.started) u.start();
    return u;
  }

  /** At start, before any link is up: a link unpaired while this daemon was down (node.json edited by `uniqlaw node
   *  unpair`), or paired with another main daemon under the same id since, leaves nothing behind: its state is
   *  dropped and the workers its main daemon started here are stopped and forgotten. */
  static async reconcile(o: Pick<NodeLinksOptions, "manager" | "store" | "log">, links: NodeLinkConfig[]) {
    for (const [k, main] of o.store.entries(LINK_RECORD)) {
      const id = k.slice(LINK_RECORD.length);
      const now = links.find((l) => l.id === id);
      if (now && sameMain(now.main, main)) continue;
      o.log.info("node: dropping what a main daemon this computer is no longer paired with left here", { main });
      purgeLinkState(o.store, id);
      await forgetWorkers(o.manager, linkOwner(id));
      o.store.del(k);
    }
  }

  /** Unpaired: its link closes, the workers its main daemon started here stop (nobody could reach them any more), and
   *  what it kept here is dropped. */
  async remove(id: string): Promise<boolean> {
    const u = this.links.get(id);
    if (!u) return false;
    this.links.delete(id);
    await u.stop();
    await forgetWorkers(this.o.manager, linkOwner(id));
    u.purge();
    this.o.store.del(`${LINK_RECORD}${id}`);
    this.agentsChanged();
    this.o.log.info("node: unpaired from a main daemon", { main: u.main });
    return true;
  }

  get(id: string) { return this.links.get(id); }
  list() { return [...this.links.values()]; }
  first() { return this.list()[0]; }
  get size() { return this.links.size; }

  start() { this.started = true; for (const u of this.links.values()) u.start(); }
  async stop() { this.started = false; for (const u of this.links.values()) await u.stop(); }

  /** The link that owns a session here (the main daemon that started the worker, itself or through other workers);
   *  for a session no main daemon started, the only link. */
  linkFor(from: string): NodeUplink {
    const id = from.startsWith(WORKER_PREFIX) ? ownerLink(rootOwner(this.o.manager, from)) : undefined;
    if (id !== undefined) {
      const u = this.links.get(id);
      if (u) return u;
      if (id !== "" || this.links.size !== 1) throw new Error(`${from} belongs to a main daemon this computer is no longer paired with`);
    }
    if (this.links.size === 1) return this.first()!;
    if (!this.links.size) throw new Error("this computer is not paired with a main daemon");
    throw new Error(`${from} was not started by a main daemon, and this computer is paired with several (${this.list().map((l) => l.main).join(", ")}); only workers they started reach them`);
  }

  /** Every link's main agents as `main:<name>`: an ask goes to the asking worker's own main daemon. */
  private agentsChanged() {
    const names = new Map<string, { kind: string; profile: string }>();
    for (const u of this.links.values()) for (const a of u.mainAgents) if (!names.has(a.name)) names.set(a.name, a);
    const several = this.links.size > 1;
    this.o.manager.replaceRemoteAgents(MAIN_AGENT_PREFIX, [...names].map(([name, a]) => ({
      name: `${MAIN_AGENT_PREFIX}${name}`,
      description: several ? `agent ${name} of the main daemon that started you (${a.kind})` : `${a.kind} on the main daemon (${a.profile})`,
      ask: async (q: { from: string; message: string; hop: number }) => {
        let u: NodeUplink;
        try { u = this.linkFor(q.from); } catch (e) { return { ok: false, text: e instanceof Error ? e.message : String(e) }; }
        if (!u.mainAgents.some((x) => x.name === name)) return { ok: false, text: `the main daemon at ${u.main} has no agent "${name}"` };
        return u.askAgent(q.from, name, q.message, q.hop);
      },
    })));
  }

  // ── this computer's switches ──

  /** "disconnected" when every main daemon is (none can act here); see each link's own in status(). */
  access(): NodeAccess { return this.size && this.list().every((u) => u.access() === "disconnected") ? "disconnected" : "connected"; }
  /** Connect / Disconnect one main daemon (by link id), or all of them. */
  connect(id?: string) { for (const u of id === undefined ? this.list() : [this.pick(id)!]) u.connect(); }
  disconnect(id?: string) { for (const u of id === undefined ? this.list() : [this.pick(id)!]) u.disconnect(); }
  /** Kill switch: disconnect every link and stop every worker here. */
  async kill() {
    this.disconnect();
    await this.first()?.stopWorkers(this.o.manager.listWorkers());
    for (const u of this.list()) u.workersChanged();
  }

  onApproval(f: (e: ApprovalEvent) => void) { this.approvalListeners.push(f); }
  answer(id: string, choice: number): boolean { return this.list().some((u) => u.answer(id, choice)); }

  /** The link a request names (its id), else the first one. */
  pick(id?: string | null): NodeUplink | undefined {
    if (id === undefined || id === null) return this.first();
    const u = this.links.get(id);
    if (!u) throw new Error(`this computer has no link "${id}"`);
    return u;
  }

  status() {
    const each = this.list().map((u) => u.status());
    const first = each[0];
    return {
      access: this.access(),
      // The app's one word: every link up (a link down shows as such).
      linked: each.length > 0 && each.every((s) => s.linked),
      ...(first ? { main: first.main, ...(first.computer ? { computer: first.computer } : {}) } : { main: "" }),
      // The first link's main agent stands for this computer (the tray's avatar).
      ...(first?.identity ? { identity: first.identity } : {}),
      links: each.map((s) => ({ id: s.id, main: s.main, ...(s.computer ? { computer: s.computer } : {}), linked: s.linked, access: s.access, ...(s.identity ? { identity: s.identity } : {}) })),
      workers: each.flatMap((s) => s.workers.map((w) => ({ ...w, link: s.id }))),
      approvals: each.flatMap((s) => s.approvals.map((a) => ({ ...a, link: s.id }))),
    };
  }
}

/** The uplink platform the manager sees: approvals and replies go to the link a target names. */
class LinksPlatform implements PlatformAdapter {
  readonly name = UPLINK_PLATFORM;
  readonly capabilities: PlatformCapabilities = { edit: false, delete: false, reactions: false, buttons: true, typing: false, maxMessageLength: 100_000 };
  constructor(private readonly links: NodeLinks) {}
  async start() {}
  async stop() {}
  private of(chatId: string) {
    return this.links.get(chatLink(chatId)) ?? (chatId === "operators" || this.links.size === 1 ? this.links.first() : undefined);
  }
  async send(t: Target, markdown: string): Promise<MsgRef | undefined> { return this.of(t.chatId)?.platform.send(t, markdown); }
  async askChoice(t: Target, req: ChoiceRequest): Promise<number | null> {
    const u = this.of(t.chatId);
    return u ? u.askApproval(t.chatId, req) : null;
  }
  operatorTargets(): Target[] { return this.links.size ? [{ platform: UPLINK_PLATFORM, chatId: "operators" }] : []; }
  parseTarget(): Target | undefined { return undefined; }
  channelKeyForTarget(t: Target): string { return `${UPLINK_PLATFORM}:${t.chatId}`; }
}

/** Stop and forget the workers a main daemon (owner `uplink[:<id>]`) started here, and the ones they started. */
async function forgetWorkers(manager: ChannelManager, owner: string) {
  for (const w of manager.listWorkers().filter((x) => rootOwner(manager, x.key) === owner)) {
    try { await manager.stopWorker(w.key, true, { force: true }); } catch { /* already gone */ }
  }
}
