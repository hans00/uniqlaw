// Chat platform contract. Platforms translate native updates to InboundMessage
// and render outbound text/buttons/reactions. All routing logic lives in core.
import type { AgentQuestion, Attachment } from "./provider.ts";

/** Where to deliver output. `chatId` is the platform-native chat/channel id. */
export interface Target {
  platform: string;
  chatId: string;
  threadId?: string;
  /** Reply to (quote) this message when posting. */
  replyToMessageId?: string;
}

export interface MsgRef {
  platform: string;
  chatId: string;
  messageId: string;
  threadId?: string;
}

export interface Sender {
  id: string;
  name: string;
  username?: string;
  isBot?: boolean;
}

/** The message an inbound message replies to (Telegram reply_to_message, Discord message reference). */
export interface ReplyContext {
  /** Platform message id of the replied message (turn metadata; not shown to the agent). */
  messageId: string;
  /** Display name of its author. */
  author: string;
  /** It is the bot's own message (shown as "you"). */
  fromBot: boolean;
  /** When it was sent (epoch ms), if known. */
  sentAt?: number;
  /** Already shortened (replySnippet / mediaLabel). */
  snippet: string;
}

export interface InboundMessage {
  platform: string;
  /** Session routing key, decided by the platform: every chat is its own session, DMs included
   *  ("telegram:<userId>", "discord:dm:<userId>", "slack:dm:<userId>", "line:<userId>"; groups
   *  "telegram:<chatId>", "discord:<channelId>", …). Must round-trip: channelKeyForTarget(parseTarget(key)) === key. */
  channelKey: string;
  /** Where replies for this message go. */
  replyTarget: Target;
  /** Message identity, for reactions/quotes. */
  ref: MsgRef;
  sender: Sender;
  /** Sender passed the platform allowlist (only allowed messages reach core;
   *  this flags operator-level trust for approvals). */
  trusted: boolean;
  multiparty: boolean;
  text: string;
  attachments: Attachment[];
  /** The message this one replies to, if any. */
  replyTo?: ReplyContext;
  /** Group/channel name, when the platform says it (shown in the console instead of the chat id). */
  chatTitle?: string;
  /** Bot was explicitly addressed (@mention / reply-to-bot) in a multiparty chat. */
  addressed?: boolean;
  /** Message @mentions someone other than the bot (and not the bot). */
  mentionsOthers?: boolean;
  /** Platform-level per-channel group settings (e.g. Discord `channels.<id>.requireMention`); core settings
   *  `groups.channels` and `/activation` take precedence. */
  groupPolicy?: { mode?: "mention" | "always"; ignoreOtherMentions?: boolean };
  /** Extra lines for the agent about where the message comes from (e.g. "[Slack: the user is looking at #general]"),
   *  shown between the source line and the message. */
  contextLines?: string[];
  receivedAt: number;
}

/** A local file to post to a chat (send_file). `kind` picks how the platform shows it. */
export interface OutboundFile {
  path: string;
  /** File name shown in the chat (default: the path's basename). */
  name: string;
  kind: "image" | "audio" | "voice" | "video" | "file";
  mime?: string;
  caption?: string;
}

export interface ChoiceRequest {
  title: string;
  body?: string;
  options: string[];
  /** Platform user ids allowed to answer. */
  approverIds: string[];
  /** Resolve null after this long without an answer; 0 = no deadline (wait until answered). */
  timeoutMs: number;
  /** Aborted: the question was settled elsewhere. The adapter resolves null, marks the message cancelled and drops it. */
  signal?: AbortSignal;
}

/** An agent's questions (AskUserQuestion) as one form. */
export interface QuestionsRequest {
  questions: AgentQuestion[];
  /** Platform user ids allowed to answer. */
  approverIds: string[];
  /** Resolve null after this long without an answer; 0 = no deadline. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface PlatformCapabilities {
  edit: boolean;
  delete: boolean;
  reactions: boolean;
  buttons: boolean;
  typing: boolean;
  maxMessageLength: number;
  /** Minimum gap between edits of one message (rate limits). Tool-status edits are coalesced to this pace. On a
   *  platform without edits: the gap between tool-status messages (default a minute). */
  editIntervalMs?: number;
  /** Suggested replies (suggest_replies) as buttons under a reply; a click comes back as the user's message. */
  replyButtons?: boolean;
}

export interface PlatformCommand {
  name: string;
  description: string;
}

/** A DM from someone not on the allowlist (pairing). Never sent for groups or bots. */
export interface UnknownSender {
  platform: string;
  userId: string;
  name: string;
  username?: string;
  /** Where to answer them (their DM). */
  replyTarget: Target;
}

export interface InboundSink {
  message(msg: InboundMessage): void;
  unknownSender?(s: UnknownSender): void;
  /** The user stopped the running turn from the platform's own UI (Slack's stop button): same as /stop. */
  interrupt?(channelKey: string): void;
  /** The user rated a reply (Slack feedback buttons). Recorded in the chat's transcript. */
  feedback?(channelKey: string, f: { positive: boolean; messageId: string; userId: string }): void;
}

/** What an adapter knows about its own connection (docs §11.4): the daemon's channel supervisor merges it into the
 *  channel's health. Times are epoch ms. */
export interface PlatformHealth {
  /** Last successful receive (poll / event / socket message). */
  lastPollAt?: number;
  /** Last successful outbound API call (send, edit, react…). */
  lastSendAt?: number;
  lastError?: string;
  lastErrorAt?: number;
  /** API calls that failed in a row (any success resets it). */
  consecutiveFailures: number;
}

/** Thrown by start() for an error retrying won't fix (bad token: 401/404). The channel is marked failed. */
export class PlatformStartError extends Error {
  readonly permanent = true;
  constructor(message: string) { super(message); this.name = "PlatformStartError"; }
}

export interface PlatformAdapter {
  readonly name: string;
  readonly capabilities: PlatformCapabilities;
  /** Connect and begin receiving. The daemon calls it in the background with a deadline (and an abort signal) and
   *  retries with backoff; it must not block on the platform beyond the signal. */
  start(sink: InboundSink, signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  /** Send markdown text (adapter converts + chunks). Returns ref of the FIRST chunk. */
  send(target: Target, markdown: string): Promise<MsgRef | undefined>;
  /** Replace a message's content; false if unsupported/failed (caller falls back to send). */
  edit?(ref: MsgRef, markdown: string): Promise<boolean>;
  delete?(ref: MsgRef): Promise<boolean>;
  /** Post a local file (photo / audio / voice note / video / document). Absent = the platform can't upload files. */
  sendFile?(target: Target, file: OutboundFile): Promise<MsgRef | undefined>;
  react?(ref: MsgRef, emojis: string[]): Promise<void>;
  typing?(target: Target): Promise<void>;
  /** The turn's state, for platforms that show it on the conversation (Slack agent sessions: processing / suspended /
   *  active). "working" when a turn starts, "waiting" while a human is asked to approve, "idle" when it ends. */
  turnState?(target: Target, state: "working" | "waiting" | "idle"): Promise<void>;
  /** A natively streamed message (Slack chat.startStream), started with `markdown`. Undefined: not here (the chat
   *  is not one the platform streams to, or starting failed); the caller streams by send + edit instead. */
  openStream?(target: Target, markdown: string): Promise<LiveStream | undefined>;
  /** Tool calls as native task cards (Slack task_update chunks), started with the first one; undefined = not here, the
   *  caller keeps its edited tool-status message. */
  openTaskStream?(target: Target, first: TaskUpdate): Promise<TaskStream | undefined>;
  /** A turn ended with this message as its reply (`markdown` = its text): a platform may add to it, e.g. feedback
   *  buttons (Slack agent mode) and the replies the agent suggested (suggest_replies; only on platforms with
   *  capabilities.replyButtons). Not called for a turn that failed or was interrupted. */
  finishReply?(ref: MsgRef, markdown: string, o?: { replies?: string[] }): Promise<void>;
  /** A tool call of the current turn, shown in place of a message (Slack: the agent session's loading text). True:
   *  shown, so no task card or status message is posted for it. */
  showActivity?(target: Target, line: string): Promise<boolean>;
  /** Extra system prompt for a session of this platform (by channel key), e.g. what its chat can show and which
   *  tools to use for it; `toolNames` are the session's UniQlaw tools. Read when the session starts. */
  sessionPrompt?(channelKey: string, toolNames: string[]): string | undefined;
  /** Name the chat (chat_title), where the platform shows one (Slack agent sessions). Returns why it was not set. */
  setTitle?(target: Target, title: string): Promise<string | undefined>;
  /** Show buttons; resolves with the chosen option index, or null on timeout. */
  askChoice?(target: Target, req: ChoiceRequest): Promise<number | null>;
  /** Show all of an agent's questions as one form (single choice / several choices per question, an own answer, one
   *  submit); resolves question text → answer (chosen labels joined by ", ", or the text typed), "chat" when the user
   *  chose to talk about it instead (Claude Code's "Chat about this"), or null on timeout / abort. Without it the
   *  runtime asks each question with askChoice. */
  askQuestions?(target: Target, req: QuestionsRequest): Promise<Record<string, string> | "chat" | null>;
  setCommands?(cmds: PlatformCommand[]): Promise<void>;
  /** Users approved by pairing: accepted like allowedUserIds, but never operators. Replaces the previous set. */
  setPairedUsers?(userIds: string[]): void;
  /** Connection health (optional; without it only the supervisor's own start state is shown). */
  health?(): PlatformHealth;
  /** Default targets for operator notifications (e.g. allowed DM user ids). */
  operatorTargets(): Target[];
  /** Resolve a v2-style target string ("telegram:<chatId>") into a Target. */
  parseTarget(s: string): Target | undefined;
  /** Inbox owner (channelKey) for messages sent to this target (v2 /api/send rule). */
  channelKeyForTarget(t: Target): string;
  /** A user's profile picture, or a group's picture (shown in the web console). Undefined when there is none or
   *  the platform won't say. The daemon caches the result. */
  picture?(o: { userId: string } | { chatId: string }): Promise<PlatformImage | undefined>;
}

/** An append-only streamed message (docs §19.5). The final text is still set with edit() after stop(). */
export interface LiveStream {
  readonly ref: MsgRef;
  /** Characters the message holds in all; past it the caller continues in a new stream. */
  readonly limit?: number;
  /** Append Markdown. False: the stream is over (the user stopped it, it timed out or is full); append no more. */
  append(markdown: string): Promise<boolean>;
  /** End the stream; the message keeps what was appended. */
  stop(): Promise<void>;
}

/** One tool call shown as a task card. `id` is the tool call's id; a later update with the same id replaces it. */
export interface TaskUpdate {
  id: string;
  title: string;
  status: "in_progress" | "complete" | "error";
  output?: string;
}

/** A message of task cards (docs §19.5): one per tool call of a turn, repeated calls of a tool sharing theirs. */
export interface TaskStream {
  readonly ref: MsgRef;
  /** False: the stream is over; send no more. */
  task(t: TaskUpdate): Promise<boolean>;
  stop(): Promise<void>;
}

export interface PlatformImage { body: Uint8Array; type: string }
export const PICTURE_MAX_BYTES = 2 * 1024 * 1024;

/** GET an image (avatars, group pictures): undefined unless it is an image of at most PICTURE_MAX_BYTES. */
export async function fetchImage(url: string, headers?: Record<string, string>): Promise<PlatformImage | undefined> {
  try {
    const r = await fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(10_000) });
    const type = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!r.ok) return undefined;
    const body = new Uint8Array(await r.arrayBuffer());
    if (body.length > PICTURE_MAX_BYTES) return undefined;
    // Telegram serves files as application/octet-stream: sniff the common image signatures.
    const sniff = body[0] === 0xff && body[1] === 0xd8 ? "image/jpeg" : body[0] === 0x89 && body[1] === 0x50 ? "image/png"
      : body[0] === 0x52 && body[8] === 0x57 ? "image/webp" : body[0] === 0x47 && body[1] === 0x49 ? "image/gif" : undefined;
    const t = type.startsWith("image/") ? type : sniff;
    return t ? { body, type: t } : undefined;
  } catch { return undefined; }
}
