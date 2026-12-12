// One plugin shell for every kind (docs §3).
import type { z } from "zod";
import type { AgentProvider } from "./provider.ts";
import type { PlatformAdapter } from "./platform.ts";
import type { MemoryStore } from "./memory.ts";
import type { ChatActivityInfo } from "./chat-activity.ts";

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export interface PluginContext {
  log: Logger;
  instanceId: string;
  /** Project root (where `.uniqlaw/` lives). */
  projectDir: string;
  /** `.uniqlaw/` directory. */
  stateDir: string;
  timezone: string;
}

export interface ScheduledFire {
  channelKey: string; job: string; text: string; sourceLine: string;
  deliverTo?: string; raw?: boolean; profile?: string; model?: string;
}

/** What the scheduler may know about a session (heartbeat v2 routing). */
export interface SessionInfo {
  kind: "chat" | "internal" | "worker" | "a2a";
  /** The key still resolves: a chat whose platform is loaded, a worker that exists. Internal sessions always do. */
  exists: boolean;
  /** Inputs waiting in its queue (isBusy covers only a turn in flight). */
  queued: number;
  /** A human is driving it (a worker taken over). */
  held: boolean;
  /** A one-shot session a plugin discards after use (ChannelManager.complete with discard). */
  ephemeral: boolean;
}

/** What a scheduler plugin may do (docs §3). */
export interface SchedulerApi {
  /** Run a prompt in a session as a scheduled turn. channelKey may be a chat ("telegram:<id>") or an
   *  internal session name ("heartbeat", "cron:<job>"). deliverTo "none" = don't post the final reply.
   *  profile pins the session to a profile (sticky); model switches model for this turn only.
   *  Resolves false when the turn was skipped (a human drives the worker; the profile is at its usage limit). */
  fire(o: ScheduledFire): Promise<boolean | void>;
  isBusy(channelKey: string): boolean;
  /** Durable per-plugin key/value (e.g. lastFiredAt for catch-up). */
  kvGet(key: string): string | undefined;
  kvSet(key: string, value: string): void;
  /** Run one turn in an internal session and get its final reply (ChannelManager.complete). */
  complete?(o: { channelKey: string; text: string; job: string; profile?: string; model?: string; timeoutMs?: number; fresh?: boolean; discard?: boolean }): Promise<{ ok: boolean; text: string }>;
  /** UniQlaw memory, when enabled. */
  memory?: MemoryStore;
  /** Leave a note for every open chat session (delivered with its next turn). */
  noteToOpenChats?(label: string, text: string): number;
  /** Set when this start follows a recorded restart / reload / stop (the previous process's restart record). */
  lastRestart?: { kind: "restart" | "reload" | "stop"; stoppedAt: number };
  /** Session kind and whether it still resolves (heartbeat v2). */
  sessionInfo?(channelKey: string): SessionInfo;
  /** May this session call this UniQlaw tool (its channel policy)? */
  toolAllowed?(channelKey: string, tool: string): boolean;
  /** When a human last wrote in a chat, when the agent last posted, its recent outreach (heartbeat v2 §6). */
  chatActivity?(channelKey: string): ChatActivityInfo;
}

/** A chat command a plugin adds (e.g. /heartbeat): only trusted senders reach it; the returned text is the reply. */
export interface ChatCommand {
  name: string;
  description: string;
  run(arg: string, ctx: { channelKey: string }): Promise<string>;
}

/** A tool a plugin contributes to the MCP Gateway. `caller` is the calling session (from its token). */
export interface GatewayTool {
  name: string;
  description: string;
  /** zod raw shape of the arguments. */
  inputSchema: Record<string, z.ZodTypeAny>;
  handler(args: Record<string, unknown>, caller: string): Promise<unknown>;
}

export interface Scheduler {
  start(api: SchedulerApi): void | Promise<void>;
  stop(): void | Promise<void>;
  /** Optional MCP tools for agents (e.g. cron job management). */
  tools?(): GatewayTool[];
  /** Optional chat commands (e.g. /heartbeat). */
  chatCommands?(): ChatCommand[];
  /** Optional system prompt guidance for a session (e.g. when it has this plugin's tools). */
  promptFragment?(o: { channelKey: string; toolNames: string[] }): string | undefined;
  /** Optional run outside the schedule (in-process callers and tests; not exposed over the API). */
  runNow?(opts: Record<string, unknown>): Promise<unknown>;
}

/** An agent reachable through a transport (e.g. a remote A2A agent). Appears in agents_list. */
export interface RemoteAgent {
  /** Unique name, conventionally "<transport>:<name>", e.g. "a2a:research". */
  name: string;
  description?: string;
  /** Where it is reached (the console matches it against other instances' endpoints to draw the hop). */
  endpoint?: string;
  ask(o: { from: string; message: string; hop: number; signal?: AbortSignal }): Promise<{ ok: boolean; text: string }>;
}

export interface InboundRequest {
  /** Authenticated identity (token name, or "anonymous"); part of the session key. */
  caller: string;
  /** Display label for the caller. */
  remote: string;
  contextId: string;
  taskId: string;
  text: string;
  hop: number;
  /** The instance's A2A system prompt (persona files are never given to remote callers). */
  prompt?: string;
  /** Profiles the operator allows for inbound A2A although their provider lacks the `isolation` capability. */
  unsafeProviders?: string[];
}

export interface TransportApi {
  /** Run an inbound request from a remote agent. The session is the channel `a2a:<caller>:<contextId>`, and its
   *  profile is chosen like a chat's (docs §20). Resolves with the answer.
   *  `caller` is the authenticated identity (token name, or "anonymous"); `remote` is a display label. */
  runInbound(o: InboundRequest): Promise<{ ok: boolean; text: string }>;
  /** Profiles (name + provider; `isolation` = its provider can isolate remote-driven sessions). */
  profiles(): { name: string; provider: string; isolation?: boolean }[];
  /** The profile a new inbound conversation from this caller starts on (bindings, as for any channel). */
  inboundProfile(caller: string): string;
  maxHops: number;
}

export interface Transport {
  start(api: TransportApi): void | Promise<void>;
  stop(): void | Promise<void>;
  remoteAgents?(): RemoteAgent[];
  /** Actual listening ports after start() (published in runtime.json), e.g. { a2a: 41234, "a2a-grpc": 41235 }. */
  ports?(): Record<string, number>;
  /** URLs other agents reach this instance at (the console maps remote agents to the instances behind them). */
  endpoints?(): string[];
}

/** Speech-to-text for inbound voice/audio (settings `transcription.engine` names the plugin). */
export interface Transcriber {
  /** Transcribe a local audio file; returns plain text ("" if nothing was said). Throws on failure. */
  transcribe(input: { path: string; mime?: string; language?: string; signal?: AbortSignal }): Promise<string>;
  stop?(): void | Promise<void>;
}

export interface PluginInstanceMap {
  provider: AgentProvider;
  platform: PlatformAdapter;
  scheduler: Scheduler;
  transport: Transport;
  transcriber: Transcriber;
}
export type PluginKind = keyof PluginInstanceMap;

export interface PluginDef<K extends PluginKind = PluginKind, S extends z.ZodTypeAny = z.ZodTypeAny> {
  kind: K;
  name: string;
  configSchema: S;
  create(ctx: PluginContext, cfg: z.infer<S>): Promise<PluginInstanceMap[K]> | PluginInstanceMap[K];
}

export function definePlugin<K extends PluginKind, S extends z.ZodTypeAny>(def: PluginDef<K, S>): PluginDef<K, S> {
  return def;
}
