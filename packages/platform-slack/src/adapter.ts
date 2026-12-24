// Slack PlatformAdapter: Socket Mode (WebSocket) + Web API. Ported from claudeclaw-v2
// platforms/slack.ts + daemon.ts routeSlack (UniQlaw: IM → "slack:dm:<userId>", channel → "slack:<ch>",
// thread-per-message → "slack:<ch>:<anchorTs>").
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentQuestion, Attachment, ChoiceRequest, InboundMessage, QuestionsRequest, InboundSink, LiveStream, Logger, TaskStream, TaskUpdate, MsgRef, OutboundFile, PlatformAdapter, PlatformCapabilities, Target,
} from "@uniqlaw/core";
import { BotMessageSettler, InboundOrder, STREAM_CURSOR, timeoutOr, endsWithStreamCursor, fetchImage, tableToCsv, type PlatformImage } from "@uniqlaw/core";
import { markdownToSlackMessages, SLACK_LIMITS, splitSlackMessage, type SlackMessage } from "./blocks.ts";
import { chunkText, downloadTo, extFromName, kindFromMime, sleep } from "./download.ts";
import { fixEmphasis, markdownToMrkdwn, slackReactionName } from "./format.ts";

/** Characters per message the runtime may plan with; a message carries up to 12,000 in its markdown blocks (blocks.ts). */
export const SLACK_MSG_LIMIT = 12_000;
/** A bot message still ending with the stream cursor is handled anyway after this long. */
const REPLY_BLOCK_ID = "uq_replies";

/** Suggested replies (suggest_replies) as buttons; the value is the text sent when clicked. */
function replyButtons(replies: string[]): Record<string, unknown> {
  return {
    type: "actions",
    block_id: REPLY_BLOCK_ID,
    elements: replies.slice(0, 5).map((t, i) => ({
      type: "button", action_id: `uq_reply:${i}`,
      text: { type: "plain_text", text: [...t].length > 75 ? [...t].slice(0, 74).join("") + "…" : t, emoji: true },
      value: t.slice(0, 2000),
    })),
  };
}

const mrkdwnEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 👍 / 👎 under a reply (context_actions + feedback_buttons). */
const FEEDBACK_BLOCK = {
  type: "context_actions",
  elements: [{
    type: "feedback_buttons",
    action_id: "uq_feedback",
    positive_button: { text: { type: "plain_text", text: "Good response" }, accessibility_label: "Mark this response as good", value: "positive" },
    negative_button: { text: { type: "plain_text", text: "Bad response" }, accessibility_label: "Mark this response as bad", value: "negative" },
  }],
};

/** A task_update chunk for one tool call. */
function taskChunk(t: TaskUpdate): Record<string, unknown> {
  return { type: "task_update", id: t.id.slice(0, 100), title: t.title.replace(/\s+/g, " ").slice(0, 200) || "tool", status: t.status,
    ...(t.output ? { output: t.output.slice(0, 500) } : {}) };
}

/** Scopes the bot token lacks for what is turned on, as warnings (empty when Slack did not list the scopes). */
export function scopeWarnings(granted: string | null, agentMode: boolean): string[] {
  if (granted === null) return [];
  const have = new Set(granted.split(",").map((s) => s.trim()).filter(Boolean));
  const need: [string, string][] = [["chat:write", "replies"], ["files:write", "attachments and table.csv"], ["reactions:write", "reactions"]];
  if (agentMode) need.push(["assistant:write", "agent mode (session status, titles, suggested prompts, streaming)"], ["im:history", "agent mode DMs"]);
  return need.filter(([s]) => !have.has(s)).map(([s, why]) => `the bot token lacks the ${s} scope, needed for ${why}; add it to the app's manifest and reinstall`);
}

const BOT_SETTLE_MAX_MS = 120_000;
/** markdown_text per stream is capped at 12,000 characters (chat.startStream); keep a margin. */
const SLACK_STREAM_CHARS = 11_500;

export type SlackChannelMode = "channel" | "thread-per-message";

export interface SlackAdapterOptions {
  appToken: string;
  botToken: string;
  webApiBase: string;
  allowedUserIds: string[];
  allowedBotIds: string[];
  /** Hold bots' messages until no edit came for this long (0 = no holding). */
  botSettleMs?: number;
  operatorUserIds: string[];
  defaultMode: SlackChannelMode;
  channelModes: Record<string, SlackChannelMode | undefined>;
  /** Slack agent mode (docs §19.5). */
  agent?: { enabled: boolean; suggestedPrompts: { title: string; message: string }[]; titles: "auto" | "off";
    streaming?: "native" | "edit"; tasks?: "timeline" | "plan" | "status" | "off"; feedback?: boolean; channels?: boolean };
  attachmentsDir: string;
  log: Logger;
}

interface PendingForm {
  channel: string;
  ts: string;
  req: QuestionsRequest;
  resolve: (answers: Record<string, string> | "chat" | null) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const plain = (s: string, max = 75) => ({ type: "plain_text", text: [...s].length > max ? [...s].slice(0, max - 1).join("") + "…" : s || " " });
const questionText = (q: AgentQuestion) => clip(`${q.header ? `*${mrkdwnEscape(q.header)}*\n` : ""}${mrkdwnEscape(q.question)}`, 3000);

interface PendingChoice {
  channel: string;
  ts: string;
  req: ChoiceRequest;
  text: string;
  resolve: (idx: number | null) => void;
  /** undefined: timeoutMs 0, wait until answered. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class SlackAdapter implements PlatformAdapter {
  readonly name = "slack";
  readonly capabilities: PlatformCapabilities = {
    edit: true, delete: true, reactions: true, buttons: true, typing: false, maxMessageLength: SLACK_MSG_LIMIT, replyButtons: true,
  };

  private readonly log: Logger;
  private sink: InboundSink | null = null;
  private paired = new Set<string>();
  setPairedUsers(userIds: string[]) { this.paired = new Set(userIds); }
  private ws: WebSocket | null = null;
  private running = false;
  private reconnectDelay = 1000;
  private botUserId: string | null = null;
  /** The bot token's scopes, from auth.test's x-oauth-scopes header (null if Slack did not send it). */
  private grantedScopes: string | null = null;
  private botId: string | null = null;
  private readonly pending = new Map<string, PendingChoice>();
  /** Open question forms (askQuestions), by token. */
  private readonly forms = new Map<string, PendingForm>();
  private readonly names = new Map<string, { name: string; username?: string }>();
  private readonly dmByUser = new Map<string, string>();
  /** Threads ("<channel>:<ts>") the bot has posted in: replies there count as addressed (in memory only). */
  private readonly botThreads = new Set<string>();
  private connectedResolve: (() => void) | null = null;

  /** Bots' messages waiting for their streamed edits to finish (keyed "<channel>:<ts>"). */
  private readonly botSettler: BotMessageSettler<any> | null;

  constructor(private readonly opts: SlackAdapterOptions) {
    this.log = opts.log;
    this.botSettler = opts.botSettleMs ? new BotMessageSettler<any>({
      quietMs: opts.botSettleMs, maxMs: BOT_SETTLE_MAX_MS,
      streaming: (e) => endsWithStreamCursor(String(e?.text ?? "")),
      deliver: (e) => this.acceptMessage(e),
      onError: (err) => this.log.warn("slack: bot message failed", { err: String(err) }),
    }) : null;
    if (opts.allowedUserIds.length === 0 && opts.allowedBotIds.length === 0) {
      this.log.warn("slack: allowedUserIds is empty — every inbound message will be rejected");
    }
  }

  get botUser(): string | null { return this.botUserId; }

  async start(sink: InboundSink): Promise<void> {
    if (this.running) return;
    this.sink = sink;
    const me = await this.web("auth.test");
    if (!me?.ok) throw new Error(`slack auth.test failed: ${me?.error ?? "no response"}`);
    this.botUserId = me.user_id ?? null;
    this.botId = me.bot_id ?? null;
    this.teamId = me.team_id ?? null;
    for (const w of scopeWarnings(this.grantedScopes, this.agentMode)) this.log.warn(`slack: ${w}`);
    this.running = true;
    const connected = new Promise<void>((r) => (this.connectedResolve = r));
    void this.connect();
    await Promise.race([connected, sleep(10_000)]);
    this.log.info(`slack: socket mode started as ${me.user ?? "?"} (${this.botUserId})`);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.botSettler?.dispose();
    for (const s of this.sessionStatus.values()) clearInterval(s.renew);
    this.sessionStatus.clear();
    try { this.ws?.close(1000, "shutdown"); } catch {}
    this.ws = null;
    for (const [token, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(token);
      p.resolve(null);
    }
    this.log.info("slack: stopped");
  }

  // ── socket mode ──────────────────────────────────────────────────────────

  private async connect(): Promise<void> {
    if (!this.running) return;
    const res = await this.appLevel("apps.connections.open");
    if (!res?.ok || !res.url) {
      this.log.error(`slack: apps.connections.open failed: ${res?.error ?? "no response"}`);
      return this.scheduleReconnect();
    }
    const ws = new WebSocket(res.url as string);
    this.ws = ws;
    ws.addEventListener("open", () => { this.reconnectDelay = 1000; });
    ws.addEventListener("message", (ev) => {
      let f: any;
      try { f = JSON.parse(typeof ev.data === "string" ? ev.data : ""); } catch { return; }
      this.handleFrame(f, ws).catch((err) => this.log.error("slack: frame handler error", { err: String(err) }));
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.running) this.scheduleReconnect();
    });
    ws.addEventListener("error", () => { /* close follows */ });
  }

  private scheduleReconnect() {
    if (!this.running) return;
    const d = this.reconnectDelay;
    this.reconnectDelay = Math.min(d * 2, 30_000);
    setTimeout(() => void this.connect(), d);
  }

  private async handleFrame(f: any, ws: WebSocket): Promise<void> {
    if (f?.type === "hello") { this.connectedResolve?.(); this.connectedResolve = null; return; }
    if (f?.type === "disconnect") { try { ws.close(4000, "disconnect"); } catch {} return; }
    if (f?.envelope_id && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ envelope_id: f.envelope_id })); } catch {} // ACK first so Slack doesn't redeliver
    }
    const ev = f?.type === "events_api" ? f.payload?.event : undefined;
    if (ev?.type === "message") return this.handleMessage(ev);
    if (ev && this.agentMode) return this.handleAgentEvent(ev);
    if (f?.type === "interactive" && f.payload?.type === "block_actions") return this.handleBlockAction(f.payload);
  }

  // ── inbound ──────────────────────────────────────────────────────────────

  private modeFor(channel: string): SlackChannelMode {
    return this.opts.channelModes[channel] ?? this.opts.defaultMode;
  }

  /** Exposed for tests; normally driven by Socket Mode. */
  async handleMessage(e: any): Promise<void> {
    // Edits and deletes matter only for bot messages still being held (see below).
    if (e.subtype === "message_changed") {
      const m = e.message;
      if (m?.ts) this.botSettler?.update(`${e.channel}:${m.ts}`, (prev) => ({ ...prev, text: m.text ?? prev.text, ...(m.files ? { files: m.files } : {}) }));
      return;
    }
    if (e.subtype === "message_deleted") { if (e.deleted_ts) this.botSettler?.drop(`${e.channel}:${e.deleted_ts}`); return; }
    if (e.subtype && e.subtype !== "bot_message" && e.subtype !== "file_share" && e.subtype !== "thread_broadcast") return;
    const isBot = !!e.bot_id && !e.user;
    const senderId: string | undefined = e.user ?? e.bot_id;
    if (!senderId) return;
    if (senderId === this.botUserId || (e.bot_id && e.bot_id === this.botId)) return;
    if (isBot ? !this.opts.allowedBotIds.includes(senderId) : !this.opts.allowedUserIds.includes(senderId) && !this.paired.has(senderId)) {
      this.log.debug(`slack: rejected message from ${senderId}`);
      if (!isBot && e.channel_type === "im") {
        this.dmByUser.set(senderId, String(e.channel));
        const who = await this.userName(senderId);
        this.sink?.unknownSender?.({ platform: "slack", userId: senderId, name: who.name, ...(who.username ? { username: who.username } : {}),
          replyTarget: { platform: "slack", chatId: String(e.channel) } });
      }
      return;
    }
    // Another bot may be streaming this message (posting early, then editing): wait for its final text, so a peer's
    // half-written reply doesn't start a turn here, and two streaming bots don't keep setting each other off.
    if (e.bot_id && this.botSettler) { this.botSettler.hold(`${e.channel}:${e.ts}`, e); return; }
    return this.acceptMessage(e);
  }

  /** Messages of one conversation are delivered in the order they came in (core InboundOrder): each one's lookups
   *  (names, attachments) take their own time, so a later one could otherwise overtake an earlier one. Other
   *  conversations don't wait for them. */
  private inboundOrder = new InboundOrder();
  /** Exposed for tests (LOOKUP_TIMEOUT_MS, ATTACHMENTS_TIMEOUT_MS). */
  lookupTimeoutMs = LOOKUP_TIMEOUT_MS;
  attachmentsTimeoutMs = ATTACHMENTS_TIMEOUT_MS;

  /** Where a message goes, from the event alone (before any lookup): its channel key and thread. */
  private routeOf(e: any): { channelKey: string; threadId?: string } {
    const isBot = !!e.bot_id && !e.user;
    const senderId = String(e.user ?? e.bot_id ?? "");
    const channel = String(e.channel);
    if (e.channel_type === "im") {
      // Agent mode: each DM thread is its own session; a top-level message starts one (its reply goes in its thread).
      if (this.agentMode && !isBot) { const anchor = String(e.thread_ts ?? e.ts); return { channelKey: `slack:dm:${senderId}:${anchor}`, threadId: anchor }; }
      return { channelKey: `slack:dm:${senderId}`, ...(e.thread_ts ? { threadId: String(e.thread_ts) } : {}) };
    }
    if (this.modeFor(channel) === "thread-per-message") {
      const anchor = String(e.thread_ts ?? e.ts);
      return { channelKey: `slack:${channel}:${anchor}`, threadId: anchor }; // keep the whole conversation inside the thread
    }
    return { channelKey: `slack:${channel}`, ...(e.thread_ts ? { threadId: String(e.thread_ts) } : {}) };
  }

  private acceptMessage(e: any): Promise<void> {
    let key: string;
    try { const r = this.routeOf(e); key = `${r.channelKey}|${r.threadId ?? ""}`; } catch { key = `${e.channel}|${e.thread_ts ?? ""}`; }
    return this.inboundOrder.run(key, this.buildInbound(e), (m) => this.sink?.message(m));
  }

  private async buildInbound(e: any): Promise<InboundMessage | undefined> {
    const isBot = !!e.bot_id && !e.user;
    const senderId: string = e.user ?? e.bot_id;
    const channel = String(e.channel);
    const isDM = e.channel_type === "im";
    let text = String(e.text ?? "");
    if (e.bot_id && endsWithStreamCursor(text)) text = text.trimEnd().slice(0, -STREAM_CURSOR.length).trimEnd();
    const mentioned = !!this.botUserId && text.includes(`<@${this.botUserId}>`);
    const mentionsOthers = !mentioned && [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].some((m) => m[1] !== this.botUserId);
    const inBotThread = !!e.thread_ts && this.botThreads.has(`${channel}:${e.thread_ts}`);
    if (this.botUserId) text = text.replace(new RegExp(`<@${this.botUserId}>`, "g"), "").replace(/\s{2,}/g, " ").trim();
    // Each download has its own timeout (downloadTo); this one bounds them all.
    const attachments = await timeoutOr(this.collectAttachments(e, channel), this.attachmentsTimeoutMs, [] as Attachment[], () => this.log.warn("slack: attachments timed out; sending the message without them"));
    if (!text && !attachments.length) return undefined;

    const { channelKey, threadId } = this.routeOf(e);
    let contextLines: string[] | undefined;
    if (isDM && this.agentMode && !isBot) {
      if (!e.thread_ts) void this.autoTitle(channel, threadId!, text);
      contextLines = await timeoutOr(this.contextLines(senderId, e), this.lookupTimeoutMs, undefined, () => this.log.warn("slack: context lookup timed out; sending the message without it"));
    }
    if (!isDM) {
      if (this.modeFor(channel) === "thread-per-message") {
        if (!isBot) this.threadUser.set(`${channel}:${threadId}`, senderId);
        if (this.threadUser.size > 2000) this.threadUser.delete(this.threadUser.keys().next().value!);
      }
    } else this.dmByUser.set(senderId, channel);

    const who: { name: string; username?: string } = isBot ? { name: String(e.username ?? senderId) }
      : await timeoutOr(this.userName(senderId), this.lookupTimeoutMs, { name: senderId }, () => this.log.warn("slack: users.info timed out; sending the message with the user id as the name"));
    const inbound: InboundMessage = {
      platform: "slack",
      channelKey,
      replyTarget: { platform: "slack", chatId: channel, replyToMessageId: String(e.ts), ...(threadId ? { threadId } : {}) },
      ref: { platform: "slack", chatId: channel, messageId: String(e.ts), ...(threadId ? { threadId } : {}) },
      sender: { id: senderId, name: who.name, ...(who.username ? { username: who.username } : {}), isBot },
      trusted: this.opts.operatorUserIds.includes(senderId),
      multiparty: !isDM,
      text,
      attachments,
      addressed: isDM || mentioned || inBotThread,
      ...(mentionsOthers ? { mentionsOthers } : {}),
      ...(contextLines?.length ? { contextLines } : {}),
      ...(isDM ? {} : await timeoutOr(this.channelName(channel), this.lookupTimeoutMs, undefined, () => this.log.warn("slack: conversations.info timed out; sending the message without the channel name"))
        .then((n) => (n ? { chatTitle: n } : {}))),
      receivedAt: Date.now(),
    };
    return inbound;
  }

  /** "#general", looked up once an hour per channel (needs channels:read / groups:read; without it, no name). */
  private channelNames = new Map<string, { at: number; name?: string }>();
  private async channelName(channel: string): Promise<string | undefined> {
    const hit = this.channelNames.get(channel);
    if (hit && Date.now() - hit.at < 3600_000) return hit.name;
    const r = await this.web("conversations.info", { channel }).catch(() => null);
    const name = r?.ok && r.channel?.name ? `#${r.channel.name}` : undefined;
    this.channelNames.set(channel, { at: Date.now(), ...(name ? { name } : {}) });
    return name;
  }

  /** A user's profile picture (Slack serves it without a token). Channels have none. */
  async picture(o: { userId: string } | { chatId: string }): Promise<PlatformImage | undefined> {
    if (!("userId" in o)) return o.chatId.startsWith("dm:") ? this.picture({ userId: o.chatId.slice(3) }) : undefined;
    const r = await this.web("users.info", { user: o.userId }).catch(() => null);
    const url = r?.ok ? (r.user?.profile?.image_72 ?? r.user?.profile?.image_48) : undefined;
    return url ? fetchImage(String(url)) : undefined;
  }

  private async userName(id: string): Promise<{ name: string; username?: string }> {
    const cached = this.names.get(id);
    if (cached) return cached;
    const r = await this.web("users.info", { user: id });
    const u = r?.ok ? r.user : undefined;
    const v = { name: String(u?.profile?.display_name || u?.real_name || u?.name || id), ...(u?.name ? { username: String(u.name) } : {}) };
    this.names.set(id, v);
    return v;
  }

  /** Feedback buttons under a turn's reply (agent mode, `agent.feedback`): the message is set again to its text plus a
   *  context_actions block. Only for a reply that fits one message, in an agent-mode DM thread. */
  async finishReply(ref: MsgRef, markdown: string, o: { replies?: string[] } = {}): Promise<void> {
    const feedback = !!this.opts.agent?.feedback && !!(await this.agentSession(ref));
    const replies = o.replies ?? [];
    if (!feedback && !replies.length) return;
    const extra = [...(replies.length ? [replyButtons(replies)] : []), ...(feedback ? [FEEDBACK_BLOCK] : [])];
    const { messages, oversize } = markdownToSlackMessages(markdown);
    const m = messages[0];
    if (m && messages.length === 1 && !oversize.length && m.blocks.length + extra.length <= SLACK_LIMITS.blocks) {
      const r = await this.web("chat.update", { channel: ref.chatId, ts: ref.messageId, text: m.text, blocks: [...m.blocks, ...extra] });
      if (r?.ok) return;
      this.log.debug(`slack: buttons not added to the reply: ${r?.error ?? "?"}`);
    }
    // Not added to the reply itself (it spans messages, or the update failed): suggested replies get a message of their
    // own below it; feedback is only offered on the reply.
    if (replies.length) {
      await this.web("chat.postMessage", { channel: ref.chatId, ...(ref.threadId ? { thread_ts: ref.threadId } : {}), text: "Suggested replies", blocks: [replyButtons(replies)] });
    }
  }

  /** A suggested reply was clicked: it becomes that user's next message (through handleMessage, so the usual checks
   *  apply), and the buttons give way to a line saying what was chosen. */
  private async handleReplyClick(p: any, action: any): Promise<void> {
    const userId = String(p.user?.id ?? "");
    const channel = String(p.channel?.id ?? p.container?.channel_id ?? "");
    const text = String(action.value ?? "");
    const msg = p.message;
    if (!userId || !channel || !text || !msg?.ts) return;
    if (!this.opts.allowedUserIds.includes(userId) && !this.paired.has(userId)) {
      await this.web("chat.postEphemeral", { channel, user: userId, text: "You are not allowed to answer this" });
      return;
    }
    if (Array.isArray(msg.blocks)) {
      const who = (await this.userName(userId)).name;
      const blocks = msg.blocks.filter((b: any) => b.block_id !== REPLY_BLOCK_ID);
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `→ ${mrkdwnEscape(text)} — ${mrkdwnEscape(who)}` }] });
      const r = await this.web("chat.update", { channel, ts: msg.ts, text: msg.text ?? text, blocks });
      if (!r?.ok) this.log.debug(`slack: chat.update after a reply click failed: ${r?.error ?? "?"}`);
    }
    const isDM = channel.startsWith("D");
    const thread = msg.thread_ts;
    await this.handleMessage({
      type: "message", user: userId, channel, channel_type: isDM ? "im" : "channel",
      // In a channel the bot only answers when addressed: the click is addressed to it.
      text: isDM || !this.botUserId ? text : `<@${this.botUserId}> ${text}`,
      ts: String(action.action_ts ?? p.action_ts ?? (Date.now() / 1000).toFixed(6)),
      ...(thread ? { thread_ts: String(thread) } : {}),
    });
  }

  /**
   * agent.tasks "status": a tool call only as the session's loading text (setStatus loading_messages), no message.
   * One call at a time per thread; a call that comes in meanwhile replaces the one waiting (the latest is shown).
   */
  async showActivity(target: Target, line: string): Promise<boolean> {
    if (this.opts.agent?.tasks !== "status") return false;
    const sess = await this.agentSession(target);
    if (!sess) return false;
    const key = `${sess.channel}:${sess.thread_ts}`;
    const text = [...line.replace(/\s+/g, " ").trim()].slice(0, 100).join("");
    const a = this.activity.get(key);
    if (a) { a.next = text; return true; }
    const run = async (t: string) => {
      const status = this.sessionStatus.get(key)?.status ?? "processing";
      const r = await this.web("agents.sessions.setStatus", { channel_id: sess.channel, thread_ts: sess.thread_ts, status, loading_messages: [t] });
      if (!r?.ok) this.log.debug(`slack: loading_messages not set: ${r?.error ?? "?"}`);
      const cur = this.activity.get(key);
      if (cur?.next !== undefined) { const n = cur.next; cur.next = undefined; return run(n); }
      this.activity.delete(key);
    };
    this.activity.set(key, {});
    void run(text);
    return true;
  }

  /** System prompt for an agent session: name it with chat_title (DMs, where Slack shows titles) and offer next
   *  steps with suggest_replies. Tool descriptions alone were not enough: in e2e a small model never called either. */
  sessionPrompt(channelKey: string, toolNames: string[]): string | undefined {
    if (!this.agentMode) return undefined;
    const p = channelKey.split(":");
    const dm = p[1] === "dm" && p.length === 4;
    const channel = !dm && p.length === 3 && !!this.opts.agent?.channels && this.modeFor(p[1]!) === "thread-per-message";
    if (!dm && !channel) return undefined;
    const lines = ["## This chat: a Slack agent session",
      "This conversation is one Slack thread the user opened with you as an AI assistant. Slack shows your replies as they stream and your tool calls as task cards."];
    if (dm && toolNames.includes("chat_title")) {
      lines.push("- Name the session: in your first reply, call `chat_title` with a short title (2–6 words) for what the user wants. Call it again only if the topic clearly changes.");
    }
    if (toolNames.includes("suggest_replies")) {
      lines.push("- When your reply leaves clear next steps or choices, call `suggest_replies` with 2–4 short ones before you finish (Slack shows them as buttons; a click is the user's next message), rather than only listing them in text.");
    }
    lines.push(`- To have the user choose before you go on, use your built-in question tool (e.g. AskUserQuestion)${toolNames.includes("ask_user") ? " or, without one, `ask_user`" : ""}: Slack shows the questions as a form.`);
    return lines.join("\n");
  }

  /** chat_title: name an agent session (unless the user did). */
  async setTitle(target: Target, title: string): Promise<string | undefined> {
    const sess = await this.agentSession(target);
    if (!sess) return "this chat has no title here (only Slack agent sessions do)";
    const key = `${sess.channel}:${sess.thread_ts}`;
    if (this.userTitled.has(key)) return "the user named this chat; their title is kept";
    this.pendingTitles.delete(key);
    const r = await this.web("agents.sessions.rename", { channel_id: sess.channel, thread_ts: sess.thread_ts, title });
    return r?.ok ? undefined : `Slack refused the title: ${r?.error ?? "?"}`;
  }

  private async handleFeedback(p: any, action: any): Promise<void> {
    const userId = String(p.user?.id ?? "");
    const channel = String(p.channel?.id ?? p.container?.channel_id ?? "");
    const messageId = String(p.message?.ts ?? p.container?.message_ts ?? "");
    const thread = p.message?.thread_ts ?? p.container?.thread_ts;
    if (!userId || !thread || !this.sessionKey(channel, String(thread), userId)) return;
    if (!this.opts.allowedUserIds.includes(userId) && !this.paired.has(userId)) return;
    const positive = action.value === "positive";
    this.sink?.feedback?.(this.sessionKey(channel, String(thread), userId)!, { positive, messageId, userId });
    await this.web("chat.postEphemeral", { channel, user: userId, thread_ts: thread, text: positive ? "Thanks for the feedback." : "Thanks — noted." });
  }

  private async handleBlockAction(p: any): Promise<void> {
    const action = p.actions?.[0];
    if (String(action?.action_id ?? "").startsWith("uq_reply:")) return this.handleReplyClick(p, action);
    if (action?.type === "feedback_buttons") {
      this.log.debug(`slack: feedback ${JSON.stringify({ action, channel: p.channel, container: p.container, message: { ts: p.message?.ts, thread_ts: p.message?.thread_ts } })}`);
      return this.handleFeedback(p, action);
    }
    const aid = String(action?.action_id ?? "");
    if (aid.startsWith("uq_q:") || aid.startsWith("uq_qo:")) return; // a choice in an open form: read on submit (the payload's state)
    if (aid.startsWith("uq_qs:")) return this.submitForm(p, aid.slice(6));
    if (aid.startsWith("uq_qc:")) return this.submitForm(p, aid.slice(6), true);
    const m = /^c:([a-f0-9]+):(\d+)$/.exec(aid);
    const pend = m ? this.pending.get(m[1]!) : undefined;
    const userId = String(p.user?.id ?? "");
    const channel = String(p.channel?.id ?? pend?.channel ?? "");
    if (!m || !pend) {
      if (channel && userId) await this.web("chat.postEphemeral", { channel, user: userId, text: m ? "Expired" : "Unknown action" });
      return;
    }
    if (!pend.req.approverIds.includes(userId)) {
      await this.web("chat.postEphemeral", { channel: pend.channel, user: userId, text: "You are not allowed to answer this" });
      return;
    }
    const idx = Number(m[2]);
    if (idx < 0 || idx >= pend.req.options.length) return;
    this.pending.delete(m[1]!);
    clearTimeout(pend.timer);
    const label = pend.req.options[idx]!;
    const who = (await this.userName(userId)).name;
    await this.finishChoice(pend, `✅ ${label} — ${who}`);
    pend.resolve(idx);
  }

  private async finishChoice(p: PendingChoice, outcome: string) {
    const md = `**${outcome}**\n\n${p.text}`;
    const text = markdownToMrkdwn(md);
    let r = await this.web("chat.update", { channel: p.channel, ts: p.ts, text, blocks: [{ type: "markdown", text: clip(fixEmphasis(md), 12_000) }] });
    if (!r?.ok && isBlockError(r?.error)) {
      r = await this.web("chat.update", { channel: p.channel, ts: p.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text: clip(text, 3000) } }] });
    }
    if (!r?.ok) this.log.warn(`slack: could not update choice message: ${r?.error ?? "?"}`);
  }

  private async collectAttachments(e: any, channel: string): Promise<Attachment[]> {
    const out: Attachment[] = [];
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    for (const f of Array.isArray(e.files) ? e.files : []) {
      const url = f?.url_private_download ?? f?.url_private;
      if (!url) continue;
      let kind = kindFromMime(f.mimetype);
      if (kind === "audio" && (f.subtype === "slack_audio" || f.mode === "transcription")) kind = "voice";
      const att = await downloadTo({ url, headers: { authorization: `Bearer ${this.opts.botToken}` }, dir: this.opts.attachmentsDir,
        platform: "slack", scope: channel, fileName: `${ts}-${e.ts}-${kind}${extFromName(f.name) || (f.mimetype ? `.${String(f.mimetype).split("/").pop()}` : "")}`,
        kind, mime: f.mimetype, name: f.name, ...(typeof f.duration_ms === "number" ? { durationSec: Math.round(f.duration_ms / 1000) } : {}), log: this.log });
      if (att) out.push(att);
    }
    return out;
  }

  // ── outbound ─────────────────────────────────────────────────────────────

  async send(target: Target, markdown: string): Promise<MsgRef | undefined> {
    if (!markdown) return undefined;
    const channel = await this.resolveChannel(target.chatId);
    if (!channel) return undefined;
    let first: MsgRef | undefined;
    const { messages, oversize } = markdownToSlackMessages(markdown);
    const thread = target.threadId ? { thread_ts: target.threadId } : {};
    const post = async (body: Record<string, unknown>) => {
      const r = await this.web("chat.postMessage", { channel, ...body, ...thread, unfurl_links: false });
      if (target.threadId) this.botThreads.add(`${channel}:${target.threadId}`);
      if (!r?.ok) { this.log.error(`slack: chat.postMessage failed: ${r?.error ?? "?"}`); return r; }
      if (!first && r.ts) first = { platform: "slack", chatId: String(r.channel ?? channel), messageId: String(r.ts), ...(target.threadId ? { threadId: target.threadId } : {}) };
      return r;
    };
    const postMessage = async (m: SlackMessage, depth: number): Promise<void> => {
      const r = await post({ text: m.text, blocks: m.blocks });
      if (r?.ok || !isBlockError(r?.error)) return;
      // Too big once Slack has expanded it: the same blocks in two messages.
      const halves = r?.error === "msg_blocks_too_long" && depth < 4 ? splitSlackMessage(m) : undefined;
      if (halves) { this.log.info(`slack: message too big for Slack; sending it in two`); for (const h of halves) await postMessage(h, depth + 1); return; }
      // Slack refused the blocks (a block type or limit we got wrong): the reply still goes out, as plain mrkdwn.
      for (const chunk of chunkText(m.text, PLAIN_CHUNK)) await post({ text: chunk });
    };
    for (const m of messages) await postMessage(m, 0);
    // Tables too big for a table block: the message shows their first rows; the whole table follows as a CSV file.
    for (const [i, o] of oversize.entries()) {
      const dir = join(this.opts.attachmentsDir, "out");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${randomBytes(3).toString("hex")}.csv`);
      writeFileSync(path, tableToCsv(o.table));
      const name = oversize.length > 1 ? `table-${i + 1}.csv` : "table.csv";
      let sent: MsgRef | undefined;
      try { sent = await this.sendFile({ ...target, chatId: channel }, { path, name, kind: "file" }); }
      finally { rmSync(path, { force: true }); }
      if (!sent) await post({ text: `_(Could not attach ${name}: the table above is cut short. The bot may lack the files:write scope.)_` });
    }
    return first;
  }

  async edit(ref: MsgRef, markdown: string): Promise<boolean> {
    const { messages, oversize } = markdownToSlackMessages(markdown);
    if (messages.length !== 1 || oversize.length) return false;
    let r = await this.web("chat.update", { channel: ref.chatId, ts: ref.messageId, text: messages[0]!.text, blocks: messages[0]!.blocks });
    if (!r?.ok && isBlockError(r?.error) && messages[0]!.text.length <= PLAIN_CHUNK) {
      this.log.warn(`slack: chat.update refused the blocks (${r?.error}); sending plain text`);
      r = await this.web("chat.update", { channel: ref.chatId, ts: ref.messageId, text: messages[0]!.text, blocks: [] });
    }
    if (!r?.ok) this.log.warn(`slack: chat.update failed: ${r?.error ?? "?"}`);
    return !!r?.ok;
  }

  async delete(ref: MsgRef): Promise<boolean> {
    // What sendFile returns names the file (F…), not a message (a timestamp): the file goes, and its message with it.
    if (/^F[A-Z0-9]+$/.test(ref.messageId)) {
      const f = await this.web("files.delete", { file: ref.messageId });
      return !!f?.ok || f?.error === "file_not_found" || f?.error === "file_deleted";
    }
    const r = await this.web("chat.delete", { channel: ref.chatId, ts: ref.messageId });
    return !!r?.ok || r?.error === "message_not_found";
  }

  async react(ref: MsgRef, emojis: string[]): Promise<void> {
    for (const e of emojis) {
      const name = slackReactionName(e);
      if (!name) { this.log.warn(`slack: no shortcode for reaction ${e}; skipped`); continue; }
      const r = await this.web("reactions.add", { channel: ref.chatId, timestamp: ref.messageId, name });
      if (!r?.ok && r?.error !== "already_reacted") this.log.warn(`slack: reactions.add ${name} failed: ${r?.error ?? "?"}`);
    }
  }

  async askChoice(target: Target, req: ChoiceRequest): Promise<number | null> {
    const channel = await this.resolveChannel(target.chatId);
    if (!channel) return null;
    const token = randomBytes(6).toString("hex");
    const text = req.body ? `**${req.title}**\n\n${req.body}` : `**${req.title}**`;
    const buttons = req.options.slice(0, 25).map((label, i) => ({
      type: "button", action_id: `c:${token}:${i}`, value: String(i), text: { type: "plain_text", text: label.slice(0, 75) },
      ...(/^(no|deny|cancel|reject)/i.test(label.trim()) ? { style: "danger" } : i === 0 ? { style: "primary" } : {}),
    }));
    const blocks: unknown[] = [{ type: "markdown", text: clip(fixEmphasis(text), 12_000) }];
    for (let i = 0; i < buttons.length; i += 5) blocks.push({ type: "actions", elements: buttons.slice(i, i + 5) });
    const fallback = clip(markdownToMrkdwn(text), 3000);
    const thread = target.threadId ? { thread_ts: target.threadId } : {};
    let r = await this.web("chat.postMessage", { channel, text: fallback, blocks, ...thread });
    if (!r?.ok && isBlockError(r?.error)) {
      blocks[0] = { type: "section", text: { type: "mrkdwn", text: fallback } };
      r = await this.web("chat.postMessage", { channel, text: fallback, blocks, ...thread });
    }
    if (!r?.ok || !r.ts) { this.log.error(`slack: askChoice post failed: ${r?.error ?? "?"}`); return null; }
    const approverIds = req.approverIds.length ? req.approverIds : this.opts.operatorUserIds;
    const pend: Omit<PendingChoice, "resolve" | "timer"> = { channel: String(r.channel ?? channel), ts: String(r.ts), req: { ...req, approverIds }, text };
    return new Promise<number | null>((resolve) => {
      // timeoutMs 0 = wait for an answer indefinitely (permissions.approval.timeoutSec: 0).
      const timer = req.timeoutMs > 0 ? setTimeout(async () => {
        if (!this.pending.delete(token)) return;
        await this.finishChoice({ ...pend, resolve, timer }, "⏱ Timed out — no answer").catch(() => {});
        resolve(null);
      }, req.timeoutMs) : undefined;
      this.pending.set(token, { ...pend, resolve, timer });
      // Settled elsewhere (provider UI, turn ended): drop the buttons and say so.
      const cancel = async () => {
        if (!this.pending.delete(token)) return;
        clearTimeout(timer);
        await this.finishChoice({ ...pend, resolve, timer }, "↩️ Cancelled — resolved elsewhere").catch(() => {});
        resolve(null);
      };
      if (req.signal?.aborted) void cancel(); else req.signal?.addEventListener("abort", () => void cancel(), { once: true });
    });
  }

  /**
   * AskUserQuestion as one message: each question a section with radio buttons (one choice) or checkboxes (several),
   * option descriptions under their labels, and a Submit button. Choices are read from the submit payload's state.
   */
  async askQuestions(target: Target, req: QuestionsRequest): Promise<Record<string, string> | "chat" | null> {
    const channel = await this.resolveChannel(target.chatId);
    if (!channel) return null;
    const token = randomBytes(6).toString("hex");
    const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: req.questions.length > 1 ? "*❓ A few questions before I go on*" : "*❓ A question before I go on*" } }];
    req.questions.forEach((q, i) => {
      blocks.push({
        type: "section", block_id: `q:${i}`, text: { type: "mrkdwn", text: questionText(q) },
        accessory: {
          type: q.multiSelect ? "checkboxes" : "radio_buttons", action_id: `uq_q:${token}:${i}`,
          options: q.options.slice(0, 10).map((o, j) => ({ text: plain(o.label), value: String(j), ...(o.description ? { description: plain(o.description) } : {}) })),
        },
      });
      // Claude Code's "Other": an answer of one's own (checked on real Slack: input blocks are accepted in a message).
      blocks.push({ type: "input", block_id: `o:${i}`, optional: true, label: plain("Other"),
        element: { type: "plain_text_input", action_id: `uq_qo:${token}:${i}`, placeholder: plain("Or type your own answer", 150) } });
    });
    blocks.push({ type: "actions", elements: [
      { type: "button", action_id: `uq_qs:${token}`, style: "primary", text: plain("Submit"), value: "submit" },
      { type: "button", action_id: `uq_qc:${token}`, text: plain("💬 Chat about this"), value: "chat" },
    ] });
    const text = req.questions.map((q) => q.question).join(" / ");
    const r = await this.web("chat.postMessage", { channel, text: clip(text, 3000), blocks, ...(target.threadId ? { thread_ts: target.threadId } : {}) });
    if (!r?.ok || !r.ts) { this.log.error(`slack: askQuestions post failed: ${r?.error ?? "?"}`); return null; }
    const approverIds = req.approverIds.length ? req.approverIds : this.opts.operatorUserIds;
    const base = { channel: String(r.channel ?? channel), ts: String(r.ts), req: { ...req, approverIds } };
    return new Promise((resolve) => {
      const end = async (outcome: string) => {
        const f = this.forms.get(token);
        if (!f) return;
        this.forms.delete(token);
        clearTimeout(f.timer);
        await this.closeForm(f, undefined, outcome).catch(() => {});
        resolve(null);
      };
      const timer = req.timeoutMs > 0 ? setTimeout(() => void end("⏱ Timed out — no answer"), req.timeoutMs) : undefined;
      this.forms.set(token, { ...base, resolve, timer });
      if (req.signal?.aborted) void end("↩️ Cancelled — resolved elsewhere");
      else req.signal?.addEventListener("abort", () => void end("↩️ Cancelled — resolved elsewhere"), { once: true });
    });
  }

  private async submitForm(p: any, token: string, chat = false): Promise<void> {
    const f = this.forms.get(token);
    const userId = String(p.user?.id ?? "");
    const channel = String(p.channel?.id ?? f?.channel ?? "");
    if (!f) { if (channel && userId) await this.web("chat.postEphemeral", { channel, user: userId, text: "Expired" }); return; }
    if (!f.req.approverIds.includes(userId)) {
      await this.web("chat.postEphemeral", { channel: f.channel, user: userId, text: "You are not allowed to answer this" });
      return;
    }
    if (chat) {
      this.forms.delete(token);
      clearTimeout(f.timer);
      await this.closeForm(f, undefined, `💬 ${(await this.userName(userId)).name} chose to talk about it in the chat`);
      f.resolve("chat");
      return;
    }
    const values = p.state?.values ?? {};
    const answers: Record<string, string> = {};
    const missing: string[] = [];
    f.req.questions.forEach((q, i) => {
      const v = values[`q:${i}`]?.[`uq_q:${token}:${i}`];
      const picked: any[] = q.multiSelect ? (v?.selected_options ?? []) : v?.selected_option ? [v.selected_option] : [];
      const labels = picked.map((o) => q.options[Number(o?.value)]?.label).filter((l): l is string => !!l);
      // Typed text answers the question on its own (one choice) or adds to the boxes ticked (several).
      const own = String(values[`o:${i}`]?.[`uq_qo:${token}:${i}`]?.value ?? "").trim();
      if (own) { if (q.multiSelect) labels.push(own); else labels.splice(0, labels.length, own); }
      if (labels.length) answers[q.question] = labels.join(", "); else missing.push(q.header || q.question);
    });
    if (missing.length) {
      await this.web("chat.postEphemeral", { channel: f.channel, user: userId, ...(p.message?.thread_ts ? { thread_ts: p.message.thread_ts } : {}),
        text: `Please answer: ${missing.join(", ")}` });
      return;
    }
    this.forms.delete(token);
    clearTimeout(f.timer);
    await this.closeForm(f, answers, `✅ Answered by ${(await this.userName(userId)).name}`);
    f.resolve(answers);
  }

  /** The form gives way to its questions with the answers (or what ended it). */
  private async closeForm(f: Omit<PendingForm, "resolve">, answers: Record<string, string> | undefined, outcome: string) {
    const blocks: unknown[] = f.req.questions.map((q) => ({ type: "section", text: { type: "mrkdwn",
      text: clip(`${questionText(q)}${answers?.[q.question] ? `\n→ *${mrkdwnEscape(answers[q.question]!)}*` : ""}`, 3000) } }));
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: mrkdwnEscape(outcome) }] });
    const r = await this.web("chat.update", { channel: f.channel, ts: f.ts, text: outcome, blocks });
    if (!r?.ok) this.log.warn(`slack: could not update the question form: ${r?.error ?? "?"}`);
  }

  // ── agent mode (docs §19.5) ──────────────────────────────────────────────

  private get agentMode(): boolean { return !!this.opts.agent?.enabled; }
  /** Latest app_context_changed entities per user (what they are looking at in Slack). */
  private readonly appContext = new Map<string, any[]>();
  /** Titles waiting for their session to exist (autoTitle). */
  private pendingTitles = new Map<string, { title: string; tries: number }>();
  /** The team for channel streams' recipient_team_id (auth.test; the org id on an org install, which S0 found works). */
  private teamId: string | null = null;
  /** Last accepted human sender per channel thread ("<channel>:<thread>"), the recipient of a channel stream. */
  private threadUser = new Map<string, string>();
  /** showActivity: a setStatus in flight per thread, and the line waiting to follow it. */
  private activity = new Map<string, { next?: string }>();
  /** Sessions ("<channel>:<thread>") the user renamed: no more automatic titles there. */
  private readonly userTitled = new Set<string>();
  private readonly promptsSet = new Set<string>();
  /** Last status sent per session, and the timer that renews "processing" (it lapses after an hour). */
  private readonly sessionStatus = new Map<string, { status: string; renew?: ReturnType<typeof setInterval> }>();

  private async handleAgentEvent(e: any): Promise<void> {
    switch (e.type) {
      case "app_home_opened": {
        const prompts = this.opts.agent?.suggestedPrompts ?? [];
        if (e.tab !== "messages" || !prompts.length || !e.channel || this.promptsSet.has(String(e.channel))) return;
        if (e.context?.entities) this.appContext.set(String(e.user), e.context.entities);
        // No thread_ts in agent view: there it makes the call fail silently (assistant.threads.setSuggestedPrompts).
        this.promptsSet.add(String(e.channel)); // before the call: the tab is often opened twice in a row
        const r = await this.web("assistant.threads.setSuggestedPrompts", { channel_id: String(e.channel), prompts });
        if (!r?.ok) { this.promptsSet.delete(String(e.channel)); this.log.warn(`slack: setSuggestedPrompts failed: ${r?.error ?? "?"}`); }
        return;
      }
      case "app_context_changed":
        if (e.user) this.appContext.set(String(e.user), Array.isArray(e.context?.entities) ? e.context.entities : []);
        return;
      case "agent_session_stopped": {
        // Only by a user we accept. In a DM the key is built from the presser's own id, so it can only reach their own
        // session; a channel thread is a session only with agent.channels on, and then any accepted user may stop it.
        if (!e.channel || !e.thread_ts || !e.user) return;
        const user = String(e.user);
        if (!this.opts.allowedUserIds.includes(user) && !this.paired.has(user)) return;
        const key = this.sessionKey(String(e.channel), String(e.thread_ts), user);
        if (!key) return;
        this.log.info(`slack: stop pressed in ${key}`);
        this.sink?.interrupt?.(key);
        return;
      }
      case "agent_session_title_changed":
        if (e.channel && e.thread_ts) this.userTitled.add(`${e.channel}:${e.thread_ts}`);
        return;
    }
  }

  /** "[Slack: the user is looking at #general]" from the message's app_context or the latest app_context_changed. */
  private async contextLines(userId: string, e: any): Promise<string[] | undefined> {
    const entities: any[] = e.app_context?.entities ?? e.context?.entities ?? this.appContext.get(userId) ?? [];
    const names: string[] = [];
    for (const en of entities.slice(0, 3)) {
      if (en?.type === "slack#/types/channel_id" && typeof en.value === "string") names.push((await this.channelName(en.value)) ?? en.value);
      else if (en?.type === "slack#/types/message_context" && en.value?.channel_id) {
        names.push(`a message in ${(await this.channelName(String(en.value.channel_id))) ?? en.value.channel_id} (ts ${en.value.message_ts})`);
      }
    }
    return names.length ? [`[Slack: the user is looking at ${names.join(", ")}]`] : undefined;
  }

  /** Title a new session from its first line. Slack refuses the rename (not_authorized) until the session exists, which
   *  is once the bot has set a status in the thread (e2e), so the title waits for turnState. */
  private async autoTitle(channel: string, threadTs: string, text: string) {
    if (this.opts.agent?.titles !== "auto" || this.userTitled.has(`${channel}:${threadTs}`)) return;
    const line = text.split("\n").map((l) => l.trim()).find(Boolean);
    if (!line) return;
    const title = [...line].length > 60 ? [...line].slice(0, 59).join("") + "…" : line;
    this.pendingTitles.set(`${channel}:${threadTs}`, { title, tries: 0 });
  }

  private async flushTitle(channel: string, threadTs: string) {
    const key = `${channel}:${threadTs}`;
    const p = this.pendingTitles.get(key);
    if (!p) return;
    if (this.userTitled.has(key)) { this.pendingTitles.delete(key); return; }
    const r = await this.web("agents.sessions.rename", { channel_id: channel, thread_ts: threadTs, title: p.title });
    if (r?.ok || ++p.tries >= 2) this.pendingTitles.delete(key);
    if (!r?.ok) this.log[p.tries >= 2 ? "warn" : "debug"](`slack: agents.sessions.rename failed: ${r?.error ?? "?"}`);
  }

  /**
   * The agent session `target` is in, if any: an agent-mode DM thread, or (with agent.channels) a channel thread of a
   * thread-per-message channel. A channel stream needs the human it answers: the last accepted sender in the thread.
   */
  private async agentSession(target: { chatId: string; threadId?: string }):
    Promise<{ channel: string; thread_ts: string; recipient?: { recipient_user_id: string; recipient_team_id: string } } | undefined> {
    if (!this.agentMode || !target.threadId) return undefined;
    const channel = await this.resolveChannel(target.chatId);
    if (!channel) return undefined;
    const thread_ts = target.threadId;
    if (channel.startsWith("D")) return { channel, thread_ts };
    if (!this.opts.agent?.channels || this.modeFor(channel) !== "thread-per-message") return undefined;
    const user = this.threadUser.get(`${channel}:${thread_ts}`);
    if (!user || !this.teamId) return undefined;
    return { channel, thread_ts, recipient: { recipient_user_id: user, recipient_team_id: this.teamId } };
  }

  /** The UniQlaw channel key of an agent session (undefined: not one). */
  private sessionKey(channel: string, thread: string, userId: string): string | undefined {
    if (channel.startsWith("D")) return `slack:dm:${userId}:${thread}`;
    if (this.opts.agent?.channels && this.modeFor(channel) === "thread-per-message") return `slack:${channel}:${thread}`;
    return undefined;
  }

  /** Session status in agent mode: working → processing (renewed every 50 minutes), waiting → suspended, idle → active. */
  async turnState(target: Target, state: "working" | "waiting" | "idle"): Promise<void> {
    const sess = await this.agentSession(target);
    if (!sess) return;
    const { channel } = sess;
    const key = `${channel}:${target.threadId}`;
    const status = state === "working" ? "processing" : state === "waiting" ? "suspended" : "active";
    const prev = this.sessionStatus.get(key);
    if (prev?.status === status) return;
    clearInterval(prev?.renew);
    const send = async () => {
      const r = await this.web("agents.sessions.setStatus", { channel_id: channel, thread_ts: target.threadId, status });
      if (!r?.ok) this.log.warn(`slack: agents.sessions.setStatus ${status} failed: ${r?.error ?? "?"}`);
      else await this.flushTitle(channel, target.threadId!);
    };
    const renew = status === "processing" ? setInterval(() => void send(), 50 * 60_000) : undefined;
    if (status === "active") this.sessionStatus.delete(key); else this.sessionStatus.set(key, { status, ...(renew ? { renew } : {}) });
    await send();
  }

  /**
   * Native streaming (chat.startStream / appendStream / stopStream) in agent-mode DM threads; undefined elsewhere, so
   * the runtime edits a message as before. Text only (tool calls go to openTaskStream). The runtime edits the message
   * to its final text after stop() only if that differs.
   */
  async openStream(target: Target, markdown: string): Promise<LiveStream | undefined> {
    if (this.opts.agent?.streaming === "edit" || !markdown) return undefined;
    const sess = await this.agentSession(target);
    if (!sess) return undefined;
    const { channel, thread_ts, recipient } = sess;
    const r = await this.web("chat.startStream", { channel, thread_ts, markdown_text: fixEmphasis(markdown), ...recipient });
    if (!r?.ok || !r.ts) { this.log.warn(`slack: chat.startStream failed: ${r?.error ?? "?"}; editing instead`); return undefined; }
    const ts = String(r.ts);
    let open = true;
    let total = markdown.length;
    // Over: no more appends; stopStream only while Slack still streams it.
    const OVER = new Set(["stopped_by_user", "message_not_in_streaming_state", "msg_too_long", "message_not_found"]);
    const stop = async () => {
      if (!open) return;
      open = false;
      // Keep the session's status: stopStream would set it to active, but the turn may go on (more text, tools).
      const session_status = this.sessionStatus.get(`${channel}:${thread_ts}`)?.status ?? "active";
      const s = await this.web("chat.stopStream", { channel, ts, session_status });
      if (!s?.ok && !OVER.has(String(s?.error))) this.log.warn(`slack: chat.stopStream failed: ${s?.error ?? "?"}`);
    };
    return {
      ref: { platform: "slack", chatId: channel, messageId: ts, threadId: thread_ts },
      limit: SLACK_STREAM_CHARS,
      append: async (more: string) => {
        if (!open) return false;
        // 12,000 characters per stream: stop short of it; the final edit (or a new message) carries the rest.
        if (total + more.length > SLACK_STREAM_CHARS) { await stop(); return false; }
        const a = await this.web("chat.appendStream", { channel, ts, markdown_text: more });
        if (a?.ok) { total += more.length; return true; }
        if (OVER.has(String(a?.error))) open = false;
        else this.log.warn(`slack: chat.appendStream failed: ${a?.error ?? "?"}`);
        return false;
      },
      stop,
    };
  }

  /**
   * Tool calls as task cards (task_update chunks, timeline display) in agent-mode DM threads; undefined elsewhere.
   * Checked in S0: a stream may hold only chunks; a later chunk with the same id updates that card.
   */
  async openTaskStream(target: Target, first: TaskUpdate): Promise<TaskStream | undefined> {
    const mode = this.opts.agent?.tasks ?? "timeline";
    if (mode !== "timeline" && mode !== "plan") return undefined;
    const sess = await this.agentSession(target);
    if (!sess) return undefined;
    const { channel, thread_ts, recipient } = sess;
    const r = await this.web("chat.startStream", { channel, thread_ts, task_display_mode: mode, chunks: [taskChunk(first)], ...recipient });
    if (!r?.ok || !r.ts) { this.log.warn(`slack: chat.startStream (tasks) failed: ${r?.error ?? "?"}; using the status message`); return undefined; }
    const ts = String(r.ts);
    let open = true;
    return {
      ref: { platform: "slack", chatId: channel, messageId: ts, threadId: thread_ts },
      task: async (t: TaskUpdate) => {
        if (!open) return false;
        const a = await this.web("chat.appendStream", { channel, ts, chunks: [taskChunk(t)] });
        if (a?.ok) return true;
        open = false;
        this.log.warn(`slack: chat.appendStream (tasks) failed: ${a?.error ?? "?"}`);
        return false;
      },
      stop: async () => {
        if (!open) return;
        open = false;
        const session_status = this.sessionStatus.get(`${channel}:${thread_ts}`)?.status ?? "active";
        await this.web("chat.stopStream", { channel, ts, session_status });
      },
    };
  }

  operatorTargets(): Target[] {
    return this.opts.operatorUserIds.map((id) => ({ platform: "slack", chatId: this.dmByUser.get(id) ?? `dm:${id}` }));
  }

  /** "slack:<channel>", "slack:<channel>:<threadTs>", "slack:dm:<userId>", "slack:dm:<userId>:<threadTs>" (agent mode). */
  parseTarget(s: string): Target | undefined {
    const dm = /^slack:dm:([A-Z0-9]+)(?::(\d+\.\d+))?$/.exec(s.trim());
    if (dm) return { platform: "slack", chatId: `dm:${dm[1]}`, ...(dm[2] ? { threadId: dm[2] } : {}) };
    const m = /^slack:([A-Z0-9]+)(?::(\d+\.\d+))?$/.exec(s.trim());
    return m ? { platform: "slack", chatId: m[1]!, ...(m[2] ? { threadId: m[2] } : {}) } : undefined;
  }

  channelKeyForTarget(t: Target): string {
    // DMs are keyed by user id so "slack:dm:<userId>" round-trips through parseTarget; in agent mode a DM thread is
    // its own session, "slack:dm:<userId>:<threadTs>".
    const thread = this.agentMode && t.threadId ? `:${t.threadId}` : "";
    if (t.chatId.startsWith("dm:")) return `slack:${t.chatId}${thread}`;
    for (const [user, ch] of this.dmByUser) if (ch === t.chatId) return `slack:dm:${user}${thread}`;
    if (t.threadId && this.modeFor(t.chatId) === "thread-per-message") return `slack:${t.chatId}:${t.threadId}`;
    return `slack:${t.chatId}`;
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async resolveChannel(chatId: string): Promise<string | undefined> {
    if (!chatId.startsWith("dm:")) return chatId;
    const user = chatId.slice(3);
    const cached = this.dmByUser.get(user);
    if (cached) return cached;
    const r = await this.web("conversations.open", { users: user });
    const id = r?.ok ? r.channel?.id : undefined;
    if (!id) { this.log.error(`slack: conversations.open failed for ${user}: ${r?.error ?? "?"}`); return undefined; }
    this.dmByUser.set(user, String(id));
    return String(id);
  }

  /** Slack's external upload flow: get an upload URL, POST the bytes, then complete into the channel/thread. */
  async sendFile(target: Target, file: OutboundFile): Promise<MsgRef | undefined> {
    const channel = await this.resolveChannel(target.chatId);
    if (!channel) return undefined;
    const blob = Bun.file(file.path);
    const form = new URLSearchParams({ filename: file.name, length: String(blob.size) });
    const u = await this.call("files.getUploadURLExternal", this.opts.botToken, form.toString(), "application/x-www-form-urlencoded");
    if (!u?.ok || !u.upload_url || !u.file_id) { this.log.error(`slack: files.getUploadURLExternal failed: ${u?.error ?? "?"}`); return undefined; }
    try {
      const up = new FormData();
      up.append("file", blob, file.name);
      const res = await fetch(String(u.upload_url), { method: "POST", body: up });
      if (!res.ok) { this.log.error(`slack: file upload failed (${res.status})`); return undefined; }
    } catch (err) {
      this.log.error(`slack: file upload failed: ${String(err)}`);
      return undefined;
    }
    const done = await this.web("files.completeUploadExternal", { files: [{ id: u.file_id, title: file.name }], channel_id: channel,
      ...(target.threadId ? { thread_ts: target.threadId } : {}), ...(file.caption ? { initial_comment: markdownToMrkdwn(file.caption) } : {}) });
    if (!done?.ok) { this.log.error(`slack: files.completeUploadExternal failed: ${done?.error ?? "?"}`); return undefined; }
    if (target.threadId) this.botThreads.add(`${channel}:${target.threadId}`);
    return { platform: "slack", chatId: channel, messageId: String(u.file_id), ...(target.threadId ? { threadId: target.threadId } : {}) };
  }

  private async web(method: string, body?: Record<string, unknown>): Promise<any> {
    return this.call(method, this.opts.botToken, body ? JSON.stringify(body) : undefined, "application/json; charset=utf-8");
  }

  private async appLevel(method: string): Promise<any> {
    return this.call(method, this.opts.appToken, undefined, "application/x-www-form-urlencoded");
  }

  private async call(method: string, token: string, body: string | undefined, type: string, retry = true): Promise<any> {
    try {
      const res = await fetch(`${this.opts.webApiBase}/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": type }, body });
      if (res.status === 429 && retry) {
        await sleep(Math.min(Number(res.headers.get("retry-after") ?? 1) * 1000, 10_000));
        return this.call(method, token, body, type, false);
      }
      if (method === "auth.test") this.grantedScopes = res.headers.get("x-oauth-scopes");
      const json = await res.json().catch(() => null);
      this.log.debug(`slack: ${method} ${json?.ok ? "ok" : `failed: ${json?.error ?? res.status}`}${json?.ts ? ` ts=${json.ts}` : ""}${body && body.length < 300 ? "" : ` (${body?.length ?? 0} bytes)`}`);
      return json;
    } catch (err) {
      this.log.warn(`slack: ${method} request failed`, { err: String(err) });
      return null;
    }
  }
}

/** An inbound lookup (users.info, conversations.info, agent context) that takes longer: the message goes on without it. */
export const LOOKUP_TIMEOUT_MS = 10_000;
/** A message's attachment downloads together; past it the message goes on without them. */
export const ATTACHMENTS_TIMEOUT_MS = 120_000;

/** Plain-text chunk size when Slack refuses our blocks (the size used before Block Kit). */
const PLAIN_CHUNK = 3500;
/** Errors that mean the blocks themselves were refused (docs.slack.dev chat.postMessage); worth a plain-text retry. */
function isBlockError(err: unknown): boolean {
  return typeof err === "string" && /^(invalid_blocks|invalid_blocks_format|msg_blocks_too_long|invalid_arguments)$/.test(err);
}

function clip(s: string, max: number): string { return s.length > max ? s.slice(0, max - 1) + "…" : s; }
