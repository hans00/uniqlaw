// Owns all ChannelRuntimes: inbound routing, core slash commands, the message
// bus (agents_list / agent_ask / agent_trigger / notify) and idle cleanup.
import type { AgentProvider, Attachment, AgentQuestion, PaneInspection, PermissionDecision, Profile, TurnInput, UsageLimit } from "./provider.ts";
import type { ChannelHealth } from "./channel-supervisor.ts";
import { insideRoots, type HealthMonitor, type SessionHealth } from "./health.ts";
import type { ChatCommand, InboundRequest, RemoteAgent, RemoteDirectory, ScheduledFire, SessionInfo, Transcriber } from "./plugin.ts";
import type { ChoiceRequest, InboundMessage, OutboundFile, PlatformAdapter, ReplyContext, Target } from "./platform.ts";
import type { Origin } from "./origin.ts";
import type { GroupMode } from "./config.ts";
import { ChannelRuntime, type InterruptOutcome, type QueuedInput, type RuntimeHost } from "./runtime.ts";
import { PairingService } from "./pairing.ts";
import { ConsoleDevices, prettyConsoleCode } from "./console-devices.ts";
import { CONSOLE_PLATFORM, ConsolePlatform } from "./console-platform.ts";
import { ALL_PHONES, PHONE_CHAT_PREFIX, Phones } from "./phones.ts";
import { ATTACH_CHAT_PREFIX, COMPUTER_CHAT_PREFIX, MAIN_AGENT_PREFIX, COMPUTER_NAME, OWNER_ALIAS, UPLINK_PLATFORM, splitComputerWorker, type ComputerLink } from "./computers.ts";
import { byKeyPrefix, type ToolPolicy } from "./channel-policy.ts";
import { decide, ruleRequest, toolPolicyOf, type ScopeKind } from "./rules.ts";
import { resolvePermissions, ruleGaps, type PermissionsFile } from "./permissions-file.ts";
import type { PermissionPolicy } from "./permissions.ts";
import type { ScreenRequest } from "./screen-facts.ts";
import { BEAT_JOBS, ChatActivity, type ChatActivityInfo } from "./chat-activity.ts";
import { a2aCallerOf, a2aSessionKey, isA2ASession } from "./a2a-policy.ts";
import { formatTimestamp, isPassthroughSlashCommand, renderReplyLine, renderSourceLine, replySnippet } from "./format.ts";
import { EventEmitter } from "node:events";
import type { BusMode, RuntimeEvent, TranscriptStore } from "./transcript.ts";
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { agentInbox, keepFile, safeFileName, safeSegment } from "./file-inbox.ts";
import { expandHome } from "./credentials.ts";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

export interface ManagerDeps extends Omit<RuntimeHost, "onTaskResult" | "onUsageLimit" | "platform" | "operatorTargets" | "emit" | "isInternal" | "cwdFor" | "workerOf" | "projectRulesFor" | "onBackgroundOutput" | "backgroundTarget" | "permissionsFor" | "profileAtOpen" | "a2a" | "deferInput" | "draining"> {
  providers: Map<string, AgentProvider>;
  platforms: Map<string, PlatformAdapter>;
  profiles: Map<string, Profile>;
  /** Transcriber named by settings.transcription.engine (absent = agents get the audio file only). */
  transcriber?: Transcriber;
  /** Chat commands plugins add (e.g. /heartbeat); trusted senders only. */
  chatCommands?: ChatCommand[];
  /** .uniqlaw/permissions.json, parsed (docs §10.5). Absent = each profile's own `permissions` (embeddings, tests). */
  permissions?: PermissionsFile;
  /** Where kept files go (`<state>/attachments`): sent to a session (`agent/<session>/`) or into a console chat
   *  (`console/<chat>/`). Default `<project>/.uniqlaw/attachments`. */
  attachmentsDir?: string;
}

/** A file sent into a console chat, kept to be downloaded (kv `chat-file:<id>`; docs §18.9). */
export interface ChatFile { id: string; path: string; name: string; kind: OutboundFile["kind"]; size: number; chat: string; at: number }

/** send_file's target for a chat's session rather than the chat (`agent:tg:5`). */
export const AGENT_TARGET_PREFIX = "agent:";

export interface AgentInfo {
  name: string;
  /** chat: bound to a chat (name is also its notify/trigger target); internal: no chat (heartbeat,
   *  cron jobs, "global"); a2a: serving a remote A2A caller; remote: a remote A2A agent. */
  kind: "chat" | "internal" | "a2a" | "remote" | "worker";
  profile: string;
  provider: string;
  state: string;
  multiparty: boolean;
  lastActivityAt: number;
  queue: number;
  /** Workers: working directory, the session that started it, and who holds it (a human attached). */
  cwd?: string;
  owner?: string;
  heldBy?: string;
  /** Last health check (docs §11.4): process alive/dead, what blocks it, MCP link, problems. */
  health?: { process: string; blocked?: string; mcp?: string; issues: string[] };
  /** Remote agents: where they are reached. */
  url?: string;
  /** Workers on a paired computer (docs §18): its name. */
  computer?: string;
}

/** A worker: a session running some coding agent (profile) in some directory, started by another session. */
export interface WorkerMeta { cwd: string; profile: string; owner?: string; createdAt: number;
  /** For a worker a worker started: the first owner up the chain that is no worker, recorded at creation, so it
   *  holds when a worker in between is forgotten (on a computer it says which main daemon the worker is for). */
  root?: string }

export const WORKER_PREFIX = "worker:";

/** A turn that failed on the usage limit (re-sent after a profile switch). */
type FailedTurn = { origins: Origin[]; input?: TurnInput; limit?: UsageLimit };
/** How long a usage limit without a readable reset time is assumed to last (scheduled jobs skip it meanwhile). */
const USAGE_LIMIT_UNKNOWN_MS = 30 * 60_000;
/** A reset further out than this is not believed (misparsed): treated as unknown. */
const USAGE_LIMIT_MAX_MS = 8 * 24 * 3600_000;
/** A chat's provider session on a profile it switched away from (resumed when it switches back). */
interface SavedProfileSession { provider: string; providerSessionId: string; adapterState: string | null; transcriptId: number }

const HANDOFF_BLOCK_RE = /\[(?:Handover: this chat|While you were away, this chat)[\s\S]*?\[End of transcript\]\s*/g;

/** Providers that can continue each other's sessions natively. */
function sharesSessions(a: string, b: string): boolean {
  const claude = new Set(["claude-tmux", "claude-sdk"]);
  return a === b || (claude.has(a) && claude.has(b));
}
const WORKER_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/** How a human takes over a session in a terminal (provider-specific). */
export interface TakeoverInfo { key: string; argv: string[]; cwd: string; live: boolean;
  /** Non-secret env the command needs (e.g. CLAUDE_CONFIG_DIR for an alternate login). */
  env?: Record<string, string> }

export type GroupSettings = { mode: GroupMode; ignoreOtherMentions: boolean; historyLimit: number; allowFrom: string[]; others: "context" | "ignore" };

/** `merged`: an async ask whose turn's answer went out with an earlier ask from the same session (no delivery of
 *  its own). A blocking ask has no `merged` and resolves with the pointer text. */
type TaskWaiter = { resolve: (r: { ok: boolean; text: string }) => void; merged?: () => void };

/** How long a blocking ask (wait=true) holds its caller. `ms` caps bus.askTimeoutSec; `signal` aborts when the
 *  caller stopped waiting (its MCP client cancelled the call or hung up). Either way the task is not dropped: it
 *  goes on as an async one and its answer arrives as a new message (see ChannelManager.awaitAnswer). */
export interface AskWait { ms?: number; signal?: AbortSignal }

/** The longest a blocking agent_ask / worker_start holds an MCP tool call. The gateway's HTTP server closes a
 *  request with no traffic after 255 s (Bun idleTimeout), and clients have their own request timeouts, so a call
 *  held longer fails on the caller's side ("The operation timed out.") while the task runs on: past this the ask
 *  is handed back as async (taskId, answer as a new message) before the transport can drop it. */
/** Kept per session for a provider that gets images as files. */
const SAVED_IMAGES = 20;
export const MCP_ASK_WAIT_MS = 240_000;

/** An agent_ask's outcome: the answer (`result`, wait=true), or only the taskId (async). `detachedAfterSec`: a
 *  blocking ask that stopped waiting after that long and went on as an async one. */
export interface AskResult { taskId: string; result?: { ok: boolean; text: string }; detachedAfterSec?: number;
  /** For an ask with `interrupt`: what became of the worker's running turn, in words for the asking agent. */
  interrupt?: string;
  /** The same as the runtime reported it (a computer's link hands it to the main daemon). */
  interruptOutcome?: InterruptOutcome }

/** What an ask with `interrupt` did, as the asking agent is told. `o` undefined: a computer that did not say. */
export function interruptNote(worker: string, o: InterruptOutcome | undefined): string {
  if (!o) return `sent to ${worker}, but its computer did not say whether it interrupted the running turn (a UniQlaw there from before this option puts the message in the queue instead)`;
  if (o.outcome === "interrupted") return `interrupted ${worker}'s running turn: this message is what it does next, before anything that was queued. Whoever asked for the interrupted turn gets its output up to then as that task's (failed) result; what its tools had already done stays`;
  if (o.outcome === "started") return `${worker} was not in a turn, so there was nothing to interrupt: the message started one as usual`;
  return `NOT interrupted (${o.why ?? "its turn goes on"}): the message is queued instead, as the next thing ${worker} does`;
}

/** What a blocking ask returns when it stopped waiting before the answer (see AskWait). */
export const detachedNote = (taskId: string, afterSec: number) =>
  `No answer after ${afterSec}s, so this ask now runs in the background (task ${taskId}): its answer will arrive as `
  + `a new message ("Result of your agent_ask ${taskId}"), as with wait=false. Don't ask again; task_status shows its progress.`;

/** A turn still in flight (graceful restart bookkeeping). */
export interface InflightTurn { channelKey: string; origins: Origin[]; detachable: boolean; inputs: QueuedInput[] }

/** A task the previous daemon left open and that could not be resumed. */
export interface FailedTask { taskId: string; from: string; to: string; mode: "ask" | "trigger" }

/** Without a restart record (crash), open tasks not updated for this long are failed quietly: they predate it. */
const STALE_TASK_MS = 3600_000;
export const RESTART_TASK_FAILURE = "interrupted: the UniQlaw daemon restarted before it finished";

/** On a node: the UniQlaw tools that need the main daemon, carried over the link (docs §18.3). */
export interface ToolRelay {
  notify(from: string, target: string, text: string): Promise<{ queued?: boolean }>;
  trigger(from: string, to: string, prompt: string, hop: number, replyTo?: Target): Promise<{ taskId: string }>;
  /** `agent`: target is a session of the main daemon (send_file to `main:<name>`), not a chat. */
  sendFile(from: string, o: { path: string; target: string; name: string; kind?: OutboundFile["kind"]; caption?: string; agent?: boolean }): Promise<{ target: string; file: string; path?: string }>;
  /** agent_ask to a session of the main daemon by a name it resolves itself (`owner`: who started the asking worker). */
  ask?(from: string, to: string, message: string, hop: number): Promise<{ ok: boolean; text: string }>;
  /** What a worker here said at the end of a turn nobody asked for, for the session of the main daemon that started
   *  it (kept until that daemon has it). false: no main daemon is this worker's. */
  workerOutput?(worker: string, o: { why: string; text: string }): boolean;
}

/** Where the main daemon keeps who started a computer's worker (`<computer>:<name>` → the session). */
const COMPUTER_WORKER_OWNER = "computer-worker-owner:";
/** A worker's output for its owner, at most (what crosses a link is cut to this). */
const WORKER_OUTPUT_MAX = 100_000;

export class ChannelManager {
  readonly runtimes = new Map<string, ChannelRuntime>();
  /** Live runtime events ("event" → RuntimeEvent) for dashboards. */
  readonly events = new EventEmitter();
  private remotes = new Map<string, RemoteAgent>();
  /** Paired computers (docs §18), by name: their workers are `worker:<name>@<computer>`. Main daemon only. */
  private computers = new Map<string, ComputerLink>();
  /** On a node: the virtual platform that carries approvals and operator notices to the main daemon. */
  private uplink?: PlatformAdapter;
  /** Inbound A2A, as the transport last sent it: the instance's A2A prompt, and the profiles the operator allows
   *  although their provider can't enforce a tool policy. In memory only: after a restart an A2A session stays
   *  fail-closed (no prompt, no unsafe profiles) until the next inbound request. */
  private a2aPrompt?: string;
  private waiters = new Map<string, TaskWaiter>();
  /** Per-chat activity: last human / agent message, recent outreach (heartbeat v2). */
  private activity!: ChatActivity;
  /** agent_trigger tasks a beat started: what the triggered chat posts is outreach. */
  private beatTasks = new Set<string>();
  /** Chat a beat's reply is delivered to (replyTo / deliverTo) → the session running that beat. */
  private beatDelivery = new Map<string, string>();
  /** Sessions plugins run with complete({ discard }): gone after one turn. */
  private ephemeral = new Set<string>();
  /** Usage-limit fallback offers waiting for the owner, per chat: the failed turns to re-send after a switch. */
  private pendingSwitch = new Map<string, { failed: FailedTurn[]; until: number }>();
  /** Profiles at their usage limit: until when, Claude's reset wording, and which targets were told already. */
  private usageLimits = new Map<string, { until: number; resets?: string; told: Set<string> }>();
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private readonly host: RuntimeHost;
  /** DM pairing (strangers get a code; operators approve). */
  readonly pairing: PairingService;
  /** Web console devices (browsers pair with a code an operator approves, docs §17). */
  readonly consoleDevices: ConsoleDevices;
  /** Consoles that run the phone app (docs §22). */
  readonly phones: Phones;
  /** Paired computers (docs §18): same flow as console devices, but their `uqn_` tokens only open the node link. */
  readonly nodeDevices: ConsoleDevices;
  /** The web console as a reply channel for messages sent from it (docs §17 M2). Not in deps.platforms: it is
   *  not supervised, has no operators, and agents can't address it. */
  readonly console: ConsolePlatform;
  /** Set while the daemon drains for a restart: new input is persisted (deferred_input) instead of starting turns. */
  private draining?: { since: number; acked: Set<string> };

  private healthMonitor?: HealthMonitor;
  private channelHealthFn?: () => ChannelHealth[];

  constructor(private readonly deps: ManagerDeps) {
    this.activity = new ChatActivity(deps.store);
    this.host = {
      ...deps,
      beforeFirstTurn: (k) => this.healthMonitor?.beforeFirstTurn(k) ?? Promise.resolve(),
      platform: (n) => this.platformOf(n),
      operatorTargets: () => this.operatorTargets(),
      onTaskResult: (id, ok, text, opts) => this.completeTask(id, ok, text, opts?.mergedInto),
      onUsageLimit: (key, failed) => this.onUsageLimit(key, failed),
      usageLimitNotice: (profile, t) => {
        const l = this.activeUsageLimit(profile);
        if (!l) return true;
        const k = `${t.platform}:${t.chatId}:${t.threadId ?? ""}`;
        if (l.told.has(k)) return false;
        l.told.add(k);
        return true;
      },
      usageLimitCleared: (profile) => {
        if (this.usageLimits.delete(profile)) this.deps.log.info("usage limit over: a turn succeeded", { profile });
      },
      emit: (ev: RuntimeEvent) => { this.events.emit("event", ev); },
      isInternal: (k) => this.kindOf(k) === "internal",
      // Inbound A2A sessions run where a chat would (docs §20): their tool policy, not their directory, limits them.
      cwdFor: (k) => deps.store.get(`session-cwd:${k}`),
      a2a: (k) => isA2ASession(k) ? { ...(this.a2aPrompt ? { prompt: this.a2aPrompt } : {}) } : undefined,
      permissionsFor: (k, profile) => this.permissionsFor(k, profile),
      // Adjusted again at every open, from the profile as configured: a runtime keeps the profile it was made with.
      profileAtOpen: (k, profile) => {
        const raw = this.deps.profiles.get(profile.name);
        return this.profileAdjust && raw && raw.provider === profile.provider ? this.profileAdjust(k, raw) : profile;
      },
      workerOf: (k) => { const m = this.workerMeta(k); return m ? { owner: m.owner, ...(this.ownedByMain(m.owner) ? { ownerOnMain: true } : {}) } : undefined; },
      projectRulesFor: (k) => {
        const cfg = this.deps.settings.workers.projectRules;
        return cfg.enabled && this.workerMeta(k) ? { bounds: this.workerRoots(), maxBytes: cfg.maxBytes } : undefined;
      },
      onBackgroundOutput: (k, result, origins) => this.deliverWorkerOutput(k, result, origins),
      deferInput: (k, input) => this.deferInput(k, input),
      draining: () => !!this.draining,
      releaseDeferred: (ids) => deps.store.deleteDeferred(ids),
      backgroundTarget: (k) => {
        // A computer's chat: its background output (a worker's result coming in, say) is for the person at that
        // computer, so it goes back to that chat, not to the operators.
        if (k.startsWith(COMPUTER_CHAT_PREFIX)) return this.deps.settings.backgroundNotify.mode === "off" ? null : { platform: CONSOLE_PLATFORM, chatId: k, threadId: k };
        // A phone's own chat (docs §22): the same, for the person with that phone.
        if (k.startsWith(PHONE_CHAT_PREFIX)) return this.deps.settings.backgroundNotify.mode === "off" ? null : this.targetForChannel(k) ?? null;
        if (!k.startsWith(WORKER_PREFIX)) return undefined;
        // Workers have no chat: background output (e.g. a human typing in its terminal) goes to the
        // chat attached to it, else nowhere (it stays in the transcript).
        const chat = this.attachedChat(k);
        return (chat ? this.targetForChannel(chat) : undefined) ?? null;
      },
    };
    this.events.setMaxListeners(100);
    this.pairing = new PairingService({ store: deps.store, settings: deps.settings, platforms: deps.platforms, log: deps.log });
    this.console = new ConsolePlatform((ev) => this.events.emit("event", ev));
    this.consoleDevices = new ConsoleDevices({ store: deps.store, log: deps.log, notify: (t) => this.notifyOperators(t) });
    this.phones = new Phones(deps.store, (id) => !!this.consoleDevices.get(id));
    this.nodeDevices = new ConsoleDevices({ kind: "node", store: deps.store, log: deps.log, notify: (t) => this.notifyOperators(t) });
  }

  start() {
    const { checkIntervalMinutes, idleTimeoutHours } = this.deps.settings.sessionCleanup;
    if (idleTimeoutHours > 0) {
      this.cleanupTimer = setInterval(() => void this.cleanupIdle(idleTimeoutHours * 3600_000), checkIntervalMinutes * 60_000);
    }
  }

  async stop() {
    clearInterval(this.cleanupTimer);
    // Keep provider processes alive where the adapter supports reattach (claude-tmux keeps tmux).
    await Promise.all([...this.runtimes.values()].map((r) => r.detach()));
  }

  // ── health (docs §11.4) ─────────────────────────────────────────────────

  get store() { return this.deps.store; }
  setHealth(m: HealthMonitor) { this.healthMonitor = m; }
  get health(): HealthMonitor | undefined { return this.healthMonitor; }
  setChannelHealth(fn: () => ChannelHealth[]) { this.channelHealthFn = fn; }
  channelHealth(): ChannelHealth[] { return this.channelHealthFn?.() ?? []; }
  sessionHealth(): SessionHealth[] { return this.healthMonitor?.sessions() ?? []; }

  /** The open session was given a gateway endpoint (has UniQlaw tools over MCP). */
  /** The platform's own stop button (InboundSink.interrupt): /stop for that chat, or the worker attached to it. */
  async interrupt(channelKey: string): Promise<boolean> {
    const attached = this.deps.store.get(`chat-attach:${channelKey}`);
    const key = attached && this.workerMeta(attached) ? attached : channelKey;
    return (await this.runtimes.get(key)?.stop()) ?? false;
  }

  /** suggest_replies: buttons under the caller's reply for this turn. */
  suggestReplies(from: string, options: string[]): { shown: string[] } {
    const opts = [...new Set(options.map((o) => o.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 5);
    if (!opts.length) throw new Error("give at least one option");
    const rt = this.runtimes.get(from);
    const kept = rt?.offerReplies(opts);
    if (!kept) throw new Error("this chat can't show reply buttons (only Slack can, for now); list the options in your reply instead");
    return { shown: kept };
  }

  /** ask_user: multiple-choice questions to the caller's human, answered in their chat (a form where the platform
   *  has one). Waits for the answer. */
  async askUser(from: string, questions: AgentQuestion[]) {
    const rt = this.runtimes.get(from);
    if (!rt) throw new Error("ask_user works only in a chat session");
    return rt.askUser(questions);
  }

  /** chat_title: name the caller's chat where its platform shows a title. */
  async chatTitle(from: string, title: string): Promise<{ title: string }> {
    const t = title.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!t) throw new Error("empty title");
    const target = this.runtimes.get(from)?.lastTarget() ?? this.targetForChannel(from);
    const p = target && this.deps.platforms.get(target.platform);
    if (!target || !p?.setTitle) throw new Error("this chat has no title to set");
    const why = await p.setTitle(target, t);
    if (why) throw new Error(why);
    return { title: t };
  }

  /** A reply was rated (InboundSink.feedback): kept in the chat's transcript; nothing else acts on it yet. */
  feedback(channelKey: string, f: { positive: boolean; messageId: string; userId: string }) {
    this.deps.log.info("reply feedback", { channelKey, ...f });
    try { this.deps.transcript?.append(channelKey, "system", `feedback: ${f.positive ? "👍" : "👎"} on reply ${f.messageId}`, { feedback: f.positive ? "positive" : "negative", messageId: f.messageId, userId: f.userId }); }
    catch { /* transcript is best effort */ }
  }

  hasMcp(key: string): boolean { return !!this.runtimes.get(key)?.mcpEnabled; }

  /** Every session we know of: persisted, open, and workers. */
  knownSessionKeys(): string[] {
    return [...new Set([...this.deps.store.listSessions().map((s) => s.channelKey), ...this.runtimes.keys(), ...this.listWorkers().map((w) => w.key)])];
  }

  private providerOf(key: string): AgentProvider | undefined {
    try { return this.deps.providers.get(this.profileFor(key).provider); } catch { return undefined; }
  }

  /** A session's provider process without opening it (undefined: the provider can't tell). */
  async inspectClosed(key: string): Promise<PaneInspection | undefined> {
    return this.providerOf(key)?.inspect?.({ instanceId: this.deps.instanceId, sessionId: key }).catch(() => undefined);
  }

  /** Provider processes of this instance that belong to no known session. */
  async orphanProcesses(known: string[]): Promise<{ id: string; inspection: PaneInspection }[]> {
    const out: { id: string; inspection: PaneInspection }[] = [];
    for (const p of new Set(this.deps.providers.values())) {
      if (p.orphans) out.push(...await p.orphans({ instanceId: this.deps.instanceId, known }).catch(() => []));
    }
    return out;
  }

  cwdOf(key: string): string | undefined { return this.host.cwdFor?.(key) ?? this.deps.projectDir; }

  /** A directory a folder-trust prompt may be answered for: inside workers.roots or the project. */
  trustedDir(dir: string): boolean { return insideRoots(dir, [...this.workerRoots(), this.deps.projectDir]); }

  /** Tell a session's owner about a problem with it: a worker's owning chat, a chat itself, else the operators.
   *  Goes straight to the platform (the session may be the broken part). */
  async notifyOwnerOf(key: string, text: string) {
    const owner = this.workerMeta(key)?.owner;
    const chat = owner && this.targetForChannel(owner) ? owner : this.targetForChannel(key) ? key : undefined;
    const target = chat ? this.targetForChannel(chat) : undefined;
    const p = target ? this.platformOf(target.platform) : undefined;
    if (target && p) { await p.send(target, text); return; }
    await this.notifyOperators(text);
  }

  addRemoteAgents(list: RemoteAgent[]) { for (const r of list) this.remotes.set(r.name, r); }

  // ── A2A discovery and connection by agents (docs §20.4–20.5) ──────────────

  private directory?: RemoteDirectory;
  setRemoteDirectory(d: RemoteDirectory) { this.directory = d; }
  /** The a2a plugin is loaded: the gateway offers a2a_discover / a2a_connect / a2a_disconnect. */
  get a2aAvailable(): boolean { return !!this.directory; }
  private needDirectory(): RemoteDirectory {
    if (!this.directory) throw new Error("A2A is not configured on this instance (no a2a plugin)");
    return this.directory;
  }
  /** Remote agents now: those added at start (other transports, a node's view of its main daemon) and the A2A
   *  directory's, which changes as agents are found and forgotten. */
  private remoteNow(): Map<string, RemoteAgent> {
    const out = new Map(this.remotes);
    for (const r of this.directory?.agents() ?? []) if (!out.has(r.name)) out.set(r.name, r);
    return out;
  }

  /** a2a_discover: without a URL, the A2A agents reachable now (looking again on this machine); with one, its card. */
  async a2aDiscover(url?: string): Promise<unknown> {
    const d = this.needDirectory();
    if (url) return d.card(url);
    return { agents: await d.list(true) };
  }

  /** a2a_connect: remember the agent at a URL so it can be asked (a2a.deny is the only rule; whether it answers is
   *  the other side's call, and what this call may carry is the permission layer's, as for any tool). */
  async a2aConnect(from: string, url: string, name?: string, bearer?: Record<string, string>): Promise<Record<string, unknown>> {
    const remote = await this.needDirectory().connect({ url, ...(name ? { name } : {}), ...(bearer ? { bearer } : {}) });
    this.deps.log.info("A2A agent remembered", { by: from, name: remote.name, url });
    return { name: remote.name, ...(remote.description ? { description: remote.description } : {}) };
  }

  /** a2a_disconnect: forget a remembered agent. */
  a2aDisconnect(from: string, name: string): { disconnected: string } {
    const full = name.startsWith("a2a:") ? name : `a2a:${name}`;
    if (!this.needDirectory().disconnect(full)) throw new Error(`"${full}" is not a remembered agent (a2a.remotes are changed in settings; discovered ones come and go by themselves)`);
    this.deps.log.info("A2A agent forgotten", { by: from, name: full });
    return { disconnected: full };
  }

  /** Callers by key, and the operator's answer (`/a2a`, `uniqlaw a2a`, the API). */
  a2aPeers() { return this.directory?.peers() ?? []; }
  a2aSetPeer(id: string, status: "allowed" | "blocked" | "forget") { return this.needDirectory().setPeer(id, status); }

  /** `/a2a [allow|block|forget <id>]`. */
  private a2aCommand(arg: string | undefined): string {
    if (!this.directory) return "A2A is not enabled on this instance.";
    const [action, id] = (arg ?? "").trim().split(/\s+/);
    if (action && id && (action === "allow" || action === "block" || action === "forget")) {
      const hit = this.a2aPeers().find((p) => p.id === id || p.id.startsWith(id));
      if (!hit) return `No A2A caller "${id}".`;
      this.a2aSetPeer(hit.id, action === "allow" ? "allowed" : action === "block" ? "blocked" : "forget");
      return action === "forget" ? `Forgot ${hit.name} (${hit.id}).` : `${action === "allow" ? "✅ Allowed" : "🚫 Blocked"} ${hit.name} (${hit.id}).`;
    }
    const list = this.a2aPeers();
    if (!list.length) return "No A2A callers yet.";
    const icon = { pending: "⏳", allowed: "✅", blocked: "🚫" } as const;
    return `A2A callers:\n${list.map((p) => `${icon[p.status]} ${p.id}  ${p.name}${p.url ? ` (${p.url})` : ""}`).join("\n")}\n\n/a2a allow <id> · /a2a block <id> · /a2a forget <id>`;
  }

  /** Replace every remote agent whose name starts with `prefix` (a node's view of the main daemon's agents). */
  replaceRemoteAgents(prefix: string, list: RemoteAgent[]) {
    for (const k of [...this.remotes.keys()]) if (k.startsWith(prefix)) this.remotes.delete(k);
    this.addRemoteAgents(list);
  }

  /** On a node: tools that need the main daemon (notify to its chats) go over the link (docs §18.3). */
  private relay?: ToolRelay;
  setRelay(r: ToolRelay | undefined) { this.relay = r; }

  /** agent_ask from a session on a paired computer (relayed over its link): a blocking ask from `<session>@<computer>`
   *  with no time limit here; the computer's side decides whether its caller waits. */
  async askFromComputer(computer: string, from: string, to: string, message: string, hop: number): Promise<{ ok: boolean; text: string }> {
    const caller = `${from}@${computer}`;
    if (to === caller || to === caller.slice(WORKER_PREFIX.length)) throw new Error("cannot ask yourself");
    const r = await this.ask(caller, to, message, true, "ask", { hop, untimed: true });
    return r.result ?? { ok: false, text: "no result" };
  }

  /** agent_trigger from a session on a paired computer: like a local trigger from `<session>@<computer>` (no echo of
   *  the response: that caller has no session here). */
  async triggerFromComputer(computer: string, from: string, to: string, prompt: string, hop: number, replyTo?: Target): Promise<{ taskId: string }> {
    return this.trigger(`${from}@${computer}`, to, prompt, replyTo, { hop });
  }

  /** send_file from a session on a paired computer: the file was checked there and uploaded to `path` here. */
  async sendFileFromComputer(computer: string, from: string, o: { path: string; target: string; caption?: string; kind?: OutboundFile["kind"]; name: string; agent?: boolean }) {
    // To a session here (the node's send_file to `main:<name>`): kept in its inbox; the upload is the node's to drop.
    if (o.agent) {
      const own = this.ownerAlias(`${from}@${computer}`, o.target);
      const to = own && "session" in own ? own.session : this.resolveFileAgent(o.target);
      return this.deliverFile(`${from}@${computer}`, to, o.path, o.name, o.kind ?? kindFromName(o.name), o.caption);
    }
    const target = this.parseTargetString(o.target);
    if (!target) throw new Error(`cannot resolve target "${o.target}" (expected e.g. telegram:<chatId>)`);
    return this.postFile(`${from}@${computer}`, target, o.path, o.name, o.kind ?? kindFromName(o.name), o.caption);
  }

  /** send_file's size limit (settings files.maxMB). */
  maxFileBytes() { return this.deps.settings.files.maxMB * 1024 * 1024; }

  /** Chat platforms plus, on a node, the uplink (its operators are the main daemon's). */
  private operatorPlatforms(): PlatformAdapter[] {
    return [...this.deps.platforms.values(), ...(this.uplink ? [this.uplink] : [])];
  }

  /** The operators' chats. Without any (no chat platform set up), the phones' own chats (docs §22). */
  private operatorTargets(): Target[] {
    const chats = this.operatorPlatforms().flatMap((p) => p.operatorTargets());
    return chats.length ? chats : this.phones.list().map((p) => ({ platform: CONSOLE_PLATFORM, chatId: p.id, threadId: `${PHONE_CHAT_PREFIX}${p.id}` }));
  }

  /** On a node (docs §18): approvals and operator notices go to the main daemon through this platform. */
  setUplink(p: PlatformAdapter | undefined) { this.uplink = p; }

  // ── computers (docs §18) ─────────────────────────────────────────────────

  addComputer(link: ComputerLink) {
    if (!COMPUTER_NAME.test(link.name)) throw new Error(`invalid computer name "${link.name}"`);
    this.computers.set(link.name, link);
  }
  /** Unpaired: its open tasks fail now (nobody will ever report them). */
  removeComputer(name: string) {
    this.computers.delete(name);
    for (const [chat, a] of this.remoteAttaches()) if (a.computer === name) this.dropRemoteAttach(chat);
    for (const taskId of this.openComputerTasks(name)) this.computerTaskResult(name, taskId, false, `the computer "${name}" was unpaired before this task finished`);
    for (const [k] of this.deps.store.entries(`${COMPUTER_WORKER_OWNER}${name}:`)) this.deps.store.del(k);
  }

  /** The session here that started a computer's worker (worker_start; for a worker from before this was kept, the
   *  first session that gave it a task since). Its `owner` (docs §8.6) and where its own turns' output goes. */
  computerWorkerOwner(computer: string, worker: string): string | undefined {
    return this.deps.store.get(`${COMPUTER_WORKER_OWNER}${computer}:${worker}`) ?? undefined;
  }
  private noteComputerWorkerOwner(computer: string, worker: string, from: string, replace: boolean) {
    const k = `${COMPUTER_WORKER_OWNER}${computer}:${worker}`;
    if (replace || !this.deps.store.get(k)) this.deps.store.set(k, from);
  }

  /** A computer's worker ended a turn nobody asked for (a background task of its own came back, an agenda wake, …)
   *  with an answer: it goes to the session that started the worker, like a local worker's (deliverWorkerOutput).
   *  The text is the worker's: a peer's output, never a human's words. */
  computerWorkerOutput(computer: string, o: { worker: string; why: string; text: string }) {
    if (!this.computers.has(computer) || !WORKER_NAME.test(o.worker) || !o.text.trim()) return;
    const why = o.why.replace(/[^\w ,.:-]/g, "").slice(0, 120) || "woke by itself";
    this.outputToOwner(`${WORKER_PREFIX}${o.worker}@${computer}`, this.computerWorkerOwner(computer, o.worker), why, o.text.slice(0, WORKER_OUTPUT_MAX));
  }
  computerNames(): string[] { return [...this.computers.keys()]; }
  /** Paired computers for the workers prompt: name, whether reachable, and what they offer. */
  computerSummaries() { return [...this.computers.values()].map((c) => ({ name: c.name, online: c.online(), access: c.access(), ...c.offers() })); }

  /** A computer the main daemon may act on now, or why not. */
  private usableComputer(name: string, doing: string): ComputerLink {
    const c = this.computer(name);
    if (c.online() && c.access() === "disconnected") {
      throw new Error(`the user disconnected computer "${name}": it takes no work from you (${doing}) until they connect it again; workers already running there keep going and their results come then`);
    }
    if (!c.online()) throw new Error(`computer "${name}" is offline; its workers keep running, but it can't ${doing} until it is back`);
    return c;
  }

  /** The person at a computer says something to the main agent (docs §18.6d): a trusted message (the computer was
   *  paired by an operator) in that computer's own chat session `computer:<name>`; replies, live output and
   *  permission prompts come back as console events for `computer:<name>`, which the link forwards. */
  /** The person at a computer writes to the main agent (files: already kept on this daemon's disk). */
  async computerChat(computer: string, text: string, sender: string, attachments: Attachment[] = [], replyTo?: ReplyContext) {
    if (!this.computers.has(computer)) throw new Error(`unknown computer "${computer}"`);
    if (!text.trim() && !attachments.length) throw new Error("empty message");
    const key = `${COMPUTER_CHAT_PREFIX}${computer}`;
    const replyTarget = { platform: CONSOLE_PLATFORM, chatId: key, threadId: key };
    // What it replies to, as the app quoted it: shortened here like a platform's (the prompt shows it).
    const snippet = replyTo ? replySnippet(replyTo.snippet) : "";
    const reply = snippet ? { replyTo: { messageId: replyTo!.messageId.slice(0, 64), author: replyTo!.author.slice(0, 64), fromBot: replyTo!.fromBot, snippet } } : {};
    await this.handleInbound({ platform: CONSOLE_PLATFORM, channelKey: key, replyTarget, ref: { ...replyTarget, messageId: `in${Date.now().toString(36)}` },
      sender: { id: key, name: sender.slice(0, 64) || computer }, trusted: true, multiparty: false, text: text.slice(0, 100_000), attachments, receivedAt: Date.now(), ...reply });
  }

  /** Tell each session waiting on a task at this computer, once, as a note it reads on its next turn (no turn of its
   *  own: it can't do anything about it). */
  computerNotice(computer: string, text: string) {
    const askers = new Set<string>();
    for (const taskId of this.openComputerTasks(computer)) {
      try { askers.add((JSON.parse(this.deps.store.get(`computer-task:${taskId}`)!) as { from: string }).from); } catch { /* gone */ }
    }
    for (const a of askers) {
      if (!this.runtimes.has(a) && !this.deps.store.getSession(a)) continue; // CLI / API callers
      this.deps.store.pushPending(a, "peer-result", { label: `computer ${computer}`, text });
    }
  }

  private computer(name: string): ComputerLink {
    const c = this.computers.get(name);
    if (!c) throw new Error(`unknown computer "${name}"${this.computers.size ? ` (paired: ${[...this.computers.keys()].join(", ")})` : " (none is paired: `uniqlaw node pair` on that computer)"}`);
    return c;
  }

  /** A task handed to a computer's worker: kv `computer-task:<taskId>` keeps what delivering its result needs, so
   *  it survives a restart of this daemon (the node's task table is the source of truth, docs §18.4). */
  private async askComputer(from: string, c: ComputerLink, worker: string, message: string, wait: boolean, atHop?: number, waitFor: AskWait = {}, interrupt = false): Promise<AskResult> {
    this.usableComputer(c.name, "take new work");
    if (interrupt) this.checkInterrupt(from, `${WORKER_PREFIX}${worker}@${c.name}`, this.computerWorkerOwner(c.name, worker));
    this.noteComputerWorkerOwner(c.name, worker, from, false);
    const to = `${WORKER_PREFIX}${worker}@${c.name}`;
    const by = this.attachedChat(to);
    if (by) throw new Error(`${to} is being driven by a human (${by}); try again after they detach`);
    const hop = this.checkHop(from, atHop);
    const rounds = wait ? this.nextRounds(from) : this.checkRounds(from);
    const fan = this.admitFanOut(from, true); // a blocking ask too: it may stop waiting and go on as async (awaitAnswer)
    const { chain } = fan;
    const taskId = crypto.randomUUID();
    this.deps.store.createTask({ taskId, fromSession: from, toSession: to, mode: "ask", request: message });
    // Who answers its approvals is fixed now, like a local ask's root target: by the time the worker asks, the asking
    // session may be in another turn for someone else.
    const route = this.runtimes.get(from)?.approvalRoute();
    this.deps.store.set(`computer-task:${taskId}`, JSON.stringify({ computer: c.name, from, hop: hop - 1, rounds, chain, ...(route ? { route } : {}) }));
    fan.commit();
    const done = wait ? this.waitTask(taskId) : undefined;
    if (!wait) this.waiters.set(taskId, this.asyncWaiter("ask", from, to, taskId, { hop: hop - 1, rounds, chain }, fan.release));
    let told: string | undefined;
    try {
      const r = await c.ask({ worker, message, mainTaskId: taskId, hop, from, ...(interrupt ? { interrupt: true } : {}) });
      if (interrupt) told = interruptNote(to, r?.interrupt);
    } catch (e) {
      this.waiters.delete(taskId);
      fan.release();
      this.deps.store.del(`computer-task:${taskId}`);
      this.deps.store.updateTask(taskId, "failed", e instanceof Error ? e.message : String(e));
      throw e;
    }
    this.deps.store.updateTask(taskId, "working");
    this.bus(from, to, "worker", taskId);
    const note = told ? { interrupt: told } : {};
    if (!done) return { taskId, ...note };
    return { ...await this.awaitAnswer(taskId, done, from, to, { hop: hop - 1, rounds, chain }, fan.release, waitFor), ...note };
  }

  /** agent_ask / worker_start with `interrupt` (docs §8.6): only a chat's session, and only to a worker it started
   *  itself. Anything else is refused, never quietly queued: a peer, a worker (its owner included), a scheduled
   *  job, an A2A caller, the CLI. `owner`: who is on record as having started `worker`. */
  private checkInterrupt(from: string, worker: string, owner: string | undefined) {
    const no = (why: string) => new Error(`interrupt refused: ${why}. Only a chat's session may interrupt, and only a worker it started itself (worker_start); send the message without interrupt to queue it`);
    if (this.kindOf(from) !== "chat") throw no(`"${from}" is not a chat's session`);
    if (owner !== from) throw no(`${worker} is not yours (${owner ? `"${owner}" started it` : "nobody is on record as having started it"})`);
  }

  /** A computer reports a task's outcome (a live event, or its answer to task.get after a reconnect). Results of
   *  tasks already finished here are dropped, so a replay never delivers twice. Node text is the worker's reply:
   *  it reaches the asker as a peer result, like any agent_ask answer (untrusted input, never a human's words). */
  computerTaskResult(computer: string, taskId: string, ok: boolean, text: string): boolean {
    const raw = this.deps.store.get(`computer-task:${taskId}`);
    if (!raw || (JSON.parse(raw) as { computer: string }).computer !== computer) return false;
    const t = this.deps.store.getTask(taskId);
    this.deps.store.del(`computer-task:${taskId}`);
    if (!t || (t.state !== "submitted" && t.state !== "working")) return false;
    this.completeTask(taskId, ok, text);
    return true;
  }

  /** Tasks handed to a computer that have no result here yet (asked again with task.get on every reconnect). */
  openComputerTasks(computer: string): string[] {
    return this.deps.store.entries("computer-task:").filter(([, v]) => { try { return (JSON.parse(v) as { computer: string }).computer === computer; } catch { return false; } })
      .map(([k]) => k.slice("computer-task:".length));
  }

  /** A worker on a computer needs a human's approval for a task this daemon handed it: ask whoever the asking
   *  session would ask (the human at the top of its chain, else the operators). null = nobody answered. */
  async askComputerApproval(computer: string, taskId: string, req: { title: string; body?: string; options: string[]; timeoutMs: number; worker?: string }, signal?: AbortSignal): Promise<number | null> {
    const raw = this.deps.store.get(`computer-task:${taskId}`);
    const meta = raw ? JSON.parse(raw) as { computer: string; from: string; route?: Target } : undefined;
    if (meta && meta.computer !== computer) return null;
    // A worker a chat here is attached to: asked in that chat.
    const att = taskId.startsWith(ATTACH_CHAT_PREFIX) ? this.remoteAttach(taskId.slice(ATTACH_CHAT_PREFIX.length)) : undefined;
    if (att && att.computer !== computer) return null;
    const route = att?.target ?? meta?.route;
    // Routed to this computer's own chat: the person there already sees the computer's own approval, so not a
    // second copy in that chat; only the operators are asked. Without an answer from them (none, or their ask
    // failed) the computer's approval decides: this waits until withdrawn, as null would settle it as deny there.
    const ownChat = !att && route?.platform === CONSOLE_PLATFORM && route.chatId === `${COMPUTER_CHAT_PREFIX}${computer}`;
    const target = ownChat ? this.host.operatorTargets()[0] : route ?? this.host.operatorTargets()[0];
    const platform = target && this.platformOf(target.platform);
    const untilWithdrawn = () => new Promise<null>((resolve) => {
      if (!signal || signal.aborted) return resolve(null);
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    if (!target || !platform?.askChoice) return ownChat ? untilWithdrawn() : null;
    const where = `on computer **${computer}**${req.worker ? ` (worker ${req.worker})` : ""}`;
    const choice = await platform.askChoice({ platform: target.platform, chatId: target.chatId, ...(target.threadId ? { threadId: target.threadId } : {}) },
      { title: req.title, body: `${where}\n${req.body ?? ""}`, options: req.options, approverIds: [], timeoutMs: req.timeoutMs, ...(signal ? { signal } : {}) }).catch(() => null);
    return choice === null && ownChat ? untilWithdrawn() : choice;
  }

  /** Sessions pinned to a profile by a scheduled job/heartbeat (`profile:` option), persisted across restarts. */
  private pinnedProfile(channelKey: string): string | undefined { return this.deps.store.get(`session-profile:${channelKey}`); }

  kindOf(channelKey: string): AgentInfo["kind"] {
    if (channelKey.startsWith("a2a:")) return "a2a";
    if (channelKey.startsWith(WORKER_PREFIX)) return "worker";
    return this.targetForChannel(channelKey) ? "chat" : "internal";
  }

  /** The kind a permissions.json scope names this session by (docs §10.5). */
  scopeKind(channelKey: string): ScopeKind {
    const k = this.kindOf(channelKey);
    if (k === "a2a" && this.a2aTrusted.has(a2aCallerOf(channelKey))) return "a2a-trusted";
    return k === "internal" || k === "remote" ? "cron" : k; // kindOf never says remote for a session key
  }

  /** A session's permissions: .uniqlaw/permissions.json for its channel, kind and profile (docs §10.5). */
  permissionsFor(channelKey: string, profile: Profile = this.profileFor(channelKey)): PermissionPolicy {
    // Without a permissions file (an embedding, tests): the profile's own policy.
    if (!this.deps.permissions) return profile.permissions;
    return resolvePermissions(this.deps.permissions, { channelKey, kind: this.scopeKind(channelKey), profile: profile.name });
  }

  /** The tools a session's rules turn off entirely (for the gateway's tool list and providers' native flags). */
  toolPolicy(channelKey: string): ToolPolicy | undefined {
    return toolPolicyOf(this.permissionsFor(channelKey).rules);
  }

  profileFor(channelKey: string): Profile {
    // The same for every channel, inbound A2A included (docs §20): a switch (/profile, fallback), else the binding.
    const name = this.pinnedProfile(channelKey) ?? this.bindingProfile(channelKey);
    const p = this.deps.profiles.get(name);
    if (!p) throw new Error(`channel ${channelKey} is bound to unknown profile "${name}"`);
    return this.profileAdjust ? this.profileAdjust(channelKey, p) : p;
  }

  /** On a computer paired with several main daemons (docs §18.8): a worker's `main:<api>` profile is pointed at the
   *  model proxy of the main daemon that owns it. */
  private profileAdjust?: (channelKey: string, p: Profile) => Profile;
  setProfileAdjust(f: ((channelKey: string, p: Profile) => Profile) | undefined) { this.profileAdjust = f; }

  /** A tool's result as this session's provider can use it: images as files where its model wouldn't see them. */
  showImages<R extends { content: { type: string }[] }>(channelKey: string, result: R): R {
    const profile = this.runtimes.get(channelKey)?.profile ?? this.profileFor(channelKey);
    if (this.deps.providers.get(profile.provider)?.capabilities(profile).toolResultImages !== false) return result;
    return { ...result, content: result.content.map((c) => {
      if (c.type !== "image") return c;
      const { data, mimeType } = c as unknown as { data: string; mimeType: string };
      const dir = join(this.attachmentsDir(), "screens", safeSegment(channelKey));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${/jpe?g/.test(mimeType) ? "jpg" : "png"}`);
      writeFileSync(path, Buffer.from(data, "base64"), { mode: 0o600 });
      for (const old of readdirSync(dir).sort().slice(0, -SAVED_IMAGES)) rmSync(join(dir, old), { force: true });
      return { type: "text", text: `[image: saved as ${path}; open it with a tool that shows images, or read the screen as text]` };
    }) };
  }

  /** Strict rules of this session that the profile's provider can't enforce (docs §10.5). */
  strictGaps(channelKey: string, profile: Profile = this.profileFor(channelKey)): string[] {
    const caps = this.deps.providers.get(profile.provider)?.capabilities(profile);
    return ruleGaps(this.permissionsFor(channelKey, profile), caps).filter((r) => r.strict).map((r) => r.source);
  }

  /** Can this profile answer this A2A channel? Its provider enforces every strict rule that applies. */
  private a2aProfileUsable(channelKey: string, profile: Profile): boolean {
    return !this.strictGaps(channelKey, profile).length;
  }

  /** A provider's permission hook (claude-tmux `PermissionRequest`): the session's judge stage on structured input.
   *  undefined = defer to the provider's own dialog (no live session, judge off or escalated). */
  async permissionHook(channelKey: string, req: { tool: string; input: unknown }) {
    return this.runtimes.get(channelKey)?.permissionHook(req);
  }

  /** Permission for something UniQlaw does for this session's agent (a GUI driver's action): see ChannelRuntime. A
   *  tool call can't be held longer than MCP_ASK_WAIT_MS, so an answer after that is no answer. */
  async requestPermission(channelKey: string, req: { tool: string; input: unknown; call?: { tool: string; input: unknown }; screen?: ScreenRequest }, signal?: AbortSignal): Promise<PermissionDecision> {
    const rt = this.runtimes.get(channelKey);
    if (!rt) return { behavior: "deny", message: "this session isn't running here" };
    const late = AbortSignal.timeout(MCP_ASK_WAIT_MS);
    const d = await rt.requestPermission(req, signal ? AbortSignal.any([signal, late]) : late);
    return late.aborted && d.behavior === "deny" ? { behavior: "deny", message: "no one answered the permission request in time" } : d;
  }

  runtime(channelKey: string, multiparty = false): ChannelRuntime {
    let rt = this.runtimes.get(channelKey);
    if (rt) return rt;
    const profile = this.profileFor(channelKey);
    const provider = this.deps.providers.get(profile.provider);
    if (!provider) throw new Error(`profile ${profile.name} uses unknown provider "${profile.provider}"`);
    const row = this.deps.store.getSession(channelKey);
    rt = new ChannelRuntime(channelKey, profile, provider, this.host, row?.multiparty ?? multiparty);
    this.runtimes.set(channelKey, rt);
    return rt;
  }

  /** Reattach sessions persisted from a previous run whose provider can resume them. */
  async restore() {
    this.migrateA2AKeys();
    this.migrateA2ADirs();
    for (const row of this.deps.store.listSessions()) {
      if (!row.providerSessionId || this.runtimes.has(row.channelKey)) continue;
      // A handoff takeover is still in progress: the human's own CLI owns the conversation.
      if (this.terminalHold(row.channelKey)?.live === false) continue;
      try {
        const rt = this.runtime(row.channelKey, row.multiparty);
        // It was mid-turn when the daemon stopped: reattach now so the reply is delivered, not at the next message.
        if (this.deps.store.get(`inflight-turn:${row.channelKey}`)) { void rt.ensureOpen(); continue; }
        // Its process outlived the previous daemon (claude-tmux): reattach now, so health can check it (MCP client,
        // dialogs) before the next message instead of the first turn finding its tools gone.
        const provider = this.providerOf(row.channelKey);
        if (provider?.inspect) {
          void provider.inspect({ instanceId: this.deps.instanceId, sessionId: row.channelKey })
            .then((i) => { if (i.process === "alive" && rt.state === "closed") return rt.ensureOpen(); })
            .catch((e) => this.deps.log.warn("reattach check failed", { key: row.channelKey, e: String(e) }));
        }
      } catch (e) { this.deps.log.warn("restore skipped", { key: row.channelKey, e: String(e) }); }
    }
  }

  /** Once: inbound A2A sessions used to run in a temp directory of their own (a2a-dir:<key>); they run where a chat
   *  would now, so their provider sessions (Claude keeps them per directory) start anew. Transcripts stay. */
  private migrateA2ADirs() {
    if (this.deps.store.get("a2a-dirs") === "v1") return;
    for (const row of this.deps.store.listSessions()) {
      if (!isA2ASession(row.channelKey)) continue;
      this.deps.store.del(`a2a-dir:${row.channelKey}`);
      if (row.providerSessionId) this.deps.store.upsertSession({ ...row, providerSessionId: null, adapterState: null });
    }
    this.deps.store.set("a2a-dirs", "v1");
  }

  /** Once: inbound A2A sessions from before docs §20 were keyed `a2a:<profile>:<caller>:<contextId>`. Each moves to
   *  `a2a:<caller>:<contextId>` with its profile pinned, so a conversation already under way keeps its profile when
   *  the caller's next request (same contextId) arrives, and its working directory, so the provider session resumes
   *  (Claude keeps sessions per directory). The transcript stays under the old key. */
  private migrateA2AKeys() {
    if (this.deps.store.get("a2a-keys") === "v2") return;
    for (const row of this.deps.store.listSessions()) {
      const parts = row.channelKey.split(":");
      if (parts[0] !== "a2a" || parts.length < 4 || parts[1] !== row.profile) continue;
      const key = `a2a:${parts.slice(2).join(":")}`;
      if (this.deps.store.getSession(key)) continue;
      this.deps.store.upsertSession({ ...row, channelKey: key });
      if (row.profile !== this.bindingProfile(key)) this.deps.store.set(`session-profile:${key}`, row.profile);
      this.deps.store.deleteSession(row.channelKey);
      this.deps.log.info("A2A session moved to its channel key", { from: row.channelKey, to: key });
    }
    this.deps.store.set("a2a-keys", "v2");
  }

  // ── inbound ──────────────────────────────────────────────────────────────

  private platformOf(name: string): PlatformAdapter | undefined {
    const p = name === CONSOLE_PLATFORM ? this.console : name === UPLINK_PLATFORM ? this.uplink : this.deps.platforms.get(name);
    if (!p) return undefined;
    // Outgoing messages are counted for the console (a "message" event); everything else passes through untouched.
    let w = this.counted.get(p);
    if (!w) {
      const emit = (t: Target) => {
        try { this.events.emit("event", { type: "message", dir: "out", platform: name, chat: `${t.platform}:${t.chatId}`, at: Date.now() } satisfies RuntimeEvent); } catch { /* listeners */ }
        if (name !== CONSOLE_PLATFORM && name !== UPLINK_PLATFORM) {
          try {
            const key = p.channelKeyForTarget(t);
            const via = this.beatDelivery.get(key);
            this.activity.noteAgent(key, Date.now(), this.causedByBeat(key) || (via !== undefined && this.causedByBeat(via)));
          } catch { /* best effort */ }
        }
      };
      w = new Proxy(p, { get: (target, key, recv) => {
        const v = Reflect.get(target, key, recv);
        // A computer's chat (docs §18.6d): its prompts are asked at the computer and of the operators at once.
        if (key === "askChoice" && name === CONSOLE_PLATFORM && typeof v === "function") {
          return (t: Target, req: ChoiceRequest) => t.chatId.startsWith(COMPUTER_CHAT_PREFIX)
            ? this.askComputerChat(t, req, (tt, rr) => (v as PlatformAdapter["askChoice"])!.call(target, tt, rr))
            : (v as PlatformAdapter["askChoice"])!.call(target, t, req);
        }
        // A question for the operators is asked on their phones too (docs §22). One for a particular person isn't.
        if (key === "askChoice" && name !== UPLINK_PLATFORM && typeof v === "function") {
          return (t: Target, req: ChoiceRequest) => {
            const ask = (r: ChoiceRequest) => (v as PlatformAdapter["askChoice"])!.call(target, t, r);
            if (req.approverIds.length || !this.phones.list().length) return ask(req);
            return this.firstAnswer(req, [ask, (r) => this.console.askChoice({ platform: CONSOLE_PLATFORM, chatId: ALL_PHONES, threadId: p.channelKeyForTarget(t) }, r)]);
          };
        }
        if ((key === "send" || key === "sendFile") && typeof v === "function") {
          return async (t: Target, ...rest: unknown[]) => { const r = await (v as (...a: unknown[]) => Promise<unknown>).call(target, t, ...rest); if (r !== undefined) emit(t); return r; };
        }
        return typeof v === "function" ? v.bind(target) : v;
      } });
      this.counted.set(p, w);
    }
    return w;
  }
  private counted = new WeakMap<PlatformAdapter, PlatformAdapter>();

  /** A permission prompt in a computer's chat: the person at the computer and the operators (their first chat) may
   *  both answer; the first answer wins and the other copy is withdrawn. Either side running out of time alone
   *  decides nothing. */
  private askComputerChat(t: Target, req: ChoiceRequest, atComputer: (t: Target, r: ChoiceRequest) => Promise<number | null>): Promise<number | null> {
    const op = this.host.operatorTargets()[0];
    // The adapter itself, not platformOf(): phones already have this question, as every console choice.
    const opPlatform = op && op.platform !== CONSOLE_PLATFORM ? (op.platform === UPLINK_PLATFORM ? this.uplink : this.deps.platforms.get(op.platform)) : undefined;
    if (!op || !opPlatform?.askChoice) return atComputer(t, req);
    const computer = t.chatId.slice(COMPUTER_CHAT_PREFIX.length);
    return this.firstAnswer(req, [(r) => atComputer(t, r),
      (r) => opPlatform.askChoice!(op, { ...r, body: `in the chat of computer **${computer}**\n${r.body ?? ""}` })]);
  }

  /** One question asked in several places: the first answer wins and the other copies are withdrawn. A place that
   *  fails or runs out of time alone decides nothing. */
  private firstAnswer(req: ChoiceRequest, places: ((r: ChoiceRequest) => Promise<number | null>)[]): Promise<number | null> {
    const acs = places.map(() => new AbortController());
    if (req.signal?.aborted) for (const a of acs) a.abort();
    req.signal?.addEventListener("abort", () => { for (const a of acs) a.abort(); }, { once: true });
    const asks = places.map(async (ask, i) => ask({ ...req, signal: acs[i]!.signal }));
    return new Promise((resolve) => {
      let open = asks.length;
      asks.forEach((p, i) => p.catch(() => null).then((choice) => {
        if (choice !== null && open > 0) { open = 0; acs.forEach((a, k) => { if (k !== i) a.abort(); }); resolve(choice); return; }
        if (--open === 0) resolve(null);
      }));
    });
  }

  /** A chat user's or group's picture from its platform (the web console's avatars). */
  async platformPicture(platform: string, o: { userId: string } | { chatId: string }) {
    const p = this.deps.platforms.get(platform);
    return p?.picture ? p.picture(o).catch(() => undefined) : undefined;
  }

  /** A message typed in the web console (docs §17 M2): a trusted human message to `channelKey` whose reply, live
   *  output and permission prompts go back to the console only. */
  async consoleSend(o: { channelKey: string; text: string; deviceId: string; deviceName: string; attachments?: Attachment[] }): Promise<void> {
    if (!o.text.trim() && !o.attachments?.length) throw new Error("empty message");
    if (o.channelKey.startsWith(`${CONSOLE_PLATFORM}:`)) throw new Error("not a session");
    // A phone's own chat starts with its first message.
    const phone = o.channelKey.startsWith(PHONE_CHAT_PREFIX) && !!this.targetForChannel(o.channelKey);
    if (!phone && !this.deps.store.getSession(o.channelKey) && !this.runtimes.has(o.channelKey)) throw new Error(`unknown session ${o.channelKey}`);
    const replyTarget = { platform: CONSOLE_PLATFORM, chatId: o.deviceId, threadId: o.channelKey };
    await this.handleInbound({ platform: CONSOLE_PLATFORM, channelKey: o.channelKey, replyTarget,
      ref: { ...replyTarget, messageId: `in${Date.now().toString(36)}` }, sender: { id: o.deviceId, name: o.deviceName },
      trusted: true, multiparty: false, text: o.text, attachments: o.attachments ?? [], receivedAt: Date.now() });
  }

  /** An app's `agent` action (docs/design/apps.md §4.5): a trusted human message from the console to `channelKey`,
   *  the app's own session `app:<id>` (made on first use) or an existing one. The text is the daemon's fixed line,
   *  the action's prompt and a fenced data block; it is never read as a chat command. Replies, live output and
   *  permission prompts go to the device that pressed, as with the console's chat. */
  async appSend(o: { app: string; action: string; channelKey: string; text: string; deviceId: string; deviceName: string;
    /** The text has a block of the app's data: the turn's content sources say so (`app-data`). */
    carriesData: boolean;
    /** Files the owner picked in the app for this action. */
    attachments?: Attachment[] }): Promise<void> {
    if (o.channelKey.startsWith(`${CONSOLE_PLATFORM}:`)) throw new Error("not a session");
    const own = o.channelKey === `app:${o.app}`;
    if (!own && !this.deps.store.getSession(o.channelKey) && !this.runtimes.has(o.channelKey)) throw new Error(`unknown session ${o.channelKey}`);
    if (isA2ASession(o.channelKey)) throw new Error("an app's action can't go to an A2A session");
    const replyTarget = { platform: CONSOLE_PLATFORM, chatId: o.deviceId, threadId: o.channelKey };
    const sender = { id: o.deviceId, name: o.deviceName };
    const at = Date.now();
    this.events.emit("event", { type: "message", dir: "in", platform: CONSOLE_PLATFORM, chat: o.channelKey, at } satisfies RuntimeEvent);
    this.activity.noteHuman(o.channelKey, at);
    await this.runtime(o.channelKey).enqueue({
      origin: { kind: "human", platform: CONSOLE_PLATFORM, channelKey: o.channelKey, sender, replyTarget,
        ref: { ...replyTarget, messageId: `in${at.toString(36)}` }, trusted: true, ...(o.carriesData ? { app: { id: o.app, action: o.action } } : {}) },
      item: { text: o.text, receivedAt: at, sourceLine: renderSourceLine(CONSOLE_PLATFORM, sender) },
      attachments: o.attachments ?? [],
    });
  }

  /** A line the agent of `channelKey` sees at its next turn: what the owner did in an app with an action marked
   *  `tell` (as notify leaves one for what was sent on a session's behalf). Nothing for a session that isn't there. */
  appNote(channelKey: string, label: string, text: string): void {
    if (!this.deps.store.getSession(channelKey) && !this.runtimes.has(channelKey)) return;
    this.deps.store.pushPending(channelKey, "notify-echo", { label, text });
  }

  /** Something about an app changed (packages/apps): on to every listener of the events (the console's stream, the
   *  hub, a computer's link). */
  emitApp(ev: Extract<RuntimeEvent, { type: "app" }>): void { this.events.emit("event", ev); }

  async handleInbound(msg: InboundMessage): Promise<void> {
    this.events.emit("event", { type: "message", dir: "in", platform: msg.platform, chat: msg.channelKey, at: Date.now() } satisfies RuntimeEvent);
    // Before any command / not-addressed return: group chatter counts as activity too (heartbeat v2 idleWindow).
    this.activity.noteHuman(msg.channelKey, msg.receivedAt || Date.now());
    if (msg.platform !== CONSOLE_PLATFORM) {
      try {
        this.deps.store.noteChat({ channelKey: msg.channelKey, platform: msg.platform, chatId: msg.replyTarget.chatId, dm: !msg.multiparty,
          ...(msg.chatTitle ? { title: msg.chatTitle } : {}), sender: { id: msg.sender.id, name: msg.sender.name, ...(msg.sender.username ? { username: msg.sender.username } : {}) } });
      } catch (e) { this.deps.log.warn("chat directory update failed", { e: String(e) }); }
    }
    const platform = this.platformOf(msg.platform);
    const reply = (t: string) => platform?.send({ ...msg.replyTarget, replyToMessageId: msg.ref.messageId }, t);
    // A computer's chat (docs §18.6d) is the person at that computer, not an operator of this daemon: no pairing
    // approvals, no taking over workers from there.
    const fromComputer = msg.channelKey.startsWith(COMPUTER_CHAT_PREFIX);
    const att = msg.text.trim().match(/^\/(attach|detach)(?:@\S+)?(?:\s+(\S+))?\s*$/i);
    if (att && msg.trusted && fromComputer) { await reply("Not from a computer's chat: attach from a chat or a terminal on the main daemon."); return; }
    if (att && msg.trusted) { await reply(await this.chatAttachCommand(msg.channelKey, att[1]!.toLowerCase(), att[2], msg.replyTarget)); return; }
    // A chat attached to a worker talks to the worker instead of its own session.
    const attached = this.deps.store.get(`chat-attach:${msg.channelKey}`);
    const remote = attached ? this.remoteAttach(msg.channelKey) : undefined;
    if (remote) {
      // A worker on a computer: the message goes over the link; its replies come back as attach.reply.
      if (!msg.trusted) return;
      // This daemon's own commands stay here.
      const own = msg.text.trim().match(/^\/(pair|activation)(?:@\S+)?(?:\s+(.+))?$/i);
      if (own?.[1]!.toLowerCase() === "pair") { await reply(await this.pairCommand(own[2], `chat:${msg.platform}:${msg.sender.id}`)); return; }
      if (own && msg.multiparty) { await reply(this.activationCommand(msg.channelKey, own[2]?.trim().toLowerCase())); return; }
      try { await this.usableComputer(remote.computer, "take messages").say({ chat: msg.channelKey, text: msg.text, sender: msg.sender.name }); }
      catch (e) { await reply(`⚠️ ${e instanceof Error ? e.message : String(e)} (/detach to return to this chat's own session)`); }
      return;
    }
    const sessionKey = attached && this.workerMeta(attached) ? attached : msg.channelKey;
    const rt = this.runtime(sessionKey, sessionKey === msg.channelKey ? msg.multiparty : false);
    if (msg.trusted && rt.tryConsumeAwaitedInput(msg.text)) { await reply("✅ Sent to the agent."); return; }

    const cmd = msg.text.trim().match(/^\/(stop|new|status|model)(?:@\S+)?(?:\s+(.+))?$/i);
    if (cmd && msg.trusted) {
      const [, name, arg] = cmd;
      switch (name!.toLowerCase()) {
        case "stop": await reply((await rt.stop()) ? "⏹ Stopped." : "Nothing running."); return;
        case "new": await rt.reset(); await reply("🆕 Started a new session."); return;
        case "status": await reply(this.statusText(sessionKey)); return;
        case "model":
          if (!arg) { await reply(`Model: ${rt.profile.model ?? "(provider default)"}`); return; }
          await reply((await rt.setModel(arg.trim())) ? `Model → ${arg.trim()}` : "This provider can't switch models live.");
          return;
      }
    }
    const pc = this.deps.chatCommands?.length ? msg.text.trim().match(/^\/([a-z][\w-]*)(?:@\S+)?(?:\s+([\s\S]+))?$/i) : null;
    const plug = pc && this.deps.chatCommands!.find((c) => c.name === pc[1]!.toLowerCase());
    if (plug?.operatorsOnly && msg.trusted && fromComputer) { await reply(`/${plug.name} is for an operator of the main daemon, not from a computer.`); return; }
    if (plug && msg.trusted) {
      await reply(await plug.run(pc![2]?.trim() ?? "", { channelKey: sessionKey }).catch((e) => `⚠️ ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    const prof = msg.text.trim().match(/^\/profile(?:@\S+)?(?:\s+(\S+))?\s*$/i);
    if (prof && msg.trusted) { await reply(await this.profileCommand(sessionKey, prof[1])); return; }
    const pair = msg.text.trim().match(/^\/pair(?:@\S+)?(?:\s+(.+))?$/i);
    if (pair && msg.trusted && fromComputer) { await reply("Pairing requests are approved by an operator of the main daemon, not from a computer."); return; }
    if (pair && msg.trusted) { await reply(await this.pairCommand(pair[1], `chat:${msg.platform}:${msg.sender.id}`)); return; }
    const a2a = msg.text.trim().match(/^\/a2a(?:@\S+)?(?:\s+(.+))?$/i);
    if (a2a && msg.trusted && !fromComputer) { await reply(this.a2aCommand(a2a[1])); return; }
    const act = msg.text.trim().match(/^\/activation(?:@\S+)?(?:\s+(\S+))?\s*$/i);
    if (act && msg.trusted && msg.multiparty) { await reply(this.activationCommand(msg.channelKey, act[1]?.toLowerCase())); return; }
    const wake = msg.multiparty ? this.wakeCheck(msg) : "wake";
    if (wake !== "wake") {
      const g = this.groupSettings(msg.channelKey, msg.groupPolicy);
      if (g.others === "context" && g.historyLimit > 0) {
        const extra = msg.attachments.length ? ` [+${msg.attachments.length} attachment(s), not shown]` : "";
        const label = wake === "not-allowed" ? `${msg.sender.name} [id ${msg.sender.id}] (not allowed to wake you; background only)` : `${msg.sender.name} (not addressed to you)`;
        this.deps.store.pushPending(sessionKey, "group-context", { label, text: msg.text + extra });
        this.deps.store.trimPending(sessionKey, "group-context", g.historyLimit);
      }
      return;
    }
    const origin: Origin = { kind: "human", platform: msg.platform, channelKey: msg.channelKey, sender: msg.sender,
      replyTarget: msg.replyTarget, ref: msg.ref, trusted: msg.trusted, ...(msg.replyTo ? { replyToMessageId: msg.replyTo.messageId } : {}) };
    const transcript = await this.transcribe(rt, msg.attachments);
    await rt.enqueue({
      origin,
      item: { text: [msg.text, transcript].filter(Boolean).join("\n\n"), receivedAt: msg.receivedAt, sourceLine: renderSourceLine(msg.platform, msg.sender),
        ...(msg.replyTo || msg.contextLines?.length
          ? { context: [...(msg.contextLines ?? []), ...(msg.replyTo ? [renderReplyLine(msg.replyTo, this.deps.settings.timezone)] : [])] } : {}),
        ...(msg.replyTo ? { reply: { author: msg.replyTo.author, fromBot: msg.replyTo.fromBot, snippet: msg.replyTo.snippet,
          ...(msg.platform === CONSOLE_PLATFORM && msg.replyTo.messageId ? { messageId: msg.replyTo.messageId } : {}) } } : {}) },
      attachments: msg.attachments,
    });
  }

  // ── profile switching (/profile, usage-limit fallback) ───────────────────

  /** The profile a channel is bound to: bindings.channels by exact key, then shorter `:` prefixes (`a2a` binds every
   *  inbound A2A conversation, `a2a:<caller>` one caller's), else bindings.default. */
  bindingProfile(channelKey: string): string {
    return byKeyPrefix(this.deps.settings.bindings.channels, channelKey) ?? this.deps.settings.bindings.default;
  }

  /** Profiles a channel can switch to (provider loaded), with the one it is bound to. */
  profileChoices(channelKey: string): { profile: string; default: string; profiles: { name: string; provider: string }[] } {
    return { profile: this.profileFor(channelKey).name, default: this.bindingProfile(channelKey),
      profiles: [...this.deps.profiles.values()].filter((p) => this.deps.providers.has(p.provider)).map((p) => ({ name: p.name, provider: p.provider })) };
  }

  /** `/profile [name|reset]` for a channel: from a trusted sender in a chat, or from the operator (API / CLI) for
   *  any channel, inbound A2A included. Returns the text to show. */
  async profileCommand(channelKey: string, arg?: string): Promise<string> {
    const cur = this.profileFor(channelKey);
    const list = [...this.deps.profiles.values()].map((p) => `${p.name === cur.name ? "▸ " : "  "}${p.name} (${p.provider}${p.model ? ` · ${p.model}` : ""})`);
    if (!arg) return [`Profile: **${cur.name}** (${cur.provider}). Default for this chat: ${this.bindingProfile(channelKey)}.`, ...list, "Switch with /profile <name>; /profile reset goes back to the default."].join("\n");
    const name = arg.toLowerCase() === "reset" ? this.bindingProfile(channelKey) : arg;
    try {
      const r = await this.switchProfile(channelKey, name);
      return r.changed ? `🔀 Switched to **${name}** (${r.provider})${r.how === "native" ? " — same conversation." : r.how === "resumed" ? " — resumed its earlier session, with what happened meanwhile." : " — handed the conversation over as a transcript."}${r.resent ? ` Re-sending ${r.resent} message(s) that hit the usage limit.` : ""}`
        : `Already on **${name}**.`;
    } catch (e) { return `⚠️ ${e instanceof Error ? e.message : String(e)}`; }
  }

  /**
   * Move a chat to another profile. The conversation follows:
   *  - native: same provider (or claude-tmux ↔ claude-sdk) → the provider session id is carried over;
   *  - resumed: the target profile has a session from before → resume it and add the turns that ran elsewhere;
   *  - handoff: otherwise a fresh session gets the raw transcript (newest first within profileSwitch.handoffMaxChars).
   * Turns that failed on the usage limit (pending offer) are re-sent on the new profile.
   */
  async switchProfile(channelKey: string, name: string): Promise<{ changed: boolean; provider: string; how?: "native" | "resumed" | "handoff"; resent?: number }> {
    const raw = this.deps.profiles.get(name);
    if (!raw) throw new Error(`unknown profile "${name}"`);
    const target = this.profileAdjust ? this.profileAdjust(channelKey, raw) : raw;
    if (!this.deps.providers.has(target.provider)) throw new Error(`profile "${name}" uses provider "${target.provider}", which is not loaded`);
    const old = this.profileFor(channelKey);
    if (old.name === name) return { changed: false, provider: target.provider };
    // A remote caller drives an A2A channel: its profile must enforce the channel's tool policy, on a switch as at open.
    if (isA2ASession(channelKey) && !this.a2aProfileUsable(channelKey, target)) {
      throw new Error(`profile "${name}" runs on provider "${target.provider}", which cannot enforce this A2A channel's strict permission rules`);
    }
    const rt = this.runtime(channelKey);
    if (rt.state === "running" || rt.state === "interrupting") throw new Error("the agent is busy; /stop it first");
    const failed = this.pendingSwitch.get(channelKey)?.failed ?? [];
    this.pendingSwitch.delete(channelKey);

    const row = this.deps.store.getSession(channelKey);
    const lastId = this.deps.transcript?.list(channelKey, 1).at(-1)?.id ?? 0;
    if (row?.providerSessionId) {
      this.deps.store.set(`profile-session:${channelKey}:${old.name}`, JSON.stringify({ provider: row.provider, providerSessionId: row.providerSessionId,
        adapterState: row.adapterState, transcriptId: lastId } satisfies SavedProfileSession));
    }
    const savedRaw = this.deps.store.get(`profile-session:${channelKey}:${name}`);
    const saved = savedRaw ? JSON.parse(savedRaw) as SavedProfileSession : undefined;
    const native = !!row?.providerSessionId && sharesSessions(old.provider, target.provider);
    const how = native ? "native" : saved && saved.provider === target.provider ? "resumed" : "handoff";

    const queued = rt.takeQueue();
    await rt.close();
    this.runtimes.delete(channelKey);
    if (name === this.bindingProfile(channelKey)) this.deps.store.del(`session-profile:${channelKey}`);
    else this.deps.store.set(`session-profile:${channelKey}`, name);
    const now = Date.now();
    this.deps.store.upsertSession({
      channelKey, profile: name, provider: target.provider,
      providerSessionId: how === "native" ? row!.providerSessionId : how === "resumed" ? saved!.providerSessionId : null,
      multiparty: row?.multiparty ?? false, createdAt: row?.createdAt ?? now, lastActivityAt: now, lastTarget: row?.lastTarget ?? null,
      adapterState: how === "native" && row!.provider === target.provider ? row!.adapterState : how === "resumed" ? saved!.adapterState : null,
    });
    // Leave out the turns that are about to be re-sent (they failed; their prompts are in the transcript too).
    const failedTexts = new Set(failed.map((f) => f.input?.text).filter(Boolean));
    if (how !== "native") {
      const block = this.handoffBlock(channelKey, { from: old, to: target, afterId: how === "resumed" ? saved!.transcriptId : 0, resumed: how === "resumed", skip: failedTexts });
      if (block) this.deps.store.pushPending(channelKey, "handoff", { text: block });
    }
    this.deps.log.info("profile switched", { key: channelKey, from: old.name, to: name, how });
    const next = this.runtime(channelKey);
    for (const f of failed) {
      const human = [...f.origins].reverse().find((o) => o.kind === "human");
      if (!human || !f.input) continue;
      await next.enqueue({ origin: human, item: { text: f.input.text, receivedAt: Date.now(), sourceLine: "[Re-sent: this hit the usage limit of the previous profile]", raw: true },
        attachments: f.input.attachments });
    }
    for (const q of queued) await next.enqueue(q);
    return { changed: true, provider: target.provider, how, ...(failed.length ? { resent: failed.length } : {}) };
  }

  /** Raw transcript (oldest first) for a profile that takes over a chat; undefined if there is nothing to hand over. */
  private handoffBlock(channelKey: string, o: { from: Profile; to: Profile; afterId: number; resumed: boolean; skip: Set<string | undefined> }): string | undefined {
    const t = this.deps.transcript;
    if (!t) return undefined;
    const tz = this.deps.settings.timezone;
    const entries = t.list(channelKey, 500, o.afterId).filter((e) => e.kind === "prompt" || e.kind === "assistant" || e.kind === "tool" || e.kind === "permission");
    // Drop the trailing failed turn(s): they are re-sent as new messages.
    while (entries.length && entries.at(-1)!.kind === "prompt" && o.skip.has(entries.at(-1)!.text)) entries.pop();
    if (!entries.length) return undefined;
    const label = { prompt: "incoming", assistant: "assistant", tool: "tool", permission: "permission" } as Record<string, string>;
    const blocks: string[] = [];
    let used = 0;
    let omitted = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      // A prompt may itself carry an earlier handover block: the target already has (or never needs) that.
      const text = e.kind === "prompt" ? e.text.replace(HANDOFF_BLOCK_RE, "").trim() : e.text;
      if (!text) continue;
      const b = `--- ${label[e.kind]} · ${formatTimestamp(new Date(e.at), tz)} ---\n${text}`;
      if (used + b.length > this.deps.settings.profileSwitch.handoffMaxChars) { omitted = i + 1; break; }
      blocks.unshift(b);
      used += b.length;
    }
    const head = o.resumed
      ? `[While you were away, this chat ran on profile "${o.from.name}" (${o.from.provider}). Below is what happened since your last turn, raw, oldest first. Already-answered messages need no reply.]`
      : `[Handover: this chat was running on profile "${o.from.name}" (${o.from.provider}) and now runs on you ("${o.to.name}", ${o.to.provider}). Below is the conversation so far, raw, oldest first — continue it. Already-answered messages need no reply.]`;
    return [head, ...(omitted ? [`[${omitted} earlier entries omitted]`] : []), ...blocks, "[End of transcript]"].join("\n\n");
  }

  /** Usage limit: the owner is asked whether to switch profile; anyone else just gets the error (runtime posts it). */
  private async onUsageLimit(channelKey: string, failed: FailedTurn): Promise<boolean> {
    this.recordUsageLimit(this.profileFor(channelKey).name, failed.limit);
    if (isA2ASession(channelKey)) {
      // No human in an A2A channel: the caller gets the error, and the operators are told how to switch it.
      const cur = this.profileFor(channelKey);
      await this.notifyOperators(`⛔ Inbound A2A conversation ${channelKey} hit the usage limit of profile "${cur.name}" (${cur.provider})${failed.limit?.resets ? `; resets ${failed.limit.resets}` : ""}. The caller got the error. Switch it with \`uniqlaw profile ${channelKey} <name>\`, or bind new ones with bindings.channels["a2a"].`)
        .catch((e) => this.deps.log.warn("usage-limit notice failed", { key: channelKey, e: String(e) }));
      return false;
    }
    const human = [...failed.origins].reverse().find((o): o is Extract<Origin, { kind: "human" }> => o.kind === "human");
    if (!human?.trusted) return false;
    const cur = this.profileFor(channelKey);
    const candidates = (cur.fallback?.length ? cur.fallback : [...this.deps.profiles.keys()])
      .filter((n) => n !== cur.name && this.deps.profiles.has(n) && this.deps.providers.has(this.deps.profiles.get(n)!.provider));
    if (!candidates.length) return false;
    const open = this.pendingSwitch.get(channelKey);
    if (open && open.until > Date.now()) { open.failed.push(failed); return true; } // already asked; re-send this one too
    const ttl = 30 * 60_000;
    this.pendingSwitch.set(channelKey, { failed: [failed], until: Date.now() + ttl });
    const platform = this.platformOf(human.platform);
    const title = `⛔ Profile "${cur.name}" (${cur.provider}) hit its usage limit${failed.limit?.resets ? `; resets ${failed.limit.resets}` : ""}.`;
    if (!platform?.askChoice) {
      await platform?.send(human.replyTarget, `${title} Switch this chat with /profile <name> (${candidates.join(", ")}); your message is re-sent there.`);
      return true;
    }
    void platform.askChoice(human.replyTarget, {
      title, body: "Switch this chat to another profile? The conversation is handed over and your message is re-sent. /profile switches back later.",
      options: [...candidates.map((c) => `Switch to ${c}`), "Not now"], approverIds: [human.sender.id], timeoutMs: ttl,
    }).then(async (choice) => {
      const name = choice !== null ? candidates[choice] : undefined;
      if (!name) {
        if (this.pendingSwitch.get(channelKey)?.failed.includes(failed)) this.pendingSwitch.delete(channelKey);
        await platform.send(human.replyTarget, "OK — staying on this profile. Try again later, or /profile <name> to switch.");
        return;
      }
      await platform.send(human.replyTarget, await this.profileCommand(channelKey, name));
    }).catch((e) => this.deps.log.warn("usage-limit offer failed", { key: channelKey, e: String(e) }));
    return true;
  }

  private recordUsageLimit(profile: string, limit?: UsageLimit) {
    const now = Date.now();
    const known = limit?.resetAt !== undefined && limit.resetAt > now && limit.resetAt - now <= USAGE_LIMIT_MAX_MS;
    const until = known ? limit!.resetAt! : now + USAGE_LIMIT_UNKNOWN_MS;
    const prev = this.activeUsageLimit(profile);
    if (prev && prev.until === until) return;
    this.usageLimits.set(profile, { until, ...(limit?.resets ? { resets: limit.resets } : {}), told: prev?.told ?? new Set() });
    this.deps.log.warn("usage limit reached; scheduled jobs on this profile are skipped until it resets", {
      profile, kind: limit?.kind, resets: limit?.resets, until: new Date(until).toISOString(), resetKnown: known });
  }

  /** The usage limit a profile is at right now, if any. */
  activeUsageLimit(profile: string): { until: number; resets?: string; told: Set<string> } | undefined {
    const l = this.usageLimits.get(profile);
    if (l && l.until <= Date.now()) { this.usageLimits.delete(profile); return undefined; }
    return l;
  }

  /** Transcripts of voice/audio attachments, as text for the prompt (best-effort: failures only log). */
  private async transcribe(rt: ChannelRuntime, attachments: InboundMessage["attachments"]): Promise<string> {
    const t = this.deps.transcriber;
    const cfg = this.deps.settings.transcription;
    if (!t) return "";
    if (cfg.when === "unsupported" && rt.capabilities.attachments.includes("audio")) return "";
    const out: string[] = [];
    for (const a of attachments) {
      if (a.kind !== "voice" && a.kind !== "audio") continue;
      if (a.durationSec && a.durationSec > cfg.maxSeconds) { out.push(`[${a.kind} not transcribed: ${a.durationSec}s is over transcription.maxSeconds]`); continue; }
      const started = Date.now();
      try {
        const text = (await t.transcribe({ path: a.path, ...(a.mime ? { mime: a.mime } : {}), ...(cfg.language !== "auto" ? { language: cfg.language } : {}) })).trim();
        this.deps.log.info("transcribed", { engine: cfg.engine, ms: Date.now() - started, chars: text.length });
        out.push(`[${a.kind === "voice" ? "Voice message" : "Audio"} transcript${a.name ? ` (${a.name})` : ""}: ${text || "(no speech)"}]`);
      } catch (e) {
        this.deps.log.warn("transcription failed; the agent gets the file only", { engine: cfg.engine, path: a.path, e: String(e) });
      }
    }
    return out.join("\n");
  }

  /** Group settings for a channel: `/activation` override, then `groups.channels` (a Slack thread key falls back
   *  to its channel), then `groups` defaults. */
  groupSettings(channelKey: string, platformPolicy?: InboundMessage["groupPolicy"]): GroupSettings {
    const { channels, ...defaults } = this.deps.settings.groups;
    const parts = channelKey.split(":");
    let entry: Partial<typeof defaults> | undefined;
    for (let n = parts.length; n >= 2 && !entry; n--) entry = channels[parts.slice(0, n).join(":")];
    const override = this.deps.store.get(`group-mode:${channelKey}`) as GroupMode | undefined;
    // allowFrom entries are "<platform>:<id>". In a per-channel entry a bare id means that channel's platform; in the
    // global list a bare id matches no one (it would mean different people on different platforms), so a list of
    // only bare ids fails closed. settingsWarnings reports them at startup.
    const allowFrom = entry?.allowFrom ? entry.allowFrom.map((a) => (a.includes(":") ? a : `${parts[0]}:${a}`)) : defaults.allowFrom;
    return { ...defaults, ...platformPolicy, ...entry, allowFrom, ...(override ? { mode: override } : {}) };
  }

  /** Multiparty gate: does this message start a turn, or only become context? The sender check uses the
   *  platform's user id from the payload (never a name, never the message text). */
  private wakeCheck(msg: InboundMessage): "wake" | "not-addressed" | "not-allowed" {
    const g = this.groupSettings(msg.channelKey, msg.groupPolicy);
    if (g.allowFrom.length && !g.allowFrom.includes(`${msg.platform}:${msg.sender.id}`)) return "not-allowed";
    const addressed = msg.addressed ?? true; // an adapter that can't tell must not produce a bot that never answers
    if (addressed) return "wake";
    if (g.mode === "mention") return "not-addressed";
    return g.ignoreOtherMentions && msg.mentionsOthers ? "not-addressed" : "wake";
  }

  private activationCommand(channelKey: string, arg?: string): string {
    if (arg === "mention" || arg === "always") {
      this.deps.store.set(`group-mode:${channelKey}`, arg);
      return arg === "mention" ? "🔕 I'll answer only when mentioned or replied to; other messages are kept as context."
        : "🔔 I'll read every message and answer when I have something to add.";
    }
    if (arg === "reset" || arg === "default") {
      this.deps.store.del(`group-mode:${channelKey}`);
      return `↩️ Back to the configured mode: ${this.groupSettings(channelKey).mode}.`;
    }
    return `Activation: ${this.groupSettings(channelKey).mode}. Use /activation mention | always | reset.`;
  }

  statusText(channelKey: string): string {
    const rt = this.runtimes.get(channelKey);
    const row = this.deps.store.getSession(channelKey);
    return [
      `**${channelKey}**`,
      `profile: ${rt?.profile.name ?? row?.profile ?? "-"} (${rt?.profile.provider ?? row?.provider ?? "-"})`,
      `state: ${rt?.state ?? "closed"} · queue: ${rt?.queueLength ?? 0}`,
      `session: ${row?.providerSessionId ?? "(new)"}`,
      ...(this.workerMeta(channelKey) ? [`cwd: ${this.workerMeta(channelKey)!.cwd}`, `owner: ${this.workerMeta(channelKey)!.owner ?? "-"}`,
        `held by: ${this.heldBy(channelKey) ?? "-"}`] : []),
    ].join("\n");
  }

  // ── bus ──────────────────────────────────────────────────────────────────

  /** Bus traffic for live UIs (docs §17 M5). */
  private bus(from: string, to: string, mode: BusMode, taskId?: string, ok?: boolean) {
    this.events.emit("event", { type: "bus", from, to, mode, ...(taskId ? { taskId } : {}), ...(ok !== undefined ? { ok } : {}), at: Date.now() } satisfies RuntimeEvent);
  }

  listAgents(): AgentInfo[] {
    const keys = new Set([...this.deps.store.listSessions().map((s) => s.channelKey), ...this.runtimes.keys(),
      ...this.listWorkers().map((w) => w.key)]);
    return [...keys].map((k): AgentInfo => {
      const rt = this.runtimes.get(k);
      const row = this.deps.store.getSession(k);
      const w = this.workerMeta(k);
      const held = w ? this.heldBy(k) : undefined;
      return { name: k, kind: this.kindOf(k), profile: rt?.profile.name ?? row?.profile ?? w?.profile ?? "?",
        provider: rt?.profile.provider ?? row?.provider ?? (w ? this.deps.profiles.get(w.profile)?.provider : undefined) ?? "?",
        state: rt?.state ?? "closed", multiparty: rt?.multiparty ?? row?.multiparty ?? false,
        lastActivityAt: row?.lastActivityAt ?? 0, queue: rt?.queueLength ?? 0,
        ...(w ? { cwd: w.cwd, ...(w.owner ? { owner: w.owner } : {}), ...(held ? { heldBy: held } : {}) } : {}),
        ...this.healthField(k) };
    }).concat([...this.remoteNow().values()].map((r): AgentInfo => ({ name: r.name, kind: "remote", profile: r.description ?? "remote", provider: r.name.split(":")[0] ?? "remote",
      state: "remote", multiparty: false, lastActivityAt: 0, queue: 0, ...(r.endpoint ? { url: r.endpoint } : {}) })))
      .concat([...this.computers.values()].flatMap((c) => c.workers().map((w): AgentInfo => ({ name: `${WORKER_PREFIX}${w.name}@${c.name}`, kind: "worker",
        profile: w.profile, provider: "?", state: c.online() ? w.state : "offline", multiparty: false, lastActivityAt: 0, queue: 0,
        cwd: w.cwd, ...(this.computerWorkerOwner(c.name, w.name) ? { owner: this.computerWorkerOwner(c.name, w.name)! } : {}), ...(w.heldBy ? { heldBy: w.heldBy } : {}), computer: c.name }))));
  }

  /** agents_list for a session: the others, and for a worker its owner first, under the name it can always use
   *  (`owner`), so it need not know what the session that started it is called (on a computer it can't). */
  agentsFor(caller: string): (AgentInfo | { name: string; kind: "owner"; is: string; note: string })[] {
    const others = this.listAgents().filter((a) => a.name !== caller);
    let own: ReturnType<ChannelManager["ownerAlias"]>;
    try { own = this.ownerAlias(caller, OWNER_ALIAS); } catch { return others; }
    if (!own) return others;
    const is = "main" in own ? "the session of the main daemon that started you" : own.session;
    return [{ name: OWNER_ALIAS, kind: "owner", is, note: "the session that gives you tasks: agent_ask / agent_trigger / send_file to \"owner\" reach it" }, ...others];
  }

  /** A worker here that a main daemon started (this is a computer, docs §18): its owner names the link, no session. */
  private ownedByMain(owner: string | undefined): boolean {
    return !!this.relay && !!owner && (owner === UPLINK_PLATFORM || owner.startsWith(`${UPLINK_PLATFORM}:`));
  }

  private isSession(key: string): boolean {
    return this.runtimes.has(key) || !!this.deps.store.getSession(key) || !!this.workerMeta(key);
  }

  /** `owner` as a worker says it (agent_ask, agent_trigger, notify, send_file): the session that started it. A worker
   *  here: that session; a worker on a paired computer asking over the link (`worker:<name>@<computer>`): the session
   *  on record here; on a computer, a main daemon's worker: `main`, which that daemon resolves (the name the worker
   *  is shown for its owner there, `uplink[:<id>]`, means the same). undefined: `to` is not the alias, or the caller
   *  is no worker. Throws when the worker has no owner that can be reached. */
  private ownerAlias(from: string, to: string): { session: string } | { main: true } | undefined {
    const meta = this.workerMeta(from);
    if (meta) {
      if (to !== OWNER_ALIAS && !(to === meta.owner && this.ownedByMain(meta.owner))) return undefined;
      if (this.ownedByMain(meta.owner)) return { main: true };
      if (meta.owner && meta.owner !== from && this.isSession(meta.owner)) return { session: meta.owner };
      throw new Error(`you have no owner to reach: ${meta.owner ? `"${meta.owner}" started you and is no agent session (the CLI or API, or a session that is gone)` : "nobody is on record as having started you"}`);
    }
    if (to !== OWNER_ALIAS) return undefined;
    const cw = splitComputerWorker(from);
    if (!cw || !from.startsWith(WORKER_PREFIX) || !this.computers.has(cw.computer)) return undefined;
    const owner = this.computerWorkerOwner(cw.computer, cw.name);
    if (owner && this.isSession(owner)) return { session: owner };
    throw new Error(`you have no owner to reach: ${owner ? `"${owner}" started you and is no agent session here (the CLI or API, or a session that is gone)` : "the main daemon has nobody on record as having started you"}; name a session from agents_list (main:<name>) instead`);
  }

  private healthField(k: string): { health?: AgentInfo["health"] } {
    const h = this.healthMonitor?.of(k);
    if (!h) return {};
    return { health: { process: h.process, ...(h.blocked ? { blocked: h.blocked } : {}), ...(h.mcp ? { mcp: h.mcp.state } : {}), issues: h.issues } };
  }

  private checkHop(from: string, at?: number): number {
    const hop = at ?? (this.runtimes.get(from)?.currentHop() ?? 0) + 1;
    if (hop > this.deps.settings.bus.maxHops) throw new Error(`delegation chain too deep (hop ${hop} > ${this.deps.settings.bus.maxHops}); answer directly instead`);
    return hop;
  }

  /** Rounds of the result an ask from `from` would bring back (see Origin.rounds). */
  private checkRounds(from: string): number {
    const rounds = (this.runtimes.get(from)?.currentRounds() ?? 0) + 1;
    const max = this.deps.settings.bus.maxRounds;
    if (rounds > max) throw new Error(`too many agent_ask rounds without a human message (${rounds} > ${max}); report back instead`);
    return rounds;
  }

  /** Outstanding async tasks per asking session (bus.maxPending) and calls per delegation chain (bus.maxChainTasks). */
  private pendingAsync = new Map<string, number>();
  private chainUse = new Map<string, number>();

  /** Fan-out limits for a delegation call from `from`; throws before anything is sent. The caller must run
   *  `commit()` once it goes ahead, and (async calls) `release()` exactly once when the task's result is in. */
  private admitFanOut(from: string, async: boolean) {
    const { maxPending, maxChainTasks } = this.deps.settings.bus;
    const chain = this.runtimes.get(from)?.currentChain() ?? `caller:${from}:${crypto.randomUUID()}`;
    const used = this.chainUse.get(chain) ?? 0;
    if (used + 1 > maxChainTasks) throw new Error(`delegation budget used up: this chain already made ${used} agent_ask/agent_trigger/worker_start calls (max ${maxChainTasks}); answer directly instead`);
    const pending = this.pendingAsync.get(from) ?? 0;
    if (async && pending + 1 > maxPending) throw new Error(`too many outstanding async tasks (${pending}, max ${maxPending}); wait for their results (task_status) before starting more`);
    let released = !async;
    return {
      chain,
      commit: () => {
        this.chainUse.delete(chain); // re-insert: Map order = least recently used first
        this.chainUse.set(chain, used + 1);
        if (this.chainUse.size > 2000) this.chainUse.delete(this.chainUse.keys().next().value!);
        if (async) this.pendingAsync.set(from, (this.pendingAsync.get(from) ?? 0) + 1);
      },
      release: () => {
        if (released) return;
        released = true;
        const n = (this.pendingAsync.get(from) ?? 1) - 1;
        if (n > 0) this.pendingAsync.set(from, n); else this.pendingAsync.delete(from);
      },
    };
  }

  private resolveAgent(to: string): string {
    // Existing sessions: chats, internal sessions (heartbeat, cron:<job>, …), A2A contexts, workers.
    if (this.runtimes.has(to) || this.deps.store.getSession(to) || this.workerMeta(to)) return to;
    if (this.workerMeta(WORKER_PREFIX + to)) return WORKER_PREFIX + to;
    // Accept v2 peer names (claudeclaw-discord-123) and "uniqlaw-<key>" forms.
    const m = to.match(/^(?:claudeclaw|uniqlaw)-(.+)$/);
    if (m) {
      const k = m[1]!.replace(/^(telegram|discord|slack|line)-/, "$1:");
      if (this.runtimes.has(k) || this.deps.store.getSession(k)) return k;
    }
    // A channel key a platform can address may start a session on demand (v2 trigger semantics).
    if (this.targetForChannel(to)) return to;
    throw new Error(`unknown agent "${to}" — call agents_list`);
  }

  /** agent_ask: peer answers the caller. Returns the answer (wait) or the task id; `detachedAfterSec`: a blocking
   *  ask that stopped waiting (AskWait) and went on as an async one. */
  async ask(from: string, to: string, message: string, wait: boolean, busMode: "ask" | "worker" = "ask",
    extra: { rootTarget?: Target; hop?: number; untimed?: boolean; wait?: AskWait;
      /** Don't wait for the target's running turn: cut it off (checkInterrupt says who may). */
      interrupt?: boolean;
      /** On a computer, for a task its main daemon handed over (the link sets it, no tool can): the session there
       *  that interrupts, which that daemon has checked; here the worker only has to be that daemon's. */
      interruptBy?: string } = {}): Promise<AskResult> {
    const own = this.ownerAlias(from, to);
    const refuse = (what: string) => new Error(`interrupt refused: ${what}. Only a chat's session may interrupt, and only a worker it started itself (worker_start); send the message without interrupt to queue it`);
    if (extra.interrupt && own) throw refuse("a worker can't interrupt its owner");
    if (own && "main" in own) {
      const relay = this.relay;
      if (!relay?.ask) throw new Error("this computer can't reach the main daemon's sessions");
      return this.askRemote(from, { name: OWNER_ALIAS, ask: (q) => relay.ask!(q.from, OWNER_ALIAS, q.message, q.hop) }, message, wait, extra.hop, extra.wait);
    }
    if (own) to = own.session;
    const remote = this.remoteNow().get(to);
    // A task from another daemon (a computer's main daemon, docs §18) arrives at that chain's hop, on every route.
    if (remote && extra.interrupt) throw refuse(`"${to}" is a remote agent`);
    if (remote) return this.askRemote(from, remote, message, wait, extra.hop, extra.wait);
    const cw = splitComputerWorker(to);
    if (cw && this.computers.has(cw.computer)) return this.askComputer(from, this.computer(cw.computer), this.workerKey(cw.name).slice(WORKER_PREFIX.length), message, wait, extra.hop, extra.wait, extra.interrupt);
    const target = this.resolveAgent(to);
    if (target === from) throw new Error("cannot ask yourself");
    if (extra.interrupt) {
      const meta = this.workerMeta(target);
      if (!meta) throw refuse(`"${target}" is not a worker`);
      // Over the link: the main daemon checked its own session; this side checks that the worker is that daemon's.
      if (extra.interruptBy) { if (meta.owner !== from || !this.ownedByMain(from)) throw refuse(`${target} is not that main daemon's worker`); }
      else this.checkInterrupt(from, target, meta.owner);
    }
    this.checkNotHeld(target);
    const hop = this.checkHop(from, extra.hop);
    // A blocking ask that would only be answered after the restart: refuse now instead of hanging the caller.
    if (wait && this.draining && !this.isBusy(from)) throw new Error("UniQlaw is restarting; ask again in a moment (or use wait=false: it runs after the restart)");
    const rounds = wait ? this.nextRounds(from) : this.checkRounds(from);
    // A blocking ask counts too (bus.maxPending) unless it waits to the end: it may go on as async (awaitAnswer).
    // In front of a full queue it would push a waiting message out: refused, as nothing that waits may be lost.
    if (extra.interrupt && this.runtime(target).queueFull) throw new Error(`${target} already has ${this.runtime(target).queueLength} messages waiting (queue.cap): nothing more fits in front of them; wait, or worker_stop it (that drops them) and start over`);
    const fan = this.admitFanOut(from, !wait || !extra.untimed);
    const { chain } = fan;
    const taskId = crypto.randomUUID();
    this.deps.store.createTask({ taskId, fromSession: from, toSession: target, mode: "ask", request: message });
    fan.commit();
    const done = wait ? this.waitTask(taskId) : undefined;
    if (!wait) this.waiters.set(taskId, this.asyncWaiter("ask", from, target, taskId, { hop: hop - 1, rounds, chain }, fan.release));
    let told: string | undefined;
    let outcome: InterruptOutcome | undefined;
    try {
      const input: QueuedInput = {
        // rounds/chain ride on the ask too, so a task re-armed after a restart answers with the same budget.
        origin: { kind: "peer", fromSession: from, hop, rounds, mode: "ask", taskId, chain, rootTarget: extra.rootTarget ?? this.runtimes.get(from)?.rootTarget() },
        item: { text: message, receivedAt: Date.now(), sourceLine: `[Agent message from session ${from} — reply here; your reply is returned to that agent, no human sees it]${this.workerTaskNote(target)}`, raw: true },
        attachments: [],
      };
      if (extra.interrupt) {
        const o = await this.runtime(target).enqueueInterrupt(input, extra.interruptBy ?? from);
        told = interruptNote(target, o);
        outcome = o;
      } else await this.runtime(target).enqueue(input);
    } catch (e) { fan.release(); throw e; }
    this.deps.store.updateTask(taskId, "working");
    this.bus(from, target, busMode, taskId);
    const note = told ? { interrupt: told, ...(outcome ? { interruptOutcome: outcome } : {}) } : {};
    if (!done) return { taskId, ...note };
    if (extra.untimed) return { taskId, result: await done, ...note };
    return { ...await this.awaitAnswer(taskId, done, from, target, { hop: hop - 1, rounds, chain }, fan.release, extra.wait), ...note };
  }

  /** The rounds a result would carry back to `from` (checkRounds without the limit): a blocking ask records it in
   *  case it stops waiting and its answer arrives as a result turn after all. */
  private nextRounds(from: string): number {
    return (this.runtimes.get(from)?.currentRounds() ?? 0) + 1;
  }

  /** One more outstanding async task for `from` (bus.maxPending); the returned function frees it, once. */
  private holdSlot(from: string): () => void {
    this.pendingAsync.set(from, (this.pendingAsync.get(from) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.pendingAsync.get(from) ?? 1) - 1;
      if (n > 0) this.pendingAsync.set(from, n); else this.pendingAsync.delete(from);
    };
  }

  /** Wait for a blocking ask's answer: at most bus.askTimeoutSec (and `w.ms`), and only while `w.signal` holds.
   *  Then the task is not abandoned: its waiter becomes the asker's async delivery, so the answer arrives as a new
   *  message like a wait=false ask's, and so does the answer of a later ask that joins its turn (merged asks point
   *  to this task: "result delivered there"). Before, the answer resolved a promise nobody awaited any more and
   *  was only to be found with task_status. */
  /** `release` frees the asker's bus.maxPending slot, which a blocking ask takes when it is admitted (so asks that
   *  keep stopping waiting can't pile up past the limit): when the answer is in, here or as a message. */
  private awaitAnswer(taskId: string, done: Promise<{ ok: boolean; text: string }>, from: string, to: string,
    at: { hop: number; rounds: number; chain: string }, release: () => void, w: AskWait = {}): Promise<AskResult> {
    const ms = Math.min(this.deps.settings.bus.askTimeoutSec * 1000, w.ms ?? Infinity);
    const sync = this.waiters.get(taskId);
    const started = Date.now();
    return new Promise((resolve) => {
      const stop = () => { clearTimeout(timer); w.signal?.removeEventListener("abort", detach); };
      const detach = () => {
        stop();
        if (!sync || this.waiters.get(taskId) !== sync) return; // answered meanwhile: `done` settles it
        this.waiters.set(taskId, this.asyncWaiter("ask", from, to, taskId, at, release));
        this.deps.log.info("blocking ask stopped waiting; its answer will be delivered as a message", { taskId, from, to, aborted: !!w.signal?.aborted });
        resolve({ taskId, detachedAfterSec: Math.round((Date.now() - started) / 1000) });
      };
      const timer = setTimeout(detach, ms);
      if (w.signal?.aborted) detach(); else w.signal?.addEventListener("abort", detach, { once: true });
      void done.then((result) => { stop(); release(); resolve({ taskId, result }); });
    });
  }

  private async askRemote(from: string, remote: RemoteAgent, message: string, wait: boolean, atHop?: number, waitFor?: AskWait) {
    const hop = this.checkHop(from, atHop);
    const rounds = wait ? this.nextRounds(from) : this.checkRounds(from);
    const fan = this.admitFanOut(from, !wait || !!waitFor?.ms || !!waitFor?.signal); // one that may go on as async counts
    const { chain } = fan;
    const taskId = crypto.randomUUID();
    this.deps.store.createTask({ taskId, fromSession: from, toSession: remote.name, mode: "ask", request: message });
    fan.commit();
    this.deps.store.updateTask(taskId, "working");
    this.bus(from, remote.name, "a2a", taskId);
    const run = remote.ask({ from, message, hop }).catch((e) => ({ ok: false, text: e instanceof Error ? e.message : String(e) }))
      .then((r) => { this.deps.store.updateTask(taskId, r.ok ? "completed" : "failed", r.text); this.bus(remote.name, from, "result", taskId, r.ok); return r; });
    const deliver = (release: () => void) => void run.then((r) => { release(); this.deliverAsyncResult(from, remote.name, taskId, { hop: hop - 1, rounds, chain }, r); });
    if (!wait) { deliver(fan.release); return { taskId }; }
    // A remote ask has no timeout of its own; a caller that can't hold it (AskWait) gets its answer as a message.
    if (!waitFor?.ms && !waitFor?.signal) return { taskId, result: await run }; // admitted without a slot
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<"detach">((r) => {
      timer = setTimeout(() => r("detach"), waitFor.ms ?? 2 ** 31 - 1);
      if (waitFor.signal?.aborted) r("detach"); else waitFor.signal?.addEventListener("abort", () => r("detach"), { once: true });
    });
    const first = await Promise.race([run, gaveUp]);
    clearTimeout(timer);
    if (first !== "detach") { fan.release(); return { taskId, result: first }; }
    deliver(fan.release);
    return { taskId, detachedAfterSec: Math.round((Date.now() - started) / 1000) };
  }

  /** Inbound callers the operator vouches for (set by each call, so a caller's trust follows the transport's latest word). */
  private a2aTrusted = new Set<string>();

  /** Record whether the operator vouches for a caller. A session keeps the permissions it opened with, so when the
   *  caller's trust changes its open sessions are closed and reopen under the new scope with the next message. A
   *  busy one is closed only when trust was withdrawn (a gain waits for it to go idle). */
  private async setA2ATrust(caller: string, trusted: boolean) {
    if (this.a2aTrusted.has(caller) === trusted) return;
    if (trusted) this.a2aTrusted.add(caller); else this.a2aTrusted.delete(caller);
    for (const [key, rt] of [...this.runtimes]) {
      if (!isA2ASession(key) || a2aCallerOf(key) !== caller || rt.state === "closed") continue;
      const busy = rt.state === "running" || rt.state === "interrupting" || rt.queueLength > 0;
      if (busy && trusted) { this.deps.log.warn("a2a caller is now trusted; its busy session keeps its permissions until it closes", { key }); continue; }
      await rt.close();
      this.runtimes.delete(key);
    }
  }

  /** Inbound request from a remote agent (A2A). It is a channel (docs §20): `a2a:<caller>:<contextId>`, keyed by
   *  the authenticated caller as well as the contextId (the caller chooses the contextId, so a contextId alone would
   *  let one peer join another peer's conversation), and its profile is chosen like a chat's (profileFor). */
  async runInbound(o: InboundRequest): Promise<{ ok: boolean; text: string }> {
    await this.setA2ATrust(o.caller, !!o.trusted);
    if (o.hop > this.deps.settings.bus.maxHops) return { ok: false, text: "delegation chain too deep" };
    if (this.draining) return { ok: false, text: "the agent's host is restarting; retry in a minute" };
    this.a2aPrompt = o.prompt || undefined;
    const key = a2aSessionKey(o.caller, o.contextId);
    let profile: Profile;
    try { profile = this.profileFor(key); } catch { return { ok: false, text: "the agent is not available" }; }
    // Fail closed before anything is queued (the runtime checks again when it opens the session). The caller is not
    // told which profile or provider: it addresses the instance, not a profile.
    if (!this.a2aProfileUsable(key, profile)) {
      this.deps.log.warn("inbound A2A refused: the channel's profile cannot enforce its tool policy", { key, profile: profile.name, provider: profile.provider });
      return { ok: false, text: "the agent is not available" };
    }
    this.deps.store.createTask({ taskId: o.taskId, fromSession: `a2a:${o.remote}`, toSession: key, mode: "ask", request: o.text });
    const done = this.waitTask(o.taskId);
    await this.runtime(key).enqueue({
      origin: { kind: "a2a", remote: o.remote, taskId: o.taskId, hop: o.hop },
      item: { text: o.text, receivedAt: Date.now(), sourceLine: `[A2A request from remote agent ${o.remote} — your reply is returned to it; no human sees it]`, raw: true },
      attachments: [],
    });
    this.deps.store.updateTask(o.taskId, "working");
    this.bus(`a2a:${o.remote}`, key, "a2a", o.taskId);
    return done;
  }

  /** agent_trigger: peer answers its own human. */
  async trigger(from: string, to: string, prompt: string, replyTo?: Target, extra: { hop?: number } = {}): Promise<{ taskId: string }> {
    const own = this.ownerAlias(from, to);
    if (own && "main" in own) {
      const r = await this.relay!.trigger(from, OWNER_ALIAS, prompt, this.checkHop(from), replyTo);
      this.bus(from, OWNER_ALIAS, "trigger", r.taskId);
      return r;
    }
    if (own) to = own.session;
    if (this.remoteNow().has(to)) {
      // On a node: the main daemon's sessions answer their own humans there.
      if (to.startsWith(MAIN_AGENT_PREFIX) && this.relay) {
        const r = await this.relay.trigger(from, to.slice(MAIN_AGENT_PREFIX.length), prompt, this.checkHop(from), replyTo);
        this.bus(from, to, "trigger", r.taskId);
        return r;
      }
      throw new Error(`"${to}" is a remote agent; use agent_ask (remote agents have no chat here to answer on)`);
    }
    const target = this.resolveAgent(to);
    this.checkNotHeld(target);
    const hop = this.checkHop(from, extra.hop);
    const fan = this.admitFanOut(from, true);
    const { chain } = fan;
    const rt = this.runtime(target);
    const deliverTo = replyTo ?? rt.lastTarget() ?? this.targetForChannel(target);
    if (!deliverTo) throw new Error(`"${target}" has no chat to answer on; pass replyTo`);
    const taskId = crypto.randomUUID();
    if (this.causedByBeat(from)) this.beatTasks.add(taskId);
    this.deps.store.createTask({ taskId, fromSession: from, toSession: target, mode: "trigger", request: prompt });
    fan.commit();
    this.waiters.set(taskId, this.asyncWaiter("trigger", from, target, taskId, { hop: hop - 1, rounds: 0, chain }, fan.release));
    try {
      await rt.enqueue({
        origin: { kind: "peer", fromSession: from, hop, mode: "trigger", taskId, chain, deliverTo },
        item: { text: prompt, receivedAt: Date.now(), sourceLine: `[Triggered by session ${from} — your reply goes to this channel's chat]`, raw: true },
        attachments: [],
      });
    } catch (e) { fan.release(); throw e; }
    this.bus(from, target, "trigger", taskId);
    return { taskId };
  }

  /** notify: post text to a chat target and echo it into the owning session's pending input. */
  async notify(from: string, targetStr: string, text: string): Promise<{ target: string; owner: string }> {
    // A worker's `owner`: the chat of the session that started it, when that session is a chat's.
    const own = this.ownerAlias(from, targetStr);
    if (own && "main" in own) {
      const r = await this.relay!.notify(from, OWNER_ALIAS, text);
      this.bus(from, OWNER_ALIAS, "notify");
      return { target: OWNER_ALIAS, owner: r.queued ? "main daemon (link down: queued, posted when it is back)" : "main daemon" };
    }
    if (own) {
      const chat = this.targetForChannel(own.session);
      if (!chat) throw new Error(`your owner ${own.session} is an agent session without a chat, so there is nobody to read a notify there; use agent_ask to "${OWNER_ALIAS}" instead`);
      // A computer's or a phone's chat is a console chat: no platform parses its key, so it is posted by its target.
      if (chat.platform === CONSOLE_PLATFORM) return this.notifyPhone(from, own.session, { ...chat, threadId: chat.threadId ?? own.session }, text);
      targetStr = own.session;
    }
    const phone = targetStr.startsWith(PHONE_CHAT_PREFIX) ? this.targetForChannel(targetStr) : undefined;
    if (phone) return this.notifyPhone(from, targetStr, phone, text);
    const [platformName] = targetStr.split(":");
    const platform = platformName ? this.deps.platforms.get(platformName) : undefined;
    const target = platform?.parseTarget(targetStr);
    // A node has no chat platforms of its own: the main daemon posts it.
    if (!platform && this.relay) {
      const r = await this.relay.notify(from, targetStr, text);
      this.bus(from, targetStr, "notify");
      return { target: targetStr, owner: r.queued ? "main daemon (link down: queued, posted when it is back)" : "main daemon" };
    }
    if (!platform || !target) throw new Error(`cannot resolve target "${targetStr}" (expected e.g. telegram:<chatId>)`);
    await platform.send(target, text);
    const owner = platform.channelKeyForTarget(target);
    if (this.causedByBeat(from)) this.activity.noteAgent(owner, Date.now(), true);
    if (owner !== from) this.deps.store.pushPending(owner, "notify-echo", { label: `sent on your behalf by ${from}`, text });
    this.bus(from, owner, "notify");
    return { target: targetStr, owner };
  }

  /** A message to a phone's chat (or a computer's) from outside its session: live as a console message, and kept in
   *  the chat's transcript (consoles have no history of their own). */
  private async postToPhone(target: Target, text: string) {
    const key = target.threadId!, at = Date.now(), meta = { shown: true };
    await this.console.send(target, text);
    try { this.deps.transcript?.append(key, "assistant", text, meta); } catch { /* transcript is best effort */ }
    this.events.emit("event", { type: "transcript", channelKey: key, entry: { channelKey: key, at, kind: "assistant", text, meta } } satisfies RuntimeEvent);
  }

  private async notifyPhone(from: string, key: string, target: Target, text: string): Promise<{ target: string; owner: string }> {
    await this.postToPhone(target, text);
    if (key !== from) this.deps.store.pushPending(key, "notify-echo", { label: `sent on your behalf by ${from}`, text });
    this.bus(from, key, "notify");
    return { target: key, owner: key };
  }

  /** send_file: post a local file to a chat (default: the caller's own chat) and echo it into the owning session. */
  async sendFile(from: string, o: { path: string; target?: string; caption?: string; kind?: OutboundFile["kind"]; name?: string }): Promise<{ target: string; file: string; path?: string }> {
    const own = o.target ? this.ownerAlias(from, o.target) : undefined;
    if (own) return this.sendFileToAgent(from, "main" in own ? `${MAIN_AGENT_PREFIX}${OWNER_ALIAS}` : `${AGENT_TARGET_PREFIX}${own.session}`, o);
    if (o.target && this.isAgentTarget(o.target)) return this.sendFileToAgent(from, o.target, o);
    let target: Target | undefined;
    if (o.target) target = this.parseTargetString(o.target) ?? (o.target.startsWith(COMPUTER_CHAT_PREFIX) ? this.targetForChannel(o.target) : undefined);
    else target = this.runtimes.get(from)?.lastTarget() ?? this.targetForChannel(from);
    // A node has no chat platforms of its own: the file goes to the main daemon, which posts it.
    if (this.relay && (!target || !this.deps.platforms.has(target.platform))) {
      if (!o.target) throw new Error("this session has no chat here; pass target (a chat of the main daemon, e.g. telegram:<chatId>)");
      const real = this.resolveSendablePath(from, o.path);
      const name = o.name?.trim() || basename(real);
      const r = await this.relay.sendFile(from, { path: real, target: o.target, name, ...(o.kind ? { kind: o.kind } : {}), ...(o.caption ? { caption: o.caption } : {}) });
      this.bus(from, o.target, "notify");
      return r;
    }
    if (!target) throw new Error(o.target ? `cannot resolve target "${o.target}" (expected e.g. telegram:<chatId>)` : "this session has no chat; pass target");
    const real = this.resolveSendablePath(from, o.path);
    const name = o.name?.trim() || basename(real);
    return this.postFile(from, target, real, name, o.kind ?? kindFromName(name), o.caption);
  }

  /** Is `to` a session (send_file to an agent) rather than a chat? A chat target or a computer's chat is a chat;
   *  `agent:<key>` is that chat's session (a worker sending to the chat session that started it). */
  isAgentTarget(to: string, from?: string): boolean {
    // A worker's `owner` is a session (one that can't be reached is still no chat: sendFile says why).
    if (from) { try { if (this.ownerAlias(from, to)) return true; } catch { return true; } }
    if (to.startsWith(AGENT_TARGET_PREFIX)) return true;
    if (this.parseTargetString(to) || to.startsWith(COMPUTER_CHAT_PREFIX)) return false;
    if (to.startsWith(MAIN_AGENT_PREFIX) && this.relay) return true;
    const cw = splitComputerWorker(to);
    if (cw && this.computers.has(cw.computer)) return true;
    try { this.resolveFileAgent(to); return true; } catch { return false; }
  }

  /** A session here a file may be sent to: one that exists (a typo gets no inbox). */
  private resolveFileAgent(to: string): string {
    if (to.startsWith(AGENT_TARGET_PREFIX)) to = to.slice(AGENT_TARGET_PREFIX.length);
    if (this.runtimes.has(to) || this.deps.store.getSession(to) || this.workerMeta(to)) return to;
    if (this.workerMeta(WORKER_PREFIX + to)) return WORKER_PREFIX + to;
    throw new Error(`unknown agent "${to}" — call agents_list`);
  }

  /** send_file to an agent: here, a copy in its inbox; a computer's worker or (on a node) a main daemon's session:
   *  over the link, kept on that side. The receiver is told at its next turn; the answer names where it is kept. */
  private async sendFileToAgent(from: string, to: string, o: { path: string; caption?: string; kind?: OutboundFile["kind"]; name?: string }) {
    if (to.startsWith(AGENT_TARGET_PREFIX) && to.slice(AGENT_TARGET_PREFIX.length).startsWith(MAIN_AGENT_PREFIX)) to = to.slice(AGENT_TARGET_PREFIX.length);
    const real = this.resolveSendablePath(from, o.path);
    const name = safeFileName(o.name?.trim() || basename(real));
    const kind = o.kind ?? kindFromName(name);
    const caption = o.caption ? o.caption.slice(0, 4000) : undefined;
    if (to.startsWith(MAIN_AGENT_PREFIX) && this.relay) {
      const r = await this.relay.sendFile(from, { path: real, target: to.slice(MAIN_AGENT_PREFIX.length), name, kind, agent: true, ...(caption ? { caption } : {}) });
      this.bus(from, to, "notify");
      return r;
    }
    const cw = splitComputerWorker(to);
    if (cw && this.computers.has(cw.computer)) {
      const c = this.usableComputer(cw.computer, "take files");
      if (!c.sendFile) throw new Error(`computer "${cw.computer}" can't take files (its UniQlaw is too old)`);
      const key = `${WORKER_PREFIX}${cw.name}@${cw.computer}`;
      const r = await c.sendFile({ worker: cw.name, from, path: real, name, kind, ...(caption ? { caption } : {}) });
      this.bus(from, key, "notify");
      return { target: key, file: name, path: r.path };
    }
    const target = this.resolveFileAgent(to);
    this.checkNotHeld(target);
    return this.deliverFile(from, target, real, name, kind, caption);
  }

  /** A file for a session here: copied into `<attachments>/agent/<session>/`, told at its next turn. */
  deliverFile(from: string, to: string, src: string, rawName: string, kind: OutboundFile["kind"], caption?: string): { target: string; file: string; path: string } {
    const name = safeFileName(rawName);
    const path = keepFile(agentInbox(this.attachmentsDir(), to), src, name);
    this.deps.store.pushPending(to, "external", { label: `file from ${from}`,
      text: `${kind} "${name}" (sent with send_file) is at ${path}${caption ? ` — ${caption}` : ""}` });
    this.bus(from, to, "notify");
    return { target: to, file: name, path };
  }

  private attachmentsDir() { return this.deps.attachmentsDir ?? join(this.deps.projectDir, ".uniqlaw", "attachments"); }

  /** A file sent into a console chat (the web console, a computer's chat), as the kv keeps it. */
  chatFile(id: string): ChatFile | undefined {
    if (!/^[\w-]{8,64}$/.test(id)) return undefined;
    const raw = this.deps.store.get(`chat-file:${id}`);
    return raw ? JSON.parse(raw) as ChatFile : undefined;
  }

  /** send_file into a console chat: the file is kept (to be downloaded by id) and the chat gets a row for it. */
  private postConsoleFile(from: string, target: Target, real: string, rawName: string, kind: OutboundFile["kind"], caption?: string): { target: string; file: string } {
    const chat = this.console.channelKeyForTarget(target);
    const name = safeFileName(rawName);
    const path = keepFile(join(this.attachmentsDir(), "console", safeSegment(chat)), real, name);
    const id = crypto.randomUUID();
    const file: ChatFile = { id, path, name, kind, size: statSync(path).size, chat, at: Date.now() };
    this.deps.store.set(`chat-file:${id}`, JSON.stringify(file));
    const meta = { file: { id, name, kind, size: file.size }, ...(caption ? { caption } : {}) };
    const text = `📎 ${name}${caption ? ` — ${caption}` : ""}`;
    try { this.deps.transcript?.append(chat, "system", text, meta); } catch { /* transcript is best effort */ }
    this.events.emit("event", { type: "transcript", channelKey: chat, entry: { channelKey: chat, at: file.at, kind: "system", text, meta } } satisfies RuntimeEvent);
    if (chat !== from) this.deps.store.pushPending(chat, "notify-echo", { label: `sent on your behalf by ${from}`, text: `[${kind}: ${name}]${caption ? ` ${caption}` : ""}` });
    this.bus(from, chat, "notify");
    return { target: chat, file: name };
  }

  private async postFile(from: string, target: Target, real: string, name: string, kind: OutboundFile["kind"], caption?: string): Promise<{ target: string; file: string }> {
    if (target.platform === CONSOLE_PLATFORM) return this.postConsoleFile(from, target, real, name, kind, caption);
    const platform = this.deps.platforms.get(target.platform);
    if (!platform?.sendFile) throw new Error(`${target.platform} can't upload files`);
    const ref = await platform.sendFile(target, { path: real, name, kind, ...(caption ? { caption } : {}) });
    if (!ref) throw new Error(`${target.platform} rejected the upload (see daemon log)`);
    const label = `${target.platform}:${target.chatId}${target.threadId ? `:${target.threadId}` : ""}`;
    const owner = platform.channelKeyForTarget(target);
    if (owner !== from) this.deps.store.pushPending(owner, "notify-echo", { label: `sent on your behalf by ${from}`, text: `[${kind}: ${name}]${caption ? ` ${caption}` : ""}` });
    this.bus(from, owner, "notify");
    return { target: label, file: name };
  }

  /** Files an agent may send: inside the project dir, its own cwd, workers.roots, files.roots or the temp dir. */
  private resolveSendablePath(from: string, p: string): string {
    const cwd = this.deps.store.get(`session-cwd:${from}`) ?? this.deps.projectDir;
    let real: string;
    try { real = realpathSync(isAbsolute(expandHome(p)) ? expandHome(p) : resolve(cwd, p)); } catch { throw new Error(`file not found: ${p}`); }
    const st = statSync(real);
    if (!st.isFile()) throw new Error(`not a file: ${p}`);
    const max = this.deps.settings.files.maxMB * 1024 * 1024;
    if (st.size > max) throw new Error(`file is ${(st.size / 1048576).toFixed(1)} MB; the limit is ${this.deps.settings.files.maxMB} MB (settings files.maxMB)`);
    const roots = [this.deps.projectDir, cwd, tmpdir(), ...this.deps.settings.workers.roots, ...this.deps.settings.files.roots].flatMap((r) => {
      try { return [realpathSync(absPath(r, this.deps.projectDir))]; } catch { return []; }
    });
    if (!roots.some((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep))) {
      throw new Error(`${real} is outside the directories files may be sent from (${roots.join(", ")}); the operator can add one to settings files.roots`);
    }
    return real;
  }

  taskStatus(taskId: string) { return this.deps.store.getTask(taskId); }

  /** task_status view: state and result, elapsed time, and while it is open, the answering session's progress. */
  taskReport(taskId: string, now = Date.now()) {
    const t = this.deps.store.getTask(taskId);
    if (!t) return undefined;
    const open = t.state === "submitted" || t.state === "working";
    const progress = open ? this.runtimes.get(t.toSession)?.progressOf(taskId) : undefined;
    return {
      state: t.state, result: t.result,
      elapsedSec: Math.round(((open ? now : t.updatedAt) - t.createdAt) / 1000),
      ...(progress ? { progress: {
        phase: progress.phase,
        ...(progress.queuePosition ? { queuePosition: progress.queuePosition } : {}),
        ...(progress.turnStartedAt ? { turnElapsedSec: Math.round((now - progress.turnStartedAt) / 1000) } : {}),
        ...(progress.latestText ? { latestText: progress.latestText } : {}),
        ...(progress.recent.length ? { recent: progress.recent } : {}),
      } } : {}),
    };
  }

  get transcript(): TranscriptStore | undefined { return this.deps.transcript; }

  /** Scheduled turn (cron / heartbeat). deliverTo is a target string like "telegram:<chatId>", or "none". */
  async fireScheduled(o: ScheduledFire): Promise<boolean> {
    if (this.workerMeta(o.channelKey) && this.heldBy(o.channelKey)) {
      this.deps.log.warn("scheduled job skipped: a human is driving this worker", { job: o.job, key: o.channelKey, by: this.heldBy(o.channelKey) });
      return false;
    }
    const profile = o.profile && this.deps.profiles.has(o.profile) ? o.profile : this.profileFor(o.channelKey).name;
    const limit = this.activeUsageLimit(profile);
    if (limit) {
      this.deps.log.warn("scheduled job skipped: its profile is at the usage limit", { job: o.job, key: o.channelKey, profile,
        until: new Date(limit.until).toISOString(), ...(limit.resets ? { resets: limit.resets } : {}) });
      return false;
    }
    const silent = o.deliverTo?.trim().toLowerCase() === "none";
    const deliverTo = o.deliverTo && !silent ? this.parseTargetString(o.deliverTo) : undefined;
    if (o.deliverTo && !silent && !deliverTo) this.deps.log.warn("scheduled job has an unresolvable replyTo; output follows backgroundNotify", { job: o.job, replyTo: o.deliverTo });
    if (o.profile) await this.pinProfile(o.channelKey, o.profile, o.job);
    await this.runtime(o.channelKey).enqueue({
      origin: { kind: "scheduler", job: o.job, deliverTo, ...(silent ? { silent } : {}), ...(o.model ? { model: o.model } : {}) },
      item: { text: o.text, receivedAt: Date.now(), sourceLine: o.sourceLine, raw: o.raw },
      attachments: [],
    });
    if (BEAT_JOBS.has(o.job) && o.deliverTo && o.deliverTo !== "none" && o.deliverTo !== o.channelKey) this.beatDelivery.set(o.deliverTo, o.channelKey);
    return true;
  }

  // ── heartbeat v2: what the agenda scheduler may know ─────────────────────

  /** A post in this session's chat now was caused by a beat: every origin of its turn is non-human and one is an
   *  agenda / heartbeat beat, or an agent_trigger a beat started. */
  causedByBeat(channelKey: string): boolean {
    const origins = this.runtimes.get(channelKey)?.inflightOrigins() ?? [];
    if (!origins.length || origins.some((o) => o.kind === "human")) return false;
    return origins.some((o) => (o.kind === "scheduler" && BEAT_JOBS.has(o.job)) || (o.kind === "peer" && this.beatTasks.has(o.taskId)));
  }

  chatActivity(channelKey: string): ChatActivityInfo { return this.activity.get(channelKey); }

  sessionInfo(channelKey: string): SessionInfo {
    const k = this.kindOf(channelKey);
    const kind = k === "remote" ? "internal" : k; // kindOf never says remote for a session key
    const rt = this.runtimes.get(channelKey);
    // A chat whose platform is no longer loaded looks "internal" to kindOf: the chat directory still knows it.
    const lostChat = kind === "internal" && !!this.deps.store.getChat(channelKey);
    const exists = kind === "a2a" ? !!rt
      : kind === "worker" ? !!this.workerMeta(channelKey)
      : !lostChat;
    return { kind: lostChat ? "chat" : kind, exists, queued: rt?.queueLength ?? 0, held: !!this.heldBy(channelKey), ephemeral: this.ephemeral.has(channelKey) };
  }

  /** May this session call this UniQlaw MCP tool? Not when its rules deny it (docs §10.5: `UniQlaw(<group or tool>)`, `*`). */
  toolAllowed(channelKey: string, tool: string): boolean {
    const p = this.permissionsFor(channelKey);
    return decide(p.rules, ruleRequest(`mcp__uniqlaw__${tool}`, undefined), { cwd: this.deps.projectDir }).action !== "deny";
  }

  /** Run one turn in an internal session and return its final reply (no chat sees it). Used by plugins that
   *  need a model's answer, e.g. the dreaming sweep. fresh: start a new provider session first, so earlier
   *  turns don't leak into this one. discard: when the turn is over (answered or timed out), close the provider
   *  session and forget it, so nothing of it stays open or is reattached after a restart. */
  async complete(o: { channelKey: string; text: string; job: string; profile?: string; model?: string; timeoutMs?: number; fresh?: boolean; discard?: boolean }): Promise<{ ok: boolean; text: string }> {
    if (this.kindOf(o.channelKey) !== "internal") throw new Error(`complete() runs in internal sessions only, not ${o.channelKey}`);
    if (o.discard) this.ephemeral.add(o.channelKey);
    if (this.isBusy(o.channelKey)) return { ok: false, text: `${o.channelKey} is busy` };
    if (this.draining) return { ok: false, text: "UniQlaw is restarting" };
    if (o.profile) await this.pinProfile(o.channelKey, o.profile, o.job);
    if (o.fresh) await this.runtime(o.channelKey).reset();
    const taskId = crypto.randomUUID();
    this.deps.store.createTask({ taskId, fromSession: `job:${o.job}`, toSession: o.channelKey, mode: "ask", request: o.text });
    const done = this.waitTask(taskId);
    await this.runtime(o.channelKey).enqueue({
      origin: { kind: "scheduler", job: o.job, silent: true, taskId, ...(o.model ? { model: o.model } : {}) },
      item: { text: o.text, receivedAt: Date.now(), sourceLine: `[${o.job}]`, raw: true },
      attachments: [],
    });
    this.deps.store.updateTask(taskId, "working");
    const ms = o.timeoutMs ?? this.deps.settings.bus.askTimeoutSec * 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([done, new Promise<{ ok: boolean; text: string }>((r) => { timer = setTimeout(() => r({ ok: false, text: `timed out after ${ms / 1000}s` }), ms); })]);
    clearTimeout(timer);
    if (o.discard) await this.discardSession(o.channelKey);
    return result;
  }

  /** Close an internal session's provider session and forget it (runtime, stored session id, session row). */
  private async discardSession(channelKey: string) {
    const rt = this.runtimes.get(channelKey);
    if (rt) {
      await rt.reset().catch((e) => this.deps.log.warn("discarding session failed", { key: channelKey, e: String(e) }));
      this.runtimes.delete(channelKey);
    }
    this.deps.store.deleteSession(channelKey);
  }

  /** Leave a note for every open chat session (shown with its next turn), e.g. "MEMORY.md changed". */
  noteToOpenChats(label: string, text: string): number {
    let n = 0;
    for (const [key, rt] of this.runtimes) {
      if (this.kindOf(key) !== "chat" || rt.state === "closed") continue;
      this.deps.store.pushPending(key, "peer-result", { label, text });
      n++;
    }
    return n;
  }

  /** Pin a session to a profile (sticky in state.db). An idle runtime on another profile is
   *  reopened; a busy one keeps its profile until it is next idle-closed or restarted. */
  private async pinProfile(channelKey: string, profile: string, job: string) {
    if (!this.deps.profiles.has(profile)) { this.deps.log.warn("scheduled job names an unknown profile; ignored", { job, profile }); return; }
    if (this.pinnedProfile(channelKey) !== profile) this.deps.store.set(`session-profile:${channelKey}`, profile);
    const rt = this.runtimes.get(channelKey);
    if (!rt || rt.profile.name === profile) return;
    if (rt.state === "running" || rt.state === "interrupting" || rt.queueLength > 0) {
      this.deps.log.warn("session is busy; profile change applies after it closes", { key: channelKey, profile });
      return;
    }
    await rt.close();
    this.runtimes.delete(channelKey);
  }

  // ── workers ──────────────────────────────────────────────────────────────

  workerMeta(key: string): WorkerMeta | undefined {
    if (!key.startsWith(WORKER_PREFIX)) return undefined;
    const v = this.deps.store.get(`worker-meta:${key}`);
    return v ? (JSON.parse(v) as WorkerMeta) : undefined;
  }

  /** The first owner up a worker chain that is no worker (the recorded root, else the chain as it stands). */
  private rootOwnerOf(from: string): string {
    let key = from;
    for (let i = 0; i < 16 && key.startsWith(WORKER_PREFIX); i++) {
      const m = this.workerMeta(key);
      if (!m) break;
      if (m.root) return m.root;
      key = m.owner ?? key;
      if (key === from) break;
    }
    return key;
  }

  listWorkers(): (WorkerMeta & { key: string })[] {
    return this.deps.store.entries("worker-meta:").map(([k, v]) => ({ key: k.slice("worker-meta:".length), ...(JSON.parse(v) as WorkerMeta) }));
  }

  private workerKey(name: string): string {
    const n = name.startsWith(WORKER_PREFIX) ? name.slice(WORKER_PREFIX.length) : name;
    if (!WORKER_NAME.test(n)) throw new Error(`invalid worker name "${name}" (lowercase letters, digits, . _ -; max 48)`);
    return WORKER_PREFIX + n;
  }

  /** A task to a worker carries workers.projectRules.taskNote (its own line under the source line; not in the stored
   *  request). */
  private workerTaskNote(target: string): string {
    const cfg = this.deps.settings.workers.projectRules;
    const note = cfg.enabled ? cfg.taskNote.trim() : "";
    return note && this.workerMeta(target) ? `\n[${note}]` : "";
  }

  /** Directories workers may use: settings.workers.roots (realpath), default the project dir. */
  workerRoots(): string[] {
    const roots = this.deps.settings.workers.roots.length ? this.deps.settings.workers.roots : [this.deps.projectDir];
    return roots.flatMap((r) => {
      try { return [realpathSync(absPath(r, this.deps.projectDir))]; } catch { return []; }
    });
  }

  private resolveWorkerCwd(cwd: string): string {
    let real: string;
    try { real = realpathSync(absPath(cwd, this.deps.projectDir)); } catch { throw new Error(`directory not found: ${cwd}`); }
    if (!statSync(real).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const roots = this.workerRoots();
    if (!roots.some((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep))) {
      throw new Error(`${real} is outside the allowed worker directories (${roots.join(", ") || "none"}); the operator can add it to settings workers.roots`);
    }
    return real;
  }

  /** worker_start: create (or reuse) a worker and optionally hand it a task (agent_ask semantics). */
  async startWorker(from: string, o: { name: string; profile?: string; cwd?: string; task?: string; wait?: boolean; computer?: string;
    /** With a task: don't wait for the worker's running turn (see ask's `interrupt`). */ interrupt?: boolean },
    extra: { rootTarget?: Target; hop?: number; wait?: AskWait } = {}):
    Promise<{ worker: string; cwd: string; profile: string; created: boolean } & Partial<AskResult>> {
    const split = splitComputerWorker(o.name);
    const computer = o.computer ?? split?.computer;
    if (o.interrupt && !o.task) throw new Error("interrupt needs a task: the message that takes the running turn's place");
    if (computer) {
      const c = this.usableComputer(computer, "start workers");
      const name = this.workerKey(split?.name ?? o.name).slice(WORKER_PREFIX.length);
      // Refused before anything is started: a worker of that name that is somebody else's, or a caller that may not.
      if (o.interrupt) this.checkInterrupt(from, `${WORKER_PREFIX}${name}@${computer}`, this.computerWorkerOwner(computer, name) ?? from);
      const r = await c.startWorker({ name, ...(o.profile ? { profile: o.profile } : {}), ...(o.cwd ? { cwd: o.cwd } : {}), from });
      // Who its own turns' output goes to, and who it reaches as `owner`: whoever started it (a new worker of a
      // name that was used before starts over).
      this.noteComputerWorkerOwner(computer, name, from, r.created);
      const base = { worker: `${WORKER_PREFIX}${name}@${computer}`, cwd: r.cwd, profile: r.profile, created: r.created };
      if (!o.task) return base;
      return { ...base, ...await this.askComputer(from, c, name, o.task, o.wait ?? false, undefined, extra.wait, o.interrupt) };
    }
    const key = this.workerKey(o.name);
    let meta = this.workerMeta(key);
    let created = false;
    if (o.interrupt) this.checkInterrupt(from, key, meta ? meta.owner : from);
    if (meta) {
      if (o.profile && o.profile !== meta.profile) throw new Error(`${key} already exists with profile "${meta.profile}"; stop it with forget=true or pick another name`);
      if (o.cwd && this.resolveWorkerCwd(o.cwd) !== meta.cwd) throw new Error(`${key} already exists in ${meta.cwd}; a worker's directory is fixed — pick another name`);
    } else {
      const cfg = this.deps.settings.workers;
      // Only workers with an open session count: a stopped or dead one holds no process (its record stays, so it
      // can be resumed by name).
      const open = this.listWorkers().filter((w) => { const st = this.runtimes.get(w.key)?.state; return st !== undefined && st !== "closed"; });
      if (open.length >= cfg.max) throw new Error(`worker limit reached (${cfg.max} running: ${open.map((w) => w.key).join(", ")}); stop one with worker_stop`);
      if (!o.profile) throw new Error("profile is required for a new worker");
      if (!this.deps.profiles.has(o.profile)) throw new Error(`unknown profile "${o.profile}" (have: ${[...this.deps.profiles.keys()].join(", ")})`);
      if (cfg.profiles.length && !cfg.profiles.includes(o.profile)) throw new Error(`profile "${o.profile}" is not allowed for workers (allowed: ${cfg.profiles.join(", ")})`);
      const cwd = this.resolveWorkerCwd(o.cwd ?? this.deps.projectDir);
      const root = this.rootOwnerOf(from);
      meta = { cwd, profile: o.profile, owner: from, createdAt: Date.now(), ...(root !== from ? { root } : {}) };
      this.deps.store.set(`worker-meta:${key}`, JSON.stringify(meta));
      this.deps.store.set(`session-cwd:${key}`, cwd);
      this.deps.store.set(`session-profile:${key}`, o.profile);
      created = true;
      this.deps.log.info("worker created", { key, cwd, profile: o.profile, owner: from });
    }
    const base = { worker: key, cwd: meta.cwd, profile: meta.profile, created };
    if (!o.task) {
      // Start the agent so a human can attach right away (not while a human holds it).
      if (!this.heldBy(key)) await this.runtime(key).ensureOpen();
      return base;
    }
    const r = await this.ask(from, key, o.task, o.wait ?? false, "worker", { ...extra, ...(o.interrupt ? { interrupt: true } : {}) });
    return { ...base, ...r };
  }

  /** worker_stop: close the worker's agent. forget=true also deletes its conversation and record (files are untouched). */
  /** force (the kill switch): stop it even while a human drives it; the hold stays, so it isn't handed other work. */
  async stopWorker(name: string, forget = false, o: { force?: boolean } = {}): Promise<{ worker: string; forgotten: boolean }> {
    const cw = splitComputerWorker(name);
    if (cw) {
      const c = this.usableComputer(cw.computer, "stop workers");
      const n = this.workerKey(cw.name).slice(WORKER_PREFIX.length);
      const r = await c.stopWorker({ name: n, forget });
      if (r.forgotten) this.deps.store.del(`${COMPUTER_WORKER_OWNER}${cw.computer}:${n}`);
      return { worker: `${WORKER_PREFIX}${n}@${cw.computer}`, forgotten: r.forgotten };
    }
    const key = this.workerKey(name);
    if (!this.workerMeta(key)) throw new Error(`unknown worker "${name}"`);
    const by = this.heldBy(key);
    if (by && !o.force) throw new Error(`${key} is held by ${by}; wait until the human detaches`);
    const rt = this.runtimes.get(key);
    if (rt) { await rt.close(); this.runtimes.delete(key); }
    // Its unfinished tasks end now, as failed: nobody else will answer them (the asker would wait forever).
    for (const t of this.deps.store.openTasks()) {
      if (t.toSession === key) this.completeTask(t.taskId, false, `the worker ${key.slice(WORKER_PREFIX.length)} was stopped before it finished this task`);
    }
    if (forget) {
      for (const k of ["worker-meta", "session-cwd", "session-profile", "hold"]) this.deps.store.del(`${k}:${key}`);
      for (const [k, v] of this.deps.store.entries("chat-attach:")) if (v === key) this.deps.store.del(k);
      this.deps.store.deleteSession(key);
    }
    return { worker: key, forgotten: forget };
  }

  private attachedChat(workerKey: string): string | undefined {
    for (const [k, v] of this.deps.store.entries("chat-attach:")) if (v === workerKey) return k.slice("chat-attach:".length);
    return undefined;
  }

  /** Who is driving the worker right now, if a human is (chat key or "terminal"). */
  heldBy(key: string): string | undefined {
    return this.terminalHold(key)?.by ?? this.attachedChat(key);
  }

  /** Terminal takeover in progress (kv, so a daemon restart doesn't reopen a handed-off session). */
  private terminalHold(key: string): { by: string; live: boolean } | undefined {
    const v = this.deps.store.get(`hold:${key}`);
    return v ? (JSON.parse(v) as { by: string; live: boolean }) : undefined;
  }

  private checkNotHeld(key: string) {
    const by = this.workerMeta(key) ? this.heldBy(key) : undefined;
    if (by) throw new Error(`${key} is being driven by a human (${by}); try again after they detach`);
  }

  private async chatAttachCommand(chatKey: string, cmd: string, arg: string | undefined, target: Target): Promise<string> {
    const cur = this.deps.store.get(`chat-attach:${chatKey}`);
    if (cmd === "detach") {
      if (!cur) return "This chat is not attached to a worker.";
      await this.detachChat(chatKey);
      return `Detached from ${cur}. Messages here go to this chat's own session again.`;
    }
    if (!arg) {
      const ws = [...this.listWorkers().map((w) => ({ key: w.key, profile: w.profile, cwd: w.cwd })),
        ...[...this.computers.values()].flatMap((c) => c.workers().map((w) => ({ key: `${WORKER_PREFIX}${w.name}@${c.name}`, profile: w.profile, cwd: w.cwd })))];
      const lines = ws.map((w) => `• ${w.key} — ${w.profile} in ${w.cwd}${this.heldBy(w.key) ? ` (held by ${this.heldBy(w.key)})` : ""}`);
      return [cur ? `Attached to ${cur}. /detach to return.` : "Not attached.", ws.length ? "Workers:" : "No workers.", ...lines, "Usage: /attach <worker>"].join("\n");
    }
    const at = splitComputerWorker(arg);
    const key = at ? `${WORKER_PREFIX}${at.name}@${at.computer}` : this.workerKey(arg);
    if (!at && !this.workerMeta(key)) return `Unknown worker "${arg}". /attach lists them.`;
    const by = this.heldBy(key);
    if (by && by !== chatKey) return `${key} is already held by ${by}.`;
    if (cur === key) return `Already attached to ${key}. /detach to return.`;
    let m: { profile: string; cwd: string };
    if (at) {
      try {
        m = await this.usableComputer(at.computer, "be driven from here").attach({ worker: at.name, chat: chatKey });
      } catch (e) { return `⚠️ ${e instanceof Error ? e.message : String(e)}`; }
    } else m = this.workerMeta(key)!;
    // On the same computer the attach above already moved this chat's hold there to the new worker.
    if (cur) await this.detachChat(chatKey, at?.computer);
    this.deps.store.set(`chat-attach:${chatKey}`, key);
    if (at) this.deps.store.set(`remote-attach:${chatKey}`, JSON.stringify({ computer: at.computer, worker: at.name, target }));
    return `Attached to ${key} (${m.profile} in ${m.cwd}${at ? ` on computer ${at.computer}` : ""}). Your messages now go to it and its replies come here; /stop, /new, /model, /status apply to it. /detach to return.`;
  }

  private async detachChat(chatKey: string, replacedOn?: string) {
    const cur = this.deps.store.get(`chat-attach:${chatKey}`);
    const remote = this.remoteAttach(chatKey);
    this.deps.store.del(`chat-attach:${chatKey}`);
    if (remote) {
      this.deps.store.del(`remote-attach:${chatKey}`);
      // Offline: the computer drops the hold at its next attach.sync.
      if (remote.computer !== replacedOn) await this.computers.get(remote.computer)?.detach(chatKey).catch(() => {});
    } else if (cur) this.noteHumanDone(cur);
  }

  private remoteAttach(chatKey: string): { computer: string; worker: string; target: Target } | undefined {
    const v = this.deps.store.get(`remote-attach:${chatKey}`);
    try { return v ? JSON.parse(v) as { computer: string; worker: string; target: Target } : undefined; } catch { return undefined; }
  }
  private dropRemoteAttach(chatKey: string) { this.deps.store.del(`remote-attach:${chatKey}`); this.deps.store.del(`chat-attach:${chatKey}`); }
  /** Chats here attached to workers on computers: chat key → where. */
  remoteAttaches(): [string, { computer: string; worker: string; target: Target }][] {
    return this.deps.store.entries("remote-attach:").map(([k]) => [k.slice("remote-attach:".length), this.remoteAttach(k.slice("remote-attach:".length))!] as const)
      .filter((e): e is [string, { computer: string; worker: string; target: Target }] => !!e[1]);
  }

  /** A worker on a computer replied to the chat attached to it: posted there (dropped once the chat detached). */
  async remoteAttachReply(computer: string, chat: string, text: string): Promise<boolean> {
    const a = this.remoteAttach(chat);
    if (!a || a.computer !== computer || !text.trim()) return false;
    const p = this.platformOf(a.target.platform);
    if (!p) return false;
    await p.send(a.target, text);
    return true;
  }

  // ── on a node: a chat of the main daemon attached to a worker here ─────────

  private attachChannel(chat: string) { return `${UPLINK_PLATFORM}:${ATTACH_CHAT_PREFIX}${chat}`; }

  /** The main daemon's chat `chat` holds this worker until it detaches. */
  attachFromMain(chat: string, worker: string): { profile: string; cwd: string } {
    const key = this.workerKey(worker);
    const m = this.workerMeta(key);
    if (!m) throw new Error(`unknown worker "${worker}" on this computer`);
    const ch = this.attachChannel(chat);
    const by = this.heldBy(key);
    if (by && by !== ch) throw new Error(`${key} is already held by ${by} on this computer`);
    const prev = this.deps.store.get(`chat-attach:${ch}`);
    this.deps.store.set(`chat-attach:${ch}`, key);
    if (prev && prev !== key) this.noteHumanDone(prev); // the chat moved on to another worker here
    return { profile: m.profile, cwd: m.cwd };
  }
  detachFromMain(chat: string) { this.deps.store.del(`chat-attach:${this.attachChannel(chat)}`); }
  /** After a reconnect: holds of chats the main daemon no longer has attached are dropped (of those `mine` says are
   *  that main daemon's, when this computer is paired with several). */
  syncMainAttaches(chats: string[], mine: (chat: string) => boolean = () => true) {
    const keep = new Set(chats.map((c) => `chat-attach:${this.attachChannel(c)}`));
    const prefix = `chat-attach:${this.attachChannel("")}`;
    for (const [k] of this.deps.store.entries(prefix)) if (!keep.has(k) && mine(k.slice(prefix.length))) this.deps.store.del(k);
  }
  /** A message of the human in that chat: a trusted human turn of the worker (replies go back over the link).
   *  Of the chat commands only /stop, /new, /model and /status reach this computer. */
  async sayFromMain(chat: string, text: string, sender: string) {
    const ch = this.attachChannel(chat);
    if (!this.deps.store.get(`chat-attach:${ch}`)) throw new Error("this chat is not attached to a worker on this computer (attach again)");
    const cmd = /^\/(\w+)/.exec(text.trim())?.[1]?.toLowerCase();
    if (cmd && !["stop", "new", "model", "status"].includes(cmd)) throw new Error(`/${cmd} doesn't reach a worker on a computer`);
    const replyTarget = { platform: UPLINK_PLATFORM, chatId: `${ATTACH_CHAT_PREFIX}${chat}` };
    await this.handleInbound({ platform: UPLINK_PLATFORM, channelKey: ch, replyTarget, ref: { ...replyTarget, messageId: `in${Date.now().toString(36)}` },
      sender: { id: `main:${chat}`, name: sender.slice(0, 64) || "main daemon" }, trusted: true, multiparty: false, text: text.slice(0, 100_000), attachments: [], receivedAt: Date.now() });
  }

  /** Tell the worker's owner a human was driving it (so it doesn't assume nothing changed). */
  private noteHumanDone(key: string) {
    const owner = this.workerMeta(key)?.owner;
    if (owner && this.deps.store.getSession(owner)) {
      this.deps.store.pushPending(owner, "peer-result", { label: `a human was driving ${key} and has detached`,
        text: "They may have changed files or given it new instructions; ask it for a summary before relying on earlier results." });
    }
  }

  /** `uniqlaw attach`: hold the worker for a human in a terminal and say how to get in.
   *  live (claude-tmux): attach to the running process. Otherwise the session is closed and the
   *  provider's own CLI resumes the same conversation; the daemon resumes it after release(). */
  async takeover(key: string, by = "terminal"): Promise<TakeoverInfo> {
    const k = this.workerMeta(key) || this.runtimes.has(key) || this.deps.store.getSession(key) ? key
      : this.workerMeta(WORKER_PREFIX + key) ? WORKER_PREFIX + key : undefined;
    if (!k) throw new Error(`unknown session or worker "${key}" (see uniqlaw workers / uniqlaw status)`);
    const held = this.heldBy(k);
    if (held) throw new Error(`${k} is already held by ${held}`);
    const rt = this.runtime(k);
    const provider = this.deps.providers.get(rt.profile.provider)!;
    const cwd = this.deps.store.get(`session-cwd:${k}`) ?? this.deps.projectDir;
    if (provider.attachCommand && !this.deps.store.getSession(k)?.providerSessionId) await rt.ensureOpen();
    const row = this.deps.store.getSession(k);
    const cmd = provider.attachCommand?.({ instanceId: this.deps.instanceId, sessionId: k, providerSessionId: row?.providerSessionId ?? undefined, cwd, profile: rt.profile });
    if (!cmd) throw new Error(`${k} (${rt.profile.provider}) can't be taken over in a terminal${provider.attachCommand ? " yet (no conversation to resume — give it a task first)" : ""}; attach from a chat with /attach ${k} instead`);
    if (!cmd.live) {
      if (!this.workerMeta(k)) throw new Error(`${k} is a chat session; only workers can be handed to a terminal (claude-tmux sessions can be attached live)`);
      if (rt.state === "running" || rt.state === "interrupting" || rt.queueLength > 0) throw new Error(`${k} is busy; wait for its turn to finish (or /stop it) before taking over`);
      await rt.close();
    }
    this.deps.store.set(`hold:${k}`, JSON.stringify({ by, live: cmd.live }));
    this.deps.log.info("takeover", { key: k, by, live: cmd.live });
    return { key: k, argv: cmd.argv, cwd, live: cmd.live, ...(cmd.env ? { env: cmd.env } : {}) };
  }

  release(key: string): boolean {
    const k = this.terminalHold(key) ? key : WORKER_PREFIX + key;
    if (!this.terminalHold(k)) return false;
    this.deps.store.del(`hold:${k}`);
    this.noteHumanDone(k);
    this.deps.log.info("takeover released", { key: k });
    return true;
  }

  isBusy(channelKey: string): boolean {
    return this.runtimes.get(channelKey)?.busy ?? false;
  }

  // ── graceful restart (drain → persist → come back) ─────────────────────

  get isDraining(): boolean { return !!this.draining; }

  /** The turn running in this session includes a message from an operator (not only peer / cron / result input). */
  turnFromOperator(channelKey: string): boolean {
    return (this.runtimes.get(channelKey)?.inflightOrigins() ?? []).some((o) => o.kind === "human" && o.trusted);
  }

  /** An operator's own DM session (the chat of a platform operator target). */
  isOperatorChat(channelKey: string): boolean {
    for (const p of this.deps.platforms.values()) {
      for (const t of p.operatorTargets()) if (p.channelKeyForTarget(t) === channelKey) return true;
    }
    return false;
  }

  /** Stop starting turns: from now on new input is persisted and replayed after the restart. Input already
   *  queued behind a running turn is deferred when that turn ends (ChannelRuntime.drain). */
  beginDrain() {
    if (this.draining) return;
    this.draining = { since: Date.now(), acked: new Set() };
    this.deps.log.info("draining for restart");
  }

  /** Restart canceled: turns may start again; everything deferred so far is replayed now. */
  async endDrain(): Promise<number> {
    if (!this.draining) return 0;
    this.draining = undefined;
    return this.replayDeferred();
  }

  /** Turns still in flight. */
  inflightTurns(): InflightTurn[] {
    return [...this.runtimes.values()].filter((r) => r.busy)
      .map((r) => ({ channelKey: r.channelKey, origins: r.inflightOrigins(), detachable: r.canDetach, inputs: r.inflightInputs() }));
  }

  /** Just before stopping: move every runtime's not-yet-sent queue into deferred_input. */
  flushQueuesForRestart(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      for (const q of rt.takeQueue()) { this.storeDeferred(rt.channelKey, q); n++; }
      const dropped = rt.takeDropped();
      if (dropped.length) this.deps.store.pushPending(rt.channelKey, "peer-result", { label: "messages dropped while your queue was full", text: dropped.join("\n") });
    }
    return n;
  }

  private deferInput(channelKey: string, input: QueuedInput): boolean {
    if (!this.draining) return false;
    // The running turn of the asker is waiting for this answer (agent_ask): let it run, the drain waits for it.
    if (input.origin.kind === "peer" && input.origin.mode === "ask" && this.isBusy(input.origin.fromSession)) return false;
    this.storeDeferred(channelKey, input);
    const o = input.origin;
    if (o.kind === "human" && !this.draining.acked.has(channelKey)) {
      this.draining.acked.add(channelKey);
      void this.platformOf(o.platform)?.send({ ...o.replyTarget, replyToMessageId: o.ref.messageId },
        "⏳ UniQlaw is restarting. Your message is saved and will be answered right after.").catch(() => {});
    }
    return true;
  }

  /** A replayed input deferred again keeps its row (unclaimed); a new one gets a row. */
  private storeDeferred(channelKey: string, input: QueuedInput) {
    if (input.deferredId !== undefined) { this.deps.store.unclaimDeferred(input.deferredId); return; }
    this.deps.store.pushDeferred(channelKey, input);
  }

  /** A turn the stop kills (provider not detachable): queue its human messages again — each with its own origin
   *  and text, steered ones included — so they are answered after the restart instead of silently dropped. Peer,
   *  cron and result inputs are not re-sent (their tasks fail / jobs are not repeated). Returns how many. */
  requeueCutOff(t: InflightTurn): number {
    if (t.detachable) return 0;
    let n = 0;
    for (const q of t.inputs) {
      if (q.origin.kind !== "human" || isPassthroughSlashCommand(q.item.text)) continue;
      const { deferredId: _d, ...rest } = q;
      this.deps.store.pushDeferred(t.channelKey, { ...rest,
        item: { ...q.item, sourceLine: `[Re-sent: a UniQlaw restart cut off your turn on this before it answered] ${q.item.sourceLine}` } } satisfies QueuedInput);
      n++;
    }
    return n;
  }

  /** Replay input deferred during a drain (also after a crash mid-drain). At-least-once: a row is only claimed
   *  here and deleted when the turn that consumes it starts (ChannelRuntime → releaseDeferred), so a crash
   *  before that replays it again on the next start (prepare() unclaims stale claims). Returns how many. */
  async replayDeferred(): Promise<number> {
    const claimed = this.deps.store.claimDeferred();
    // An interrupting message (QueuedInput.alone) goes first: a session's first replayed input starts its turn, and
    // the message was to come before everything that waited.
    const first = (payload: string) => { try { return (JSON.parse(payload) as QueuedInput).alone ? 0 : 1; } catch { return 1; } };
    const rows = [...claimed].sort((x, y) => first(x.payload) - first(y.payload));
    for (const r of rows) {
      let input: QueuedInput;
      try { input = { ...(JSON.parse(r.payload) as QueuedInput), deferredId: r.id }; }
      catch { this.deps.store.deleteDeferred([r.id]); continue; }
      this.rearmTask(input.origin);
      try {
        const ran = await this.deliverSystemTurn(r.channelKey, "held while UniQlaw restarted", input);
        if (!ran) this.deps.store.deleteDeferred([r.id]); // parked as an unread note: durable there
      } catch (e) { this.deps.log.warn("deferred input not replayed; kept for the next start", { key: r.channelKey, e: String(e) }); }
    }
    if (rows.length) this.deps.log.info("replayed deferred input", { n: rows.length });
    return rows.length;
  }

  /**
   * After a restart nobody waits for the open tasks of the previous process. Each one is either
   *  - re-armed: its request is about to be replayed, or the turn answering it kept running in a reattached session
   *    (inflight-turn) → the answer goes to the asker as usual;
   *  - failed: the turn answering it died with the daemon → the asking session is told (if the task is recent).
   * Two steps: armResumedTasks (in memory only, before restore()) and failUnarmedTasks (writes state.db; only once
   * this start is committed to, see RestartCoordinator.resume).
   */
  armResumedTasks() {
    // Call before restore(): reopening a session consumes its inflight-turn key.
    const origins: Origin[] = [];
    for (const [, v] of this.deps.store.entries("inflight-turn:")) { try { origins.push(...(JSON.parse(v) as Origin[])); } catch {} }
    for (const r of this.deps.store.listDeferred()) { try { origins.push((JSON.parse(r.payload) as QueuedInput).origin); } catch {} }
    for (const o of origins) this.rearmTask(o);
    // Tasks handed to a computer did not die with this process: their worker runs on the node.
    for (const [k, v] of this.deps.store.entries("computer-task:")) {
      const taskId = k.slice("computer-task:".length);
      const t = this.deps.store.getTask(taskId);
      if (!t || (t.state !== "submitted" && t.state !== "working")) { this.deps.store.del(k); continue; }
      if (this.waiters.has(taskId)) continue;
      try {
        const m = JSON.parse(v) as { from: string; hop: number; rounds: number; chain: string };
        this.waiters.set(taskId, this.asyncWaiter("ask", m.from, t.toSession, taskId, { hop: m.hop, rounds: m.rounds, chain: m.chain }));
      } catch { this.deps.store.del(k); }
    }
  }

  /** Fail every open task nobody waits for. Nothing is sent here: the failures to report are returned for
   *  reportFailedTasks. `known`: the tasks the restart record listed as open (all are reported); without a
   *  record only recently active ones are. */
  failUnarmedTasks(known?: Set<string>): FailedTask[] {
    const armed = new Set(this.waiters.keys());
    const failed: FailedTask[] = [];
    const now = Date.now();
    for (const t of this.deps.store.openTasks()) {
      if (armed.has(t.taskId)) continue;
      this.deps.store.updateTask(t.taskId, "failed", RESTART_TASK_FAILURE);
      const report = known ? known.has(t.taskId) : now - t.updatedAt <= STALE_TASK_MS;
      if (report && this.deps.store.getSession(t.fromSession)) failed.push({ taskId: t.taskId, from: t.fromSession, to: t.toSession, mode: t.mode });
    }
    return failed;
  }

  /** `/pair …`: console pairing codes go to the web console, everything else to DM pairing. */
  private async pairCommand(arg: string | undefined, by: string): Promise<string> {
    const [action, code] = (arg ?? "").trim().split(/\s+/);
    if ((action === "approve" || action === "deny") && code && this.consoleDevices.hasCode(code)) {
      try {
        if (action === "approve") { const d = this.consoleDevices.approve(code, by); return `✅ Web console paired: ${d.name} (device ${d.id}).`; }
        const r = this.consoleDevices.deny(code); return `🚫 Denied web console request ${prettyConsoleCode(r.code)} (${r.name}).`;
      } catch (e) { return `⚠️ ${e instanceof Error ? e.message : String(e)}`; }
    }
    if ((action === "approve" || action === "deny") && code && this.nodeDevices.hasCode(code)) {
      try {
        if (action === "approve") { const d = this.nodeDevices.approve(code, by); return `✅ Computer paired: ${d.name} (device ${d.id}). It connects on its own within a few seconds.`; }
        const r = this.nodeDevices.deny(code); return `🚫 Denied computer request ${prettyConsoleCode(r.code)} (${r.name}).`;
      } catch (e) { return `⚠️ ${e instanceof Error ? e.message : String(e)}`; }
    }
    const out = await this.pairing.command(arg);
    const computers = action ? [] : this.nodeDevices.pending();
    const consoles = action ? [] : this.consoleDevices.pending();
    const list = (head: string, rs: typeof consoles) => rs.length ? `\n\n${head}:\n${rs.map((r) => `- ${prettyConsoleCode(r.code)}: ${r.name}${r.ip ? ` from ${r.ip}` : ""}`).join("\n")}` : "";
    return out + list("Web console requests", consoles) + list("Computer requests", computers);
  }

  /** Tell the operators something directly (their own chats), e.g. a restart that failed with no record to report on. */
  async notifyOperators(text: string) {
    let told = false;
    for (const p of this.operatorPlatforms()) for (const t of p.operatorTargets()) { told = true; await p.send(t, text).catch(() => {}); }
    if (!told) for (const t of this.operatorTargets()) await this.postToPhone(t, text).catch(() => {});
  }

  /** Tell the askers of tasks the restart killed (failUnarmedTasks), once platforms are up. */
  reportFailedTasks(list: FailedTask[]) {
    for (const t of list) {
      if (t.mode === "ask") this.deliverAsyncResult(t.from, t.to, t.taskId, { hop: 0, rounds: 0, chain: `restart:${t.taskId}` }, { ok: false, text: `${RESTART_TASK_FAILURE}. Ask again if you still need it.` });
      else this.deps.store.pushPending(t.from, "peer-result", { label: `your agent_trigger to ${t.to} (task ${t.taskId}) failed`, text: RESTART_TASK_FAILURE });
    }
  }

  /** Run a system input (restart notice, replayed input) as a turn, unless a human holds the session: a worker
   *  a human drives gets it as an unread note instead (only the human's own messages go through), and a session
   *  handed to a terminal is not reopened. */
  /** Returns false when it was parked as a note instead of queued. */
  async deliverSystemTurn(key: string, label: string, input: QueuedInput): Promise<boolean> {
    const handedOff = this.terminalHold(key)?.live === false;
    const held = this.workerMeta(key) && this.heldBy(key) && input.origin.kind !== "human";
    if (handedOff || held) { this.deps.store.pushPending(key, "peer-result", { label, text: input.item.text }); return false; }
    await this.runtime(key).enqueue(input);
    return true;
  }

  /** Register a waiter for a task that survived a restart (replayed or still running). */
  private rearmTask(o: Origin): boolean {
    if (o.kind !== "peer" || (o.mode !== "ask" && o.mode !== "trigger") || this.waiters.has(o.taskId)) return false;
    const t = this.deps.store.getTask(o.taskId);
    if (!t || (t.state !== "submitted" && t.state !== "working")) return false;
    // The asker's outstanding-task count (bus.maxPending) is in memory: count the re-armed task again.
    const from = o.fromSession;
    const release = this.holdSlot(from);
    this.waiters.set(o.taskId, this.asyncWaiter(o.mode, from, t.toSession, o.taskId,
      { hop: Math.max(0, o.hop - 1), rounds: o.rounds ?? 0, chain: o.chain ?? `restart:${o.taskId}` }, release));
    return true;
  }

  /** Where the answer of an asynchronous task goes: ask → a result turn for the asker (at the asker's own hop,
   *  rounds and chain, see deliverAsyncResult), trigger → an echo. `release` frees the asker's bus.maxPending slot. */
  private asyncWaiter(mode: "ask" | "trigger", from: string, to: string, taskId: string,
    at: { hop: number; rounds: number; chain: string }, release?: () => void): TaskWaiter {
    if (mode === "ask") return { resolve: (r) => { release?.(); this.deliverAsyncResult(from, to, taskId, at, r); }, merged: () => release?.() };
    return { resolve: (r) => {
      release?.();
      // Only sessions get the echo; CLI/API callers ("cli", "api", …) are not sessions.
      if (this.deps.store.getSession(from)) this.deps.store.pushPending(from, "peer-result", { label: `trigger response from ${to}`, text: r.text });
    } };
  }

  parseTargetString(s: string): Target | undefined {
    if (s.startsWith(PHONE_CHAT_PREFIX)) return this.targetForChannel(s);
    const [p] = s.split(":");
    return p ? this.deps.platforms.get(p)?.parseTarget(s) : undefined;
  }

  /** Session (channel key) that owns a target string like "telegram:<chatId>"; undefined if unresolvable. */
  channelKeyForTarget(s: string): string | undefined {
    if (s.startsWith(COMPUTER_CHAT_PREFIX) || s.startsWith(PHONE_CHAT_PREFIX)) return s; // a computer's or phone's chat is its own channel key
    const t = this.parseTargetString(s);
    return t ? this.deps.platforms.get(t.platform)?.channelKeyForTarget(t) : undefined;
  }

  private targetForChannel(key: string): Target | undefined {
    // A computer's chat (docs §18.6d): a chat whose channel is the console platform, delivered over the node link.
    if (key.startsWith(COMPUTER_CHAT_PREFIX) && this.computers.has(key.slice(COMPUTER_CHAT_PREFIX.length))) return { platform: CONSOLE_PLATFORM, chatId: key, threadId: key };
    if (key.startsWith(PHONE_CHAT_PREFIX)) {
      const id = key.slice(PHONE_CHAT_PREFIX.length);
      return this.phones.get(id) ? { platform: CONSOLE_PLATFORM, chatId: id, threadId: key } : undefined;
    }
    const [p] = key.split(":");
    return p ? this.deps.platforms.get(p)?.parseTarget(key) : undefined;
  }

  private waitTask(taskId: string) {
    return new Promise<{ ok: boolean; text: string }>((resolve) => this.waiters.set(taskId, { resolve }));
  }

  private completeTask(taskId: string, ok: boolean, text: string, mergedInto?: string) {
    this.deps.store.updateTask(taskId, ok ? "completed" : "failed", text);
    const t = this.deps.store.getTask(taskId);
    if (t) this.bus(t.toSession, t.fromSession, "result", taskId, ok);
    const w = this.waiters.get(taskId);
    this.waiters.delete(taskId);
    if (mergedInto && w?.merged) { w.merged(); return; }
    w?.resolve({ ok, text: text || "(empty reply)" });
  }

  /** `at.hop` is the asker's own hop when it asked (not the callee's): a result is the answer to the asker's chain,
   *  not a step deeper, so a chat can keep working with its worker. `at.rounds` bounds result → ask → result … */
  private deliverAsyncResult(asker: string, answerer: string, taskId: string, at: { hop: number; rounds: number; chain: string }, r: { ok: boolean; text: string }) {
    // CLI / API callers ("cli", "api") are not sessions: the result stays in the task (task_status).
    if (!this.runtimes.has(asker) && !this.deps.store.getSession(asker)) return;
    if (this.workerMeta(asker) && this.heldBy(asker)) {
      // Don't reopen / interrupt a worker a human is driving: it reads the result on its next turn.
      this.deps.store.pushPending(asker, "peer-result", { label: `result of your agent_ask ${taskId} to ${answerer}${r.ok ? "" : " (failed)"}`, text: r.text });
      return;
    }
    void this.runtime(asker).enqueue({
      origin: { kind: "peer", fromSession: answerer, hop: at.hop, rounds: at.rounds, chain: at.chain, mode: "result", taskId },
      item: { text: r.text, receivedAt: Date.now(), sourceLine: `[Result of your agent_ask ${taskId} to ${answerer}${r.ok ? "" : " (failed)"}]`, raw: true },
      attachments: [],
    }).catch((e) => this.deps.log.error("async result delivery failed", { e: String(e) }));
  }

  /** A worker's background turn (its own agenda / heartbeat wake, a cron job on it, an async result it got, waking
   *  by itself) ended with output that reached no chat: it goes to the worker's owner (the session that called
   *  worker_start) as a new message, like an async agent_ask result. Before, workers have no chat, so it stayed in
   *  the worker's transcript. A worker a human holds shows it in the attached chat instead (never here). Owner gone
   *  (a deleted session, or an API / CLI caller that is no session): the operators' chats get it. */
  private deliverWorkerOutput(key: string, result: string, origins: Origin[]) {
    const meta = this.workerMeta(key);
    if (!meta || this.heldBy(key)) return;
    const why = workerWakeLabel(origins);
    const owner = meta.owner;
    // On a computer (docs §18): a worker no session here owns is a main daemon's, and so is what it says. Before, it
    // went to this computer's "operators", which is the link, and the link dropped it.
    const here = !!owner && owner !== key && (this.runtimes.has(owner) || !!this.deps.store.getSession(owner));
    if (!here && this.relay?.workerOutput?.(key, { why, text: result.slice(0, WORKER_OUTPUT_MAX) })) return;
    this.outputToOwner(key, owner, why, result);
  }

  /** `worker` is the worker as its owner knows it (`worker:<name>`, or `worker:<name>@<computer>`). */
  private outputToOwner(worker: string, owner: string | undefined, why: string, result: string) {
    const sourceLine = `[Output of your worker ${worker} from its own turn (${why}), not an answer to an agent_ask]`;
    if (!owner || owner === worker || (!this.runtimes.has(owner) && !this.deps.store.getSession(owner))) {
      this.deps.log.info("worker output: owner is gone; sent to the operators", { worker, owner });
      void this.notifyOperators(`🔔 **${worker}** (${why}; ${owner ? `its owner ${owner} is gone` : "nobody is on record as its owner"}):\n\n${result}`);
      return;
    }
    if (this.workerMeta(owner) && this.heldBy(owner)) {
      // Don't reopen / interrupt a worker a human is driving: it reads the output on its next turn.
      this.deps.store.pushPending(owner, "peer-result", { label: `output of your worker ${worker} (${why})`, text: result });
      return;
    }
    void this.runtime(owner).enqueue({
      // Like an async result: it may lead to more asks, bounded by bus.maxRounds from here (no human in between).
      origin: { kind: "peer", fromSession: worker, hop: 0, rounds: 1, chain: `worker-output:${worker}:${crypto.randomUUID()}`, mode: "result", taskId: `worker-output-${crypto.randomUUID()}` },
      item: { text: result, receivedAt: Date.now(), sourceLine, raw: true },
      attachments: [],
    }).catch((e) => this.deps.log.error("worker output delivery failed", { worker, owner, e: String(e) }));
  }

  private async cleanupIdle(maxIdleMs: number) {
    const now = Date.now();
    for (const rt of this.runtimes.values()) {
      if (rt.state === "idle" && rt.queueLength === 0 && now - rt.idleSince() > maxIdleMs) {
        this.deps.log.info("closing idle session", { key: rt.channelKey });
        await rt.close();
      }
    }
  }
}

/** What started a background turn, for the line that delivers its output. */
function workerWakeLabel(origins: Origin[]): string {
  const jobs = [...new Set(origins.flatMap((o) => o.kind === "scheduler" ? [o.job] : []))];
  if (jobs.length) return jobs.map((j) => j === "agenda" || j === "heartbeat" ? `${j} wake` : `scheduled job ${j}`).join(", ");
  if (origins.some((o) => o.kind === "peer" && o.mode === "result")) return "after an async result";
  return "woke by itself";
}

/** `~` expansion, then relative paths against base. */
function absPath(p: string, base: string): string {
  const e = p === "~" ? process.env.HOME ?? p : expandHome(p);
  return isAbsolute(e) ? e : resolve(base, e);
}

/** Default upload kind from the file extension. */
export function kindFromName(name: string): OutboundFile["kind"] {
  const ext = extname(name).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext)) return "image";
  if ([".ogg", ".oga", ".opus"].includes(ext)) return "voice";
  if ([".mp3", ".m4a", ".wav", ".flac", ".aac"].includes(ext)) return "audio";
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return "video";
  return "file";
}

