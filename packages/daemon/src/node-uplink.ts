// Node side of a computer (docs §18): this instance dials out to its main daemon over a WebSocket and serves the
// main daemon's requests (start / ask / stop workers, task state). Workers run here as ordinary §8.6 workers; their
// approvals go back over the link through a virtual "uplink" platform, so the human at the top of the main agent's
// chain answers them. The node opens no port for this.
import type { ComputerUse, RemoteSide } from "./computer.ts";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  ATTACH_CHAT_PREFIX, CHAT_EVENTS, CHAT_OPS, type MainIdentity, COMPUTER_CHAT_PREFIX, DISCONNECTED, LINK_DOWN, MAIN_AGENT_PREFIX, NODE_PROTOCOL, OWNER_ALIAS, UPLINK_PLATFORM, WORKER_PREFIX, parseFollowedModes, parseFrame,
  type ChannelManager, type ChoiceRequest, type Logger, type MsgRef, type NodeFrame, type NodeOp, type PlatformAdapter, type PlatformCapabilities,
  type RemoteWorkerInfo, type RuntimeEvent, type ComputerProfile, type StateStore, type Target, type NodeAccess,
} from "@uniqlaw/core";

/** send_file over the link: raw bytes per frame (base64 keeps a frame under the 8 MB link limit). */
const FILE_CHUNK = 4 * 1024 * 1024;
const FILE_TIMEOUT_MS = 120_000;
/** The largest file of an HTML app that is brought to a computer for its window (it is held in memory on the way). */
export const APP_VIEW_FILE_MAX = 32 * 1024 * 1024;

// ── an HTML app's files at this computer (docs/design/apps.md §4.4 "桌面拿 HTML 的路") ──
// `/api/node/apps/view/<link>/<id>/<ticket>/<path>` on this computer's own port is what the desktop app's webview
// loads: the files come over the link, and the policy that keeps the page in its box names this folder.
/** The first link has no id; in an address it is written like this. */
export const NODE_VIEW_FIRST_LINK = "_";
/** The parts of such a path, or undefined when it is not one. */
export function nodeViewPath(path: string): { link: string; id: string; ticket: string; rel: string } | undefined {
  const m = /^\/api\/node\/apps\/view\/(_|[a-z0-9]{1,16})\/([a-z0-9-]+)\/([A-Za-z0-9_-]{16,})\/(.*)$/.exec(path);
  if (!m) return undefined;
  let rel: string;
  try { rel = decodeURIComponent(m[4]!); } catch { return undefined; }
  return { link: m[1] === NODE_VIEW_FIRST_LINK ? "" : m[1]!, id: m[2]!, ticket: m[3]!, rel };
}
/** The path of an app's folder here, ending in "/". */
export const nodeViewFolderPath = (link: string, id: string, ticket: string): string => `/api/node/apps/view/${link || NODE_VIEW_FIRST_LINK}/${id}/${ticket}/`;
/** That folder as the webview names it, for the policy: on the host it asked (`host[:port]`), by http and by https
 *  (which of the two is not known here; same host, same folder). Undefined when the host is not one. */
export function nodeViewFolders(host: string, link: string, id: string, ticket: string): string[] | undefined {
  if (!/^(\[[0-9A-Fa-f:.]+\](?::\d{1,5})?|[A-Za-z0-9.-]{1,255}(?::\d{1,5})?)$/.test(host)) return undefined;
  return ["http", "https"].map((scheme) => `${scheme}://${host}${nodeViewFolderPath(link, id, ticket)}`);
}

export interface NodeConfig { main: string; token: string; computer?: string; allowInsecure?: boolean;
  /** Desktop notifications for approvals waiting here (default true; needs a notification service on the session bus). */
  notifications?: boolean }

/** One main daemon this computer is paired with (docs §18.8). `id` "" is the first one paired (or the single one of a
 *  node.json from before several were possible): its state keeps the unprefixed keys, so an upgrade loses nothing. */
export interface NodeLinkConfig { id: string; main: string; token: string; computer?: string; allowInsecure?: boolean }
export interface NodeLinksFile { links: NodeLinkConfig[]; notifications?: boolean }

/** An approval opening or ending at this computer (desktop notifications follow these). */
export type ApprovalEvent = { op: "open"; approval: { id: string; title: string; body?: string; options: string[] } } | { op: "done"; id: string };

export const nodeConfigPath = (stateDir: string) => join(stateDir, "node.json");

const LINK_ID = /^[a-z0-9]{1,16}$/;

/** `.uniqlaw/node.json` (0600), written by `uniqlaw node pair`: the main daemons this computer is paired with and
 *  its token at each, `{ links: [{ id, main, token, computer? }], notifications? }`. The older single-main form
 *  `{ main, token, computer? }` reads as one link with id "". */
export function readNodeLinks(stateDir: string): NodeLinksFile {
  const p = nodeConfigPath(stateDir);
  if (!existsSync(p)) return { links: [] };
  const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<NodeConfig> & { links?: Partial<NodeLinkConfig>[] };
  const list = Array.isArray(raw.links) ? raw.links : [{ ...raw, id: "" }];
  const links = list.map((c): NodeLinkConfig => {
    if (typeof c.main !== "string" || typeof c.token !== "string" || !c.token.startsWith("uqn_") || typeof c.id !== "string" || (c.id !== "" && !LINK_ID.test(c.id))) {
      throw new Error(`${p}: expected { links: [{ id, main, token }] } from \`uniqlaw node pair\``);
    }
    return { id: c.id, main: c.main, token: c.token, ...(c.computer ? { computer: c.computer } : {}), ...(c.allowInsecure ? { allowInsecure: true } : {}) };
  });
  if (new Set(links.map((l) => l.id)).size !== links.length) throw new Error(`${p}: two links with the same id`);
  return { links, ...(typeof raw.notifications === "boolean" ? { notifications: raw.notifications } : {}) };
}

/** node.json in the single-main form of before (a node of an older version reads only that). */
export function writeNodeConfig(stateDir: string, c: NodeConfig) { writeNodeLinks(stateDir, c); }

function writeNodeLinks(stateDir: string, c: NodeLinksFile | NodeConfig) {
  const p = nodeConfigPath(stateDir);
  writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
}

/** The same main daemon, whatever trailing slashes or letter case of the host. */
export const sameMain = (a: string, b: string) => {
  const n = (s: string) => { try { const u = new URL(s.trim()); return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`; } catch { return s.trim().replace(/\/+$/, ""); } };
  return n(a) === n(b);
};

/** The link already paired with this main daemon, if any. */
export const linkTo = (stateDir: string, main: string) => readNodeLinks(stateDir).links.find((l) => sameMain(l.main, main));

/** Add a paired main daemon (a new id: "" while no link has it, else random). A second pairing with the same main is refused. */
export function addNodeLink(stateDir: string, c: Omit<NodeLinkConfig, "id">): NodeLinkConfig {
  const cur = readNodeLinks(stateDir);
  if (cur.links.some((l) => sameMain(l.main, c.main))) throw new Error(`this computer is already paired with ${c.main}`);
  let id = "";
  while (cur.links.some((l) => l.id === id)) id = randomBytes(4).readUInt32BE().toString(36).slice(0, 6);
  const link = { id, ...c };
  writeNodeLinks(stateDir, { ...cur, links: [...cur.links, link] });
  return link;
}

/** Forget a paired main daemon (by id, main URL or computer name); returns it, or undefined when there is none. */
export function removeNodeLink(stateDir: string, which: string): NodeLinkConfig | undefined {
  const cur = readNodeLinks(stateDir);
  const l = findLink(cur.links, which);
  if (!l) return undefined;
  writeNodeLinks(stateDir, { ...cur, links: cur.links.filter((x) => x !== l) });
  return l;
}

/** A link named by its id, its main URL or this computer's name there. */
export function findLink<T extends { id: string; main: string; computer?: string }>(links: T[], which: string): T | undefined {
  return links.find((l) => l.id === which && which !== "") ?? links.find((l) => sameMain(l.main, which)) ?? links.find((l) => l.computer === which);
}

const isLoopbackHost = (h: string) => h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);

/** ws(s)://…/api/nodes/link for a main daemon URL; plain ws only to a loopback main (or when allowed explicitly). */
export function linkUrl(main: string, allowInsecure = false, path = "/api/nodes/link"): string {
  const u = new URL(main);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`main daemon URL must be http(s): ${main}`);
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname) && !allowInsecure) {
    throw new Error(`refusing plain http to ${u.hostname}: the node token would travel unencrypted. Put TLS in front of the main daemon (https://…), or set "allowInsecure": true in node.json for a trusted network`);
  }
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = u.pathname.replace(/\/+$/, "") + path;
  u.search = ""; u.hash = "";
  return u.toString();
}

const REQUEST_TIMEOUT_MS = 30_000;
/** The persisted outbox (docs §18.4): unacknowledged frames, by sequence number; the last number used. */
const OUTBOX_PREFIX = "uplink-outbox:";
const SEQ_KEY = "uplink-seq";
/** The permission modes the main daemon's last welcome named (docs §18.4a), kept so that a worker opened before the
 *  link is up starts as it did before. */
const MODES_KEY = "uplink-permission-modes";
/** Notifies held while the link is down, at most (results are never dropped). */
const MAX_QUEUED_NOTIFY = 200;
/** Workers' own output held for the main daemon, at most: past it the oldest goes (a long time without the link). */
const MAX_QUEUED_OUTPUT = 200;
/** A relayed agent_ask waits as long as the answer takes (a long task), up to a day. */
const RELAYED_ASK_MS = 24 * 3600_000;
const ASK_PREFIX = "uplink-ask:";
const ACCESS_KEY = "node-access";

/** Owner of the workers a link's main daemon started here ("uplink" for link "", as before several links). */
export const linkOwner = (id: string) => (id ? `${UPLINK_PLATFORM}:${id}` : UPLINK_PLATFORM);
/** A main daemon's chat key or task id as kept here: prefixed with "@<link>:" except for link "" (chat keys and task
 *  ids never start with "@"), so two main daemons' chats or tasks never meet. */
export const localRef = (id: string, ref: string) => (id ? `@${id}:${ref}` : ref);
/** The link and the main daemon's own ref of a local one. */
export function splitRef(local: string): { id: string; ref: string } {
  const m = /^@([a-z0-9]{1,16}):(.*)$/s.exec(local);
  return m ? { id: m[1]!, ref: m[2]! } : { id: "", ref: local };
}
/** An approval's or a reply's chat id as the main daemon knows it: a task id, or `attach:<its chat key>`. */
/** The message a computer's chat message replies to, as the app quotes it. */
export interface ChatReply { snippet: string; author: string; fromBot: boolean; messageId?: string }

export function mainChatId(local: string): string {
  return local.startsWith(ATTACH_CHAT_PREFIX) ? `${ATTACH_CHAT_PREFIX}${splitRef(local.slice(ATTACH_CHAT_PREFIX.length)).ref}` : splitRef(local).ref;
}
/** The link of a local approval or reply chat id. */
export const chatLink = (local: string) => splitRef(local.startsWith(ATTACH_CHAT_PREFIX) ? local.slice(ATTACH_CHAT_PREFIX.length) : local).id;

/** Who a worker here is ultimately for: up its owners (a worker a worker started) to the first that is no worker
 *  ("uplink" / "uplink:<id>" for a main daemon's; anything else: started on this computer itself). */
export function rootOwner(manager: Pick<ChannelManager, "workerMeta">, workerKey: string): string {
  let key = workerKey;
  for (let i = 0; i < 16; i++) {
    const meta = manager.workerMeta(key);
    if (!meta) return key === workerKey ? "" : key;
    if (meta.root) return meta.root; // recorded when it was started: holds when a worker in between is gone
    const owner = meta.owner ?? UPLINK_PLATFORM;
    if (!owner.startsWith(WORKER_PREFIX)) return owner;
    key = owner;
  }
  return "";
}
/** The link id a root owner names, or undefined for a worker no main daemon started. */
export function ownerLink(owner: string): string | undefined {
  if (owner === UPLINK_PLATFORM) return "";
  return owner.startsWith(`${UPLINK_PLATFORM}:`) ? owner.slice(UPLINK_PLATFORM.length + 1) : undefined;
}

/** What a link kept here (after it is unpaired, or replaced by another main daemon under the same id): its store
 *  keys and its attached chats' holds. Its workers are the caller's to stop. */
export function purgeLinkState(store: StateStore, id: string) {
  if (!id) {
    for (const p of [OUTBOX_PREFIX, ASK_PREFIX, "uplink-task:", "uplink-ntask:"]) for (const [k] of store.entries(p)) store.del(k);
    store.del(SEQ_KEY);
    store.del(ACCESS_KEY);
    store.del(MODES_KEY);
  } else for (const [k] of store.entries(`link:${id}:`)) store.del(k);
  const holds = `chat-attach:${UPLINK_PLATFORM}:${ATTACH_CHAT_PREFIX}`;
  for (const [k] of store.entries(holds)) if (splitRef(k.slice(holds.length)).id === id) store.del(k);
}
/** The main daemon each link id was last paired with (to notice one unpaired or replaced while the daemon was down). */
export const LINK_RECORD = "node-link:";

/** An approval a worker here is waiting for: asked at the main daemon while connected, and always open to the person
 *  at this computer (`uniqlaw node approvals`, the tray). The first answer wins. */
export interface LocalApproval {
  id: string; title: string; body?: string; options: string[]; mainTaskId: string; createdAt: number;
  /** Request id of the copy asked at the main daemon, while one is open there. */
  remote?: string;
  settle(choice: number | null): void;
}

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
  private agentsTimer?: ReturnType<typeof setInterval>;
  private lastPong = 0;
  /** What the main daemon calls this computer (from its welcome). */
  computer?: string;
  private readonly approvals = new Map<string, LocalApproval>();
  private readonly approvalListeners: ((e: ApprovalEvent) => void)[] = [];
  onApproval(f: (e: ApprovalEvent) => void) { this.approvalListeners.push(f); }
  private approvalEvent(e: ApprovalEvent) { for (const f of this.approvalListeners) { try { f(e); } catch { /* a listener's problem */ } } }
  private approvalSeq = 0;
  readonly platform: UplinkPlatform;

  readonly id: string;
  /** Owner of the workers its main daemon starts here. */
  readonly owner: string;
  /** This link's store key (link "" keeps the keys of a single-main node). */
  private k(key: string) { return this.id ? `link:${this.id}:${key}` : key; }

  constructor(private readonly o: { manager: ChannelManager; store: StateStore; log: Logger; config: NodeConfig & { id?: string }; version: string; name: string;
    /** Test hook: WebSocket constructor. */ WebSocketImpl?: typeof WebSocket;
    /** Computer use here, for that main daemon's console (docs §18.6j). */ computer?: ComputerUse;
    /** The main daemon's agents changed (NodeLinks offers every link's as `main:<name>`); without it they are set here. */
    onAgents?: () => void;
    /** Whether this is the only link (workers no main daemon started are then its, as before several links). */
    sole?: () => boolean;
    /** Worker profiles this computer offers (settings.workers.profiles, else all). */ profiles?: ComputerProfile[];
    /** Heartbeat interval; the link counts as dead after 2.5 intervals without a pong (default 20 s). */ heartbeatMs?: number }) {
    this.id = o.config.id ?? "";
    this.owner = linkOwner(this.id);
    this.platform = new UplinkPlatform(this);
    // The outbox survives a restart of this computer: what the main daemon hadn't acknowledged goes out again.
    for (const [, v] of o.store.entries(this.k(OUTBOX_PREFIX))) {
      try { const f = JSON.parse(v) as NodeFrame & { seq: number }; this.unacked.set(f.seq, f); } catch { /* skip */ }
    }
    this.seq = Math.max(Number(o.store.get(this.k(SEQ_KEY)) ?? 0) || 0, ...this.unacked.keys());
    try { this.modes = parseFollowedModes(JSON.parse(o.store.get(this.k(MODES_KEY)) ?? "{}")); } catch { /* none */ }
  }

  get main() { return this.o.config.main; }
  get config() { return this.o.config; }

  private modes: Record<string, string> = {};
  /** The Claude Code permission mode this link's main daemon runs a profile's workers in (docs §18.4a): what its
   *  last welcome said, also while the link is down. */
  permissionMode(profile: string): string | undefined { return this.modes[profile]; }

  /** A worker here that this link's main daemon started, itself or through another worker (workers of the others
   *  are not its to see or touch). One started on this computer itself is the only link's, as before several links. */
  owns(workerKey: string) {
    const root = rootOwner(this.o.manager, workerKey);
    if (root === this.owner) return true;
    return ownerLink(root) === undefined && (this.o.sole?.() ?? true);
  }
  private ownWorker(name: string) {
    const key = `${WORKER_PREFIX}${name}`;
    if (!this.owns(key)) throw new Error(`unknown worker "${name}" on this computer`);
    return key;
  }

  /** Everything this link kept in the store (after it is unpaired). */
  purge() { purgeLinkState(this.o.store, this.id); }

  online() { return this.ready; }
  /** Connect / Disconnect (docs §18.4), kept across restarts: a node restart never quietly reconnects. */
  // ── Relayed tools (docs §18.3): this node's sessions reach the main daemon's agents and chats ──

  /** A relayed call; a link that is down or a disconnected computer is a typed error the agent can act on. */
  private async relayed<T>(op: NodeOp, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.access() === "disconnected") throw new Error(DISCONNECTED);
    if (!this.ready) throw new Error(LINK_DOWN);
    try { return await this.request<T>(op, args, timeoutMs); }
    catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (m === "disconnected") throw new Error(DISCONNECTED);
      if (/link to the main daemon is down|did not answer/.test(m)) throw new Error(LINK_DOWN);
      throw e;
    }
  }

  /** agent_ask to the main daemon's agent `to`: a task there that outlives the link. The answer comes as
   *  `ask.result`; a link that drops meanwhile only delays it (the ask is sent again on reconnect, run once there).
   *  With the link already down or this computer disconnected it fails at once, typed. */
  private readonly askWaiters = new Map<string, (r: { ok: boolean; text: string }) => void>();
  private async askMain(from: string, to: string, message: string, hop: number): Promise<{ ok: boolean; text: string }> {
    if (this.access() === "disconnected") return { ok: false, text: DISCONNECTED };
    if (!this.ready) return { ok: false, text: LINK_DOWN };
    const askId = crypto.randomUUID();
    const args = { askId, from, to, message, hop };
    this.o.store.set(this.k(`${ASK_PREFIX}${askId}`), JSON.stringify(args));
    let finish!: (r: { ok: boolean; text: string }) => void;
    const result = new Promise<{ ok: boolean; text: string }>((resolve) => {
      const timer = setTimeout(() => finish({ ok: false, text: `no answer from the main daemon in ${RELAYED_ASK_MS / 3600_000} h` }), RELAYED_ASK_MS);
      finish = (r) => { clearTimeout(timer); this.askWaiters.delete(askId); this.o.store.del(this.k(`${ASK_PREFIX}${askId}`)); resolve(r); };
      this.askWaiters.set(askId, finish);
    });
    try { await this.relayed("agent.ask", args); }
    catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      // Lost on the way (or its acceptance was): sent again on reconnect. Anything else is an answer.
      if (m !== LINK_DOWN) finish({ ok: false, text: m });
    }
    return result;
  }
  /** After a reconnect: asks still waiting are sent again (accepted once there); ones nobody waits for any more (this
   *  daemon restarted) are forgotten. */
  private resendAsks() {
    for (const [k, v] of this.o.store.entries(this.k(ASK_PREFIX))) {
      const askId = k.slice(this.k(ASK_PREFIX).length);
      if (!this.askWaiters.has(askId)) { this.o.store.del(k); continue; }
      this.relayed("agent.ask", JSON.parse(v) as Record<string, unknown>).catch(() => { /* next reconnect */ });
    }
  }

  /** The main daemon's agents (refreshed on every link-up and each minute); kept while the link is down. */
  mainAgents: { name: string; kind: string; profile: string }[] = [];
  /** agent_ask to the main daemon's agent `to` (a remote agent `main:<to>` of this node). */
  askAgent(from: string, to: string, message: string, hop: number) { return this.askMain(from, to, message, hop); }

  /** The main daemon's agents, as remote agents `main:<name>` of this node (refreshed on every link-up and each minute). */
  async refreshMainAgents() {
    try {
      const { agents } = await this.relayed<{ agents: { name: string; kind: string; profile: string; state: string }[] }>("agents.list", {});
      this.mainAgents = agents.map(({ name, kind, profile }) => ({ name, kind, profile }));
      if (this.o.onAgents) { this.o.onAgents(); return; }
      this.o.manager.replaceRemoteAgents(MAIN_AGENT_PREFIX, agents.map((a) => ({
        name: `${MAIN_AGENT_PREFIX}${a.name}`, description: `${a.kind} on the main daemon (${a.profile})`,
        ask: (q: { from: string; message: string; hop: number }) => this.askMain(q.from, a.name, q.message, q.hop),
      })));
    } catch { /* keep the last list: asks to it then say why they can't go */ }
  }

  /** For the manager: notify to a chat of the main daemon. */
  readonly relay = { notify: async (from: string, target: string, text: string): Promise<{ queued?: boolean }> => {
    try { await this.relayed("notify", { from, target, text }); return {}; }
    catch (e) {
      // Link down (not disconnected): kept in the outbox and posted when the link is back.
      if (e instanceof Error && e.message === LINK_DOWN) { this.queueNotify(from, target, text); return { queued: true }; }
      throw e;
    }
  },
  /** agent_ask to a session the main daemon names itself (`owner`: who started the asking worker). */
  ask: async (from: string, to: string, message: string, hop: number) => {
    const r = await this.askMain(from, to, message, hop);
    // A main daemon from before it knew `owner` looks for a session of that name.
    if (!r.ok && to === OWNER_ALIAS && r.text.includes(`unknown agent "${OWNER_ALIAS}"`)) {
      return { ok: false, text: `the main daemon's UniQlaw is too old to know who started you (update it); name one of its sessions instead (${MAIN_AGENT_PREFIX}<name> from agents_list)` };
    }
    return r;
  },
  workerOutput: (worker: string, o: { why: string; text: string }) => { this.workerOutput(worker, o); return true; },
  trigger: (from: string, to: string, prompt: string, hop: number, replyTo?: Target) =>
    this.relayed<{ taskId: string }>("agent.trigger", { from, to, prompt, hop, ...(replyTo ? { replyTo } : {}) }),
  /** The file in pieces (a link frame is at most 8 MB), then posted by the main daemon. */
  sendFile: async (from: string, o: { path: string; target: string; name: string; kind?: string; caption?: string; agent?: boolean }) => {
    const upload = crypto.randomUUID();
    const fh = await open(o.path, "r");
    try {
      const buf = Buffer.alloc(FILE_CHUNK);
      for (let index = 0, pos = 0; ; index++) {
        const { bytesRead } = await fh.read(buf, 0, FILE_CHUNK, pos);
        pos += bytesRead;
        await this.relayed("file.chunk", { upload, index, data: buf.subarray(0, bytesRead).toString("base64") }, FILE_TIMEOUT_MS);
        if (bytesRead < FILE_CHUNK) break;
      }
    } finally { await fh.close(); }
    const args = { from, upload, target: o.target, name: o.name, ...(o.kind ? { kind: o.kind } : {}), ...(o.caption ? { caption: o.caption } : {}) };
    if (!o.agent) return this.relayed<{ target: string; file: string }>("file.send", args, FILE_TIMEOUT_MS);
    // To one of the main daemon's sessions: an op of its own, so a main daemon too old for it refuses it (file.send
    // would post it into that session's chat).
    try { return await this.relayed<{ target: string; file: string; path?: string }>("agent.file", args, FILE_TIMEOUT_MS); }
    catch (e) {
      if (e instanceof Error && e.message.includes('unknown request "agent.file"')) throw new Error("the main agent's UniQlaw is too old to take files for its agents (update it)");
      throw e;
    }
  } };

  /** This main daemon's access to this computer: each link has its own switch (link "" keeps the key of before). */
  access(): NodeAccess { return this.o.store.get(this.k(ACCESS_KEY)) === "disconnected" ? "disconnected" : "connected"; }
  /** That main daemon's side of computer use here. */
  private get desk(): RemoteSide {
    return { id: this.owner, nameOf: (key) => (key.startsWith(WORKER_PREFIX) && this.owns(key) ? key.slice(WORKER_PREFIX.length) : undefined) };
  }
  /** A person there, as this computer shows them. */
  private person(by: unknown) { return `${String(by ?? "").replace(/[\p{C}]/gu, "").slice(0, 60) || "someone"} (${new URL(this.o.config.main).host})`; }

  /** Linked and connected: the main daemon may act here. */
  private usable() { return this.ready && this.access() === "connected"; }

  /** The person at this computer: stop taking requests from the main daemon. Workers keep running; their results
   *  and approvals stay here until connect(). */
  disconnect() {
    if (this.access() === "disconnected") return;
    this.o.store.set(this.k(ACCESS_KEY), "disconnected");
    this.o.log.info("node: disconnected by the user (the main daemon can no longer act here)", { main: this.o.config.main });
    this.send({ t: "access", access: "disconnected" });
    this.send({ t: "access", access: "disconnected" });
    // Copies of approvals open at the main daemon are withdrawn there (on the access frame); they stay open here.
    for (const a of this.approvals.values()) a.remote = undefined;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("disconnected")); this.pending.delete(id); }
    this.o.computer?.dropRemote(this.owner);
  }

  connect() {
    if (this.access() === "connected") return;
    this.o.store.del(this.k(ACCESS_KEY));
    this.o.log.info("node: connected again by the user", { main: this.o.config.main });
    this.send({ t: "access", access: "connected" });
    this.catchUp();
    void this.refreshMainAgents();
  }

  /** Kill switch: disconnect and stop every worker here, those a human drives included (their running tasks fail;
   *  the main agent hears on connect). Holds stay: while disconnected nobody from the main daemon reaches them. */
  async kill() {
    this.disconnect();
    await this.stopWorkers(this.o.manager.listWorkers());
  }
  /** Stop these workers, those a human drives included. */
  async stopWorkers(list: { key: string }[]) {
    for (const w of list) {
      try { await this.o.manager.stopWorker(w.key, false, { force: true }); } catch (e) { this.o.log.warn("node: kill: stop failed", { worker: w.key, e: String(e) }); }
    }
    this.workersChanged();
  }

  /** Chat with the main agent (works while disconnected; needs the link). */
  /** A message of the person here; files (paths on this computer) go first, in pieces, then the message. */
  async chatSend(text: string, sender: string, files: { path: string; name: string }[] = [], reply?: ChatReply) {
    const sent: { upload: string; name: string }[] = [];
    const started: string[] = [];
    try {
    for (const f of files) {
      const upload = crypto.randomUUID();
      started.push(upload);
      const fh = await open(f.path, "r");
      try {
        const buf = Buffer.alloc(FILE_CHUNK);
        for (let index = 0, pos = 0; ; index++) {
          const { bytesRead } = await fh.read(buf, 0, FILE_CHUNK, pos);
          pos += bytesRead;
          try { await this.request("chat.file", { upload, index, data: buf.subarray(0, bytesRead).toString("base64") }, FILE_TIMEOUT_MS); }
          catch (e) {
            if (e instanceof Error && e.message.includes('unknown request "chat.file"')) throw new Error("the main agent's UniQlaw is too old to take files from a computer's chat (update it)");
            throw e;
          }
          if (bytesRead < FILE_CHUNK) break;
        }
      } finally { await fh.close(); }
      sent.push({ upload, name: f.name });
    }
    // An older main daemon ignores `reply`: the message still goes, without the quote.
    return await this.request<{ key: string }>("chat.send", { text, sender, ...(sent.length ? { files: sent } : {}), ...(reply ? { reply } : {}) });
    } catch (e) {
      // The main daemon keeps unfinished uploads a while, only a few at once: these go now, so a retry can start.
      if (started.length) await this.request("chat.drop", { uploads: started }).catch(() => { /* gone with the link, or an old daemon */ });
      throw e;
    }
  }
  /** A file the main agent sent into this computer's chat, fetched a piece at a time (≤ files.maxMB there). */
  async chatFile(id: string): Promise<{ name: string; kind: string; size: number; body: Buffer }> {
    const parts: Buffer[] = [];
    for (let index = 0; ; index++) {
      let r: { name: string; kind: string; size: number; data: string; last: boolean };
      try { r = await this.request("chat.download", { id, index }, FILE_TIMEOUT_MS); }
      catch (e) {
        if (e instanceof Error && e.message.includes('unknown request "chat.download"')) throw new Error("the main agent's UniQlaw is too old to send files into this chat (update it)");
        throw e;
      }
      parts.push(Buffer.from(r.data, "base64"));
      if (r.last || index > 4096) return { name: r.name, kind: r.kind, size: r.size, body: Buffer.concat(parts) };
    }
  }

  chatHistory(after = 0, limit = 200) { return this.request<{ key: string; entries: unknown[]; choices: unknown[] }>("chat.history", { after, limit }); }
  // ── the main agents' own desktop, for the person here (docs §18.6p) ──
  private async desktopOp<T>(op: "desktop.state" | "desktop.control" | "desktop.open", args: Record<string, unknown>): Promise<T> {
    try { return await this.request<T>(op, args); }
    catch (e) { throw e instanceof Error && e.message.includes(`unknown request "${op}"`) ? new Error("the main daemon is too old to show its desktop here: update it") : e; }
  }
  mainDesktop(viewer?: string) { return this.desktopOp<Record<string, unknown>>("desktop.state", viewer ? { viewer } : {}); }
  mainDesktopControl(action: string, o: { viewer?: string; desktop?: string }) { return this.desktopOp<Record<string, unknown>>("desktop.control", { action, ...o }); }
  /** Asked for over the link, then fetched over a socket of its own, so that pictures never hold up the link. */
  private readonly mainScreens = new Set<WebSocket>();
  async openMainScreen(viewer: string, desktop?: string): Promise<WebSocket> {
    const { stream } = await this.desktopOp<{ stream: string }>("desktop.open", { viewer, ...(desktop ? { desktop } : {}) });
    if (!/^[\w-]{32,64}$/.test(String(stream))) throw new Error("bad stream");
    if (this.stopped) throw new Error("no longer paired with this main daemon");
    const ws = new (this.o.WebSocketImpl ?? WebSocket)(linkUrl(this.o.config.main, this.o.config.allowInsecure, `/api/nodes/screen/${stream}`), { headers: { authorization: `Bearer ${this.o.config.token}` } } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    this.mainScreens.add(ws);
    ws.addEventListener("close", () => this.mainScreens.delete(ws));
    return ws;
  }
  // ── the main agent's apps, for the person here (docs §23) ──
  /** One request about the main agent's apps (`what`: list, get, open, close, action, say, message, state, pin,
   *  delete, ask, view). */
  async apps<T = Record<string, unknown>>(what: string, args: Record<string, unknown> = {}): Promise<T> {
    try { return await this.request<T>("apps", { ...args, do: what }, what === "action" ? 70_000 : undefined); }
    catch (e) { throw e instanceof Error && e.message.includes('unknown request "apps"') ? new Error("the main agent's UniQlaw is too old to show its apps here (update it)") : e; }
  }
  /** A picture an app shows, fetched by the main daemon and brought here a piece at a time. */
  async appImage(id: string, url: string): Promise<{ type: string; body: Buffer }> {
    const parts: Buffer[] = [];
    let token: string | undefined;
    for (let index = 0; ; index++) {
      const r = await this.apps<{ type: string; token: string; last: boolean; data: string }>("image", { id, url, index, ...(token ? { token } : {}) });
      parts.push(Buffer.from(r.data, "base64"));
      token = r.token;
      if (r.last) return { type: r.type, body: Buffer.concat(parts) };
      if (index > 8) throw new Error("the picture is too large");
    }
  }
  /** A file of an HTML app, for this computer's own window: asked with the ticket `open` gave, brought here a piece
   *  at a time. Undefined: there is no such file for that ticket (or the main daemon can't be asked). */
  async appView(id: string, ticket: string, path: string): Promise<{ type: string; body: Buffer } | undefined> {
    const parts: Buffer[] = [];
    try {
      for (let index = 0; ; index++) {
        const r = await this.apps<{ type: string; size: number; last: boolean; data: string }>("view", { id, ticket, path, index });
        if (typeof r.data !== "string" || r.size > APP_VIEW_FILE_MAX) return undefined;
        parts.push(Buffer.from(r.data, "base64"));
        if (r.last) return { type: String(r.type), body: Buffer.concat(parts) };
        if ((index + 1) * FILE_CHUNK >= APP_VIEW_FILE_MAX) return undefined;
      }
    } catch { return undefined; }
  }
  /** A file picked here for an app's FilePicker: sent in pieces, then kept by the main daemon's apps. */
  async appFile(id: string, file: { path: string; name: string }): Promise<unknown> {
    const upload = crypto.randomUUID();
    const fh = await open(file.path, "r");
    try {
      const buf = Buffer.alloc(FILE_CHUNK);
      for (let index = 0; ; index++) {
        const { bytesRead } = await fh.read(buf, 0, FILE_CHUNK, index * FILE_CHUNK);
        await this.request("chat.file", { upload, index, data: buf.subarray(0, bytesRead).toString("base64") }, FILE_TIMEOUT_MS);
        if (bytesRead < FILE_CHUNK) break;
      }
    } catch (e) { await this.request("chat.drop", { uploads: [upload] }).catch(() => { /* gone with the link */ }); throw e; }
    finally { await fh.close(); }
    try { return (await this.apps<{ file: unknown }>("file", { id, upload, name: file.name })).file; }
    catch (e) { await this.request("chat.drop", { uploads: [upload] }).catch(() => { /* gone with the link */ }); throw e; }
  }
  chatChoice(id: string, index: number) { return this.request<{ ok: boolean }>("chat.choice", { id, index }); }

  status() {
    const id = this.mainIdentity;
    return { id: this.id, main: this.o.config.main, computer: this.computer ?? this.o.config.computer, linked: this.ready, access: this.access(),
      workers: this.workers(), approvals: this.pendingApprovals(),
      // The avatar itself is at /api/node/identity/avatar; its hash says when it changed.
      ...(id ? { identity: { name: id.name, ...(id.emoji ? { emoji: id.emoji } : {}), ...(id.avatar ? { avatar: Bun.hash(id.avatar.data).toString(36) } : {}) } } : {}) };
  }

  /** The main agent's name, emoji and avatar (for the app), from the main daemon; kept while the link is down. */
  private mainIdentity?: MainIdentity;
  async refreshIdentity() {
    try {
      const r = await this.request<MainIdentity>("identity", {});
      const avatar = r.avatar && typeof r.avatar.type === "string" && /^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(r.avatar.type) && typeof r.avatar.data === "string" ? r.avatar : undefined;
      this.mainIdentity = { name: String(r.name ?? "UniQlaw").slice(0, 80), ...(typeof r.emoji === "string" ? { emoji: r.emoji.slice(0, 16) } : {}), ...(avatar ? { avatar } : {}) };
    } catch { /* link down: keep what we had */ }
  }
  avatar(): { type: string; body: Buffer } | undefined {
    const a = this.mainIdentity?.avatar;
    return a ? { type: a.type, body: Buffer.from(a.data, "base64") } : undefined;
  }

  pendingApprovals() {
    return [...this.approvals.values()].map(({ id, title, body, options, createdAt }) => ({ id, title, ...(body ? { body } : {}), options, createdAt }));
  }

  /** The person at this computer answers an approval. */
  answer(id: string, choice: number): boolean {
    const a = this.approvals.get(id);
    if (!a || !Number.isInteger(choice) || choice < 0 || choice >= a.options.length) return false;
    a.settle(choice);
    return true;
  }

  /** Linked and connected again: held results go out, and open approvals are asked at the main daemon too. */
  private catchUp() {
    if (!this.usable()) return;
    for (const e of [...this.unacked.values()]) this.send(e);
    for (const a of this.approvals.values()) this.askRemote(a);
  }

  /** Open an approval here, and at the main daemon while connected. */
  askApproval(mainTaskId: string, req: ChoiceRequest): Promise<number | null> {
    return new Promise((resolve) => {
      // Unique across links: the person at this computer answers any of them by id.
      const id = `a${Date.now().toString(36)}${(++this.approvalSeq).toString(36)}${randomBytes(2).toString("hex")}`;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const a: LocalApproval = { id, title: req.title, ...(req.body ? { body: req.body } : {}), options: req.options, mainTaskId, createdAt: Date.now(),
        settle: (choice) => {
          if (!this.approvals.delete(id)) return;
          clearTimeout(timer);
          this.approvalEvent({ op: "done", id });
          if (a.remote) { this.send({ t: "cancel", id: a.remote }); a.remote = undefined; }
          resolve(choice);
        } };
      this.approvals.set(id, a);
      this.approvalEvent({ op: "open", approval: { id, title: a.title, ...(a.body ? { body: a.body } : {}), options: a.options } });
      if (req.timeoutMs > 0) timer = setTimeout(() => a.settle(null), req.timeoutMs);
      req.signal?.addEventListener("abort", () => a.settle(null), { once: true });
      this.o.log.info("node: approval waiting", { id, title: req.title, asked: this.usable() ? "main daemon and here" : "here (`uniqlaw node approvals`)" });
      this.askRemote(a);
    });
  }

  private askRemote(a: LocalApproval) {
    if (a.remote || !this.usable() || !this.approvals.has(a.id)) return;
    const rid = this.nextRequestId();
    a.remote = rid;
    this.request<{ choice: number | null; withdrawn?: boolean }>("approval.ask",
      { mainTaskId: mainChatId(a.mainTaskId), title: a.title, ...(a.body ? { body: a.body } : {}), options: a.options, timeoutMs: 0 }, 7 * 24 * 3600_000, rid)
      .then((r) => {
        if (a.remote !== rid) return;
        a.remote = undefined;
        if (r.withdrawn) return; // still open here
        a.settle(typeof r.choice === "number" && r.choice >= 0 && r.choice < a.options.length ? r.choice : null);
      })
      .catch(() => { if (a.remote === rid) a.remote = undefined; /* link down / disconnected: still open here */ });
  }

  start() {
    this.o.manager.events.on("event", this.onEvent);
    this.dial();
  }

  async stop() {
    this.stopped = true;
    // Sockets of their own: nothing else ends them, and the desktop would stay taken over from here.
    for (const ws of this.mainScreens) ws.close();
    clearTimeout(this.retryTimer);
    clearTimeout(this.workersTimer);
    clearInterval(this.heartbeat);
    this.o.manager.events.off("event", this.onEvent);
    try { this.ws?.close(1000, "node stopping"); } catch { /* gone */ }
    this.dropped();
  }

  private dial() {
    if (this.stopped) return;
    let url: string;
    try { url = linkUrl(this.o.config.main, this.o.config.allowInsecure); } catch (e) { this.o.log.error("node: cannot connect", { main: this.o.config.main, e: String(e) }); return; }
    const WS = this.o.WebSocketImpl ?? WebSocket;
    // Bun's WebSocket takes headers; the token never goes into the URL (it would end up in logs).
    const ws = new WS(url, { headers: { authorization: `Bearer ${this.o.config.token}` } } as unknown as string[]);
    this.ws = ws;
    ws.onopen = () => {
      this.send({ t: "hello", v: NODE_PROTOCOL, name: this.o.name, version: this.o.version, workers: this.workers(), profiles: this.o.profiles ?? [], roots: this.o.manager.workerRoots(), access: this.access() });
    };
    ws.onmessage = (m) => { void this.message(typeof m.data === "string" ? m.data : Buffer.from(m.data as ArrayBuffer)); };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const was = this.ready;
      this.ws = undefined;
      this.dropped();
      if (was) this.o.log.info("node: link down", { code: ev.code, reason: ev.reason });
      if (ev.code === 4003) { this.o.log.error("node: the main daemon refused this computer (pairing revoked?); run `uniqlaw node pair` again", { main: this.o.config.main, reason: ev.reason }); return; }
      if (ev.code === 4002) this.o.log.error("node: protocol mismatch", { reason: ev.reason });
      this.retryTimer = setTimeout(() => this.dial(), this.retryMs);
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
    this.retryTimer = setTimeout(() => this.dial(), 0);
  }

  private dropped() {
    this.ready = false;
    clearInterval(this.heartbeat);
    clearInterval(this.agentsTimer);
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("link to the main daemon is down")); this.pending.delete(id); }
    this.o.computer?.dropRemote(this.owner);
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
      // A main daemon from before this (no field) names none: its workers run as this computer's profiles say.
      this.modes = parseFollowedModes(f.permissionModes);
      this.o.store.set(this.k(MODES_KEY), JSON.stringify(this.modes));
      this.o.log.info("node: linked to the main daemon", { main: this.o.config.main, computer: f.computer, ...(Object.keys(this.modes).length ? { permissionModes: this.modes } : {}) });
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
      this.catchUp();
      this.resendAsks();
      void this.refreshMainAgents();
      void this.refreshIdentity();
      clearInterval(this.agentsTimer);
      this.agentsTimer = setInterval(() => { if (this.ws === ws) { void this.refreshMainAgents(); void this.refreshIdentity(); } }, 60_000);
      return;
    }
    if (f.t === "ack") { this.unacked.delete(f.seq); this.o.store.del(this.k(`${OUTBOX_PREFIX}${String(f.seq).padStart(12, "0")}`)); return; }
    if (f.t === "pong") { this.lastPong = Date.now(); return; }
    // The main agent's chat output: re-emitted here as a console event, so this node's own /api/events (the desktop
    // app) streams it.
    if (f.t === "chat") {
      const ev = f.ev;
      // Tagged with the link: two main daemons may call this computer by the same name.
      if (ev && typeof ev === "object" && CHAT_EVENTS.has(String(ev.type)) && String(ev.channelKey ?? "").startsWith(COMPUTER_CHAT_PREFIX)) this.o.manager.events.emit("event", { ...ev, link: this.id } as unknown as RuntimeEvent);
      return;
    }
    // An app of the main agent this computer's app shows (docs §23): on /api/events too, tagged with the link.
    if (f.t === "app") {
      if (f.ev && typeof f.ev === "object" && f.ev.type === "app") this.o.manager.events.emit("event", { ...f.ev, link: this.id } as unknown as RuntimeEvent);
      return;
    }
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
    // Disconnected: enforced here, whatever the main daemon thinks (status only).
    if (this.access() === "disconnected" && op !== "workers.list") throw new Error(`the user disconnected this computer (${this.computer ?? "node"}); it takes no requests until they connect it again`);
    switch (op) {
      case "worker.start": {
        // One name, one owner: another main daemon's worker of that name is not this one's to reuse.
        const key = `${WORKER_PREFIX}${String(a.name)}`;
        if (m.workerMeta(key) && !this.owns(key)) throw new Error(`the name "${String(a.name)}" is taken on this computer by another main daemon's worker; pick another name`);
        const r = await m.startWorker(this.owner, { name: String(a.name), ...(typeof a.profile === "string" ? { profile: a.profile } : {}), ...(typeof a.cwd === "string" ? { cwd: a.cwd } : {}) });
        this.workersChanged();
        return { worker: r.worker.slice(WORKER_PREFIX.length), cwd: r.cwd, profile: r.profile, created: r.created };
      }
      case "worker.ask": {
        const mainTaskId = String(a.mainTaskId);
        if (!/^[\w-]{8,64}$/.test(mainTaskId)) throw new Error("bad task id");
        // Applied once: a request sent again after a reconnect finds the task it already started.
        if (this.o.store.get(this.k(`uplink-task:${mainTaskId}`))) return { accepted: true };
        const hop = Number(a.hop);
        const r = await m.ask(this.owner, this.ownWorker(String(a.worker)), String(a.message), false, "worker",
          { rootTarget: { platform: UPLINK_PLATFORM, chatId: localRef(this.id, mainTaskId) }, ...(Number.isInteger(hop) && hop > 0 ? { hop } : {}) });
        this.o.store.set(this.k(`uplink-task:${mainTaskId}`), r.taskId);
        this.o.store.set(this.k(`uplink-ntask:${r.taskId}`), mainTaskId);
        this.workersChanged();
        return { accepted: true };
      }
      case "worker.stop": {
        const r = await m.stopWorker(this.ownWorker(String(a.name)), a.forget === true);
        this.workersChanged();
        return { forgotten: r.forgotten };
      }
      case "workers.list": return { workers: this.workers() };
      case "ask.result": {
        // Nobody waiting (this daemon restarted since): acknowledged all the same, so it isn't sent again.
        this.askWaiters.get(String(a.askId))?.({ ok: a.ok === true, text: String(a.text ?? "") });
        return {};
      }
      case "worker.attach": {
        const r = m.attachFromMain(localRef(this.id, chatArg(a.chat)), this.ownWorker(String(a.worker)));
        this.workersChanged();
        return r;
      }
      case "worker.detach": { m.detachFromMain(localRef(this.id, chatArg(a.chat))); this.workersChanged(); return {}; }
      case "worker.say": { await m.sayFromMain(localRef(this.id, chatArg(a.chat)), String(a.text ?? ""), String(a.sender ?? "")); return {}; }
      case "attach.sync": {
        // Only this link's holds: another main daemon's chats attached here are not in its list.
        m.syncMainAttaches((Array.isArray(a.chats) ? a.chats.map(chatArg) : []).map((c) => localRef(this.id, c)), (c) => splitRef(c).id === this.id);
        this.workersChanged();
        return {};
      }
      case "task.get": {
        const nodeTask = this.o.store.get(this.k(`uplink-task:${String(a.mainTaskId)}`));
        const t = nodeTask ? this.o.store.getTask(nodeTask) : undefined;
        if (!t) return { state: "unknown" };
        if (t.state === "submitted" || t.state === "working") return { state: "working" };
        return { state: t.state === "completed" ? "completed" : "failed", text: t.result ?? "" };
      }
      case "file.put": { this.putChunk(String(a.upload ?? ""), Number(a.index), String(a.data ?? "")); return {}; }
      case "worker.file": {
        // send_file of a main daemon's session to a worker here: kept in the worker's inbox, told at its next turn.
        const id = String(a.upload ?? "");
        const u = this.puts.get(id);
        if (!u) throw new Error("unknown upload (it expired, or the link dropped meanwhile; send the file again)");
        try {
          const kind = ["image", "audio", "voice", "video", "file"].includes(String(a.kind)) ? String(a.kind) as "file" : "file";
          const from = String(a.from ?? "");
          if (!/^[\w:.-]{1,120}$/.test(from)) throw new Error("bad caller");
          // Only a worker that exists here (and is this main daemon's): a typo gets no inbox.
          const key = this.ownWorker(String(a.worker));
          if (!m.workerMeta(key)) throw new Error(`unknown worker "${String(a.worker)}" on this computer`);
          const r = m.deliverFile(`${MAIN_AGENT_PREFIX}${from}`, key, u.path, String(a.name ?? "file"), kind,
            typeof a.caption === "string" ? a.caption.slice(0, 4000) : undefined);
          return { path: r.path };
        } finally { this.dropPut(id); }
      }
      case "computer.state": case "computer.control": case "computer.screen": {
        const c = this.o.computer;
        if (!c) throw new Error("computer use is not available on this computer");
        const viewer = a.viewer === undefined ? undefined : String(a.viewer);
        if (viewer !== undefined && !/^[\w-]{16,64}$/.test(viewer)) throw new Error("bad viewer id");
        const desktop = typeof a.desktop === "string" ? a.desktop : undefined;
        if (op === "computer.screen") {
          const stream = String(a.stream);
          if (!viewer || !/^[\w-]{32,64}$/.test(stream)) throw new Error("bad stream");
          if (!c.hasScreen(desktop)) throw new Error("no desktop to show (computers.desktop is not set there)");
          const WS = this.o.WebSocketImpl ?? WebSocket;
          c.remoteScreen(this.desk, new WS(linkUrl(this.o.config.main, this.o.config.allowInsecure, `/api/nodes/screen/${stream}`), { headers: { authorization: `Bearer ${this.o.config.token}` } } as unknown as string[]), viewer, this.person(a.by), desktop);
          return {};
        }
        if (op === "computer.control") {
          c.remoteControl(this.desk, String(a.action), { by: this.person(a.by), ...(viewer ? { viewer } : {}), ...(desktop ? { desktop } : {}) });
          this.o.log.info("computer use: control from the main daemon", { action: String(a.action), by: this.person(a.by) });
        }
        return c.remoteState(this.desk, viewer);
      }
      default: throw new Error(`unknown request "${op}"`);
    }
  }

  /** Files from the main daemon for a worker here (send_file): pieces in order into a temp file, at most this
   *  computer's files.maxMB, four at once, ten minutes to finish. */
  private readonly puts = new Map<string, { dir: string; path: string; size: number; next: number; timer: ReturnType<typeof setTimeout> }>();
  private putChunk(id: string, index: number, data: string) {
    if (!/^[\w-]{8,64}$/.test(id)) throw new Error("bad upload id");
    let u = this.puts.get(id);
    if (!u) {
      if (index !== 0) throw new Error("unknown upload");
      if (this.puts.size >= 4) throw new Error("too many files coming to this computer at once");
      const dir = mkdtempSync(join(tmpdir(), "uniqlaw-main-file-"));
      u = { dir, path: join(dir, "upload"), size: 0, next: 0, timer: setTimeout(() => this.dropPut(id), 10 * 60_000) };
      this.puts.set(id, u);
    }
    if (index !== u.next) { this.dropPut(id); throw new Error(`upload piece ${index} out of order (expected ${u.next})`); }
    const bytes = Buffer.from(data, "base64");
    u.size += bytes.length;
    if (u.size > this.o.manager.maxFileBytes()) { this.dropPut(id); throw new Error(`the file is over this computer's limit (${this.o.manager.maxFileBytes() / 1048576} MB, settings files.maxMB)`); }
    appendFileSync(u.path, bytes);
    u.next++;
  }
  private dropPut(id: string) {
    const u = this.puts.get(id);
    if (!u) return;
    clearTimeout(u.timer);
    this.puts.delete(id);
    rmSync(u.dir, { recursive: true, force: true });
  }

  /** A task the main daemon handed us finished: report it (sent again until acknowledged). */
  private watch(ev: RuntimeEvent) {
    if (ev.type === "bus" && ev.mode === "result" && ev.taskId) {
      const mainTaskId = this.o.store.get(this.k(`uplink-ntask:${ev.taskId}`));
      const t = mainTaskId ? this.o.store.getTask(ev.taskId) : undefined;
      if (!mainTaskId || !t || (t.state !== "completed" && t.state !== "failed" && t.state !== "canceled")) return;
      this.event({ type: "task.done", data: { mainTaskId, ok: t.state === "completed", text: t.result ?? "" } });
      this.workersChanged();
    }
  }

  /** What a worker of this main daemon said at the end of a turn nobody asked for (kept until acknowledged, like
   *  results; the main daemon gives it to the session that started the worker). */
  workerOutput(worker: string, o: { why: string; text: string }) {
    const queued = [...this.unacked].filter(([, f]) => f.t === "evt" && f.type === "worker.output");
    if (queued.length >= MAX_QUEUED_OUTPUT) {
      const [seq] = queued[0]!;
      this.o.log.warn("node: too many worker outputs waiting for the main daemon; the oldest is dropped", { main: this.o.config.main, waiting: queued.length });
      this.unacked.delete(seq);
      this.o.store.del(this.k(`${OUTBOX_PREFIX}${String(seq).padStart(12, "0")}`));
    }
    this.event({ type: "worker.output", data: { id: crypto.randomUUID(), worker: worker.startsWith(WORKER_PREFIX) ? worker.slice(WORKER_PREFIX.length) : worker, why: o.why, text: o.text } });
  }

  /** A worker's reply to the main daemon's chat attached to it (kept until acknowledged, like results). */
  attachReply(chat: string, text: string) { this.event({ type: "attach.reply", data: { chat, text } }); }

  private event(e: { type: "task.done"; data: { mainTaskId: string; ok: boolean; text: string } } | { type: "workers"; data: { workers: RemoteWorkerInfo[] } }
    | { type: "attach.reply"; data: { chat: string; text: string } }
    | { type: "worker.output"; data: { id: string; worker: string; why: string; text: string } }
    | { type: "notify"; data: { id: string; from: string; target: string; text: string; at: number } }) {
    const seq = ++this.seq;
    const f = { t: "evt", seq, ...e } as NodeFrame;
    if (e.type !== "workers") {
      // Kept until acknowledged, on disk too.
      this.unacked.set(seq, f);
      this.o.store.set(this.k(SEQ_KEY), String(seq));
      this.o.store.set(this.k(`${OUTBOX_PREFIX}${String(seq).padStart(12, "0")}`), JSON.stringify(f));
    }
    if (e.type === "workers" ? this.ready : this.usable()) this.send(f);
  }

  /** A notify made while the link is down: posted by the main daemon once it is back (unless this computer is
   *  disconnected by then: it waits for connect, like results). */
  private queueNotify(from: string, target: string, text: string) {
    const queued = [...this.unacked.values()].filter((f) => f.t === "evt" && f.type === "notify").length;
    if (queued >= MAX_QUEUED_NOTIFY) throw new Error(`${LINK_DOWN} (and ${queued} messages are already waiting to be sent)`);
    this.event({ type: "notify", data: { id: crypto.randomUUID(), from, target, text, at: Date.now() } });
  }

  /** Its worker list changed (sent to its main daemon shortly). */
  workersChanged() {
    clearTimeout(this.workersTimer);
    this.workersTimer = setTimeout(() => this.event({ type: "workers", data: { workers: this.workers() } }), 500);
  }

  workers(): RemoteWorkerInfo[] {
    const agents = new Map(this.o.manager.listAgents().map((a) => [a.name, a]));
    return this.o.manager.listWorkers().filter((w) => this.owns(w.key)).map((w) => {
      const a = agents.get(w.key);
      // A hold by one of its chats, as that main daemon names it (`uplink:attach:<its chat key>`).
      const held = a?.heldBy?.startsWith(`${UPLINK_PLATFORM}:`) ? `${UPLINK_PLATFORM}:${mainChatId(a.heldBy.slice(UPLINK_PLATFORM.length + 1))}` : a?.heldBy;
      return { name: w.key.slice(WORKER_PREFIX.length), profile: w.profile, cwd: w.cwd, state: a?.state ?? "closed", ...(held ? { heldBy: held } : {}) };
    });
  }

  private nextRequestId() { return `n${++this.reqSeq}`; }

  request<T>(op: NodeOp, args: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS, id = this.nextRequestId()): Promise<T> {
    if (!this.ready) return Promise.reject(new Error("link to the main daemon is down"));
    if (this.access() === "disconnected" && !CHAT_OPS.has(op)) return Promise.reject(new Error("disconnected"));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the main daemon did not answer ${op}`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      if (!this.send({ t: "req", id, op, args })) { clearTimeout(timer); this.pending.delete(id); reject(new Error("link to the main daemon is down")); }
    });
  }
}

/** A main-daemon chat key as sent over the link. */
function chatArg(v: unknown): string {
  const s = String(v ?? "");
  if (!/^[\w:.@-]{1,200}$/.test(s)) throw new Error("bad chat key");
  return s;
}

/** The main daemon as this node's operator: approvals asked here are answered there. Not a chat platform. */
export class UplinkPlatform implements PlatformAdapter {
  readonly name = UPLINK_PLATFORM;
  readonly capabilities: PlatformCapabilities = { edit: false, delete: false, reactions: false, buttons: true, typing: false, maxMessageLength: 100_000 };
  constructor(private readonly link: NodeUplink) {}
  async start() {}
  async stop() {}
  /** Replies to a main-daemon chat attached to a worker here go back over the link; notices to "the operators" of a
   *  node are logged only. */
  async send(t: Target, markdown: string): Promise<MsgRef | undefined> {
    if (!t.chatId.startsWith(ATTACH_CHAT_PREFIX)) return undefined;
    this.link.attachReply(mainChatId(t.chatId).slice(ATTACH_CHAT_PREFIX.length), markdown);
    return { platform: UPLINK_PLATFORM, chatId: t.chatId, messageId: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
  }
  /** Asked at the main daemon while connected and at this computer always; the timeout (timeoutSec) runs here. */
  askChoice(target: Target, req: ChoiceRequest): Promise<number | null> { return this.link.askApproval(target.chatId, req); }
  operatorTargets(): Target[] { return [{ platform: UPLINK_PLATFORM, chatId: "operators" }]; }
  parseTarget(): Target | undefined { return undefined; }
  channelKeyForTarget(t: Target): string { return `${UPLINK_PLATFORM}:${t.chatId}`; }
}
