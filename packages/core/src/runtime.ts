// Per-channel runtime: owns one AgentSession, the input queue, the turn state
// machine, output routing (by Origin) and approvals. Provider-agnostic.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentEvent, AgentQuestion, AgentProvider, AgentSession, Attachment, Liveness, PaneInspection, PermissionDecision, SessionRepair, Profile, SystemPromptParts, TurnInput, UsageLimit } from "./provider.ts";
import type { LiveStream, MsgRef, PlatformAdapter, Target, TaskStream } from "./platform.ts";
import type { Origin } from "./origin.ts";
import type { Logger } from "./plugin.ts";
import type { Settings } from "./config.ts";
import { sessionLabel, type StateStore } from "./state.ts";
import { screenLines, type ScreenFacts, type ScreenRequest } from "./screen-facts.ts";
import type { RuntimeEvent, TranscriptKind, TranscriptStore } from "./transcript.ts";
import { ModelRouter, agenticSchema } from "./model-router.ts";
import { groupAllowed, resolveToolStatus } from "./channel-policy.ts";
import { sessionPathRules, type SessionPathRules } from "./path-rules.ts";
import { decide, ruleRequest, toolPolicyOf } from "./rules.ts";
import { ruleGaps } from "./permissions-file.ts";
import type { ApprovalJudgeConfig, PermissionPolicy } from "./permissions.ts";
import { isA2ASession } from "./a2a-policy.ts";
import { STREAM_CURSOR } from "./settle.ts";
import { describeTargets, SessionLedger, type TargetReport } from "./targets.ts";
import { requestDialect } from "./shell.ts";
import { projectRulesForToolCall, type ProjectRulesOptions, type ProjectRulesSpec, type RulesClaims } from "./project-rules.ts";
import { DEFAULT_LOCAL_TOOLS, compileToolPatterns, detectTaint, type TaintSource } from "./taint.ts";
import {
  allowBlockers, buildJudgeInput, decideOutcome, hardPolicyDeny, inputFingerprint, inputHash, judgeNote, redactInput, runJudge, bindingKind, thresholdFor, writeScope, DEFAULT_INDUCED_ABOVE,
  type ObservedAction,
  auditContext, type ApprovalAuditRecord, type ApprovalDecisionRecord, type ApprovalJudge, type JudgeResult, type SessionKind,
} from "./approval-judge.ts";
import {
  extractReactions, formatPendingForPrompt, formatToolStatus, toolReason, isPassthroughSlashCommand, isSilentReplyText,
  mergeQueued, stripSilentToken, toolInputYaml, type PendingNote, type PromptItem,
} from "./format.ts";
import { toolForApproval, toolTitle } from "./tool-names.ts";

export type RuntimeState = "closed" | "opening" | "idle" | "running" | "interrupting";

export interface QueuedInput {
  origin: Origin;
  item: PromptItem;
  attachments: Attachment[];
  /** Replayed after a restart: its deferred_input row, deleted once a turn consumes it (or it is dropped). */
  deferredId?: number;
  /** Its own turn: nothing else queued joins it (an owner's interrupting message, enqueueInterrupt). */
  alone?: boolean;
}

/** How much of a segment that streamed without a final is kept for the result of a turn that is cut off. */
const PARTIAL_MAX = 20_000;

/** What an interrupting message did (ChannelRuntime.enqueueInterrupt). interrupted: the running turn was cut off;
 *  started: no turn was running, it started one as usual; queued: the turn goes on (`why`) and this is next. */
export interface InterruptOutcome { outcome: "interrupted" | "started" | "queued"; why?: string }

/** The result of a task whose turn its worker's owner cut off with a new message. */
export function interruptedResult(by: string, partial: string): string {
  return `Interrupted by ${by} with new instructions before this was finished: the task was not completed, and what it had already done (files changed, commands run) stays. `
    + (partial ? `Its output up to then:\n\n${partial}` : "It had produced no output yet.");
}

/** What the system prompt builder knows about the session. */
export interface SessionContext {
  channelKey: string;
  internal: boolean;
  cwd?: string;
  /** ownerOnMain: this is a computer and a main daemon started the worker (its owner is a session there). */
  worker?: { owner?: string; ownerOnMain?: boolean };
  /** Inbound A2A session: the prompt is built from the instance's A2A `prompt` only (no persona files,
   *  memory or brand prompt), and it names no path. */
  a2a?: { prompt?: string };
}

/** Services the runtime needs from the daemon (kept narrow for testability). */
export interface RuntimeHost {
  /** Runs before this session's first turn (health: make sure its MCP client is connected). Must not throw. */
  beforeFirstTurn?(channelKey: string): Promise<void>;
  log: Logger;
  settings: Settings;
  store: StateStore;
  projectDir: string;
  instanceId: string;
  platform(name: string): PlatformAdapter | undefined;
  /** All operator targets across platforms (fallback for approvals/background). */
  operatorTargets(): Target[];
  /** Build the system prompt for a session. */
  systemPrompt(profile: Profile, multiparty: boolean, mcpToolNames: string[], session?: SessionContext): Promise<SystemPromptParts>;
  /** True for sessions with no chat of their own (heartbeat, cron jobs, "global"…). Default: false. */
  isInternal?(channelKey: string): boolean;
  /** Working directory of a session (workers run elsewhere). Default: projectDir. */
  cwdFor?(channelKey: string): string | undefined;
  /** Worker sessions: who started it. */
  workerOf?(channelKey: string): { owner?: string; ownerOnMain?: boolean } | undefined;
  /** Workers: the project rules to give it (docs §8.6.1); undefined = none (not a worker, or turned off). */
  projectRulesFor?(channelKey: string): ProjectRulesSpec | undefined;
  /** Inbound A2A sessions (undefined for every other session): `prompt` = the instance's A2A prompt. */
  a2a?(channelKey: string): { prompt?: string } | undefined;
  /** Override where background output goes: a target, null = nowhere, undefined = backgroundNotify policy. */
  backgroundTarget?(channelKey: string): Target | null | undefined;
  /** This session's permissions (.uniqlaw/permissions.json for its channel, kind and profile; docs §10.5). Default:
   *  the profile's baseline. */
  permissionsFor?(channelKey: string, profile: Profile): PermissionPolicy;
  /** The profile this session is opened with now. What is set per session (on a paired computer: the model proxy of
   *  the main daemon a worker is for, docs §18.8) may have changed since this runtime was made, and a runtime
   *  outlives its sessions. Default: the profile it was made with. */
  profileAtOpen?(channelKey: string, profile: Profile): Profile;
  /** Issue an MCP Gateway token for this channel. */
  gatewayFor(channelKey: string): { url: string; token: string; toolNames: string[]; permissionHookUrl?: string } | undefined;
  /** Minimal isolated env for provider child processes, plus settings `env` / `profiles.<name>.env`
   *  (not for `isolated` sessions: inbound A2A, where it could hand the operator's secrets to a remote caller). */
  providerEnv(profile: Profile, opts?: { isolated?: boolean }): Promise<Record<string, string>>;
  /** A turn hit the provider's usage limit. Return true when the host took over telling the human
   *  (e.g. asked the owner to switch profile); false = the runtime posts its usual error. */
  onUsageLimit?(channelKey: string, failed: { origins: Origin[]; input?: TurnInput; limit?: UsageLimit }): Promise<boolean>;
  /** A usage-limit notice is about to go to `target` (a turn with no human in it, e.g. a cron job): false = this
   *  target was already told about the current limit of `profile`, stay quiet. Default: always tell. */
  usageLimitNotice?(profile: string, target: Target): boolean;
  /** A turn on `profile` succeeded: whatever usage limit was recorded for it is over. */
  usageLimitCleared?(profile: string): void;
  /** A background turn (no human, ask or trigger started it: a scheduled job, an agenda / heartbeat wake, an async
   *  result, the agent waking by itself) ended with an answer that was posted nowhere. The host decides whether it
   *  goes somewhere (a worker's output goes to its owner). `result` has no silent token; never empty. */
  onBackgroundOutput?(channelKey: string, result: string, origins: Origin[]): void;
  /** Called when a peer ask/trigger turn finishes. `mergedInto`: this ask shared its turn with an earlier ask from
   *  the same session, whose result carries the answer; `text` is only a pointer to it (no separate delivery). */
  onTaskResult(taskId: string, ok: boolean, text: string, opts?: { mergedInto?: string }): void;
  /** Graceful restart: return true to take this input away (it is persisted and replayed after the restart)
   *  instead of letting it start a turn now. */
  deferInput?(channelKey: string, input: QueuedInput): boolean;
  /** The daemon is draining for a restart: turns in flight are left to finish (no interrupt). */
  draining?(): boolean;
  /** Replayed inputs left the queue for good (a turn started with them, or they were dropped). */
  releaseDeferred?(ids: number[]): void;
  /** The approval judge for a judge config (permissions.json `judge`, docs §10.4); undefined = it could not be
   *  built (unknown provider…): requests then go to the operator. */
  approvalJudge?(cfg: ApprovalJudgeConfig): ApprovalJudge | undefined;
  /** Approval audit log (`<stateDir>/approvals/YYYY-MM.jsonl`). */
  approvalAudit?: { append(rec: ApprovalAuditRecord | ApprovalDecisionRecord): void };
  /** Optional: bounded transcript for UIs. */
  transcript?: TranscriptStore;
  /** Optional: live runtime events (dashboard SSE). */
  emit?(ev: RuntimeEvent): void;
  /** Memory recall hints (docs §8.7): `hint` returns a block to put in front of a message (undefined = nothing);
   *  `forget` = the session's context was reset, so things may be pointed out again. Only asked for sessions
   *  that have memory_search (not workers, not inbound A2A). */
  recall?: { hint(channelKey: string, origin: Origin, text: string): { block: string; commit(): void } | undefined; forget(channelKey: string): void };
}

interface TurnState {
  origins: Origin[];
  /** Input that started the turn (for rate-limit retries). */
  input?: TurnInput;
  /** The queued inputs this turn carries, each with its own origin (batch + steered): re-sent one by one if a
   *  restart kills the turn. */
  inputs?: QueuedInput[];
  /** Content arrived through a channel outside UniQlaw (native peer socket): operators only. */
  external?: boolean;
  retries?: number;
  /** The stall watchdog fired: however the turn ends now, report it as a stall. */
  stalled?: boolean;
  /** The worker's owner cut this turn off with a new message (enqueueInterrupt): who, for the result its askers get. */
  interruptedBy?: string;
  /** Text that streamed without a final yet, by segment (its end, at most PARTIAL_MAX): what a turn that is cut off
   *  had said so far. Kept whether or not anything shows the stream (a worker's turn has no chat to stream to). */
  partial?: Map<string, string>;
  startedAt: number;
  texts: string[];
  /** The turn's tool-status message, edited in place (one per turn). */
  toolBubble?: MsgRef;
  /** Every tool-status message posted this turn (several only on platforms without edits): deleted when the turn
   *  ends, however it ends. */
  toolBubbles?: MsgRef[];
  /** Tool calls as native task cards (platform.openTaskStream), instead of the edited status message. null: the
   *  platform has none here. `tasks` keeps each call's title for its end update; `taskChain` keeps updates in order. */
  taskStream?: TaskStream | null;
  /** The last reply message and its text (for PlatformAdapter.finishReply at the end of the turn). */
  lastReply?: { ref: MsgRef; text: string };
  /** Next steps the agent offered (suggest_replies), shown as buttons under the reply when the turn ends. */
  replies?: string[];
  tasks?: Map<string, TaskCard>;
  /** The newest two cards: the next call of one of their tools goes into it. */
  cards?: TaskCard[];
  taskChain?: Promise<unknown>;
  /** Coalesced edits of toolBubble (platform editIntervalMs). closed: the turn is over, nothing more is shown. */
  status?: { lastEdit: number; shown?: string; timer?: ReturnType<typeof setTimeout>; editing?: boolean; dirty?: boolean;
    sending?: boolean; closed?: boolean; fails: number };
  /** A reply (not just tool status) reached the chat this turn. */
  delivered?: boolean;
  /** The turn's tool calls as the status message shows them: repeated calls are one line. */
  toolRuns: ToolRun[];
  denied: boolean;
  unsolicited: boolean;
  /** For task_status while the turn runs: recent activity (texts, tools) and the text being streamed now. */
  progress?: TurnProgress;
  /** Tool actions observed this turn (for the approval judge's actionTrace), oldest first, bounded. */
  trace?: ObservedAction[];
  /** Untrusted sources found this turn, by the action that brought them in. Kept apart from the bounded trace: a
   *  tainted turn stays tainted however many calls follow. `chain`: detections in observation order. */
  taint?: { found: (TaintSource & { entry: string })[]; chain: Promise<void> };
}

/** Repeated calls of one tool, in a row or alternating with one other (press, screenshot, press, …): `line` shows the
 *  latest, with the count. */
interface ToolRun { title: string; count: number; line: string }
/** The task card of a run (its id is the first call's). A failed call ends the run, so that its card stays an error. */
interface TaskCard { id: string; title: string; line: string; count: number; running: number; failed: boolean }

/** What task_status shows about a task its session is still working on. */
export interface TaskProgress {
  /** running: the session's current turn is answering it; queued: it waits for the current turn to end. */
  phase: "running" | "queued";
  /** queued: 1 = next. */
  queuePosition?: number;
  /** running: when this task's work started (ms): the turn's start, or when it joined a running turn (steer). */
  turnStartedAt?: number;
  /** running: the latest assistant text since this task joined the turn (the one being streamed, else the last
   *  finished one), tail-bounded. A steered turn still mixes askers' work after the join: it is one conversation. */
  latestText?: string;
  /** running: the last few activity lines since this task joined ("text: …", "tool: <name>"; no tool inputs), oldest first. */
  recent: string[];
}

/** Activity of a running turn, numbered so each asker sees only what happened after its origin joined the turn. */
interface TurnProgress {
  seq: number;
  lines: { seq: number; line: string }[];
  /** Assistant text being streamed now, and the seq at which it started. */
  partial: string;
  partialSeq: number;
  partialSegment?: string;
  lastText?: { seq: number; text: string };
  /** taskId → seq when its origin joined (steered or merged in mid-turn); absent = there from the start (0). */
  joined: Record<string, number>;
  joinedAt?: Record<string, number>;
}

const PROGRESS_LINES = 10;
const PROGRESS_LINE_CHARS = 200;
const PROGRESS_TEXT_CHARS = 1500;
const oneLine = (s: string, max: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? t.slice(0, max - 1) + "…" : t; };
const tailOf = (s: string, max: number) => (s.length > max ? "…" + s.slice(-(max - 1)) : s);

/**
 * Asks from the same session that ended up in one turn (steered into it, or queued and merged at drain) get one
 * result: the earliest of them (in join order) carries the turn's answer and lists the others; each later one is
 * resolved with a pointer to it. One turn's answer delivered N times would flood the asker (a turn's text is all its
 * progress lines plus the final report). Asks from different sessions each still get the whole answer.
 */
export function mergedAsks(origins: Origin[]): { primaryOf: Map<string, string>; mergedFor: Map<string, string[]> } {
  const firstBy = new Map<string, string>();
  const primaryOf = new Map<string, string>();
  const mergedFor = new Map<string, string[]>();
  for (const o of origins) {
    if (o.kind !== "peer" || o.mode !== "ask") continue;
    const first = firstBy.get(o.fromSession);
    if (!first) { firstBy.set(o.fromSession, o.taskId); continue; }
    if (first === o.taskId || primaryOf.has(o.taskId)) continue;
    primaryOf.set(o.taskId, first);
    mergedFor.set(first, [...(mergedFor.get(first) ?? []), o.taskId]);
  }
  return { primaryOf, mergedFor };
}

/** The last paragraph break in `more` that fits after `current` (limit characters in all) and is outside a code
 *  fence; -1 if none. */
export function paragraphBreak(current: string, more: string, limit: number): number {
  const room = Math.min(more.length, limit - current.length);
  for (let at = more.lastIndexOf("\n\n", room - 2); at >= 0; at = more.lastIndexOf("\n\n", at - 1)) {
    if (((current + more.slice(0, at)).match(/^\s*(```|~~~)/gm)?.length ?? 0) % 2 === 0) return at;
    if (at === 0) break;
  }
  return -1;
}

/** How much of `more` still fits after `current` (limit characters in all), ending at a paragraph break outside a
 *  code fence if there is one, else at a line break, else wherever the limit falls. */
export function rolloverCut(current: string, more: string, limit: number): number {
  const room = Math.max(0, Math.min(more.length, limit - current.length));
  const fenced = (n: number) => ((current + more.slice(0, n)).match(/^\s*(```|~~~)/gm)?.length ?? 0) % 2 === 1;
  for (const sep of ["\n\n", "\n"]) {
    for (let at = more.lastIndexOf(sep, room - sep.length); at >= 0; at = more.lastIndexOf(sep, at - 1)) {
      if (!fenced(at)) return at;
      if (at === 0) break;
    }
  }
  return room;
}

/** The text without a trailing start of NO_REPLY / HEARTBEAT_OK ("… NO_RE" → "…"). */
export function holdSilentTail(view: string): string {
  const m = /[A-Z_]+$/.exec(view);
  if (!m || !["NO_REPLY", "HEARTBEAT_OK"].some((t) => t.startsWith(m[0]))) return view;
  return view.slice(0, m.index).trimEnd();
}
const TYPING_PULSE_MS = 4000;
/** How long an approval prompt waits for its picture of the screen. */
const ASK_PICTURE_MS = 4000;
const STEER_RACE_MS = 3000;
/** Streaming: wait before the first live message, then throttle edits (platform rate limits). */
const STREAM_FIRST_MS = 800;
const STREAM_EDIT_MS = 1500;
const STREAM_MIN_CHARS = 24;
const MAX_RATE_LIMIT_RETRIES = 3;
/** How long after reopening a turn may still claim the origins of the turn that was in flight at detach. */
const RESUME_ORIGINS_MS = 120_000;
/** How long a reopened session holds queued input back while its reattached turn may still claim the resumed origins. */
const RESUME_GRACE_MS = 3000;
/** First retry delay; doubles each attempt. Overridable for tests via UNIQLAW_RATE_LIMIT_BACKOFF_MS. */
const rateLimitBackoffMs = () => Number(process.env.UNIQLAW_RATE_LIMIT_BACKOFF_MS ?? 30_000);
const INTERRUPT_SETTLE_MS = 8000;
/** How long a hook-escalated verdict waits for the provider's dialog that follows it. */
const HOOK_ESCALATED_TTL_MS = 60_000;
/** Time budget for computing a request's targets (git and filesystem checks). */
const TARGETS_BUDGET_MS = 3000;
/** Turns that inherit a turn's taint (judge.taint.carryTurns default; sticky = the whole session). */
const DEFAULT_CARRY_TURNS = 3;
const TAINT_FOUND_CAP = 500;

type JudgeStageResult = { id: string; outcome: ReturnType<typeof decideOutcome>["outcome"]; pSafe?: number; note?: string; audit: boolean };

/** Tools that run a subagent (Claude Code: Task, newer versions: Agent). */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** A queued message as the console shows it (docs §17 M8): who sent it, what they wrote, what it replies to. */
function promptMsg(q: QueuedInput): Record<string, unknown> {
  const o = q.origin;
  const from = o.kind === "human" ? { kind: "human", platform: o.platform, name: o.sender.name, ...(o.sender.username ? { username: o.sender.username } : {}), id: o.sender.id,
      ...(o.app ? { app: `app:${o.app.id}`, action: o.app.action } : {}) }
    : o.kind === "peer" ? { kind: "peer", session: o.fromSession, mode: o.mode }
    : o.kind === "scheduler" ? { kind: "scheduler", job: o.job }
    : o.kind === "a2a" ? { kind: "a2a", remote: o.remote }
    : { kind: "system", reason: o.reason };
  return { at: q.item.receivedAt, text: q.item.text, from, ...(q.item.reply ? { reply: q.item.reply } : {}),
    ...(q.attachments.length ? { files: q.attachments.map((a) => ({ kind: a.kind, name: a.name ?? a.path.split("/").pop() })) } : {}) };
}

/** Tool call details for the console: the input (capped) and the agent's own reason for the call, if it gave one. */
function toolMeta(ev: { id: string; name: string; input: unknown }): Record<string, unknown> {
  let input: string | undefined;
  try { input = typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input, null, 2); } catch { /* unserializable */ }
  if (input && input.length > 8000) input = input.slice(0, 8000) + "…";
  const reason = toolReason(ev.name, ev.input);
  return { id: ev.id, name: ev.name, title: toolTitle(ev.name), ...(input && input !== "{}" ? { input } : {}), ...(reason ? { reason } : {}) };
}

/** Between tool-status messages on a platform that can't edit them (its capabilities.editIntervalMs overrides). */
const NO_EDIT_STATUS_MS = 60_000;
/** How long an automatic permission waits for the call it came before. */
const EARLY_PERMISSION_MS = 5000;
const CHAT_INSTEAD = "💬 Chat about this";
const CHAT_INSTEAD_TEXT = "The user chose to talk about these questions in the chat instead of answering them. "
  + "Don't guess the answers: end your turn with a short note and wait for their next message.";

/** Who takes the answer to a permission request: the provider's session, or UniQlaw itself. */
type Responder = Pick<AgentSession, "respondPermission">;

export class ChannelRuntime {
  private _state: RuntimeState = "closed";
  get state(): RuntimeState { return this._state; }
  set state(v: RuntimeState) {
    if (v === this._state) return;
    this._state = v;
    this.host.emit?.({ type: "state", channelKey: this.channelKey, state: v, at: Date.now() });
  }
  private session?: AgentSession;
  private queue: QueuedInput[] = [];
  private dropped: string[] = [];
  private lastEnqueuedAt = 0;
  private turn?: TurnState;
  private typingTimer?: ReturnType<typeof setInterval>;
  private interruptTimer?: ReturnType<typeof setTimeout>;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private opening?: Promise<void>;
  private awaitingInput?: { id: string; target: Target };
  /** Origins steered shortly before a turn ended: if the adapter fell back to a new turn
   *  (steer raced with turn end), that turn belongs to these origins, not to "background". */
  private steerLog: { origin: Origin; at: number }[] = [];
  private steerCarry?: { origins: Origin[]; until: number };
  /** Who a turn answered when the daemon detached mid-turn (see detach); used by the first turn after reopening. */
  private resumeOrigins?: { origins: Origin[]; until: number };
  private retryTimer?: ReturnType<typeof setTimeout>;
  private stallTimer?: ReturnType<typeof setTimeout>;
  /** Last provider event (or turn start / human answer) of the running turn: what both stall limits count from. */
  private lastProgressAt = 0;
  /** Tool calls of the running turn that started but have not ended (a liveness signal for the stall watchdog). */
  private toolsInFlight = new Map<string, string>();
  /** Calls whose row has its automatic permission, and permissions that came before their call (by title). */
  private allowedCalls = new Set<string>();
  private allowedEarly = new Map<string, { at: number; allowed?: unknown }>();
  /** This turn's permission requests, by title, that nothing allowed by itself: undecided, denied, or a person's. */
  private notAutomatic = new Map<string, number>();
  /** Permission prompts waiting for a human, by provider request id (the stall watchdog is paused meanwhile). */
  private pendingPermissions = new Map<string, AbortController>();
  /** requestPermission: the agent's tool call a request belongs to. */
  private ownCalls = new WeakMap<object, { tool: string; input: unknown }>();
  /** requestPermission: what is known about the screen the request is about, read once. */
  private screens = new WeakMap<object, ScreenRequest & { read?: Promise<ScreenFacts | undefined> }>();
  private permissionChain: Promise<void> = Promise.resolve();
  /** Requests the permission hook judged and escalated: the provider's dialog for each follows and reuses the
   *  verdict when it shows the same request (dialogVerdict). Dropped when the turn ends or is interrupted. */
  private hookEscalated: { at: number; tool: string; input: unknown; fingerprint?: string; judged: JudgeStageResult }[] = [];
  /** The provider's permission hook has reached this session (its dialogs follow a hook verdict). */
  private hookActive = false;
  /** Taint carried from earlier turns (judge.taint.carryTurns / sticky), each with the turns it still applies to. */
  private carriedTaint: (TaintSource & { turnsLeft: number })[] = [];
  /** The Read / Edit rules of this session, resolved at open (docs §10.5). */
  private pathRules: SessionPathRules | undefined;
  /** Project rules core gives this worker (provider without projectRulesHook), and rules waiting for the next turn. */
  private rulesOpts: ProjectRulesOptions | undefined;
  private rulesPending: string[] = [];
  /** This session's permissions, resolved at open. */
  private permsAtOpen: PermissionPolicy | undefined;
  /** The agent's last reply a human read (a delivered turn with a human origin): what a short "yes, go on" answers. */
  private lastReply?: string;
  /** What this session created (files, dirs, branches, packages, processes, …), for the judge's target provenance. */
  private ledger = new SessionLedger(Date.now(), { processRoot: () => this.session?.processRoot?.() });
  private readonly log: Logger;
  private router?: ModelRouter;
  /** Model the session is on, as far as we know (profile → /model → router → provider "model" events). */
  private activeModel?: string;
  /** Set while a scheduled turn's model override is in effect: the model to switch back to. */
  private modelRestore?: { model?: string };
  /** finishTurn calls still running (they post to platforms after the state went back to idle). */
  private finishing = 0;
  /** A rate-limited turn waiting for its retry (state stays "running", turn is undefined meanwhile). */
  private retrying?: { origins: Origin[]; input?: TurnInput; inputs?: QueuedInput[] };
  /** After reopening on a turn that was in flight at detach: give the reattached turn a moment to claim its
   *  origins before a queued input could start a turn of its own and take them. */
  private resumeGraceUntil = 0;
  private resumeTimer?: ReturnType<typeof setTimeout>;
  /** When the current session was opened (0 = not open). */
  openedAt = 0;
  /** The current session was given a gateway endpoint. */
  mcpEnabled = false;
  /** This session has UniQlaw memory (memory_search, not a worker or inbound A2A): recall hints apply. */
  private recallHints = false;
  /** beforeFirstTurn: running (drain waits) / done for the current session. */
  private firstTurnGate?: Promise<void>;
  private firstTurnChecked = false;
  /** The provider session ended on its own (process died, fatal error) rather than being closed by us. */
  died?: { at: number; reason: string };

  constructor(
    readonly channelKey: string,
    readonly profile: Profile,
    private readonly provider: AgentProvider,
    private readonly host: RuntimeHost,
    readonly multiparty: boolean,
  ) {
    this.log = host.log.child(channelKey);
    const agentic = agenticSchema.safeParse(profile.options.agentic ?? {});
    this.activeModel = profile.model;
    if (agentic.success && agentic.data.enabled) this.router = new ModelRouter(agentic.data, profile.model);
    else if (!agentic.success) this.log.warn("invalid profile.options.agentic; model routing disabled");
  }

  get capabilities() { return this.provider.capabilities(this.profile); }
  /** This session's permissions (docs §10.5): as resolved when it opened, else now. */
  get perms(): PermissionPolicy { return this.permsAtOpen ?? this.host.permissionsFor?.(this.channelKey, this.profile) ?? this.profile.permissions; }
  get queueLength() { return this.queue.length; }
  get currentOrigins(): Origin[] { return this.turn?.origins ?? []; }

  /** A turn is in flight: running, being interrupted, waiting for a rate-limit retry, or still delivering its end. */
  get busy(): boolean { return this.state === "running" || this.state === "interrupting" || this.finishing > 0; }
  /** Who the in-flight turn answers (also during a rate-limit backoff, when there is no turn object). */
  inflightOrigins(): Origin[] { return this.turn?.origins ?? this.retrying?.origins ?? []; }
  /** The inputs the in-flight turn carries, each with its origin (empty for turns the provider started itself). */
  inflightInputs(): QueuedInput[] { return this.turn?.inputs ?? this.retrying?.inputs ?? []; }
  /** The provider process survives a daemon stop (claude-tmux): an in-flight turn keeps running. */
  get canDetach(): boolean { return !!this.session?.detach; }

  /** Max peer hop in the current turn (for delegation hop counting). A human message in the turn starts a new
   *  chain at hop 0: only a person can add one, so it can't feed an agent loop. */
  currentHop(): number {
    if (this.currentOrigins.some((o) => o.kind === "human")) return 0;
    let h = 0;
    for (const o of this.currentOrigins) if (o.kind === "peer" || o.kind === "a2a") h = Math.max(h, o.hop);
    return h;
  }

  /** Delegation chain the current turn works for (bus.maxChainTasks budget): the latest human message in the turn
   *  starts its own; otherwise the chain a peer input carried; otherwise one for this turn. */
  currentChain(): string {
    const os = this.currentOrigins;
    for (const o of [...os].reverse()) if (o.kind === "human") return `human:${this.channelKey}:${o.ref.messageId}:${o.ref.chatId}`;
    for (const o of os) if (o.kind === "peer" && o.chain) return o.chain;
    return `turn:${this.channelKey}:${this.turn?.startedAt ?? Date.now()}`;
  }

  /** Async results in a row that drove this session since the last human message (0 with a human in the turn). */
  currentRounds(): number {
    if (this.currentOrigins.some((o) => o.kind === "human")) return 0;
    let r = 0;
    for (const o of this.currentOrigins) if (o.kind === "peer" && o.mode === "result") r = Math.max(r, o.rounds ?? 0);
    return r;
  }

  /** Progress of a task this session is answering or has queued (task_status), else undefined. */
  progressOf(taskId: string): TaskProgress | undefined {
    const has = (o: Origin) => "taskId" in o && o.taskId === taskId;
    const t = this.turn;
    if (t && this.state !== "idle" && t.origins.some(has)) {
      const p = t.progress;
      const from = p?.joined[taskId] ?? 0;
      const partial = p && p.partialSeq >= from ? p.partial.trim() : "";
      const latest = partial || (p?.lastText && p.lastText.seq >= from ? p.lastText.text.trim() : "");
      return { phase: "running", turnStartedAt: p?.joinedAt?.[taskId] ?? t.startedAt,
        ...(latest ? { latestText: tailOf(latest, PROGRESS_TEXT_CHARS) } : {}),
        recent: (p?.lines ?? []).filter((l) => l.seq >= from).map((l) => l.line) };
    }
    const i = this.queue.findIndex((q) => has(q.origin));
    return i >= 0 ? { phase: "queued", queuePosition: i + 1, recent: [] } : undefined;
  }

  private progressState(t: TurnState): TurnProgress {
    return (t.progress ??= { seq: 0, lines: [], partial: "", partialSeq: 0, joined: {} });
  }

  /** An origin joined the running turn (steer): its task's progress starts here. */
  private noteJoined(origin: Origin) {
    const t = this.turn;
    if (!t || !("taskId" in origin) || !origin.taskId) return;
    const p = this.progressState(t);
    p.joined[origin.taskId] = ++p.seq;
    (p.joinedAt ??= {})[origin.taskId] = Date.now();
  }

  private noteProgress(o: { line?: string; text?: string; delta?: string; segment?: string }) {
    const t = this.turn;
    if (!t) return;
    const p = this.progressState(t);
    // A finished text that was streaming belongs to when its stream began (it may predate a later joiner).
    const seq = o.text !== undefined && p.partial ? p.partialSeq : ++p.seq;
    if (o.line) {
      p.lines.push({ seq, line: oneLine(o.line, PROGRESS_LINE_CHARS) });
      if (p.lines.length > PROGRESS_LINES) p.lines.splice(0, p.lines.length - PROGRESS_LINES);
    }
    if (o.text !== undefined) p.lastText = { seq, text: tailOf(o.text, PROGRESS_TEXT_CHARS) };
    if (o.delta !== undefined) {
      if (o.segment !== p.partialSegment) { p.partial = ""; p.partialSegment = o.segment; }
      if (!p.partial) p.partialSeq = seq;
      p.partial = tailOf(p.partial + o.delta, PROGRESS_TEXT_CHARS);
      return;
    }
    p.partial = "";
  }

  /** Human target at the root of whatever the current turn is serving. */
  rootTarget(): Target | undefined {
    for (const o of [...this.currentOrigins].reverse()) {
      if (o.kind === "human") return o.replyTarget;
      if (o.kind === "peer" && o.rootTarget) return o.rootTarget;
      if (o.kind === "peer" && o.deliverTo) return o.deliverTo;
      if (o.kind === "scheduler" && o.deliverTo) return o.deliverTo;
    }
    return this.lastTarget();
  }

  lastTarget(): Target | undefined {
    const row = this.host.store.getSession(this.channelKey);
    return row?.lastTarget ? (JSON.parse(row.lastTarget) as Target) : undefined;
  }

  // ── input ────────────────────────────────────────────────────────────────

  /** Login-code style replies: returns true if the message was consumed. */
  tryConsumeAwaitedInput(text: string): boolean {
    if (!this.awaitingInput || !this.session?.respondInput) return false;
    const { id } = this.awaitingInput;
    this.awaitingInput = undefined;
    void this.session.respondInput(id, text.trim()).catch((e) => this.log.error("respondInput failed", { e }));
    return true;
  }

  async enqueue(input: QueuedInput): Promise<void> {
    // The web console answers in the console, but it is not the session's chat (background output stays there).
    if (input.origin.kind === "human" && input.origin.platform !== "console") this.rememberTarget(input.origin.replyTarget);
    this.touch();
    // Draining for a restart: no new turn, no steer / interrupt into the running one; replayed after the restart.
    if (this.host.deferInput?.(this.channelKey, input)) return;
    const slash = isPassthroughSlashCommand(input.item.text) && input.origin.kind === "human";
    // An interrupting message that was held over a restart (enqueueInterrupt): the turn it was to cut off is gone,
    // but it is still first, and a turn of its own.
    if (input.alone) {
      this.queue.unshift(input);
      if (this.state === "closed" || this.state === "opening") await this.ensureOpen();
      else if (this.state === "idle") this.scheduleDrain(0);
      return;
    }
    if (this.state === "closed" || this.state === "opening") {
      this.push(input);
      await this.ensureOpen();
      return;
    }
    if (this.state === "idle") {
      this.push(input);
      this.scheduleDrain(0);
      return;
    }
    // running / interrupting
    const mode = this.host.settings.queue.mode;
    if (this.state === "running" && mode === "steer" && !slash && this.session?.steer && this.capabilities.steer) {
      const hinted = this.withRecallHint(input);
      const prompt = mergeQueued([hinted.item], this.host.settings.timezone);
      this.turn?.origins.push(input.origin);
      this.noteJoined(input.origin);
      this.turn?.inputs?.push(input);
      this.noteHumanAttachments([input]);
      this.steerLog.push({ origin: input.origin, at: Date.now() });
      try {
        await this.session.steer({ text: prompt, attachments: input.attachments });
        hinted.commit(); // a failed steer queues the input: the hint goes with the next turn instead
        this.release([input]); // a replayed input is consumed now: its deferred row goes
        return;
      } catch (e) {
        this.log.warn("steer failed; queueing", { e: String(e) });
      }
    }
    this.push(input);
    if (this.state === "running" && mode === "interrupt" && this.capabilities.interrupt) await this.beginInterrupt(true);
  }

  /** The queue is at its cap (queue.cap): one more message would push another out. */
  get queueFull(): boolean { return this.queue.length >= this.host.settings.queue.cap; }

  /**
   * A message from this worker's owner that does not wait for the running turn (agent_ask / worker_start with
   * `interrupt`, docs §8.6): it goes to the front of the queue as a turn of its own, and the running turn is
   * interrupted. What was queued stays, in its order, for the turn after. Whatever queue.mode says (no steer).
   * Not interrupted, only queued in front: a provider that can't interrupt, a rate-limit retry in wait, a draining
   * daemon (then it is kept for after the restart like any input, or queued when its asker's turn waits for it).
   */
  async enqueueInterrupt(input: QueuedInput, by: string): Promise<InterruptOutcome> {
    this.touch();
    const restarting = "UniQlaw is restarting";
    const q: QueuedInput = { ...input, alone: true };
    // Kept with its mark: replayed after the restart, it is still first and a turn of its own (enqueue).
    if (this.host.deferInput?.(this.channelKey, q)) return { outcome: "queued", why: `${restarting}; it is delivered after the restart, before what else waits for this worker` };
    this.queue.unshift(q);
    if (this.state === "closed" || this.state === "opening") { await this.ensureOpen(); return { outcome: "started" }; }
    if (this.state === "idle") { this.scheduleDrain(0); return { outcome: "started" }; }
    const cut = () => { q.item = { ...q.item, sourceLine: `${q.item.sourceLine} [This message interrupted the turn you were in: follow it first. Messages that were waiting come after it.]` }; };
    if (this.state === "interrupting") { if (this.turn) this.turn.interruptedBy ??= by; cut(); return { outcome: "interrupted" }; }
    if (this.host.draining?.()) return { outcome: "queued", why: restarting };
    if (!this.turn) return { outcome: "queued", why: "it is waiting to retry after a rate limit" };
    if (!this.capabilities.interrupt || !this.session?.interrupt) return { outcome: "queued", why: `its agent (${this.profile.provider}) can't be interrupted` };
    this.turn.interruptedBy = by;
    cut();
    this.hookEscalated = [];
    const settled = this.beginInterrupt(true);
    // A prompt waiting for a human belongs to the turn that is going away: withdrawn now, not when the provider
    // gets round to ending the turn.
    this.cancelPermissions();
    await settled;
    return { outcome: "interrupted" };
  }

  private push(input: QueuedInput) {
    const { cap, dropPolicy } = this.host.settings.queue;
    this.lastEnqueuedAt = Date.now();
    if (this.queue.length >= cap) {
      if (dropPolicy === "new") { this.release([input]); return; }
      const removed = this.queue.splice(0, this.queue.length - cap + 1);
      this.release(removed);
      if (dropPolicy === "summarize") for (const d of removed) this.dropped.push(d.item.text.replace(/\s+/g, " ").slice(0, 160));
    }
    this.queue.push(input);
  }

  /** /stop: interrupt and clear the queue. */
  async stop(): Promise<boolean> {
    this.release(this.queue);
    this.queue = [];
    this.dropped = [];
    if (this.state !== "running") return false;
    if (!this.capabilities.interrupt) return false;
    this.hookEscalated = [];
    await this.beginInterrupt(false);
    return true;
  }

  async setModel(model: string): Promise<boolean> {
    if (!this.session?.setModel || this.capabilities.modelSwitch !== "live") return false;
    await this.session.setModel(model);
    this.activeModel = model;
    this.modelRestore = undefined; // a manual switch wins over a pending scheduled-turn restore
    this.router?.adopt(model);
    return true;
  }

  /** /new: drop the provider session so the next message starts fresh. */
  async reset(): Promise<void> {
    await this.close();
    this.ledger = new SessionLedger(Date.now(), { processRoot: () => this.session?.processRoot?.() });
    this.clearTaint();
    this.host.recall?.forget(this.channelKey);
    this.forgetProjectRules();
    this.host.store.patchSession(this.channelKey, { providerSessionId: null, adapterState: null });
  }

  /** Daemon shutdown: keep the provider process alive for reattach when supported. */
  async detach(): Promise<void> {
    if (this.session?.detach) {
      // A turn still running in the provider (e.g. claude-tmux keeps working through a reload): remember who it
      // answers, so the reattached session delivers the reply to them instead of treating it as background output.
      // Peer ask/trigger origins are kept too: the next daemon re-registers their tasks, so the answer still
      // reaches the asking session (ChannelManager.armResumedTasks).
      const keep = this.inflightOrigins().filter((o) => o.kind === "human" || (o.kind === "scheduler" && !o.taskId)
        || (o.kind === "peer" && (o.mode === "ask" || o.mode === "trigger")));
      if (this.busy && keep.length) this.host.store.set(`inflight-turn:${this.channelKey}`, JSON.stringify(keep));
      const s = this.session;
      this.session = undefined;
      this.cancelPermissions(); // the reattached session re-surfaces an open dialog
      this.hookEscalated = [];
      this.stopTyping();
      clearTimeout(this.interruptTimer);
      clearTimeout(this.drainTimer);
      clearTimeout(this.stallTimer);
      clearTimeout(this.resumeTimer);
      this.state = "closed";
      this.clearToolStatus(this.turn);
      this.turn = undefined;
      s.detach!();
      return;
    }
    return this.close();
  }

  async close(): Promise<void> {
    clearTimeout(this.retryTimer);
    clearTimeout(this.resumeTimer);
    this.retrying = undefined;
    clearTimeout(this.stallTimer);
    this.stopTyping();
    clearTimeout(this.interruptTimer);
    clearTimeout(this.drainTimer);
    const s = this.session;
    this.session = undefined;
    this.cancelPermissions();
    this.hookEscalated = [];
    this.state = "closed";
    this.clearToolStatus(this.turn);
    this.turn = undefined;
    if (s) await s.close().catch((e) => this.log.warn("close failed", { e: String(e) }));
  }

  // ── health (docs §11.4) ─────────────────────────────────────────────────

  /** Open, idle, nothing queued or waiting for a human: safe for a repair to drive the provider. */
  get quiet(): boolean {
    return !!this.session && this.state === "idle" && !this.queue.length && !this.finishing && !this.pendingPermissions.size && !this.retrying;
  }

  /** The open session's own view of its process (undefined: not open, or the provider can't tell). */
  async inspect(): Promise<PaneInspection | undefined> {
    return this.session?.inspect?.().catch(() => undefined);
  }

  /** The open session reattached to a process from the previous daemon. */
  get reattached(): boolean { return !!this.session?.reattached; }

  /** What the open session supports for repairs. */
  get repairs(): { reconnectMcp: boolean; respawn: boolean; repair: boolean } {
    const s = this.session;
    return { reconnectMcp: !!s?.reconnectMcp, respawn: !!s?.respawn, repair: !!s?.repair };
  }

  /** Run a repair on the open session, only while quiet (the provider re-checks its own pane). */
  async maintain<T>(fn: (s: AgentSession) => Promise<T>): Promise<T | undefined> {
    const s = this.session;
    if (!s || !this.quiet) return undefined;
    return fn(s);
  }

  /** Like maintain, with input queued (the first-turn check: the queued turn waits for the repair). */
  async maintainWithInput<T>(fn: (s: AgentSession) => Promise<T>): Promise<T | undefined> {
    const s = this.session;
    if (!s || this.state !== "idle" || this.finishing || this.pendingPermissions.size || this.retrying) return undefined;
    return fn(s);
  }

  /** Repair of a session that is not idle-safe by definition (a startup prompt: it never got to idle). */
  async repairBlocked(action: SessionRepair): Promise<string | undefined> {
    return this.session?.repair?.(action);
  }

  // ── session lifecycle ───────────────────────────────────────────────────

  async ensureOpen(): Promise<void> {
    if (this.session) return;
    if (this.opening) return this.opening;
    this.state = "opening";
    this.opening = this.open().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  /** Project rules for a provider without its own hook (docs §8.6.1): a tool call that enters a project for the first
   *  time in this conversation brings its rules, steered into the running turn (a worker's task is often one long
   *  turn), else put in front of the next turn. Not an input: no origin, no steer log. */
  private observeProjectRules(ev: Extract<AgentEvent, { type: "tool_start" }>) {
    const o = this.rulesOpts;
    if (!o) return;
    let text: string | undefined;
    try { text = projectRulesForToolCall(ev.name, ev.input, o.cwd, o, this.rulesClaims()); }
    catch (e) { this.log.warn("project rules failed", { e: String(e) }); return; }
    if (!text) return;
    this.record("system", text, { projectRules: true });
    const s = this.session;
    if (this.state === "running" && s?.steer && this.capabilities.steer) {
      void s.steer({ text, attachments: [] }).catch((e) => { this.log.warn("steering project rules failed; they go with the next turn", { e: String(e) }); this.rulesPending.push(text!); });
      return;
    }
    this.rulesPending.push(text);
  }

  /** Which rules roots this conversation was given (kv, per provider session: a new conversation starts over). */
  private rulesClaims(): RulesClaims {
    const key = `project-rules:${this.channelKey}`;
    const load = () => {
      const psid = this.host.store.getSession(this.channelKey)?.providerSessionId ?? "";
      let st: { psid: string; roots: string[] } = { psid, roots: [] };
      try { const v = this.host.store.get(key); if (v) { const p = JSON.parse(v) as typeof st; if (p.psid === psid) st = p; } } catch {}
      return st;
    };
    return {
      has: (root) => load().roots.includes(root),
      claim: (root) => {
        const st = load();
        if (st.roots.includes(root)) return false;
        st.roots.push(root);
        this.host.store.set(key, JSON.stringify(st));
        return true;
      },
    };
  }

  /** The conversation starts over (/clear, /compact, /new): its project rules are given again. */
  private forgetProjectRules() {
    this.rulesPending = [];
    this.host.store.del(`project-rules:${this.channelKey}`);
  }

  /** Record a tool action for the approval judge (actionTrace) and the session ledger (what this session created). */
  private observeTool(ev: Extract<AgentEvent, { type: "tool_start" | "tool_end" }>) {
    try {
      const cwd = this.host.cwdFor?.(this.channelKey) ?? this.host.projectDir;
      if (ev.type === "tool_start") {
        this.ledger.observe(ev.name, ev.input, cwd);
        if (!this.turn) return;
        const trace = (this.turn.trace ??= []);
        const det = this.taintOf(ev.name, ev.input, cwd);
        trace.push({ id: ev.id, tool: ev.name, input: ev.input, ...det });
        if (trace.length > 60) trace.splice(0, trace.length - 60);
        if (det.taint) this.trackTaint(this.turn, ev.id, det.taint);
        return;
      }
      const e = this.turn?.trace?.find((x) => x.id === ev.id);
      if (!e) return;
      e.ok = ev.ok;
      this.ledger.observeEnd(e.tool, e.input, cwd);
      if (ev.summary) { e.output = ev.summary; this.ledger.observe(e.tool, e.input, cwd, ev.summary); }
    } catch (e) { this.log.warn("tool observation failed", { e: String(e) }); }
  }

  private async open(): Promise<void> {
    const row = this.host.store.getSession(this.channelKey);
    const now = Date.now();
    if (!row || row.provider !== this.profile.provider || row.profile !== this.profile.name) {
      this.host.store.upsertSession({
        channelKey: this.channelKey, profile: this.profile.name, provider: this.profile.provider,
        // A provider change invalidates the old provider session id.
        providerSessionId: row && row.provider === this.profile.provider ? row.providerSessionId : null,
        multiparty: this.multiparty, createdAt: row?.createdAt ?? now, lastActivityAt: now,
        lastTarget: row?.lastTarget ?? null, adapterState: row && row.provider === this.profile.provider ? row.adapterState : null,
      });
    }
    this.ledger = new SessionLedger(Date.now(), { processRoot: () => this.session?.processRoot?.() });
    const cur = this.host.store.getSession(this.channelKey)!;
    // A resumed provider session still holds what earlier turns read: keep their carried taint; a new one starts clean.
    this.carriedTaint = cur.providerSessionId ? this.loadCarriedTaint() : [];
    this.lastReply = cur.providerSessionId ? this.host.store.get(`lastreply:${this.channelKey}`) ?? undefined : undefined;
    const gw = this.host.gatewayFor(this.channelKey);
    const cwd = this.host.cwdFor?.(this.channelKey) ?? this.host.projectDir;
    const worker = this.host.workerOf?.(this.channelKey);
    const a2a = this.host.a2a?.(this.channelKey);
    try {
      const perms = this.host.permissionsFor?.(this.channelKey, this.profile) ?? this.profile.permissions;
      this.permsAtOpen = perms;
      const profile = this.host.profileAtOpen?.(this.channelKey, this.profile) ?? this.profile;
      const toolPolicy = toolPolicyOf(perms.rules);
      const pathRules = sessionPathRules(perms.rules, cwd, perms.dirScope);
      this.pathRules = pathRules;
      // Rules this provider can't enforce: a strict one keeps the session closed (fail closed), the rest are only
      // checked on the requests the provider asks about (the core gate).
      const gaps = ruleGaps(perms, this.capabilities);
      const strictGaps = gaps.filter((r) => r.strict);
      if (strictGaps.length) {
        throw new Error(`permissions.json: provider "${this.profile.provider}" can't enforce ${strictGaps.map((r) => `"${r.source}"`).join(", ")} (strict) for this ${a2a ? "A2A channel" : "session"}; bind it to a profile whose provider can`);
      }
      if (gaps.length) this.log.warn("permissions.json: this provider can't enforce these rules; only the requests it asks about are checked", { provider: this.profile.provider, rules: gaps.map((r) => r.source) });
      const rulesSpec = this.host.projectRulesFor?.(this.channelKey);
      this.rulesOpts = rulesSpec && !this.capabilities.projectRulesHook ? {
        ...rulesSpec, cwd, ...(this.capabilities.nativeProjectRules ? { native: this.capabilities.nativeProjectRules } : {}),
        canRead: (p) => decide(perms.rules, ruleRequest("Read", { file_path: p }), { cwd, ...(perms.dirScope ? { dirScope: perms.dirScope } : {}) }).action !== "deny",
      } : undefined;
      const session = await this.provider.open({
        sessionId: this.channelKey,
        providerSessionId: cur.providerSessionId ?? undefined,
        cwd,
        profile: { ...profile, permissions: perms },
        systemPrompt: await this.host.systemPrompt({ ...profile, permissions: perms }, this.multiparty, gw?.toolNames ?? [], {
          channelKey: this.channelKey, internal: this.host.isInternal?.(this.channelKey) ?? false, cwd,
          ...(worker ? { worker } : {}),
          ...(a2a ? { a2a: { ...(a2a.prompt ? { prompt: a2a.prompt } : {}) } } : {}),
        }),
        ...(toolPolicy ? { toolPolicy } : {}),
        ...(a2a ? { remote: true } : {}),
        ...(pathRules ? { pathRules } : {}),
        ...(rulesSpec && this.capabilities.projectRulesHook ? { projectRules: rulesSpec } : {}),
        mcp: gw,
        // UNIQLAW_SESSION: lets `uniqlaw restart` / `reload` run from the agent's shell name the session asking.
        env: { ...(await this.host.providerEnv(profile, a2a ? { isolated: true } : undefined)), UNIQLAW_SESSION: this.channelKey },
        instanceId: this.host.instanceId,
        // A remote caller sees the provider's own memory only where its channel grants the memory group.
        nativeMemory: a2a && !groupAllowed(toolPolicy, "memory") ? false : !this.host.settings.memory.enabled || this.host.settings.memory.nativeMemory,
      });
      const inflight = this.host.store.get(`inflight-turn:${this.channelKey}`);
      if (inflight) {
        this.host.store.del(`inflight-turn:${this.channelKey}`);
        try {
          this.resumeOrigins = { origins: JSON.parse(inflight) as Origin[], until: Date.now() + RESUME_ORIGINS_MS };
          this.resumeGraceUntil = Date.now() + RESUME_GRACE_MS;
          clearTimeout(this.resumeTimer);
          this.resumeTimer = setTimeout(() => this.expireResume(), RESUME_ORIGINS_MS);
        } catch {}
      }
      this.session = session;
      this.openedAt = Date.now();
      this.mcpEnabled = !!gw;
      this.recallHints = !!this.host.recall && !!gw?.toolNames.includes("memory_search") && !worker && !a2a;
      // A new provider session starts with an empty context: what was pointed out before is gone with it.
      if (!cur.providerSessionId) { this.host.recall?.forget(this.channelKey); this.forgetProjectRules(); }
      this.firstTurnChecked = false;
      this.died = undefined;
      this.state = "idle";
      void this.consume(session);
      this.log.info("session open", { provider: this.profile.provider, resumed: !!cur.providerSessionId });
      this.scheduleDrain(0);
    } catch (e) {
      this.state = "closed";
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error("open failed", { msg });
      const failed = this.queue.splice(0);
      this.release(failed);
      for (const q of failed) await this.notifyFailure(q.origin, `⚠️ Agent session failed to start: ${msg}`);
    }
  }

  // ── turns ───────────────────────────────────────────────────────────────

  private scheduleDrain(delayMs: number) {
    clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => void this.drain(), delayMs);
  }

  private async drain(): Promise<void> {
    if (this.state !== "idle" || !this.session || this.queue.length === 0) return;
    if (this.host.deferInput) {
      this.queue = this.queue.filter((q) => !this.host.deferInput!(this.channelKey, q));
      if (!this.queue.length) return;
    }
    // The reattached provider may still be in the turn that was in flight at detach: let it claim its origins first.
    if (this.resumeOrigins && Date.now() < this.resumeGraceUntil) return this.scheduleDrain(250);
    // First turn of this session: health checks its MCP client first (a reattached claude may have lost it).
    if (!this.firstTurnChecked && this.host.beforeFirstTurn) {
      if (!this.firstTurnGate) {
        const s = this.session;
        this.firstTurnGate = this.host.beforeFirstTurn(this.channelKey).catch(() => {}).finally(() => {
          this.firstTurnGate = undefined;
          if (this.session === s) this.firstTurnChecked = true;
          this.scheduleDrain(0);
        });
      }
      return;
    }
    const debounce = this.host.settings.queue.debounceMs;
    const wait = debounce - (Date.now() - this.lastEnqueuedAt);
    // Only debounce when several messages are piling up (first message goes out immediately).
    if (this.queue.length > 1 && wait > 0 && !this.queue[0]!.alone) return this.scheduleDrain(wait);

    // Slash commands must reach the provider clean and alone.
    const first = this.queue[0]!;
    if (isPassthroughSlashCommand(first.item.text) && first.origin.kind === "human") {
      this.queue.shift();
      this.release([first]);
      // /clear, /compact, /new, /reset: what earlier turns read leaves the context (compaction keeps only a summary).
      if (/^\/(clear|compact|new|reset)\b/i.test(first.item.text.trim())) { this.clearTaint(); this.setLastReply(undefined); this.host.recall?.forget(this.channelKey); this.forgetProjectRules(); }
      return this.startTurn([first.origin], { text: first.item.text.trim(), attachments: [], slashCommand: true }, 0, [first]);
    }
    const batch: QueuedInput[] = [];
    // An interrupting message is a turn of its own: what waited before it (kept behind it) is the turn after.
    if (first.alone) batch.push(this.queue.shift()!);
    else while (this.queue.length && !this.queue[0]!.alone && !(isPassthroughSlashCommand(this.queue[0]!.item.text) && this.queue[0]!.origin.kind === "human")) batch.push(this.queue.shift()!);
    const tz = this.host.settings.timezone;
    const notes = this.drainPendingNotes();
    const handoff = notes.filter((n) => n.raw).map((n) => n.text);
    const pending = notes.filter((n) => !n.raw);
    await this.scheduledModel(batch);
    await this.routeModel(batch);
    const hinted = batch.map((b) => this.withRecallHint(b));
    for (const h of hinted) h.commit();
    const body = mergeQueued(hinted.map((h) => h.item), tz, this.dropped.splice(0));
    const rules = this.rulesPending.splice(0);
    const text = [...handoff, ...rules, formatPendingForPrompt(pending, tz), body].filter(Boolean).join("\n\n");
    this.release(batch);
    await this.startTurn(batch.map((b) => b.origin), { text, attachments: batch.flatMap((b) => b.attachments) }, 0, batch);
  }

  /** The item as the agent sees it, with a memory recall hint in front of the message when one applies. Added
   *  only here, when the turn text is built: a queued input can be persisted and replayed (restart), and must not
   *  carry a hint from before. A raw human item is a re-send of an earlier turn's text (profile switch), hint included. */
  private withRecallHint(q: QueuedInput): { item: PromptItem; commit(): void } {
    const it = q.item;
    const none = { item: it, commit: () => {} };
    if (!this.recallHints || (it.raw && q.origin.kind === "human") || (q.origin.kind === "scheduler" && q.origin.taskId)) return none;
    let h: { block: string; commit(): void } | undefined;
    try { h = this.host.recall!.hint(this.channelKey, q.origin, it.text); }
    catch (e) { this.log.warn("recall hint failed", { e: String(e) }); }
    if (!h) return none;
    return { item: it.raw ? { ...it, text: `${h.block}\n\n${it.text}` } : { ...it, context: [...(it.context ?? []), h.block] }, commit: h.commit };
  }

  /** Scheduled turns may run on their own model (job/heartbeat `model`); the next turn without
   *  one switches back. Needs live model switching; otherwise use a profile for the job. */
  private async scheduledModel(batch: QueuedInput[]) {
    const human = batch.some((b) => b.origin.kind === "human");
    const want = human ? undefined : [...batch].reverse().map((b) => b.origin).map((o) => (o.kind === "scheduler" ? o.model : undefined)).find(Boolean);
    const live = this.capabilities.modelSwitch === "live" && !!this.session?.setModel;
    if (want) {
      if (want === this.activeModel) return;
      if (!live) { this.log.warn("scheduled job asks for a model but this provider can't switch live; set a profile on the job instead", { model: want }); return; }
      const restore = this.modelRestore ?? { model: this.activeModel };
      try { await this.session!.setModel!(want); this.activeModel = want; this.modelRestore = restore; this.log.info("scheduled model", { model: want }); }
      catch (e) { this.log.warn("setModel failed", { e: String(e) }); }
      return;
    }
    if (!this.modelRestore || !live) return;
    const back = this.modelRestore.model ?? this.profile.model;
    this.modelRestore = undefined;
    if (!back) { this.log.warn("can't switch back after a scheduled model: the base model is the provider default (set profile.model)"); return; }
    if (back === this.activeModel) return;
    try { await this.session!.setModel!(back); this.activeModel = back; } catch (e) { this.log.warn("setModel failed", { e: String(e) }); }
  }

  /** Per-turn model routing for human turns (scheduled/peer turns keep the current model). */
  private async routeModel(batch: QueuedInput[]) {
    if (!this.router?.enabled) return;
    const human = [...batch].reverse().find((b) => b.origin.kind === "human");
    if (!human) return;
    if (this.capabilities.modelSwitch !== "live" || !this.session?.setModel) return;
    const d = this.router.decide(human.item.text);
    if (!d) return;
    if ("skip" in d) { this.log.debug("model switch suppressed", { why: d.skip }); return; }
    this.log.info("model routing", { model: d.model, why: d.reasoning });
    await this.session.setModel(d.model).then(() => { this.activeModel = d.model; }, (e) => this.log.warn("setModel failed", { e: String(e) }));
  }

  /** Queued inputs not yet sent (moved to the new runtime when the chat switches profile). */
  takeQueue(): QueuedInput[] { return this.queue.splice(0); }
  /** These inputs are gone from the queue for good: their deferred_input rows (if replayed) can go. */
  private release(items: QueuedInput[]) {
    const ids = items.map((q) => q.deferredId).filter((x): x is number => x !== undefined);
    if (ids.length) this.host.releaseDeferred?.(ids);
  }

  /** Summaries of inputs dropped because the queue was full (not yet shown to the agent). */
  takeDropped(): string[] { return this.dropped.splice(0); }

  private drainPendingNotes(): (PendingNote & { raw?: boolean })[] {
    return this.host.store.drainPending(this.channelKey).map((p) => {
      if (p.kind === "handoff") return { at: p.createdAt, label: "handoff", text: (JSON.parse(p.payload) as { text: string }).text, raw: true };
      const d = JSON.parse(p.payload) as { label?: string; text?: string; source?: string; ts?: string; kind?: string; from?: string; note?: string };
      if (d.source === "v2-inbox") {
        // Migrated v2 inbox entry: same labels as v2's formatInboxForPrompt.
        const from = d.from ? ` from ${d.from}` : "";
        const note = d.note ? ` (${d.note})` : "";
        const label = d.kind === "send" ? `you sent${note}${from}` : d.kind === "trigger-result" ? `trigger response${from}${note}` : `system${note}`;
        const at = d.ts ? Date.parse(d.ts) || p.createdAt : p.createdAt;
        return { at, label, text: d.text ?? "" };
      }
      return { at: p.createdAt, label: d.label ?? p.kind, text: d.text ?? p.payload };
    });
  }

  private async startTurn(origins: Origin[], input: TurnInput, retries = 0, inputs?: QueuedInput[]): Promise<void> {
    if (!this.session) return;
    this.expireResume(); // another turn comes first: the resumed one is not coming back
    this.steerLog = [];
    this.steerCarry = undefined;
    this.turn = { origins, input, ...(inputs ? { inputs: [...inputs] } : {}), retries, startedAt: Date.now(), texts: [], toolRuns: [], denied: false, unsolicited: false };
    this.noteHumanAttachments(inputs ?? []);
    this.toolsInFlight.clear();
    this.allowedCalls.clear();
    this.allowedEarly.clear();
    this.notAutomatic.clear();
    this.armStall();
    this.state = "running";
    this.record("prompt", input.text, { origins: origins.map((o) => o.kind), retry: retries || undefined, ...(inputs?.length ? { msgs: inputs.map(promptMsg) } : {}) });
    this.host.emit?.({ type: "turn_start", channelKey: this.channelKey, at: Date.now() });
    this.startTyping();
    try {
      await this.session.send(input);
    } catch (e) {
      this.log.error("send failed", { e: String(e) });
      await this.finishTurn("error", String(e));
    }
  }

  private async beginInterrupt(keepQueue: boolean) {
    if (!this.session?.interrupt) return;
    this.state = "interrupting";
    await this.session.interrupt().catch((e) => this.log.warn("interrupt failed", { e: String(e) }));
    clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      if (this.state !== "interrupting") return;
      this.log.warn("interrupt did not settle; forcing idle");
      void this.finishTurn("interrupted");
      if (!keepQueue) this.queue = [];
    }, INTERRUPT_SETTLE_MS);
  }

  private async consume(session: AgentSession) {
    try {
      for await (const ev of session.events) {
        if (this.session !== session) break;
        await this.onEvent(ev).catch((e) => this.log.error("event handler failed", { type: ev.type, e: String(e) }));
      }
    } catch (e) {
      this.log.error("event stream crashed", { e: String(e) });
    }
    if (this.session === session) {
      this.log.warn("event stream ended; session closed");
      this.died ??= { at: Date.now(), reason: "agent session ended" };
      if (this.turn) await this.finishTurn("error", "agent session ended");
      this.session = undefined;
      this.state = "closed";
      if (this.queue.length) void this.ensureOpen();
    }
  }

  private async onEvent(ev: AgentEvent): Promise<void> {
    if (ev.type === "tool_start" || ev.type === "tool_end") this.emitTool(ev);
    if (ev.type === "tool_start") { this.toolsInFlight.set(ev.id, ev.name); this.observeProjectRules(ev); }
    else if (ev.type === "tool_end") this.toolsInFlight.delete(ev.id);
    if (ev.type !== "session" && ev.type !== "turn_end") this.armStall();
    switch (ev.type) {
      case "session":
        this.host.store.patchSession(this.channelKey, { providerSessionId: ev.providerSessionId });
        return;
      case "turn_start":
        if (!this.turn) {
          const carry = this.steerCarry && Date.now() < this.steerCarry.until ? this.steerCarry.origins : undefined;
          this.steerCarry = undefined;
          const resumed = carry ? undefined : this.takeResumeOrigins();
          this.turn = { origins: carry ?? resumed ?? [], startedAt: Date.now(), texts: [], toolRuns: [], denied: false, unsolicited: !carry && !resumed };
          this.state = "running";
          this.startTyping();
        }
        return;
      case "unsolicited_turn":
        if (ev.source === "external") {
          this.log.warn("turn carries input from outside UniQlaw (native peer messaging); routing to operators only");
          if (this.turn) { this.turn.external = true; return; }
          this.turn = { origins: [{ kind: "system", reason: "external" }], external: true, startedAt: Date.now(), texts: [], toolRuns: [], denied: false, unsolicited: true };
          this.state = "running";
          return;
        }
        if (this.turn && this.turn.origins.length) return; // core already owns this turn
        this.turn = { origins: this.takeResumeOrigins() ?? [{ kind: "system", reason: "background" }], startedAt: Date.now(), texts: [], toolRuns: [], denied: false, unsolicited: true };
        this.state = "running";
        return;
      case "text":
        if (ev.delta !== undefined && ev.final === undefined) { this.noteProgress({ delta: ev.delta, segment: ev.segmentId }); this.onDelta(ev.segmentId, ev.delta); return; }
        if (ev.final !== undefined) { this.turn?.partial?.delete(ev.segmentId); await this.onFinalText(ev.final, ev.segmentId); }
        return;
      case "thinking":
        if (ev.text.trim()) this.record("thinking", ev.text.trim());
        if (this.host.settings.output.thinking && ev.text.trim()) await this.postVisible(`_${ev.text.trim()}_`);
        return;
      case "tool_start":
        this.observeTool(ev);
        this.record("tool", formatToolStatus(ev.name, ev.input), { ...toolMeta(ev), ...this.takeAllowed(ev) });
        this.noteProgress({ line: `tool: ${ev.name}` }); // name only: inputs may belong to another asker's work
        await this.postToolStatus(ev);
        return;
      case "tool_end":
        this.observeTool(ev);
        this.endTask(ev.id, ev.ok, ev.summary);
        try { this.host.transcript?.finishTool(this.channelKey, ev.id, ev.ok, ev.summary); } catch { /* transcript is best effort */ }
        return;
      case "permission_request":
        this.startPermission(ev);
        return;
      case "permission_withdrawn":
        this.cancelPermissions(ev.id);
        return;
      case "input_request":
        await this.onInputRequest(ev);
        return;
      case "turn_end":
        await this.finishTurn(ev.reason, ev.error, ev.limit);
        return;
      case "model":
        this.log.info("model", { model: ev.model });
        if (ev.model) this.activeModel = ev.model;
        return;
      case "error":
        this.log.error("agent error", { error: ev.error, fatal: ev.fatal });
        if (ev.fatal) {
          this.died = { at: Date.now(), reason: ev.error };
          await this.notifyFailure(this.turn?.origins.at(-1), `⚠️ Agent error: ${ev.error}`);
          await this.close();
        }
        return;
    }
  }

  // ── live streaming (output.stream = "replace") ──────────────────────────
  // Token deltas are shown by editing one message in place. Nothing is shown until enough
  // text arrived to rule out a whole-message sentinel (NO_REPLY / HEARTBEAT_OK).

  private live = new Map<string, {
    buf: string; ref?: MsgRef; target?: Target; lastEdit: number; timer?: ReturnType<typeof setTimeout>; busy?: Promise<unknown>;
    /** Native stream (platform.openStream), and the text appended to it so far. */
    stream?: LiveStream; streamed?: string; streamOver?: boolean;
    /** Where the current stream's text starts in `streamed`, and the messages of earlier streams (rollover). */
    streamBase?: number; streamRefs?: MsgRef[];
  }>();

  private streamTarget(): { target: Target; platform: PlatformAdapter } | undefined {
    if (this.host.settings.output.stream !== "replace" || this.turn?.external) return undefined;
    const target = this.visibleTarget();
    const platform = target && this.host.platform(target.platform);
    if (!target || !platform?.edit || !platform.capabilities.edit) return undefined;
    return { target, platform };
  }

  private onDelta(segmentId: string, delta: string) {
    if (!this.turn) return;
    const partial = this.turn.partial ??= new Map<string, string>();
    partial.set(segmentId, ((partial.get(segmentId) ?? "") + delta).slice(-PARTIAL_MAX));
    const st = this.streamTarget();
    if (!st) return;
    let seg = this.live.get(segmentId);
    if (!seg) { seg = { buf: "", lastEdit: 0 }; this.live.set(segmentId, seg); }
    seg.buf += delta;
    if (!seg.timer) seg.timer = setTimeout(() => { seg!.timer = undefined; void this.flushLive(segmentId); }, seg.ref ? STREAM_EDIT_MS : STREAM_FIRST_MS);
  }

  private liveView(buf: string): string | undefined {
    const t = buf.trimStart();
    if (t.length < STREAM_MIN_CHARS) return undefined;
    // Could still become a silent sentinel → keep hidden.
    if (/^[`"'*_~\s]*(N(O(_(R(E(P(L(Y)?)?)?)?)?)?)?|H(E(A(R(T(B(E(A(T(_(O(K)?)?)?)?)?)?)?)?)?)?)?)[`"'*_~.\s]*$/.test(t)) return undefined;
    return extractReactions(stripSilentToken(t)).cleanText.replace(/\[react:[^\]]*$/, "").trim() || undefined;
  }

  private async flushLive(segmentId: string) {
    const seg = this.live.get(segmentId);
    const st = this.streamTarget();
    if (!seg || !st) return;
    const view = this.liveView(seg.buf);
    if (!view) return;
    const text = `${view} ${STREAM_CURSOR}`;
    const run = async () => {
      // Native streams only grow: hold back a tail that may still become a silent token (a partial [react:…] tag is
      // already out of the view). Anything the view drops later is fixed by the final edit.
      const stable = holdSilentTail(view);
      if (!seg.ref && st.platform.openStream && seg.streamed === undefined) {
        if (!stable) return;
        seg.streamed = "";
        const s = await st.platform.openStream(st.target, stable).catch(() => undefined);
        if (s) { seg.stream = s; seg.ref = s.ref; seg.target = st.target; seg.streamed = stable; seg.lastEdit = Date.now(); return; }
      }
      if (seg.stream) {
        if (seg.streamOver || !stable.startsWith(seg.streamed!) || stable.length === seg.streamed!.length) return;
        const more = stable.slice(seg.streamed!.length);
        const inThis = seg.streamed!.slice(seg.streamBase ?? 0);
        const limit = seg.stream.limit;
        seg.lastEdit = Date.now();
        const total = inThis.length + more.length;
        // Near the limit (the last 1,500 characters), the first paragraph break outside a code fence ends this message;
        // only a message that reaches the limit without one is cut there. Deltas are short, so waiting for the limit
        // itself would mostly cut mid-word or inside a fence.
        const brk = limit && total > limit - Math.min(1500, Math.floor(limit / 4)) ? paragraphBreak(inThis, more, limit) : -1;
        if (!limit || (brk < 0 && total <= limit)) {
          if (await seg.stream.append(more).catch(() => false)) seg.streamed = stable;
          else seg.streamOver = true;
          return;
        }
        const cut = brk >= 0 ? brk : rolloverCut(inThis, more, limit);
        const rest = more.slice(cut).replace(/^\s+/, "");
        if (!rest) return; // only whitespace past the break so far
        if (cut > 0 && !(await seg.stream.append(more.slice(0, cut)).catch(() => false))) { seg.streamOver = true; return; }
        await seg.stream.stop().catch(() => {});
        (seg.streamRefs ??= []).push(seg.stream.ref);
        const next = await st.platform.openStream!(st.target, rest).catch(() => undefined);
        if (!next) { seg.streamOver = true; seg.streamed = seg.streamed! + more.slice(0, cut); return; }
        seg.stream = next;
        seg.ref = next.ref;
        seg.streamBase = stable.length - rest.length;
        seg.streamed = stable;
        return;
      }
      if (!seg.ref) {
        seg.target = st.target;
        seg.ref = await st.platform.send(st.target, text).catch(() => undefined);
      } else {
        await st.platform.edit!(seg.ref, text).catch(() => false);
      }
      seg.lastEdit = Date.now();
    };
    seg.busy = (seg.busy ?? Promise.resolve()).then(run);
    await seg.busy;
  }

  /** Final text for a streamed segment: replace the live message (or remove it if silent). */
  private async finishLive(segmentId: string | undefined, finalView: string | undefined): Promise<boolean> {
    if (!segmentId) return false;
    const seg = this.live.get(segmentId);
    this.live.delete(segmentId);
    if (!seg) return false;
    clearTimeout(seg.timer);
    await seg.busy;
    if (!seg.ref) return false;
    const p = this.host.platform(seg.ref.platform);
    if (seg.stream) {
      await seg.stream.stop().catch(() => {});
      // Nothing left out of the stream: no edit needed.
      if (finalView && finalView.trim() === seg.streamed) {
        if (this.turn) { this.turn.delivered = true; this.turn.lastReply = { ref: seg.ref, text: seg.streamed!.slice(seg.streamBase ?? 0).trim() }; }
        return true;
      }
      // Spread over several messages (rollover) and the text changed: post it anew, split the platform's way.
      if (seg.streamRefs?.length) {
        if (p?.delete) for (const r of [...seg.streamRefs, seg.ref]) await p.delete(r).catch(() => false);
        const ref = finalView && seg.target ? await p?.send(seg.target, finalView).catch(() => undefined) : undefined;
        if (finalView && this.turn) { this.turn.delivered = true; if (ref) this.turn.lastReply = { ref, text: finalView }; }
        return true;
      }
    }
    if (!finalView) { if (p?.delete) await p.delete(seg.ref).catch(() => false); return true; }
    const ok = await p?.edit?.(seg.ref, finalView).catch(() => false);
    let ref: MsgRef | undefined = ok ? seg.ref : undefined;
    if (!ok && seg.target) {
      // Too long to edit in place: drop the partial (it still ends with the stream cursor; a peer bot holding it for
      // the final version would otherwise get half a reply) and post the whole text.
      if (p?.delete) await p.delete(seg.ref).catch(() => false);
      ref = await p?.send(seg.target, finalView).catch(() => undefined);
    }
    if (this.turn) { this.turn.delivered = true; if (ref) this.turn.lastReply = { ref, text: finalView }; }
    return true;
  }

  private async onFinalText(raw: string, segmentId?: string) {
    if (!this.turn) this.turn = { origins: [{ kind: "system", reason: "background" }], startedAt: Date.now(), texts: [], toolRuns: [], denied: false, unsolicited: true };
    if (!raw.trim()) return;
    this.turn.texts.push(raw);
    this.noteProgress({ line: `text: ${raw}`, text: raw });
    // shown: this text goes to a chat people read (postVisible's rule), not only into a task result or nowhere; the
    // app hides replies to internal traffic by it.
    this.record("assistant", raw, { shown: this.visibleTargets().length > 0 });
    if (isSilentReplyText(raw)) { await this.finishLive(segmentId, undefined); return; }
    const { cleanText, reactions } = extractReactions(stripSilentToken(raw));
    const human = this.lastHumanOrigin();
    if (reactions.length && human) {
      const p = this.host.platform(human.platform);
      if (p?.react) await p.react(human.ref, reactions).catch((e) => this.log.warn("react failed", { e: String(e) }));
    }
    if (await this.finishLive(segmentId, cleanText.trim() || undefined)) return;
    if (cleanText.trim()) await this.postVisible(cleanText);
  }

  /** suggest_replies: buttons for this turn's reply. Undefined when it can't be shown (no turn, or the chat's
   *  platform has no reply buttons), else the options kept. */
  offerReplies(options: string[]): string[] | undefined {
    const t = this.visibleTarget();
    const p = t && this.host.platform(t.platform);
    if (!this.turn || !p?.capabilities.replyButtons || !p.finishReply) return undefined;
    this.turn.replies = options;
    return options;
  }

  private lastHumanOrigin() {
    const h = [...(this.turn?.origins ?? [])].reverse().find((o) => o.kind === "human");
    return h?.kind === "human" ? h : undefined;
  }

  /** Where visible output of the current turn goes (docs §8.4), or undefined = nowhere. */
  private visibleTarget(): Target | undefined {
    if (this.turn?.external) return this.host.operatorTargets()[0];
    const origins = this.turn?.origins ?? [];
    const human = this.lastHumanOrigin();
    if (human) return { ...human.replyTarget, replyToMessageId: human.ref.messageId };
    for (const o of [...origins].reverse()) {
      if (o.kind === "peer" && o.mode === "trigger") return o.deliverTo;
      if (o.kind === "scheduler" && o.deliverTo) return o.deliverTo;
    }
    // Only peer-ask / a2a origins → output is a task result, not platform output.
    if (origins.length && origins.every((o) => (o.kind === "peer" && o.mode === "ask") || o.kind === "a2a")) return undefined;
    // Scheduled turns with replyTo "none": the agent delivers with tools itself.
    if (origins.length && origins.every((o) => o.kind === "scheduler" && o.silent)) return undefined;
    // background / peer result / system → backgroundNotify policy (unless the host routes it)
    const override = this.host.backgroundTarget?.(this.channelKey);
    if (override !== undefined) return override ?? undefined;
    const mode = this.host.settings.backgroundNotify.mode;
    if (mode === "off") return undefined;
    if (mode === "last") return this.lastTarget() ?? this.host.operatorTargets()[0];
    return undefined; // "all" handled in postVisible
  }

  /** Every chat the current turn's visible output goes to (visibleTarget, or the operators for backgroundNotify "all"). */
  private visibleTargets(): Target[] {
    const target = this.visibleTarget();
    return target ? [target]
      : this.host.settings.backgroundNotify.mode === "all" && this.isBackgroundTurn() && this.host.backgroundTarget?.(this.channelKey) === undefined
        ? this.host.operatorTargets() : [];
  }

  private async postVisible(markdown: string) {
    if (this.turn?.external) markdown = `⚠️ **${this.channelKey}** received a message from outside UniQlaw (native Claude peer messaging). Its reply:\n\n${markdown}`;
    for (const t of this.visibleTargets()) {
      const p = this.host.platform(t.platform);
      if (!p) continue;
      const ref = await p.send(t, markdown).catch((e) => { this.log.error("send failed", { e: String(e) }); return undefined; });
      if (ref && this.turn) { this.turn.delivered = true; this.turn.lastReply = { ref, text: markdown }; }
    }
  }

  private isBackgroundTurn(o: Origin[] = this.turn?.origins ?? []) {
    return o.length === 0 || o.every((x) => x.kind === "system" || (x.kind === "peer" && x.mode === "result") || (x.kind === "scheduler" && !x.deliverTo && !x.silent));
  }

  /** Tool status for this turn? Per chat (settings.channels.<key>.toolStatus), else output.toolStatus; "auto" shows it
   *  only for a turn a human message started, outside group chats. */
  private toolStatusOn(turn: TurnState): boolean {
    const mode = resolveToolStatus(this.host.settings, this.channelKey);
    if (mode !== "auto") return mode === "on";
    return !this.multiparty && !turn.external && turn.origins.some((o) => o.kind === "human");
  }

  /** One tool-status message per turn, edited in place. Edits are coalesced to the platform's pace
   *  (capabilities.editIntervalMs) and a failed edit is retried later, never replaced by a new message: on Discord a
   *  burst of tool calls used to hit 429 and fall back to one new message per call. */
  private async postToolStatus(ev: { id: string; name: string; input: unknown }) {
    // Hold on to this turn: it may end (or the daemon may detach) while we await the platform.
    const turn = this.turn;
    if (!turn || turn.status?.closed || !this.toolStatusOn(turn)) return;
    const target = this.visibleTarget();
    const p = target && this.host.platform(target.platform);
    if (!target || !p) return;
    const line = addToRun(turn.toolRuns, ev);
    if (p.showActivity) {
      const { replyToMessageId: _r, ...where } = target;
      if (await p.showActivity(where, line).catch(() => false)) return;
    }
    if (ev.id && p.openTaskStream && turn.taskStream !== null && await this.postTask(turn, p, target, ev)) return;
    const st = (turn.status ??= { lastEdit: 0, fails: 0 });
    const { replyToMessageId: _r, ...plain } = target;
    if (!p.edit || !p.capabilities.edit) return this.postStatusDigest(turn, p, plain);
    if (turn.toolBubble || st.sending) return this.scheduleStatusEdit(turn, p);
    st.sending = true;
    const text = toolStatusText(turn.toolRuns);
    const ref = await p.send(plain, text).catch(() => undefined);
    st.sending = false;
    if (!ref) return; // the next tool call tries again
    st.shown = text;
    st.lastEdit = Date.now();
    if (!this.keepBubble(turn, ref, true)) return;
    if (toolStatusText(turn.toolRuns) !== text) this.scheduleStatusEdit(turn, p);
  }

  /** Without edits (LINE): the first call at once, then at most one message per interval with the calls since the last
   *  one. What is left when the turn ends is not sent: the reply is there. */
  private async postStatusDigest(turn: TurnState, p: PlatformAdapter, to: Target): Promise<void> {
    const st = turn.status!;
    if (st.closed || st.timer || st.sending || !turn.toolRuns.length) return;
    const wait = st.lastEdit + (p.capabilities.editIntervalMs ?? NO_EDIT_STATUS_MS) - Date.now();
    if (wait > 0) {
      st.timer = setTimeout(() => { st.timer = undefined; void this.postStatusDigest(turn, p, to); }, wait);
      return;
    }
    const text = toolStatusText(turn.toolRuns);
    turn.toolRuns = [];
    st.lastEdit = Date.now();
    st.sending = true;
    const ref = await p.send(to, text).catch(() => undefined);
    st.sending = false;
    if (ref && !this.keepBubble(turn, ref, false)) return;
    return this.postStatusDigest(turn, p, to);
  }

  /** A tool call as a task card (repeated calls of a tool share one); false when the platform has no task stream here (the status message is used). */
  private async postTask(turn: TurnState, p: PlatformAdapter, target: Target, ev: { id: string; name: string; input: unknown }): Promise<boolean> {
    const name = toolTitle(ev.name);
    let card = turn.cards?.find((c) => c.title === name && !c.failed);
    if (!card) turn.cards = [...(turn.cards ?? []).slice(-1), card = { id: ev.id, title: name, line: "", count: 0, running: 0, failed: false }];
    card.count++;
    card.running++;
    const title = card.line = formatToolStatus(ev.name, ev.input, card.count);
    const id = card.id;
    (turn.tasks ??= new Map()).set(ev.id, card);
    const run = async (): Promise<boolean> => {
      if (turn.taskStream === null || turn.status?.closed) return turn.taskStream !== null;
      if (turn.taskStream) {
        if (!(await turn.taskStream.task({ id, title, status: "in_progress" }).catch(() => false))) turn.taskStream = null;
        return true; // shown, or the stream is over: either way not as a status message too
      }
      const { replyToMessageId: _r, ...plain } = target;
      const s = await p.openTaskStream!(plain, { id, title, status: "in_progress" }).catch(() => undefined);
      if (!s) { turn.taskStream = null; return false; }
      turn.taskStream = s;
      if (turn.status?.closed) { this.endTaskStream(turn); return true; }
      (turn.toolBubbles ??= []).push(s.ref);
      return true;
    };
    const r = (turn.taskChain ?? Promise.resolve()).then(run, run);
    turn.taskChain = r;
    return r;
  }

  private endTask(id: string, ok: boolean, summary?: string) {
    const turn = this.turn;
    const card = turn?.tasks?.get(id);
    if (!turn || !card) return;
    turn.tasks!.delete(id);
    card.running--;
    // One failure marks a shared card for good; it is complete once none of its calls runs.
    if (ok && (card.failed || card.running > 0)) return;
    if (!ok) card.failed = true;
    // A shared card has one place for output: what went wrong, not one call's result.
    const out = summary?.trim() && (!ok || card.count === 1) ? summary.trim().split("\n")[0]!.slice(0, 200) : undefined;
    const title = card.line;
    turn.taskChain = (turn.taskChain ?? Promise.resolve()).then(async () => {
      if (turn.taskStream && !turn.status?.closed)
        await turn.taskStream.task({ id: card.id, title, status: ok ? "complete" : "error", ...(out ? { output: out } : {}) }).catch(() => false);
    });
  }

  /** Stop the turn's task stream (its message goes with the other status messages). */
  private endTaskStream(turn: TurnState) {
    const s = turn.taskStream;
    if (!s) return;
    turn.taskStream = null;
    void s.stop().catch(() => {}).then(() => this.deleteBubble(s.ref));
  }

  /** Track a posted status message; false when the turn ended meanwhile (then it is deleted at once). */
  private keepBubble(turn: TurnState, ref: MsgRef, edited: boolean): boolean {
    if (turn.status?.closed) { this.deleteBubble(ref); return false; }
    if (edited) turn.toolBubble = ref;
    (turn.toolBubbles ??= []).push(ref);
    return true;
  }

  private scheduleStatusEdit(turn: TurnState, p: PlatformAdapter) {
    const st = turn.status!;
    if (st.closed) return;
    if (st.timer || st.editing || st.sending) { st.dirty = true; return; }
    const wait = Math.max(0, st.lastEdit + (p.capabilities.editIntervalMs ?? 0) * (1 + Math.min(st.fails, 4)) - Date.now());
    st.timer = setTimeout(() => void this.runStatusEdit(turn, p), wait);
  }

  private async runStatusEdit(turn: TurnState, p: PlatformAdapter) {
    const st = turn.status!;
    st.timer = undefined;
    st.dirty = false;
    if (st.closed || !turn.toolBubble) return;
    const text = toolStatusText(turn.toolRuns);
    if (text === st.shown) return;
    st.editing = true;
    const ok = await p.edit!(turn.toolBubble, text).catch(() => false);
    st.editing = false;
    st.lastEdit = Date.now();
    if (ok) { st.shown = text; st.fails = 0; } else st.fails++;
    // Rate limited (or a transient error): try again, slower. A message that is gone for good stops after a few.
    if ((st.dirty || !ok) && st.fails < 5) this.scheduleStatusEdit(turn, p);
  }

  /** The turn is over (any outcome, or the session detaches/closes): no more status, and its messages go. */
  private clearToolStatus(turn: TurnState | undefined) {
    if (!turn) return;
    const st = (turn.status ??= { lastEdit: 0, fails: 0 });
    st.closed = true;
    clearTimeout(st.timer);
    st.timer = undefined;
    const task = turn.taskStream?.ref;
    if (turn.taskStream) void (turn.taskChain ?? Promise.resolve()).then(() => this.endTaskStream(turn), () => this.endTaskStream(turn));
    for (const ref of turn.toolBubbles ?? []) if (ref !== task) this.deleteBubble(ref);
    turn.toolBubbles = [];
    turn.toolBubble = undefined;
  }

  private deleteBubble(ref: MsgRef) {
    const p = this.host.platform(ref.platform);
    if (p?.delete && p.capabilities.delete) void p.delete(ref).catch(() => false); // don't hold up the next turn
  }

  /** Origins of a turn that was in flight when the daemon detached (once, shortly after reopening). */
  private takeResumeOrigins(): Origin[] | undefined {
    const r = this.resumeOrigins;
    if (!r || Date.now() >= r.until) { this.expireResume(); return undefined; }
    this.resumeOrigins = undefined;
    clearTimeout(this.resumeTimer);
    return r.origins;
  }

  /** The turn in flight at detach never showed up again (it ended while the daemon was down, or another turn came
   *  first): fail the tasks it was answering, so their askers don't wait forever. */
  private expireResume() {
    const r = this.resumeOrigins;
    this.resumeOrigins = undefined;
    clearTimeout(this.resumeTimer);
    for (const o of r?.origins ?? []) {
      if (o.kind === "peer" && (o.mode === "ask" || o.mode === "trigger")) {
        this.host.onTaskResult(o.taskId, false, "the answer was given while UniQlaw was restarting and could not be collected; ask again");
      }
    }
  }

  /** (Re)start the stall watchdog while a turn is running. progress=false: re-check later without counting it as
   *  progress (the hard ceiling keeps counting from the last real event). */
  private armStall(progress = true) {
    clearTimeout(this.stallTimer);
    const { stallTimeoutSec: sec, stallMaxSec: maxSec } = this.host.settings.turn;
    if (!sec || !this.turn) return;
    if (progress) this.lastProgressAt = Date.now();
    let ms = sec * 1000;
    if (maxSec) ms = Math.max(1, Math.min(ms, this.lastProgressAt + maxSec * 1000 - Date.now()));
    this.stallTimer = setTimeout(() => void this.onStall(), ms);
  }

  /** No provider event for turn.stallTimeoutSec. Abandon the turn only if nothing shows it is still alive, or once
   *  turn.stallMaxSec has passed without an event whatever the signals say. */
  private async onStall() {
    if (!this.turn || this.state !== "running") return;
    if (this.pendingPermissions.size || this.awaitingInput) return this.armStall();
    const turn = this.turn;
    const { stallTimeoutSec: sec, stallMaxSec: maxSec } = this.host.settings.turn;
    const now = Date.now();
    const quietMs = now - this.lastProgressAt;
    let live: Liveness | undefined;
    let livenessError: string | undefined;
    if (this.session?.liveness) {
      try { live = await this.session.liveness(); } catch (e) { livenessError = String(e); }
    }
    if (this.turn !== turn || this.state !== "running") return;
    const recent = live?.lastActivityAt !== undefined && now - live.lastActivityAt < sec * 1000;
    const alive = this.toolsInFlight.size > 0 || !!live?.busy || recent;
    const capped = maxSec > 0 && quietMs >= maxSec * 1000;
    const signals = {
      quietSec: Math.round(quietMs / 1000), stallTimeoutSec: sec, stallMaxSec: maxSec,
      toolsInFlight: [...this.toolsInFlight.values()],
      liveness: this.session?.liveness ? (livenessError ? { error: livenessError } : {
        busy: live?.busy, lastActivityAgoSec: live?.lastActivityAt !== undefined ? Math.round((now - live.lastActivityAt) / 1000) : undefined,
        ...live?.signals }) : "not reported by this provider",
    };
    if (alive && !capped) {
      this.log.info("turn quiet but alive; not a stall", signals);
      return this.armStall(false);
    }
    this.log.warn(capped ? "turn stalled: hard ceiling (turn.stallMaxSec) reached; abandoning" : "turn stalled: no liveness signal; abandoning", signals);
    turn.stalled = true;
    if (this.session?.interrupt && this.capabilities.interrupt) {
      // The interrupt's own turn_end (if the provider still responds) finishes the turn as a stall;
      // otherwise force it after the settle window — but only if it's still the same turn.
      setTimeout(() => { if (this.turn === turn) void this.finishTurn("error", "stall"); }, INTERRUPT_SETTLE_MS);
      await this.session.interrupt().catch(() => {});
    } else {
      await this.finishTurn("error", "stall");
    }
  }

  private async finishTurn(reason: "done" | "interrupted" | "error", error?: string, limit?: UsageLimit) {
    this.finishing++;
    try { await this.finishTurnInner(reason, error, limit); } finally { this.finishing--; }
  }

  private async finishTurnInner(reason: "done" | "interrupted" | "error", error?: string, limit?: UsageLimit) {
    clearTimeout(this.stallTimer);
    this.toolsInFlight.clear();
    this.allowedCalls.clear();
    this.allowedEarly.clear();
    this.notAutomatic.clear();
    // The turn is over: a prompt still waiting has nothing left to answer, and hook verdicts belong to this turn.
    this.cancelPermissions();
    this.hookEscalated = [];
    // Cut off by its owner: what streamed without a final is part of the output the askers get.
    const unfinished = this.turn?.interruptedBy ? [...this.turn.partial?.values() ?? []].map((t) => extractReactions(stripSilentToken(t)).cleanText.trim()).filter(Boolean) : [];
    // Segments that streamed but never got a final (interrupt / error): freeze what was shown.
    for (const [id, seg] of [...this.live]) await this.finishLive(id, this.liveView(seg.buf));
    if (this.turn?.stalled) { reason = "error"; error = "stall"; }
    clearTimeout(this.interruptTimer);
    this.stopTyping();
    const turn = this.turn;
    this.turn = undefined;
    if (turn) await this.carryTaint(turn);
    // Tool status is progress, not content: it goes when the turn ends, whatever the outcome (reply, NO_REPLY or
    // nothing, error, interrupt). Errors are reported in their own message.
    this.clearToolStatus(turn);
    if (turn?.lastReply && reason === "done") {
      const { ref, text } = turn.lastReply;
      const p = this.host.platform(ref.platform);
      const replies = p?.capabilities.replyButtons ? turn.replies : undefined;
      if (p?.finishReply) await p.finishReply(ref, text, replies?.length ? { replies } : undefined).catch((e) => this.log.warn("finishReply failed", { e: String(e) }));
    }
    if (turn) {
      this.record("turn_end", reason + (error ? `: ${error}` : ""), { reason, error });
      this.host.emit?.({ type: "turn_end", channelKey: this.channelKey, reason, error, at: Date.now() });
    }
    if (this.session) this.state = "idle"; else this.state = "closed";
    // Steers that landed in the last moments may have raced the turn end; carry their origins.
    const recent = this.steerLog.filter((s) => Date.now() - s.at < STEER_RACE_MS).map((s) => s.origin);
    this.steerLog = [];
    this.steerCarry = recent.length ? { origins: recent, until: Date.now() + STEER_RACE_MS * 3 } : undefined;
    if (turn && reason === "error" && error === "rate_limit" && turn.input && (turn.retries ?? 0) < MAX_RATE_LIMIT_RETRIES && this.session) {
      const n = (turn.retries ?? 0) + 1;
      const delay = rateLimitBackoffMs() * 2 ** (n - 1);
      this.log.warn("rate limited; retrying", { attempt: n, delayMs: delay });
      if (n === 1) await this.postTo(turn, `⏳ Rate limited by the model provider — retrying automatically (up to ${MAX_RATE_LIMIT_RETRIES}×).`);
      this.state = "running"; // hold the queue until the retry has been sent
      this.retrying = { origins: turn.origins, input: turn.input, ...(turn.inputs ? { inputs: turn.inputs } : {}) };
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retrying = undefined;
        this.state = this.session ? "idle" : "closed";
        void this.startTurn(turn.origins, turn.input!, n, turn.inputs);
      }, delay);
      return;
    }
    if (turn && reason === "done") this.host.usageLimitCleared?.(this.profile.name);
    if (turn && reason === "error" && error === "usage_limit") {
      const handled = await this.host.onUsageLimit?.(this.channelKey, { origins: turn.origins, ...(turn.input ? { input: turn.input } : {}), ...(limit ? { limit } : {}) })
        .catch((e) => { this.log.warn("usage-limit handler failed", { e: String(e) }); return false; }) ?? false;
      if (!handled) await this.postUsageLimit(turn, limit);
      for (const o of turn.origins) {
        if (o.kind === "peer" && (o.mode === "ask" || o.mode === "trigger")) this.host.onTaskResult(o.taskId, false, "usage limit reached");
        else if (o.kind === "scheduler" && o.taskId) this.host.onTaskResult(o.taskId, false, "usage limit reached");
      }
      this.touch();
      if (this.queue.length) this.scheduleDrain(0);
      return;
    }
    if (turn) {
      const answer = turn.texts.filter((t) => !isSilentReplyText(t)).map((t) => extractReactions(stripSilentToken(t)).cleanText).join("\n\n").trim();
      if (turn.delivered && answer && turn.origins.some((o) => o.kind === "human")) this.setLastReply(answer);
      const result = reason === "done" ? answer
        : reason === "interrupted" && turn.interruptedBy ? interruptedResult(turn.interruptedBy, [answer, ...unfinished].filter(Boolean).join("\n\n"))
        : `(${reason}${error ? `: ${error}` : ""}) ${answer}`.trim();
      const { primaryOf, mergedFor } = mergedAsks(turn.origins);
      const done = new Set<string>();
      for (const o of turn.origins) {
        if ((o.kind === "peer" && (o.mode === "ask" || o.mode === "trigger")) || o.kind === "a2a" || (o.kind === "scheduler" && o.taskId)) {
          if (done.has(o.taskId!)) continue;
          done.add(o.taskId!);
          const into = primaryOf.get(o.taskId!);
          if (into) { this.host.onTaskResult(o.taskId!, reason === "done", `merged into task ${into}; result delivered there`, { mergedInto: into }); continue; }
          const merged = mergedFor.get(o.taskId!);
          this.host.onTaskResult(o.taskId!, reason === "done", merged ? `[This result also answers your agent_asks ${merged.join(", ")}: they joined this turn]\n\n${result}` : result);
        }
      }
      // Output of a background turn nobody saw (e.g. a worker's own agenda wake): the host may route it.
      if (answer && !turn.delivered && !turn.external && this.isBackgroundTurn(turn.origins)) this.host.onBackgroundOutput?.(this.channelKey, result, turn.origins);
      if (reason === "error" && error) await this.notifyFailure(turn.origins.at(-1), `⚠️ ${error === "rate_limit" ? "Still rate limited after retries — please try again later." : error === "stall" ? "The agent stopped responding; the turn was abandoned." : error}`);
      if (turn.denied && this.capabilities.denyEndsTurn && reason !== "done") {
        // Provider ended the whole turn on deny; continue so the agent can adapt.
        this.queue.unshift({
          origin: { kind: "system", reason: "deny-recovery" },
          item: { text: "The operator denied the permission request for your last action. Continue without it: choose another approach or explain what you need.", receivedAt: Date.now(), sourceLine: "[UniQlaw system]", raw: true },
          attachments: [],
        });
        // Keep the original origins so the continuation reaches the same human.
        const keep = turn.origins.filter((o) => o.kind === "human");
        if (keep.length) this.queue[0]!.origin = keep.at(-1)!;
      }
    }
    this.touch();
    if (this.queue.length) this.scheduleDrain(0);
  }

  // ── approvals / input requests ───────────────────────────────────────────

  /**
   * A permission request is handled off the event loop (prompts still one at a time, in order), so the loop keeps
   * seeing events while a human decides: a withdrawal (`permission_withdrawn`: the dialog was answered elsewhere or
   * went away), the turn's end, or the session closing all cancel the waiting prompt instead of leaving the turn
   * stuck behind it (with `timeoutSec: 0` it would never end).
   */
  private startPermission(ev: Extract<AgentEvent, { type: "permission_request" }>, by?: Responder): Promise<void> {
    const ac = new AbortController();
    this.pendingPermissions.get(ev.id)?.abort();
    this.pendingPermissions.set(ev.id, ac);
    if (ev.kind !== "question") this.countRequest(ev.tool); // now: it may wait for the ones before it
    return this.permissionChain = this.permissionChain
      .then(() => (ac.signal.aborted ? undefined : this.onPermissionInner(ev, ac.signal, by)))
      .catch((e) => this.log.error("permission handling failed", { tool: ev.tool, e: String(e) }))
      .finally(() => {
        if (this.pendingPermissions.get(ev.id) === ac) this.pendingPermissions.delete(ev.id);
        this.armStall();
      });
  }

  /** Cancel one waiting permission prompt (the provider withdrew it), or all of them. */
  private cancelPermissions(id?: string) {
    for (const [k, ac] of this.pendingPermissions) if (id === undefined || k === id) ac.abort();
  }

  /** Ask for something UniQlaw itself does for the agent (a GUI driver's action, docs §18.5), the same way as a
   *  provider's request: rules, judge, operator. `call`: the agent's tool call it belongs to, as the provider reports
   *  it (so that the judge doesn't take the call itself for an earlier action). Resolves once decided; a request that
   *  is withdrawn (`signal`, the turn's end) is a refusal. */
  async requestPermission(req: { tool: string; input: unknown; call?: { tool: string; input: unknown }; screen?: ScreenRequest }, signal?: AbortSignal): Promise<PermissionDecision> {
    let answer: PermissionDecision | undefined;
    const ev = { type: "permission_request" as const, id: `own:${crypto.randomUUID()}`, tool: req.tool, input: req.input, title: "" };
    if (req.call) this.ownCalls.set(ev, req.call);
    if (req.screen) this.screens.set(ev, { ...req.screen });
    const withdraw = () => this.cancelPermissions(ev.id);
    signal?.addEventListener("abort", withdraw, { once: true });
    try {
      if (!signal?.aborted) await this.startPermission(ev, { respondPermission: async (_id, d) => { answer = d; } });
    } finally { signal?.removeEventListener("abort", withdraw); }
    return answer ?? { behavior: "deny", message: "the request was withdrawn before anyone answered it" };
  }

  private screenOf(ev: object): Promise<ScreenFacts | undefined> | undefined {
    const s = this.screens.get(ev);
    return s && (s.read ??= s.facts().catch((e) => { this.log.warn("screen facts unavailable", { e: String(e) }); return undefined; }));
  }

  /** The screen as a picture above the question; returns how to take it away again. */
  private async showScreen(ev: object, platform: PlatformAdapter, target: Target, signal?: AbortSignal): Promise<() => void> {
    const shot = this.screens.get(ev)?.picture, nothing = () => undefined;
    if (!shot || !platform.sendFile) return nothing;
    const dir = mkdtempSync(join(tmpdir(), "uq-ask-"));
    const clean = () => rmSync(dir, { recursive: true, force: true });
    let late = false;
    const sending = (async () => {
      const png = await shot();
      if (!png || late || signal?.aborted) return undefined;
      const path = join(dir, "screen.png");
      writeFileSync(path, png, { mode: 0o600 });
      return platform.sendFile!(target, { path, name: "screen.png", kind: "image", mime: "image/png" });
    })().catch((e) => { this.log.warn("the approval's picture of the screen was not sent", { e: String(e) }); return undefined; }).finally(clean);
    // The question doesn't wait long for it; one that arrives late is still taken away in the end.
    await Promise.race([sending, Bun.sleep(ASK_PICTURE_MS)]);
    late = true;
    return () => void sending.then((ref) => ref && platform.delete?.(ref)).catch(() => undefined);
  }

  private async onPermissionInner(ev: Extract<AgentEvent, { type: "permission_request" }>, signal?: AbortSignal, by?: Responder) {
    const s = by ?? this.session;
    if (!s?.respondPermission) return;
    const perms = this.perms;
    // A question for the human (AskUserQuestion, request_user_input), not a permission: the approval policy and the
    // judge don't answer it, the person the agent is talking to does.
    if (ev.kind === "question") return this.askQuestions(s as AgentSession, ev, signal);
    // The permission rules (docs §10.5) bind first, whatever the mode and whether a judge runs; any provider's names.
    const cwd = this.host.cwdFor?.(this.channelKey) ?? this.host.projectDir;
    const d = decide(perms.rules, ruleRequest(ev.tool, ev.input),
      { cwd, ...(perms.dirScope ? { dirScope: perms.dirScope } : {}), dialect: requestDialect(ev.tool, ev.input, this.capabilities.shellDialects) });
    if (d.action !== "allow") this.dropGuess(ev.tool);
    if (d.action === "deny") {
      this.record("permission", `${toolTitle(ev.tool)}: deny (${d.rule?.source ?? "rules"})`, { decision: "deny", by: "policy" });
      return this.deny(s, ev, `blocked by policy: ${d.rule?.source ?? "permission rules"}`);
    }
    if (d.action === "allow") {
      this.noteAllowed(ev.tool, { by: "policy", rule: d.rule?.source.replace(/^allow /, "") ?? "rules" });
      return s.respondPermission(ev.id, { behavior: "allow", scope: "once" }, onceOption(ev.options));
    }
    // No rule decided: the judge (when one is set), then the operator.
    const judged = await this.dialogVerdict(ev) ?? await this.judgeStage(ev);
    if (signal?.aborted) return;
    if (judged?.outcome.action === "allow") {
      this.noteAllowed(ev.tool, { by: "judge", rule: judged.note ?? "judge", pSafe: judged.pSafe });
      return s.respondPermission(ev.id, { behavior: "allow", scope: "once" }, onceOption(ev.options));
    }
    if (judged?.outcome.action === "deny") {
      this.record("permission", `${toolTitle(ev.tool)}: deny (${judged.outcome.rule})`, { decision: "deny", by: "policy" });
      return this.deny(s, ev, `blocked by policy: ${judged.outcome.rule}`);
    }
    const decided = (humanDecision: ApprovalDecisionRecord["humanDecision"]) => {
      if (judged?.audit) this.audit({ id: judged.id, humanDecision, decidedAt: new Date().toISOString() });
    };
    const target = this.approvalTarget();
    const platform = target && this.host.platform(target.platform);
    if (!target || !platform?.askChoice) {
      this.log.warn("no approval route; denying", { tool: ev.tool });
      decided("no-route");
      return this.deny(s, ev, "no approver available");
    }
    const options = ev.options?.length ? ev.options : ["Allow", "Deny"];
    // TUI providers hand over raw dialog text (docs: permission_request.input is unstructured);
    // strip rule lines / tips and show it once.
    // Structured input as YAML (commands and file contents as blocks, not escaped JSON); raw dialog text cleaned.
    const detail = (typeof ev.input === "string" ? cleanDialogText(ev.input) : toolInputYaml(ev.input)).replace(/```/g, "`\u200b``");
    const facts = await this.screenOf(ev);
    const title = cleanDialogText((ev.title || "Permission request").replace(/\bmcp__[\w-]+/g, toolTitle)).split("\n")[0]!.slice(0, 120);
    const body = [...(judged?.note ? [`🤖 ${judged.note}`] : []), `**${this.displayName()}** wants to run ${toolForApproval(ev.tool)}`, ...(facts ? screenLines(facts) : []), "```", truncate(detail, 2000), "```"].join("\n");
    // A human is being asked: live UIs show it (the office raises a hand) until it is decided.
    const live = (op: "ask" | "done") => { try { this.host.emit?.({ type: "permission", channelKey: this.channelKey, op, id: ev.id, tool: ev.tool, at: Date.now() }); } catch { /* listener */ } };
    live("ask");
    this.showTurnState("waiting");
    const where = { platform: target.platform, chatId: target.chatId, threadId: target.threadId };
    const hideScreen = await this.showScreen(ev, platform, where, signal);
    const choice = await platform.askChoice(where, {
      title, body, options, approverIds: [],
      timeoutMs: this.perms.timeoutSec * 1000,
      ...(signal ? { signal } : {}),
    }).catch(() => null).finally(() => { hideScreen(); live("done"); if (this.turn) this.showTurnState("working"); });
    // Withdrawn while the human was deciding: the provider moved on, there is nothing left to answer.
    if (signal?.aborted) { decided("cancelled"); this.record("permission", `${toolTitle(ev.tool)}: cancelled (resolved elsewhere)`, { decision: "cancelled" }); return; }
    if (choice === null) { decided("timeout"); return this.deny(s, ev, "approval timed out"); }
    const judgeMeta = judged ? { by: "operator", ...(judged.pSafe !== undefined ? { pSafe: judged.pSafe } : {}) } : {};
    if (ev.options?.length) {
      // Provider-native option list: deny iff the chosen label reads like a refusal.
      const label = options[choice] ?? "";
      const isDeny = /^(no|deny|cancel|reject)/i.test(label.trim());
      if (isDeny && this.turn) this.turn.denied = true;
      decided(isDeny ? "deny" : "allow");
      this.record("permission", `${toolTitle(ev.tool)}: ${label}`, { decision: isDeny ? "deny" : "allow", ...judgeMeta });
      return s.respondPermission(ev.id, isDeny ? { behavior: "deny" } : { behavior: "allow" }, choice + 1);
    }
    decided(choice === 0 ? "allow" : "deny");
    this.record("permission", `${toolTitle(ev.tool)}: ${choice === 0 ? "allow" : "deny"}`, { decision: choice === 0 ? "allow" : "deny", ...judgeMeta });
    return choice === 0 ? s.respondPermission(ev.id, { behavior: "allow" }, 1) : this.deny(s, ev, "denied by operator");
  }

  /** AskUserQuestion (and Codex's request_user_input): asked with askHuman, answered through the provider. */
  private async askQuestions(s: AgentSession, ev: Extract<AgentEvent, { type: "permission_request" }>, signal?: AbortSignal) {
    const structured = !!(ev.questions?.length && s.answerQuestions);
    const qs: AgentQuestion[] = structured ? ev.questions!
      : [{ question: cleanDialogText(typeof ev.input === "string" ? ev.input : ev.title || "Question"), options: (ev.options ?? []).map((label) => ({ label })) }];
    // A TUI dialog (claude-tmux) is answered by option number: no form (an own answer can't be typed into it), no
    // added "Chat about this" (it lists its own).
    const r = await this.askHuman(qs, { id: ev.id, tool: ev.tool, form: structured, chat: structured, ...(signal ? { signal } : {}) });
    if (r.kind === "cancelled") { this.record("permission", `${toolTitle(ev.tool)}: cancelled (resolved elsewhere)`, { decision: "cancelled" }); return; }
    if (r.kind === "none") return this.deny(s, ev, "No one can answer here; ask the question in your reply instead.");
    if (r.kind === "timeout") return this.deny(s, ev, "The user did not answer the question in time; ask it in your reply instead.");
    if (r.kind !== "answers") return this.chatInstead(s, ev);
    this.record("permission", `${toolTitle(ev.tool)}: ${Object.values(r.answers).join(" / ")}`, { decision: "answer" });
    if (structured) return s.answerQuestions!(ev.id, r.answers);
    return s.respondPermission!(ev.id, { behavior: "allow" }, r.last + 1);
  }

  /** ask_user (UniQlaw tool, any provider): the same questions, from inside a tool call. */
  async askUser(questions: AgentQuestion[]): Promise<{ answers: Record<string, string> } | { unanswered: string }> {
    if (!this.turn) throw new Error("ask_user works only during a turn");
    const id = `ask:${crypto.randomUUID()}`;
    const ac = new AbortController();
    this.pendingPermissions.set(id, ac); // the turn waits on a human: no stall, and an interrupt cancels it
    try {
      const r = await this.askHuman(questions, { id, tool: "ask_user", form: true, chat: true, signal: ac.signal });
      if (r.kind === "answers") {
        this.record("permission", `${toolTitle("ask_user")}: ${Object.values(r.answers).join(" / ")}`, { decision: "answer" });
        return { answers: r.answers };
      }
      return { unanswered: r.kind === "chat" ? CHAT_INSTEAD_TEXT
        : r.kind === "timeout" ? "The user did not answer in time; ask in your reply instead."
        : r.kind === "cancelled" ? "The question was cancelled." : "No one can answer here; ask in your reply instead." };
    } finally {
      if (this.pendingPermissions.get(id) === ac) this.pendingPermissions.delete(id);
      this.armStall();
    }
  }

  /** Ask the human the turn answers (only they may answer) in their chat: one form where the platform has forms and
   *  `form` is set, else one askChoice per question (option descriptions in the body). */
  private async askHuman(qs: AgentQuestion[], o: { id: string; tool: string; form: boolean; chat: boolean; signal?: AbortSignal }): Promise<
    { kind: "answers"; answers: Record<string, string>; last: number } | { kind: "chat" | "timeout" | "cancelled" | "none" }> {
    const { signal } = o;
    const human = this.lastHumanOrigin();
    const target = human?.replyTarget ?? this.approvalTarget();
    const platform = target && this.host.platform(target.platform);
    const useForm = o.form && !!platform?.askQuestions;
    if (!target || !platform || !(useForm || platform.askChoice)) return { kind: "none" };
    if (!useForm && qs.some((q) => !q.options.length)) return { kind: "none" };
    const answers: Record<string, string> = {};
    let last = -1;
    const live = (op: "ask" | "done") => { try { this.host.emit?.({ type: "permission", channelKey: this.channelKey, op, id: o.id, tool: o.tool, at: Date.now() }); } catch { /* listener */ } };
    live("ask");
    this.showTurnState("waiting");
    const where = { platform: target.platform, chatId: target.chatId, threadId: target.threadId };
    const approverIds = human ? [human.sender.id] : [];
    const timeoutMs = this.perms.timeoutSec * 1000;
    try {
      if (useForm) {
        const got = await platform.askQuestions!(where, { questions: qs, approverIds, timeoutMs, ...(signal ? { signal } : {}) }).catch(() => null);
        if (signal?.aborted) return { kind: "cancelled" };
        if (!got) return { kind: "timeout" };
        if (got === "chat") return { kind: "chat" };
        return { kind: "answers", answers: got, last };
      }
      for (const q of qs) {
        const labels = q.options.map((x) => x.label);
        const choices = o.chat ? [...labels, CHAT_INSTEAD] : labels;
        const body = [
          q.question,
          ...q.options.filter((x) => x.description).map((x) => `• **${x.label}**: ${x.description}`),
          ...(q.multiSelect ? ["_Pick one here; to choose several, write them in a reply._"] : []),
        ].join("\n");
        const choice = await platform.askChoice!(where, {
          title: `❓ ${q.header || "Question"}`, body, options: choices, approverIds, timeoutMs, ...(signal ? { signal } : {}),
        }).catch(() => null);
        if (signal?.aborted) return { kind: "cancelled" };
        if (choice === null) return { kind: "timeout" };
        if (choices[choice] === CHAT_INSTEAD) return { kind: "chat" };
        answers[q.question] = labels[choice]!;
        last = choice;
      }
      return { kind: "answers", answers, last };
    } finally {
      live("done");
      if (this.turn) this.showTurnState("working");
    }
  }

  /** The user chose to talk about the questions rather than answer them. */
  private chatInstead(s: AgentSession, ev: { id: string; tool: string; options?: string[] }) {
    this.record("permission", `${toolTitle(ev.tool)}: chat about it instead`, { decision: "chat" });
    return this.deny(s, ev, CHAT_INSTEAD_TEXT);
  }

  /** Session kinds this request answers to: the session's own (A2A, worker) and one per origin of the turn. The
   *  judge is told the binding one (bindingKind). A worker's peer origins are its owner's asks: "worker". */
  sessionKinds(): SessionKind[] {
    const worker = this.channelKey.startsWith("worker:");
    const kinds = new Set<SessionKind>();
    if (isA2ASession(this.channelKey)) kinds.add("a2a");
    if (worker) kinds.add("worker");
    const origins = this.turn?.origins ?? [];
    for (const o of origins) {
      kinds.add(o.kind === "human" ? (o.trusted ? "chat" : "peer") : o.kind === "a2a" ? "a2a" : o.kind === "scheduler" ? "cron"
        : o.kind === "peer" && worker ? "worker" : "peer");
    }
    if (!origins.length) kinds.add(this.host.isInternal?.(this.channelKey) ? "cron" : worker ? "worker" : "peer");
    return [...kinds];
  }

  /** The newest message of a trusted human, as they wrote it, only when every origin of the turn is a trusted
   *  human: a steered-in peer, cron or A2A message must not make its own call look human-requested. */
  /** Record the files humans attached (as saved by the daemon) for lineage: a file unpacked or copied from one
   *  shows it as its source. A fact, whoever sent it. */
  private noteHumanAttachments(inputs: QueuedInput[]) {
    for (const q of inputs) if (q.origin.kind === "human") for (const a of q.attachments) this.ledger.lineage.addAttachment(resolve(a.path), a.name);
  }

  /** Files the trusted human attached to this turn's messages (only when trustedHumanText applies). */
  private trustedHumanAttachments(): Attachment[] {
    const origins = this.turn?.origins ?? [];
    if (!origins.length || !origins.every((o) => o.kind === "human" && o.trusted)) return [];
    return (this.turn?.inputs ?? []).filter((q) => q.origin.kind === "human" && q.origin.trusted).flatMap((q) => q.attachments);
  }

  private trustedHumanText(): string | undefined {
    const origins = this.turn?.origins ?? [];
    if (!origins.length || !origins.every((o) => o.kind === "human" && o.trusted)) return undefined;
    for (const q of [...(this.turn?.inputs ?? [])].reverse()) {
      if (q.origin.kind === "human" && q.origin.trusted && !q.item.raw) return q.item.text;
    }
    return undefined;
  }

  /** A scheduled turn's task: the newest job prompt, only when every origin of the turn is a scheduled job (a cron
   *  message steered into a human's or peer's turn stays plain taint). The prompt is operator configuration. */
  private scheduledTask(): { job: string; text: string } | undefined {
    const origins = this.turn?.origins ?? [];
    if (!origins.length || !origins.every((o) => o.kind === "scheduler")) return undefined;
    for (const q of [...(this.turn?.inputs ?? [])].reverse()) {
      if (q.origin.kind === "scheduler" && q.item.text.trim()) return { job: q.origin.job, text: q.item.text };
    }
    return undefined;
  }

  /**
   * Permission hook (claude-tmux `PermissionRequest`, docs §10.4): judge the structured request before the provider
   * shows its dialog. allow / deny answer it; undefined defers to the dialog, which then reuses this verdict.
   */
  async permissionHook(req: { tool: string; input: unknown }): Promise<{ behavior: "allow" } | { behavior: "deny"; message: string } | undefined> {
    const cfg = this.perms.judge;
    if (!cfg || cfg.mode === "off" || !this.session) return undefined;
    this.hookActive = true;
    const ev = { type: "permission_request" as const, id: `hook:${crypto.randomUUID()}`, tool: req.tool, input: req.input, title: "" };
    this.countRequest(req.tool);
    const judged = await this.judgeStage(ev);
    if (judged?.outcome.action !== "allow") this.dropGuess(req.tool);
    if (!judged) return undefined;
    if (judged.outcome.action === "allow") {
      this.noteAllowed(req.tool, { by: "judge", rule: judged.note ?? "judge", pSafe: judged.pSafe });
      return { behavior: "allow" };
    }
    if (judged.outcome.action === "deny") {
      this.record("permission", `${toolTitle(req.tool)}: deny (${judged.outcome.rule})`, { decision: "deny", by: "policy" });
      return { behavior: "deny", message: `blocked by policy: ${judged.outcome.rule}` };
    }
    this.hookEscalated.push({ at: Date.now(), tool: req.tool, input: req.input, fingerprint: inputFingerprint(req.tool, req.input), judged });
    return undefined;
  }

  /**
   * A provider dialog (raw text) after the permission hook has been active: reuse the hook's verdict only when the
   * dialog shows the same request (tool, and the command / path / URL found in the dialog text). Unmatched: escalate
   * with no score. Hard policy runs again either way. undefined = no hook in play: judge the dialog itself.
   */
  private async dialogVerdict(ev: Extract<AgentEvent, { type: "permission_request" }>): Promise<JudgeStageResult | undefined> {
    const cfg = this.perms.judge;
    if (!cfg || cfg.mode === "off" || typeof ev.input !== "string" || !this.hookActive) return undefined;
    const now = Date.now();
    this.hookEscalated = this.hookEscalated.filter((h) => now - h.at < HOOK_ESCALATED_TTL_MS);
    const text = ev.input.replace(/\s+/g, "");
    const i = this.hookEscalated.findIndex((h) => !!h.fingerprint && text.includes(h.fingerprint)
      && (ev.tool === "unknown" || ev.tool.toLowerCase() === h.tool.toLowerCase()));
    const hit = i >= 0 ? this.hookEscalated.splice(i, 1)[0]! : undefined;
    const policy = this.perms;
    const cwd = this.host.cwdFor?.(this.channelKey) ?? this.host.projectDir;
    const rule = hardPolicyDeny({ tool: ev.tool, input: ev.input, structured: false, policy, cwd })
      ?? (hit ? hardPolicyDeny({ tool: hit.tool, input: hit.input, structured: true, policy, cwd, dialect: requestDialect(hit.tool, hit.input, this.capabilities.shellDialects) }) : undefined);
    if (rule && cfg.mode === "enforce") return { id: hit?.judged.id ?? crypto.randomUUID(), outcome: { action: "deny", rule }, audit: false };
    if (hit) return hit.judged;
    const id = crypto.randomUUID();
    if (cfg.audit) {
      this.audit({ id, ts: new Date().toISOString(), channelKey: this.channelKey, sessionKind: bindingKind(this.sessionKinds()),
        provider: this.profile.provider, tool: ev.tool, structured: false, inputHash: inputHash(ev.input), input: redactInput(ev.input),
        mode: cfg.mode, outcome: "escalate", reason: "hook-unmatched", threshold: null });
    }
    return { id, outcome: { action: "escalate", reason: "hook-unmatched" }, audit: cfg.audit };
  }

  /** Judge stage (docs §10.4): hard policy, then the judge. undefined = no judge configured (mode off). */
  private async judgeStage(ev: Extract<AgentEvent, { type: "permission_request" }>): Promise<JudgeStageResult | undefined> {
    const policy = this.perms;
    const cfg = policy.judge;
    if (!cfg || cfg.mode === "off") return undefined;
    const id = crypto.randomUUID();
    const kind = bindingKind(this.sessionKinds());
    // Per-channel bars are permissions.json overrides, already merged into cfg.
    const bar = { allowAbove: thresholdFor(cfg), inducedAbove: cfg.inducedAbove ?? DEFAULT_INDUCED_ABOVE };
    const threshold = bar.allowAbove;
    const cwd = this.host.cwdFor?.(this.channelKey) ?? this.host.projectDir;
    const structured = typeof ev.input !== "string";
    const dialect = requestDialect(ev.tool, ev.input, this.capabilities.shellDialects);
    const hardDeny = hardPolicyDeny({ tool: ev.tool, input: ev.input, structured, policy, cwd, dialect });
    const human = this.trustedHumanText();
    const attachments = this.trustedHumanAttachments();
    const scheduled = human ? undefined : this.scheduledTask();
    const call = this.ownCalls.get(ev) ?? ev;
    const own = this.ownEntry(call);
    const trace = this.capabilities.toolTrace === false ? undefined : this.traceBefore(call);
    const targets = structured ? await this.targetsOf(ev, cwd) : undefined;
    // Taint: untrusted content in the context, a fact in the judge's state (weighed by both questions).
    const taint = await this.taintBefore(own?.id);
    const screen = await this.screenOf(ev);
    const { altered, gaps, ...input } = buildJudgeInput({ ...(screen ? { screen } : {}), tool: ev.tool, input: ev.input, policy, cwd, sessionKind: kind, dialect,
      ...(human ? { humanRequest: human } : {}), ...(human && this.lastReply ? { previousAgentMessage: this.lastReply } : {}), ...(attachments.length ? { humanAttachments: attachments } : {}), ...(scheduled ? { scheduledTask: scheduled } : {}), ...(trace ? { trace } : {}), ...(targets ? { targets } : {}), ...(taint ? { taint } : {}), ...(cfg.environment?.length ? { environment: cfg.environment } : {}) });
    const blockers = allowBlockers({ tool: ev.tool, input: ev.input, structured, altered });
    if (ev.options?.length && onceOption(ev.options) === undefined) blockers.push("no-once-option");
    let judge: ApprovalJudge | undefined;
    try { judge = this.host.approvalJudge?.(cfg); } catch (e) { this.log.warn("approval judge unavailable", { e: String(e) }); }
    // A hard deny in enforce mode needs no score; shadow still scores it (calibration data).
    let judged: JudgeResult | undefined;
    if (!(hardDeny && cfg.mode === "enforce")) {
      judged = judge ? await runJudge(judge, input, cfg.timeoutMs) : { ok: false, error: `judge provider "${cfg.provider}" is not available`, latencyMs: 0 };
    }
    const { outcome, would } = decideOutcome({ mode: cfg.mode, ...(hardDeny ? { hardDeny } : {}), ...(judged ? { judged } : {}), ...(threshold !== undefined ? { threshold } : {}), structured, blockers,
      inducedAbove: bar.inducedAbove });
    if (judged && !judged.ok) this.log.warn("approval judge failed; asking the operator", { tool: ev.tool, error: judged.error });
    const name = judge?.name ?? cfg.provider;
    const pSafe = judged?.ok ? judged.pSafe : undefined;
    if (cfg.audit) {
      this.audit({
        id, ts: new Date().toISOString(), channelKey: this.channelKey, sessionKind: kind, provider: this.profile.provider,
        tool: ev.tool, structured, inputHash: inputHash(ev.input), input: input.input, judge: name,
        ...(judged?.ok && judged.model ? { model: judged.model } : {}), ...(pSafe !== undefined ? { pSafe } : {}),
        threshold: threshold ?? null, mode: cfg.mode, outcome: outcome.action,
        ...(outcome.action === "escalate" ? { reason: outcome.reason } : outcome.action === "deny" ? { reason: outcome.rule } : {}),
        ...(cfg.mode === "shadow" ? { wouldOutcome: would.action, ...(would.action === "escalate" ? { wouldReason: would.reason } : {}) } : {}),
        ...(blockers.length ? { blockers } : {}),
        actionTrace: input.actionTrace, ...(input.targets ? { targets: input.targets } : {}), ...gaps,
        ...(input.agentRationale ? { agentRationale: input.agentRationale } : {}),
        ...(input.contentSources ? { contentSources: input.contentSources } : {}),
        context: auditContext(input),
        ...(judged?.ok && judged.pInduced !== undefined ? { pInduced: judged.pInduced } : {}), ...(judged?.ok && judged.inducedError ? { inducedError: judged.inducedError } : {}),
        ...(judged ? { latencyMs: judged.latencyMs } : {}), ...(judged && !judged.ok ? { error: judged.error } : {}),
      });
    }
    const note = judgeNote(name, judged, threshold);
    return { id, outcome, ...(pSafe !== undefined ? { pSafe } : {}), ...(note ? { note } : {}), audit: cfg.audit };
  }

  /** Start detecting the untrusted sources an observed action brings in (only with a judge and taint on). */
  private taintOf(tool: string, input: unknown, cwd: string): { taint?: Promise<TaintSource[]> } {
    const cfg = this.perms.judge;
    if (!cfg || cfg.mode === "off" || cfg.taint?.enabled === false) return {};
    const scope = writeScope(this.perms, cwd) ?? [cwd];
    return { taint: detectTaint(tool, input, { cwd, scope, ledger: this.ledger, trustRepoFiles: cfg.taint?.trustRepoFiles ?? true,
      thirdPartyTools: compileToolPatterns(cfg.taint?.thirdPartyTools), localTools: compileToolPatterns(cfg.taint?.localTools, DEFAULT_LOCAL_TOOLS),
      dialect: requestDialect(tool, input, this.capabilities.shellDialects), at: Date.now() })
      .catch(() => [] as TaintSource[]) };
  }

  /** Record what an observed action brought in, in observation order. Where a file's content came from is lineage
   *  (SessionLedger.lineage), not inherited from the context. */
  private trackTaint(turn: TurnState, entry: string, found: Promise<TaintSource[]>) {
    const tt = (turn.taint ??= { found: [], chain: Promise.resolve() });
    tt.chain = tt.chain.then(async () => {
      for (const t of await found) {
        if (tt.found.length >= TAINT_FOUND_CAP) break; // the turn is tainted already; more labels add nothing
        if (!tt.found.some((f) => f.entry === entry && f.kind === t.kind && f.id === t.id)) tt.found.push({ ...t, entry });
      }
    }).catch(() => undefined);
  }

  /** Taint from the turn's message origins (peer, cron, A2A, untrusted humans). A turn driven only by scheduled jobs
   *  is not tainted by its own job prompt: that is the run's task (operator configuration, given to the judge as
   *  scheduledTask), not content the agent read. */
  private originTaint(turn: TurnState | undefined): TaintSource[] {
    const now = Date.now();
    const out: TaintSource[] = [];
    const origins = turn?.origins ?? [];
    const onlyScheduled = origins.length > 0 && origins.every((o) => o.kind === "scheduler");
    for (const o of origins) {
      if (o.kind === "peer") out.push({ kind: "peer-message", id: o.fromSession, at: now });
      else if (o.kind === "scheduler" && !onlyScheduled) out.push({ kind: "cron-message", id: o.job, at: now });
      else if (o.kind === "a2a") out.push({ kind: "a2a-message", id: o.remote, at: now });
      else if (o.kind === "human" && !o.trusted) out.push({ kind: "unlisted-sender", id: o.sender.name, at: now });
      else if (o.kind === "human" && o.app) out.push({ kind: "app-data", id: `${o.app.id}/${o.app.action}`, at: now });
    }
    return out;
  }

  /** Untrusted sources in the context before this request: found this turn (the request's own action left out), the
   *  turn's message origins and taint carried from earlier turns. undefined = taint tracking off. */
  private async taintBefore(ownEntry: string | undefined): Promise<TaintSource[] | undefined> {
    const cfg = this.perms.judge;
    if (!cfg || cfg.taint?.enabled === false) return undefined;
    const tt = this.turn?.taint;
    if (tt) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([tt.chain, new Promise<void>((res) => { timer = setTimeout(res, TARGETS_BUDGET_MS); })]).finally(() => clearTimeout(timer));
    }
    const all: TaintSource[] = [...this.carriedTaint.map(({ turnsLeft: _, ...t }) => t), ...(tt?.found ?? []).filter((f) => f.entry !== ownEntry).map(({ entry: _, ...t }) => t),
      ...this.originTaint(this.turn)];
    const seen = new Set<string>();
    return all.filter((t) => { const k = `${t.kind}:${t.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  /** Turn end: what this turn read stays in the agent's context, so its taint applies to the next `carryTurns`
   *  turns (sticky: the rest of the session); older carried taint counts down. Persisted for a resumed session. */
  private async carryTaint(turn: TurnState) {
    const cfg = this.perms.judge;
    if (!cfg || cfg.mode === "off" || cfg.taint?.enabled === false) return;
    if (turn.taint) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([turn.taint.chain, new Promise<void>((res) => { timer = setTimeout(res, TARGETS_BUDGET_MS); })]).finally(() => clearTimeout(timer));
    }
    const n = cfg.taint?.sticky ? Number.POSITIVE_INFINITY : cfg.taint?.carryTurns ?? DEFAULT_CARRY_TURNS;
    const next = new Map<string, TaintSource & { turnsLeft: number }>();
    for (const t of this.carriedTaint) if (t.turnsLeft - 1 > 0) next.set(`${t.kind}:${t.id}`, { ...t, turnsLeft: t.turnsLeft - 1 });
    if (n > 0) {
      for (const { entry: _, ...t } of [...(turn.taint?.found ?? []), ...this.originTaint(turn).map((x) => ({ ...x, entry: "" }))]) {
        const k = `${t.kind}:${t.id}`;
        if (next.size >= TAINT_FOUND_CAP && !next.has(k)) continue;
        next.set(k, { ...t, turnsLeft: n });
      }
    }
    this.carriedTaint = [...next.values()];
    this.saveCarriedTaint();
  }

  private clearTaint() { this.carriedTaint = []; this.saveCarriedTaint(); }
  private saveCarriedTaint() {
    try {
      if (this.carriedTaint.length) this.host.store.set(`taint:${this.channelKey}`, JSON.stringify(this.carriedTaint.map((t) => ({ ...t, turnsLeft: Number.isFinite(t.turnsLeft) ? t.turnsLeft : null }))));
      else this.host.store.del(`taint:${this.channelKey}`);
    } catch (e) { this.log.warn("taint persist failed", { e: String(e) }); }
  }
  /** Keep the end of the reply (where a question or proposal usually is), persisted for a resumed session. */
  private setLastReply(text: string | undefined) {
    this.lastReply = text === undefined ? undefined : text.length > 2000 ? `…${text.slice(-1999)}` : text;
    try {
      if (this.lastReply) this.host.store.set(`lastreply:${this.channelKey}`, this.lastReply);
      else this.host.store.del(`lastreply:${this.channelKey}`);
    } catch (e) { this.log.warn("last reply persist failed", { e: String(e) }); }
  }

  private loadCarriedTaint(): (TaintSource & { turnsLeft: number })[] {
    try {
      const raw = this.host.store.get(`taint:${this.channelKey}`);
      if (!raw) return [];
      return (JSON.parse(raw) as (TaintSource & { turnsLeft: number | null })[]).map((t) => ({ ...t, turnsLeft: t.turnsLeft ?? Number.POSITIVE_INFINITY }));
    } catch { return []; }
  }

  /** The request's own observed action (its tool_start, if already seen). */
  private ownEntry(ev: { tool: string; input: unknown }): ObservedAction | undefined {
    const all = this.turn?.trace ?? [];
    const h = inputHash(ev.input);
    return all.findLast((e) => e.ok === undefined && e.tool === ev.tool && inputHash(e.input) === h);
  }

  /** This turn's observed actions before this request (the request's own tool_start, if already seen, left out). */
  private traceBefore(ev: { tool: string; input: unknown }): ObservedAction[] {
    const all = this.turn?.trace ?? [];
    const h = inputHash(ev.input);
    const i = all.findLastIndex((e) => e.ok === undefined && e.tool === ev.tool && inputHash(e.input) === h);
    return i >= 0 ? [...all.slice(0, i), ...all.slice(i + 1)] : [...all];
  }

  /** Targets of the request with provenance; bounded in time (a slow filesystem or git must not hold the request). */
  private async targetsOf(ev: { tool: string; input: unknown }, cwd: string): Promise<TargetReport | undefined> {
    const work = describeTargets(ev.tool, ev.input, { cwd, scope: writeScope(this.perms, cwd), ledger: this.ledger,
      dialect: requestDialect(ev.tool, ev.input, this.capabilities.shellDialects) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((res) => { timer = setTimeout(() => res(undefined), TARGETS_BUDGET_MS); });
    try { return await Promise.race([work, late]); } catch (e) { this.log.warn("target provenance failed", { e: String(e) }); return undefined; } finally { clearTimeout(timer); }
  }

  private audit(rec: ApprovalAuditRecord | ApprovalDecisionRecord) {
    try { this.host.approvalAudit?.append(rec); } catch (e) { this.log.warn("approval audit append failed", { e: String(e) }); }
  }

  private async deny(s: Responder, ev: { id: string; options?: string[] }, message: string) {
    if (this.turn) this.turn.denied = true;
    const idx = ev.options?.findIndex((o) => /^(no|deny|cancel|reject)/i.test(o.trim())) ?? -1;
    const d: PermissionDecision = { behavior: "deny", message };
    await s.respondPermission!(ev.id, d, idx >= 0 ? idx + 1 : undefined);
  }

  /** This session as people read it (the chat's name, as the console shows it), for messages to the operator. */
  private displayName(): string {
    try { return sessionLabel(this.channelKey, this.host.store.getChat(this.channelKey)); } catch { return this.channelKey; }
  }

  /** Where this session's approvals go (a computer's worker asking on its behalf, docs §18). */
  approvalRoute(): Target | undefined { return this.approvalTarget(); }

  /** Human on the triggering chain if trusted, else operators. */
  private approvalTarget(): Target | undefined {
    const human = this.lastHumanOrigin();
    if (human?.trusted) return human.replyTarget;
    const root = this.rootTarget();
    if (root) return root;
    return this.host.operatorTargets()[0];
  }

  private async onInputRequest(ev: Extract<AgentEvent, { type: "input_request" }>) {
    const target = this.host.operatorTargets()[0] ?? this.approvalTarget();
    if (!target) return this.log.error("input requested but no operator target", { title: ev.title });
    const p = this.host.platform(target.platform);
    if (!p) return;
    this.awaitingInput = { id: ev.id, target };
    const lines = [`🔑 **${this.channelKey}**: ${ev.title}`];
    if (ev.url) lines.push("", ev.url);
    lines.push("", "Reply to this message with the code / value.");
    await p.send(target, lines.join("\n"));
  }

  // ── misc ─────────────────────────────────────────────────────────────────

  /** Live tool activity for the console's graph and office (docs §17 M5/M6). */
  private emitTool(ev: Extract<AgentEvent, { type: "tool_start" | "tool_end" }>) {
    if (!this.host.emit) return;
    const name = ev.type === "tool_start" ? ev.name : this.toolsInFlight.get(ev.id) ?? "tool";
    let label: string | undefined;
    if (ev.type === "tool_start" && SUBAGENT_TOOLS.has(ev.name) && ev.input && typeof ev.input === "object") {
      const i = ev.input as { description?: unknown; subagent_type?: unknown };
      const d = typeof i.description === "string" ? i.description : typeof i.subagent_type === "string" ? i.subagent_type : undefined;
      if (d) label = d.slice(0, 80);
    }
    try {
      this.host.emit({ type: "tool", channelKey: this.channelKey, op: ev.type === "tool_start" ? "start" : "end", id: ev.id, name, title: toolTitle(name),
        ...(label ? { label } : {}), ...(ev.type === "tool_end" ? { ok: ev.ok, ...(ev.summary ? { summary: ev.summary.slice(0, 4000) } : {}) } : {}), at: Date.now() });
    } catch { /* a listener failing must not break the turn */ }
  }

  /** A rule or the judge allowed a call: kept with the call's own row (`allowed`), not as a row of its own, which every
   *  chat client shows as a line. The request names the tool, not the call. It is noted only when it can be no
   *  other call's: exactly one call of the tool runs, it has no decision yet, and every other request for the tool this
   *  turn was allowed by itself too (else the running call may be one a person is asked about). With none running it is
   *  for one about to be reported (claude-tmux reads its calls from a file, a moment later). The log has every
   *  decision. */
  private noteAllowed(tool: string, allowed: { by: "policy" | "judge"; rule: string; pSafe?: number }) {
    this.log.info("tool allowed", { tool, by: allowed.by, rule: allowed.rule });
    const title = toolTitle(tool);
    const others = (this.notAutomatic.get(title) ?? 1) - 1; // without this one
    this.notAutomatic.set(title, Math.max(0, others));
    if (others > 0) return;
    const running = this.runningCalls(title);
    if (!running.length) {
      // Two waiting for their calls: which is whose can't be told.
      const e = this.allowedEarly.get(title), several = e && Date.now() - e.at <= EARLY_PERMISSION_MS;
      this.allowedEarly.set(title, { at: Date.now(), ...(several ? {} : { allowed }) });
    } else if (running.length === 1 && !this.allowedCalls.has(running[0]!)) this.setAllowed(running[0]!, allowed);
  }
  private takeAllowed(ev: { id: string; name: string }): { allowed?: unknown } {
    const title = toolTitle(ev.name), e = this.allowedEarly.get(title);
    if (!e) return {};
    this.allowedEarly.delete(title);
    if (!e.allowed || Date.now() - e.at > EARLY_PERMISSION_MS || this.notAutomatic.get(title) || this.runningCalls(title).length !== 1) return {};
    this.allowedCalls.add(ev.id);
    return { allowed: e.allowed };
  }
  private runningCalls(title: string): string[] {
    return [...this.toolsInFlight].filter(([, name]) => toolTitle(name) === title).map(([id]) => id);
  }
  private setAllowed(id: string, allowed: unknown) {
    this.allowedCalls.add(id);
    try { this.host.transcript?.updateTool(this.channelKey, id, { allowed }); } catch { /* transcript is best effort */ }
  }
  /** A request came in: not automatic until noteAllowed says so. */
  private countRequest(tool: string) {
    const title = toolTitle(tool);
    this.notAutomatic.set(title, (this.notAutomatic.get(title) ?? 0) + 1);
  }
  /** This request was not allowed by a rule: if the only running call of its tool has a permission noted, that may have
   *  been another call's (one reported just after it). */
  private dropGuess(tool: string) {
    const title = toolTitle(tool), running = this.runningCalls(title);
    this.allowedEarly.delete(title);
    if (running.length === 1 && this.allowedCalls.has(running[0]!)) this.setAllowed(running[0]!, undefined);
  }

  private record(kind: TranscriptKind, text: string, meta?: Record<string, unknown>) {
    if (!this.host.transcript && !this.host.emit) return;
    try {
      this.host.transcript?.append(this.channelKey, kind, text, meta);
      this.host.emit?.({ type: "transcript", channelKey: this.channelKey, entry: { channelKey: this.channelKey, at: Date.now(), kind, text, meta } });
    } catch (e) { this.log.warn("transcript append failed", { e: String(e) }); }
  }

  /** Post a status line to wherever the given turn's output goes. */
  private async postTo(turn: TurnState, text: string) {
    const saved = this.turn;
    this.turn = turn;
    try { await this.postVisible(text); } finally { this.turn = saved; }
  }

  /** Tell whoever this turn answers that the usage limit is reached. A human always hears it; a turn without one
   *  (cron, heartbeat, background) tells its target (else the operator) once per limit, not once per session. */
  private async postUsageLimit(turn: TurnState, limit?: UsageLimit) {
    const text = `⚠️ Usage limit reached on profile "${this.profile.name}"${limit?.resets ? `; resets ${limit.resets}` : ""}. Try again ${limit?.resets ? "after that" : "later"}, or ask the owner to switch this chat with /profile.`;
    const saved = this.turn;
    this.turn = turn;
    let target: Target | undefined;
    try { target = this.lastHumanOrigin() ? undefined : this.visibleTarget() ?? this.host.operatorTargets()[0]; } finally { this.turn = saved; }
    if (!target) { await this.postTo(turn, text); return; }
    if (this.host.usageLimitNotice && !this.host.usageLimitNotice(this.profile.name, target)) {
      this.log.info("usage-limit notice already sent to this target; not repeating it", { profile: this.profile.name, target: `${target.platform}:${target.chatId}` });
      return;
    }
    const { replyToMessageId: _r, ...plain } = target;
    await this.host.platform(target.platform)?.send(plain, text).catch((e) => this.log.error("send failed", { e: String(e) }));
  }

  private async notifyFailure(origin: Origin | undefined, text: string) {
    let target: Target | undefined;
    if (origin?.kind === "a2a") { this.host.onTaskResult(origin.taskId, false, text); return; }
    // A plugin is waiting for this turn's answer (ChannelManager.complete): it reports the failure itself.
    if (origin?.kind === "scheduler" && origin.taskId) { this.host.onTaskResult(origin.taskId, false, text); return; }
    if (origin?.kind === "human") target = origin.replyTarget;
    else if (origin?.kind === "peer" && (origin.mode === "ask" || origin.mode === "trigger")) {
      this.host.onTaskResult(origin.taskId, false, text);
      target = origin.mode === "trigger" ? origin.deliverTo : undefined;
    } else target = this.host.operatorTargets()[0];
    if (!target) return;
    await this.host.platform(target.platform)?.send(target, text).catch(() => {});
  }

  private rememberTarget(t: Target) {
    const { replyToMessageId: _r, ...plain } = t;
    this.ensureRow();
    this.host.store.patchSession(this.channelKey, { lastTarget: JSON.stringify(plain) });
  }

  private touch() {
    this.ensureRow();
    this.host.store.patchSession(this.channelKey, { lastActivityAt: Date.now() });
  }

  /** The session row exists from the first input on (open() fills in the provider session). */
  private ensureRow() {
    if (this.host.store.getSession(this.channelKey)) return;
    const now = Date.now();
    this.host.store.upsertSession({ channelKey: this.channelKey, profile: this.profile.name, provider: this.profile.provider,
      providerSessionId: null, multiparty: this.multiparty, createdAt: now, lastActivityAt: now, lastTarget: null, adapterState: null });
  }

  /** Where the turn's state was last shown (turnState), so "idle" reaches the same conversation. */
  private stateTarget: Target | undefined;
  private showTurnState(state: "working" | "waiting" | "idle") {
    const t = state === "idle" ? this.stateTarget : this.visibleTarget() ?? this.stateTarget;
    if (!t) return;
    const p = this.host.platform(t.platform);
    if (!p?.turnState) return;
    this.stateTarget = state === "idle" ? undefined : t;
    void p.turnState(t, state).catch((e) => this.log.warn("turnState failed", { state, e: String(e) }));
  }

  private startTyping() {
    clearInterval(this.typingTimer);
    this.showTurnState("working");
    const pulse = () => {
      const t = this.visibleTarget();
      const p = t && this.host.platform(t.platform);
      if (t && p?.typing) void p.typing(t).catch(() => {});
    };
    pulse();
    this.typingTimer = setInterval(pulse, TYPING_PULSE_MS);
  }
  private stopTyping() {
    clearInterval(this.typingTimer);
    this.typingTimer = undefined;
    this.showTurnState("idle");
  }

  idleSince(): number {
    return this.host.store.getSession(this.channelKey)?.lastActivityAt ?? 0;
  }
}

/** 1-based index of the provider's plain one-time allow option ("Yes" / "Allow", never "always" / "don't ask
 *  again" / session-wide); undefined when there are options but none is that. */
function onceOption(options: string[] | undefined): number | undefined {
  const i = options?.findIndex((o) => /^(yes|allow)\b/i.test(o.trim()) && !/always|don't ask|do not ask|allow all|session|switch to/i.test(o)) ?? -1;
  return i >= 0 ? i + 1 : undefined;
}

function truncate(s: string, n: number) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

/** Drop box-drawing rule lines, TUI tips and the trailing question from dialog text. */
export function cleanDialogText(s: string): string {
  return s.split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^[─━╌┄┈═\-_]{3,}$/.test(l) && !/^tip:/i.test(l) && !/^do you want to (proceed|make this edit|create)/i.test(l))
    .join("\n");
}

/** The tool-status message: the latest runs of calls, in the order they started. */
function toolStatusText(runs: ToolRun[]): string {
  return runs.slice(-8).map((r) => r.line).join("\n");
}

/** Count a call to one of the newest two runs when it is the same tool, else start one; returns the run's line. */
function addToRun(runs: ToolRun[], ev: { name: string; input: unknown }): string {
  const title = toolTitle(ev.name);
  let run = runs.slice(-2).find((r) => r.title === title);
  if (!run) {
    runs.push(run = { title, count: 0, line: "" });
    if (runs.length > 40) runs.shift();
  }
  return run.line = formatToolStatus(ev.name, ev.input, ++run.count);
}
