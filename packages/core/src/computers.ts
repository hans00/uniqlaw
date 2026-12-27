// Computer nodes (docs §18): a node is a satellite UniQlaw instance on another computer that dials out to the main
// daemon over a WebSocket. This file holds what both ends share: the wire format and the interface the manager uses
// to reach a node's workers. The link itself lives in the daemon package (nodes.ts on the main daemon,
// node-uplink.ts on the node).

/** Bumped when a frame changes incompatibly; a hello with another version is refused. */
export const NODE_PROTOCOL = 1;

/** Name of the virtual platform on a node that carries approvals and operator notices to the main daemon. */
export const UPLINK_PLATFORM = "uplink";

/** A computer name: what `worker:<name>@<computer>` and `worker_start({ computer })` use. */
export const COMPUTER_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** A worker as a node reports it. */
export interface RemoteWorkerInfo {
  /** Bare name (without "worker:"). */
  name: string;
  profile: string;
  cwd: string;
  state: string;
  heldBy?: string;
}

/** Whether the person at a computer lets the main daemon act there (docs §18.4). "disconnected": the link stays
 *  up for status (and later chat), but the node refuses every other request and holds its results; enforced on the
 *  node, so it holds even if the main daemon misbehaves. */
export type NodeAccess = "connected" | "disconnected";

/** A worker profile a computer offers (what the main agent may pass as worker_start's profile there). */
export interface ComputerProfile { name: string; provider: string; model?: string }

/** Providers that take `profile.options.permissionMode`: Claude Code's permission mode (docs §10.5 "On Claude Code"). */
export const takesPermissionMode = (provider: string) => provider === "claude-tmux" || provider === "claude-sdk";

/** Claude Code permission modes a computer's workers may take from the main daemon (docs §18.4a). Not
 *  `bypassPermissions`: with it nobody is asked at all, and that is the computer's own to set (in its profile). */
const FOLLOWED_MODES: ReadonlySet<string> = new Set(["default", "manual", "acceptEdits", "auto", "dontAsk", "plan"]);

/** Main daemon: the permission mode each profile a computer offers follows (docs §18.4a), by the computer's profile
 *  name. A worker there runs as one here would: the mode of this daemon's profile of the same name; where it has
 *  none of that name on Claude Code, the mode of its default profile (`bindings.default`). Profiles on other
 *  providers have no such mode and get none. */
export function followedPermissionModes(offered: ComputerProfile[],
  main: { profiles: ReadonlyMap<string, { provider: string; options: Record<string, unknown> }>; default: string }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of offered) {
    if (!takesPermissionMode(o.provider)) continue;
    const same = main.profiles.get(o.name);
    const from = same && takesPermissionMode(same.provider) ? same : main.profiles.get(main.default);
    const mode = from && takesPermissionMode(from.provider) ? from.options.permissionMode : undefined;
    if (typeof mode === "string" && FOLLOWED_MODES.has(mode)) out[o.name] = mode;
  }
  return out;
}

/** Computer: a welcome's `permissionModes` as far as it is usable (checked here, whatever the main daemon sent). */
export function parseFollowedModes(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, mode] of Object.entries(raw as Record<string, unknown>).slice(0, 50)) {
    if (typeof mode === "string" && FOLLOWED_MODES.has(mode)) out[name] = mode;
  }
  return out;
}

export type NodeOp =
  // main → node
  | "worker.start" | "worker.ask" | "worker.stop" | "workers.list" | "task.get"
  // main → node: a human in one of the main daemon's chats driving a worker here (/attach); attach.sync after a reconnect
  | "worker.attach" | "worker.detach" | "worker.say" | "attach.sync"
  // main → node: the answer to an agent_ask a session there made (sent again after a reconnect until acknowledged)
  | "ask.result"
  // main → node: send_file to a worker there: the file in pieces (file.put), then kept in its inbox (worker.file)
  | "file.put" | "worker.file"
  // main → node: people's side of computer use there (docs §18.6j): what runs, stop / take over, bring the screen
  | "computer.state" | "computer.control" | "computer.screen"
  // node → main
  | "approval.ask"
  // node → main: UniQlaw tools of the node's sessions that need the main daemon (docs §18.3); refused while disconnected
  | "agents.list" | "agent.ask" | "agent.trigger" | "notify" | "file.chunk" | "file.send"
  // node → main: send_file to one of the main daemon's sessions (main:<name>): an uploaded file kept in its inbox
  | "agent.file"
  // node → main: who the main agent is (name, emoji, avatar), for the computer's app (tray icon, window)
  | "identity"
  // node → main: the person at the computer chats with the main agent (allowed while disconnected)
  | "chat.send" | "chat.history" | "chat.choice"
  // node → main: a file for the next chat.send, in pieces (allowed while disconnected, like the chat)
  | "chat.file"
  // node → main: forget a chat message's uploads (its send failed)
  | "chat.drop"
  // node → main: a file the main agent sent into this computer's chat (send_file), a piece at a time
  | "chat.download"
  // node → main: the main agents' own desktop for the person at this computer (docs §18.6p): what runs, take over,
  // and a stream id to fetch its screen with (allowed while disconnected, like the chat)
  | "desktop.state" | "desktop.control" | "desktop.open"
  // node → main: the main agent's apps for the person at this computer (docs §23): `do` says what (list, get, open,
  // close, action, say, pin, delete, image, file, ask); allowed while disconnected, like the chat
  | "apps";

/** Files cross the link in pieces of this size (base64 in a frame of at most 8 MB). */
export const LINK_FILE_CHUNK = 4 * 1024 * 1024;
/** How long one piece (or the step that keeps a whole file) may take. */
export const LINK_FILE_TIMEOUT_MS = 120_000;

/** Files the person at a computer sends with one chat message, at most (uploads open at once on the main daemon). */
export const CHAT_FILES_MAX = 4;

/** Ops a disconnected computer still uses: chatting is the user's own doing. */
export const CHAT_OPS: ReadonlySet<NodeOp> = new Set(["chat.send", "chat.history", "chat.choice", "chat.file", "chat.drop", "chat.download", "identity", "desktop.state", "desktop.control", "desktop.open", "apps"]);

/** The main agent as the computer's app shows it. avatar: the image, base64 (512 KB at most). */
export interface MainIdentity { name: string; emoji?: string; avatar?: { type: string; data: string } }

/** Runtime events of a computer's chat session that the link carries to the node (its desktop app's live view). */
export const CHAT_EVENTS: ReadonlySet<string> = new Set(["console", "transcript", "turn_start", "turn_end", "tool", "state"]);

/** On a node, the main daemon's agents as remote agents: `main:<name>` (e.g. `main:telegram:123`, `main:worker:fix`). */
export const MAIN_AGENT_PREFIX = "main:";

/** What a worker calls the session that started it, in agent_ask / agent_trigger / notify / send_file (docs §8.6). On
 *  a computer, for a worker a main daemon started, the main daemon resolves it (it knows who that was). */
export const OWNER_ALIAS = "owner";

/** Why a relayed tool can't reach the main daemon (typed, so an agent can tell waiting from giving up). */
export const LINK_DOWN = "link_down: the main daemon can't be reached right now (the link is down); try again later";
export const DISCONNECTED = "disconnected: the person at this computer disconnected it from the main daemon; nothing reaches the main daemon until they connect it again";

/** The main daemon's chat session for the person at a computer: `computer:<name>`. Its replies go back over the link. */
export const COMPUTER_CHAT_PREFIX = "computer:";

/** One frame on the link. `req` / `res` are request and answer (either direction); `evt` is node → main and carries a
 *  sequence number the main daemon acknowledges (`ack`), so the node can send unacknowledged events again after a
 *  reconnect. Persisting them across a node restart is C2; until then the node's task table is the source of truth
 *  and the main daemon asks it (`task.get`) for every open task on each (re)connect. */
export type NodeFrame =
  | { t: "hello"; v: number; name: string; version: string; workers: RemoteWorkerInfo[]; profiles?: ComputerProfile[]; roots?: string[]; access?: NodeAccess }
  /** Node → main: the person at the computer pressed Connect / Disconnect. */
  | { t: "access"; access: NodeAccess }
  /** Node → main: stop waiting on a request this node sent (an approval answered at the computer). */
  | { t: "cancel"; id: string }
  /** Main → node: live output of the computer's chat session (a "console" runtime event). */
  | { t: "chat"; ev: Record<string, unknown> }
  /** Main → node: an "app" runtime event of an app this computer shows (or a changed list). */
  | { t: "app"; ev: Record<string, unknown> }
  /** `permissionModes`: the Claude Code permission mode each offered profile follows here (docs §18.4a). */
  | { t: "welcome"; v: number; computer: string; permissionModes?: Record<string, string> }
  | { t: "req"; id: string; op: NodeOp; args: Record<string, unknown> }
  | { t: "res"; id: string; ok: boolean; result?: unknown; error?: string }
  | { t: "evt"; seq: number; type: "task.done"; data: { mainTaskId: string; ok: boolean; text: string } }
  | { t: "evt"; seq: number; type: "workers"; data: { workers: RemoteWorkerInfo[] } }
  /** A `notify` a session here made while the link was down (from the persisted outbox; `id` makes a replay post once). */
  | { t: "evt"; seq: number; type: "notify"; data: { id: string; from: string; target: string; text: string; at: number } }
  /** What a worker here said at the end of a turn nobody asked for (a background task of its own came back, an agenda
   *  wake, …), for the session of the main daemon that started it (`id` makes a replay deliver once). */
  | { t: "evt"; seq: number; type: "worker.output"; data: { id: string; worker: string; why: string; text: string } }
  /** A reply of a worker to the main daemon's chat attached to it (`chat`: that chat's key there). */
  | { t: "evt"; seq: number; type: "attach.reply"; data: { chat: string; text: string } }
  | { t: "ack"; seq: number }
  /** Node → main heartbeat: a link that dies without a close (sleep, Wi-Fi change) is noticed by the missing pong. */
  | { t: "ping" } | { t: "pong" };

export function parseFrame(raw: string | Buffer): NodeFrame | undefined {
  try {
    const f = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as NodeFrame;
    return f && typeof f === "object" && typeof (f as { t?: unknown }).t === "string" ? f : undefined;
  } catch { return undefined; }
}

/** The main daemon's handle on one paired computer (implemented by the daemon's node hub). */
export interface ComputerLink {
  readonly name: string;
  online(): boolean;
  /** Connect / Disconnect as the node last reported it. */
  access(): NodeAccess;
  /** Workers as last reported by the node (also while offline). */
  workers(): RemoteWorkerInfo[];
  /** Worker profiles and directories the node offered in its last hello. */
  offers(): { profiles: ComputerProfile[]; roots: string[] };
  startWorker(o: { name: string; profile?: string; cwd?: string; from: string }): Promise<{ worker: string; cwd: string; profile: string; created: boolean }>;
  /** Hand a worker a task. Resolves once the node has accepted it; the result comes later (ChannelManager.computerTaskResult). */
  ask(o: { worker: string; message: string; mainTaskId: string; hop: number; from: string }): Promise<void>;
  stopWorker(o: { name: string; forget: boolean }): Promise<{ forgotten: boolean }>;
  /** State of a task the main daemon handed over, as the node's task table has it. */
  taskState(mainTaskId: string): Promise<{ state: "unknown" | "working" | "completed" | "failed"; text?: string }>;
  /** A chat of the main daemon drives the worker (/attach): it is held there for that chat. */
  attach(o: { worker: string; chat: string }): Promise<{ profile: string; cwd: string }>;
  detach(chat: string): Promise<void>;
  /** A message of the human in an attached chat, for the worker. */
  say(o: { chat: string; text: string; sender: string }): Promise<void>;
  /** send_file to a worker there: the file goes over the link and is kept in the worker's inbox; `path` is where.
   *  Absent: the hub can't (tests, older hubs). */
  sendFile?(o: { worker: string; from: string; path: string; name: string; kind: string; caption?: string }): Promise<{ path: string }>;
}

/** On a node, the channel of a main-daemon chat attached to a worker here: `uplink:attach:<chat key there>`. */
export const ATTACH_CHAT_PREFIX = "attach:";

/** `worker:<name>@<computer>` (or `<name>@<computer>`) → its parts; undefined for a local worker name. */
export function splitComputerWorker(s: string): { name: string; computer: string } | undefined {
  const m = /^(?:worker:)?([^@\s]+)@([^@\s]+)$/.exec(s);
  return m ? { name: m[1]!, computer: m[2]! } : undefined;
}
