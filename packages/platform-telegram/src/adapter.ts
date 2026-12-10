// Telegram PlatformAdapter. Ported from claudeclaw-v2 platforms/telegram.ts and
// the telegram-specific routing in daemon.ts (UniQlaw: every chat is its own session, DM → "telegram:<userId>", group → "telegram:<id>").
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { PlatformStartError, fetchImage, replySnippet, type PlatformImage } from "@uniqlaw/core";
import type {
  Attachment, ChoiceRequest, InboundMessage, InboundSink, Logger, MsgRef, PlatformAdapter,
  OutboundFile, PlatformCapabilities, PlatformCommand, PlatformHealth, ReplyContext, Target,
} from "@uniqlaw/core";
import { TelegramApi, type ApiResult, type TgCallbackQuery, type TgFile, type TgMessage, type TgUpdate, type TgUser } from "./api.ts";
import {
  chunkHtml, chunkText, escapeHtml, htmlToPlain, markdownToTelegramHtml, normalizeCommandName, normalizeEmoji,
  TG_HTML_LIMIT, TG_MSG_LIMIT, TG_REACTION_EMOJIS,
} from "./format.ts";
import { chunkRichMarkdown, richMessageText, toRichMarkdown } from "./rich.ts";

export interface TelegramAdapterOptions {
  token: string;
  apiBase: string;
  allowedUserIds: string[];
  /** When non-empty, group messages are only accepted from these chats. */
  allowedGroupIds: string[];
  operatorUserIds: string[];
  pollSeconds: number;
  /** Use sendRichMessage / editMessageText(rich_message) for replies (default true). */
  richMessages?: boolean;
  /** Absolute dir for downloaded attachments (`<stateDir>/attachments`). */
  attachmentsDir: string;
  log: Logger;
}

interface PendingChoice {
  chatId: string;
  messageId: number;
  req: ChoiceRequest;
  html: string;
  resolve: (idx: number | null) => void;
  /** undefined: timeoutMs 0, wait until answered. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

const ALLOWED_UPDATES = ["message", "edited_message", "callback_query"];

const TG_UPLOAD: Record<OutboundFile["kind"], [string, string]> = {
  image: ["sendPhoto", "photo"], audio: ["sendAudio", "audio"], voice: ["sendVoice", "voice"], video: ["sendVideo", "video"], file: ["sendDocument", "document"],
};

export class TelegramAdapter implements PlatformAdapter {
  readonly name = "telegram";
  readonly capabilities: PlatformCapabilities = {
    edit: true, delete: true, reactions: true, buttons: true, typing: true, maxMessageLength: TG_MSG_LIMIT,
    editIntervalMs: 1000,
  };

  private readonly api: TelegramApi;
  private readonly log: Logger;
  private sink: InboundSink | null = null;
  private paired = new Set<string>();
  setPairedUsers(userIds: string[]) { this.paired = new Set(userIds); }
  private offset = 0;
  /** The offset stop() already confirmed (a second stop() doesn't wait on Telegram again). */
  private confirmedOffset = 0;
  private running = false;
  private abort: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private bot: TgUser | null = null;
  private readonly pending = new Map<string, PendingChoice>();
  private readonly healthState: PlatformHealth = { consecutiveFailures: 0 };

  constructor(private readonly opts: TelegramAdapterOptions) {
    this.api = new TelegramApi(opts.apiBase, opts.token);
    this.rich = opts.richMessages !== false;
    this.log = opts.log;
    if (opts.allowedUserIds.length === 0) {
      this.log.warn("telegram: allowedUserIds is empty — every inbound message will be rejected");
    }
  }

  /** Bot identity from getMe (available after start()). */
  get botUser(): TgUser | null { return this.bot; }

  health(): PlatformHealth { return { ...this.healthState }; }

  private noteOk(kind: "poll" | "send") {
    this.healthState.consecutiveFailures = 0;
    if (kind === "poll") this.healthState.lastPollAt = Date.now(); else this.healthState.lastSendAt = Date.now();
  }

  private noteFail(error: string) {
    this.healthState.consecutiveFailures++;
    this.healthState.lastError = error;
    this.healthState.lastErrorAt = Date.now();
  }

  /** api.call that records the outcome in health(). Outbound calls only (the poll loop records its own). */
  private async call<T = unknown>(method: string, body: Record<string, unknown> = {}): Promise<ApiResult<T>> {
    try {
      const r = await this.api.call<T>(method, body);
      // 4xx other than 429 is about this request (bad entity, message gone), not the connection.
      if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429)) this.noteOk("send");
      else this.noteFail(`${method}: ${r.status} ${r.description ?? ""}`.trim());
      return r;
    } catch (e) {
      this.noteFail(`${method}: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
  }

  async start(sink: InboundSink, signal?: AbortSignal): Promise<void> {
    if (this.running) return;
    this.sink = sink;
    let me: ApiResult<TgUser>;
    try { me = await this.api.call<TgUser>("getMe", {}, signal); }
    catch (e) { this.noteFail(`getMe: ${e instanceof Error ? e.message : String(e)}`); throw e; }
    if (!me.ok || !me.result) {
      const msg = `telegram getMe failed (${me.status}): ${me.description ?? "no response"}`;
      this.noteFail(msg);
      // Wrong / revoked token: retrying won't help.
      if (me.status === 401 || me.status === 404) throw new PlatformStartError(msg);
      throw new Error(msg);
    }
    this.noteOk("poll");
    this.bot = me.result;
    this.running = true;
    this.abort = new AbortController();
    this.loopPromise = this.loop();
    this.log.info(`telegram: long-poll started as @${this.bot.username ?? this.bot.id}`);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    await this.loopPromise?.catch(() => {});
    this.loopPromise = null;
    // Telegram only forgets updates once a later getUpdates passes a higher offset. Confirm what we handled,
    // or a restarted daemon receives the last message(s) again. Anything returned here stays unconfirmed.
    // Bounded: an unresponsive Telegram must not hold up a restart (at worst the last update comes again).
    if (this.offset > 0 && this.offset !== this.confirmedOffset) {
      this.confirmedOffset = this.offset;
      await this.api.call("getUpdates", { offset: this.offset, timeout: 0, limit: 1 }, null, 5000).catch(() => {});
    }
    for (const [token, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(token);
      p.resolve(null);
    }
    this.log.info("telegram: stopped");
  }

  // ── outbound ─────────────────────────────────────────────────────────────

  /** False once the Bot API said it has no rich messages (an older self-hosted server): HTML from then on. */
  private rich = true;
  /** What we sent, by "<chat>:<message id>": Message has no `text` for rich messages, and reply context needs it. */
  private readonly sentText = new Map<string, string>();
  private remember(chatId: string, id: number, md: string) {
    this.sentText.set(`${chatId}:${id}`, md);
    if (this.sentText.size > 500) this.sentText.delete(this.sentText.keys().next().value!);
  }

  /** A rich-message call; undefined when rich messages are off or unknown to this Bot API server. */
  private async richCall<T>(method: string, body: Record<string, unknown>) {
    if (!this.rich) return undefined;
    const r = await this.call<T>(method, body);
    if (!r.ok && r.status === 404) {
      this.log.warn(`telegram: ${method} not supported by this Bot API server (${r.description ?? "404"}); using HTML messages`);
      this.rich = false;
      return undefined;
    }
    return r;
  }

  async send(target: Target, markdown: string): Promise<MsgRef | undefined> {
    if (!markdown) return undefined;
    if (this.rich) {
      let first: MsgRef | undefined;
      // Chunk the agent's Markdown, then escape each piece: a refused piece goes out through the HTML path unescaped.
      for (const [i, md] of chunkRichMarkdown(markdown).entries()) {
        const r = await this.richCall<{ message_id: number }>("sendRichMessage", { ...this.targetFields(target, i === 0), rich_message: { markdown: toRichMarkdown(md) } });
        if (r?.ok && r.result) {
          this.remember(target.chatId, r.result.message_id, md);
          first ??= this.ref(target, r.result.message_id);
          continue;
        }
        if (r) this.log.warn(`telegram: sendRichMessage failed (${r.status}): ${r.description ?? ""}; sending as HTML`);
        const { replyToMessageId: _r, ...rest } = target;
        const ref = await this.sendHtml(i === 0 ? target : rest, md);
        first ??= ref;
      }
      return first;
    }
    return this.sendHtml(target, markdown);
  }

  private async sendHtml(target: Target, markdown: string): Promise<MsgRef | undefined> {
    const chunks = chunkHtml(markdownToTelegramHtml(markdown), TG_HTML_LIMIT);
    let first: MsgRef | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const base = this.targetFields(target, i === 0);
      let r = await this.call<{ message_id: number }>("sendMessage", {
        ...base, text: chunks[i], parse_mode: "HTML", link_preview_options: { is_disabled: true },
      });
      if (!r.ok) {
        // HTML payload probably broke the parser — retry the same chunk as plain text.
        this.log.warn(`telegram: sendMessage HTML failed (${r.status}): ${r.description ?? ""}; retrying as plain text`);
        for (const plain of chunkText(htmlToPlain(chunks[i]!), TG_MSG_LIMIT)) {
          r = await this.call<{ message_id: number }>("sendMessage", {
            ...base, text: plain, link_preview_options: { is_disabled: true },
          });
          if (!r.ok) this.log.error(`telegram: plain fallback failed (${r.status}): ${r.description ?? ""}`);
          else if (!first && r.result) first = this.ref(target, r.result.message_id);
        }
        continue;
      }
      if (!first && r.result) first = this.ref(target, r.result.message_id);
    }
    return first;
  }

  async edit(ref: MsgRef, markdown: string): Promise<boolean> {
    const id = Number(ref.messageId);
    if (!Number.isFinite(id)) return false;
    if (this.rich) {
      if (chunkRichMarkdown(markdown).length !== 1) return false; // multi-message edits unsupported → caller sends instead
      const r = await this.richCall("editMessageText", { chat_id: ref.chatId, message_id: id, rich_message: { markdown: toRichMarkdown(markdown) } });
      if (r?.ok || r?.description?.includes("message is not modified")) { this.remember(ref.chatId, id, markdown); return true; }
      if (r) this.log.warn(`telegram: editMessageText (rich) failed (${r.status}): ${r.description ?? ""}; trying HTML`);
    }
    const chunks = chunkHtml(markdownToTelegramHtml(markdown), TG_HTML_LIMIT);
    if (chunks.length !== 1) return false; // multi-chunk edits unsupported → caller sends instead
    const r = await this.call("editMessageText", {
      chat_id: ref.chatId, message_id: id, text: chunks[0], parse_mode: "HTML", link_preview_options: { is_disabled: true },
    });
    if (r.ok || r.description?.includes("message is not modified")) return true;
    this.log.warn(`telegram: editMessageText failed (${r.status}): ${r.description ?? ""}`);
    return false;
  }

  async delete(ref: MsgRef): Promise<boolean> {
    const id = Number(ref.messageId);
    if (!Number.isFinite(id)) return false;
    const r = await this.call("deleteMessage", { chat_id: ref.chatId, message_id: id });
    if (r.ok || r.description?.includes("message to delete not found")) return true;
    this.log.warn(`telegram: deleteMessage failed (${r.status}): ${r.description ?? ""}`);
    return false;
  }

  /** Replaces the bot's reactions (setMessageReaction is replace-not-append). */
  async react(ref: MsgRef, emojis: string[]): Promise<void> {
    const supported = emojis.map(normalizeEmoji).filter((e) => TG_REACTION_EMOJIS.has(e));
    const dropped = emojis.filter((e) => !TG_REACTION_EMOJIS.has(normalizeEmoji(e)));
    if (dropped.length) this.log.warn(`telegram: dropping unsupported reactions: ${dropped.join(" ")}`);
    if (!supported.length && emojis.length) return;
    const r = await this.call("setMessageReaction", {
      chat_id: ref.chatId, message_id: Number(ref.messageId),
      reaction: supported.map((emoji) => ({ type: "emoji", emoji })), is_big: false,
    });
    if (!r.ok) this.log.warn(`telegram: setMessageReaction failed (${r.status}): ${r.description ?? ""}`);
  }

  async typing(target: Target): Promise<void> {
    try {
      await this.call("sendChatAction", {
        chat_id: target.chatId, action: "typing",
        ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
      });
    } catch { /* cosmetic */ }
  }

  async askChoice(target: Target, req: ChoiceRequest): Promise<number | null> {
    const token = randomBytes(6).toString("hex");
    const html = req.body
      ? `<b>${escapeHtml(req.title)}</b>\n\n${markdownToTelegramHtml(req.body)}`
      : `<b>${escapeHtml(req.title)}</b>`;
    const text = chunkHtml(html, TG_HTML_LIMIT)[0] ?? escapeHtml(req.title);
    const keyboard = req.options.map((label, i) => [{ text: label.slice(0, 64), callback_data: `c:${token}:${i}` }]);
    const r = await this.call<{ message_id: number }>("sendMessage", {
      ...this.targetFields(target, true), text, parse_mode: "HTML",
      link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: keyboard },
    });
    if (!r.ok || !r.result) {
      this.log.error(`telegram: askChoice send failed (${r.status}): ${r.description ?? ""}`);
      return null;
    }
    const messageId = r.result.message_id;
    return new Promise<number | null>((resolve) => {
      // timeoutMs 0 = wait for an answer indefinitely (permissions.approval.timeoutSec: 0).
      const timer = req.timeoutMs > 0 ? setTimeout(async () => {
        if (!this.pending.delete(token)) return;
        await this.finishChoice(target.chatId, messageId, text, "⏱ Timed out — no answer").catch(() => {});
        resolve(null);
      }, req.timeoutMs) : undefined;
      // Empty approverIds = this platform's configured operators (core doesn't know platform user ids).
      const approverIds = req.approverIds.length ? req.approverIds : this.opts.operatorUserIds;
      this.pending.set(token, { chatId: target.chatId, messageId, req: { ...req, approverIds }, html: text, resolve, timer });
      // Settled elsewhere (provider UI, turn ended): drop the buttons and say so.
      const cancel = async () => {
        if (!this.pending.delete(token)) return;
        clearTimeout(timer);
        await this.finishChoice(target.chatId, messageId, text, "↩️ Cancelled — resolved elsewhere").catch(() => {});
        resolve(null);
      };
      if (req.signal?.aborted) void cancel(); else req.signal?.addEventListener("abort", () => void cancel(), { once: true });
    });
  }

  async setCommands(cmds: PlatformCommand[]): Promise<void> {
    const seen = new Set<string>();
    const commands: { command: string; description: string }[] = [];
    for (const c of cmds) {
      const name = normalizeCommandName(c.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      commands.push({ command: name, description: (c.description || "-").slice(0, 256) });
      if (commands.length >= 100) break; // Telegram limit
    }
    const r = await this.call("setMyCommands", { commands });
    if (r.ok) this.log.info(`telegram: registered ${commands.length} command(s)`);
    else this.log.warn(`telegram: setMyCommands failed (${r.status}): ${r.description ?? ""}`);
  }

  operatorTargets(): Target[] {
    return this.opts.operatorUserIds.map((id) => ({ platform: "telegram", chatId: id }));
  }

  /** "telegram:<chatId>" or "telegram:<chatId>:<threadId>". */
  parseTarget(s: string): Target | undefined {
    const m = /^telegram:(-?\d+)(?::(\d+))?$/.exec(s.trim());
    if (!m) return undefined;
    return { platform: "telegram", chatId: m[1]!, ...(m[2] ? { threadId: m[2] } : {}) };
  }

  /** Every chat (DM or group) is its own session: "telegram:<chatId>". */
  channelKeyForTarget(t: Target): string {
    return `telegram:${t.chatId}`;
  }

  /** A user's latest profile photo, or a group's photo. The file URL carries the bot token, so the daemon fetches
   *  it and the browser only ever sees the image. */
  async picture(o: { userId: string } | { chatId: string }): Promise<PlatformImage | undefined> {
    let fileId: string | undefined;
    if ("userId" in o) {
      const r = await this.api.call<{ photos?: { file_id: string; width: number }[][] }>("getUserProfilePhotos", { user_id: Number(o.userId), limit: 1 }).catch(() => undefined);
      const sizes = r?.result?.photos?.[0];
      fileId = (sizes?.find((x) => x.width >= 96) ?? sizes?.at(-1))?.file_id;
    } else {
      const r = await this.api.call<{ photo?: { small_file_id: string } }>("getChat", { chat_id: o.chatId }).catch(() => undefined);
      fileId = r?.result?.photo?.small_file_id;
    }
    if (!fileId) return undefined;
    const f = await this.api.call<{ file_path?: string }>("getFile", { file_id: fileId }).catch(() => undefined);
    return f?.result?.file_path ? fetchImage(`${this.opts.apiBase}/file/bot${this.opts.token}/${f.result.file_path}`) : undefined;
  }

  // ── inbound ──────────────────────────────────────────────────────────────

  private async loop(): Promise<void> {
    let backoff = 1000;
    while (this.running) {
      try {
        const r = await this.api.call<TgUpdate[]>("getUpdates", {
          offset: this.offset, timeout: this.opts.pollSeconds, allowed_updates: ALLOWED_UPDATES,
        }, this.abort?.signal, this.opts.pollSeconds * 1000 + 15_000);
        if (!r.ok || !Array.isArray(r.result)) {
          this.noteFail(`getUpdates: ${r.status} ${r.description ?? ""}`.trim());
          if (r.status === 409) this.log.error("telegram: getUpdates 409 — another poller is using this bot token");
          else this.log.warn(`telegram: getUpdates failed (${r.status}): ${r.description ?? ""}`);
          await sleep(backoff, this.abort?.signal);
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
        backoff = 1000;
        this.noteOk("poll");
        for (const update of r.result) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          try { await this.handleUpdate(update); }
          catch (err) { this.log.error("telegram: update handler error", { err }); }
        }
      } catch (err) {
        if (this.abort?.signal.aborted) break;
        this.noteFail(`getUpdates: ${err instanceof Error ? err.message : String(err)}`);
        this.log.warn("telegram: poll loop error", { err });
        await sleep(backoff, this.abort?.signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  /** Exposed for tests; normally driven by the poll loop. */
  async handleUpdate(update: TgUpdate): Promise<void> {
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const msg = update.message ?? update.edited_message;
    if (!msg?.from || msg.from.is_bot) return;
    if (msg.chat.type === "channel") return;

    const fromId = String(msg.from.id);
    if (!this.opts.allowedUserIds.includes(fromId) && !this.paired.has(fromId)) {
      this.log.debug(`telegram: rejected message from non-allowlisted user ${fromId}`);
      if (msg.chat.type === "private") this.sink?.unknownSender?.({ platform: "telegram", userId: fromId, name: displayName(msg.from),
        ...(msg.from.username ? { username: msg.from.username } : {}), replyTarget: { platform: "telegram", chatId: String(msg.chat.id) } });
      return;
    }
    const isDM = msg.chat.type === "private";
    if (!isDM && this.opts.allowedGroupIds.length > 0 && !this.opts.allowedGroupIds.includes(String(msg.chat.id))) {
      this.log.debug(`telegram: rejected message from non-allowlisted group ${msg.chat.id}`);
      return;
    }

    let text = (msg.text ?? msg.caption ?? (msg.rich_message ? richMessageText(msg.rich_message) : "")).trim();
    const addressed = isDM || this.isAddressed(msg, text);
    text = this.stripBotSuffix(text);
    const attachments = await this.collectAttachments(msg);
    if (!text && attachments.length === 0) return;

    const chatId = String(msg.chat.id);
    const threadId = msg.is_topic_message && msg.message_thread_id ? String(msg.message_thread_id) : undefined;
    const inbound: InboundMessage = {
      platform: "telegram",
      channelKey: `telegram:${chatId}`,
      replyTarget: { platform: "telegram", chatId, replyToMessageId: String(msg.message_id), ...(threadId ? { threadId } : {}) },
      ref: { platform: "telegram", chatId, messageId: String(msg.message_id), ...(threadId ? { threadId } : {}) },
      sender: {
        id: fromId,
        name: displayName(msg.from),
        ...(msg.from.username ? { username: msg.from.username } : {}),
        isBot: false,
      },
      trusted: this.opts.operatorUserIds.includes(fromId),
      multiparty: !isDM,
      text,
      attachments,
      ...(msg.reply_to_message ? { replyTo: this.replyContext(msg, msg.reply_to_message) } : {}),
      ...(!isDM && msg.chat.title ? { chatTitle: msg.chat.title } : {}),
      addressed,
      ...(!isDM && !addressed && this.mentionsOthers(msg) ? { mentionsOthers: true } : {}),
      receivedAt: Date.now(),
    };
    this.sink?.message(inbound);
  }

  /** What `msg` replies to: author ("you" when it is the bot's), time, and a snippet (the partial quote if the user
   *  selected one, else the replied message's start; a media label when it has no text). */
  private replyContext(msg: TgMessage, r: TgMessage): ReplyContext {
    const fromBot = !!r.from && !!this.bot && r.from.id === this.bot.id;
    const body = (r.text ?? r.caption ?? this.sentText.get(`${msg.chat.id}:${r.message_id}`) ?? richMessageText(r.rich_message)).trim();
    const snippet = msg.quote?.text?.trim() ? replySnippet(msg.quote.text, { quote: true })
      : body ? replySnippet(body) : mediaLabel(r);
    return { messageId: String(r.message_id), author: r.from ? displayName(r.from) : "unknown", fromBot,
      ...(r.date ? { sentAt: r.date * 1000 } : {}), snippet };
  }

  /** Group message is addressed to the bot if it @mentions it, replies to it, or is a /command@bot. */
  private isAddressed(msg: TgMessage, text: string): boolean {
    const bot = this.bot;
    if (!bot) return false;
    if (msg.reply_to_message?.from?.id === bot.id) return true;
    const uname = bot.username?.toLowerCase();
    if (uname && text.toLowerCase().includes(`@${uname}`)) return true;
    for (const e of [...(msg.entities ?? []), ...(msg.caption_entities ?? [])]) {
      if (e.type === "text_mention" && e.user?.id === bot.id) return true;
    }
    return false;
  }

  /** Message @mentions some other user (an @username or text_mention entity that isn't the bot). */
  private mentionsOthers(msg: TgMessage): boolean {
    const raw = msg.text ?? msg.caption ?? "";
    const uname = this.bot?.username?.toLowerCase();
    return [...(msg.entities ?? []), ...(msg.caption_entities ?? [])].some((e) =>
      (e.type === "mention" && raw.slice(e.offset + 1, e.offset + e.length).toLowerCase() !== uname)
      || (e.type === "text_mention" && e.user?.id !== this.bot?.id));
  }

  /** "/status@my_bot args" → "/status args" so commands resolve the same in groups and DMs. */
  private stripBotSuffix(text: string): string {
    const uname = this.bot?.username;
    if (!uname || !text.startsWith("/")) return text;
    return text.replace(new RegExp(`^(/[A-Za-z0-9_]+)@${escapeRe(uname)}\\b`, "i"), "$1");
  }

  private async handleCallback(cb: TgCallbackQuery): Promise<void> {
    const m = /^c:([a-f0-9]+):(\d+)$/.exec(cb.data ?? "");
    const p = m ? this.pending.get(m[1]!) : undefined;
    if (!m || !p) {
      await this.answer(cb.id, m ? "Expired" : "Unknown action");
      return;
    }
    if (!p.req.approverIds.includes(String(cb.from.id))) {
      await this.answer(cb.id, "You are not allowed to answer this");
      return;
    }
    const idx = Number(m[2]);
    if (idx < 0 || idx >= p.req.options.length) {
      await this.answer(cb.id, "Invalid option");
      return;
    }
    this.pending.delete(m[1]!);
    clearTimeout(p.timer);
    const label = p.req.options[idx]!;
    await this.answer(cb.id, label.slice(0, 190));
    await this.finishChoice(p.chatId, p.messageId, p.html, `✅ ${label} — ${displayName(cb.from)}`);
    p.resolve(idx);
  }

  /** Replace the prompt (removing its keyboard) with the outcome line on top. */
  private async finishChoice(chatId: string, messageId: number, html: string, outcome: string): Promise<void> {
    const text = `${escapeHtml(outcome)}\n\n${html}`;
    const r = await this.call("editMessageText", {
      chat_id: chatId, message_id: messageId, text: text.length > TG_HTML_LIMIT ? escapeHtml(outcome) : text,
      parse_mode: "HTML", link_preview_options: { is_disabled: true },
    });
    if (!r.ok) this.log.warn(`telegram: could not update choice message (${r.status}): ${r.description ?? ""}`);
  }

  private async answer(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
    } catch { /* must not throw from the poll loop */ }
  }

  // ── attachments ──────────────────────────────────────────────────────────

  /** Best-effort: a failed download is logged and omitted. */
  private async collectAttachments(msg: TgMessage): Promise<Attachment[]> {
    const out: Attachment[] = [];
    const ts = new Date(msg.date * 1000 || Date.now()).toISOString().replace(/[:.]/g, "-");
    const scope = String(msg.chat.id).replace(/[^a-zA-Z0-9_-]/g, "_");
    if (msg.photo?.length) {
      const largest = msg.photo[msg.photo.length - 1]!;
      const a = await this.download({ file_id: largest.file_id, file_size: largest.file_size }, "image", scope, `${ts}-${msg.message_id}`);
      if (a) out.push(a);
    }
    const single: [Attachment["kind"], TgFile | undefined][] = [
      ["voice", msg.voice], ["audio", msg.audio], ["video", msg.video ?? msg.video_note ?? msg.animation],
      ["file", msg.document], ["sticker", msg.sticker],
    ];
    for (const [kind, file] of single) {
      if (!file) continue;
      const a = await this.download(file, kind, scope, `${ts}-${msg.message_id}`);
      if (a) out.push(a);
    }
    return out;
  }

  private async download(file: TgFile, kind: Attachment["kind"], scope: string, prefix: string): Promise<Attachment | null> {
    try {
      const meta = await this.call<{ file_path?: string }>("getFile", { file_id: file.file_id });
      const filePath = meta.result?.file_path;
      if (!meta.ok || !filePath) {
        this.log.warn(`telegram: getFile failed for ${kind} (${meta.status}): ${meta.description ?? "no file_path"}`);
        return null;
      }
      const res = await fetch(this.api.fileUrl(filePath), { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) {
        this.log.warn(`telegram: file download failed (${res.status})`);
        return null;
      }
      const data = new Uint8Array(await res.arrayBuffer());
      const dir = join(this.opts.attachmentsDir, "telegram", scope);
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${prefix}-${kind}${extFromName(file.file_name ?? basename(filePath))}`);
      await writeFile(path, data);
      return {
        kind, path,
        ...(file.mime_type ? { mime: file.mime_type } : {}),
        ...(file.file_name ? { name: file.file_name } : {}),
        ...(file.duration !== undefined ? { durationSec: file.duration } : {}),
      };
    } catch (err) {
      this.log.warn(`telegram: attachment download error (${kind})`, { err });
      return null;
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  async sendFile(target: Target, file: OutboundFile): Promise<MsgRef | undefined> {
    const [method, field] = TG_UPLOAD[file.kind];
    const fields = { ...this.targetFields(target, true), ...(file.caption ? { caption: file.caption.slice(0, 1024) } : {}) };
    let r = await this.api.upload<{ message_id: number }>(method, fields, field, file.path, file.name);
    if (!r.ok && method !== "sendDocument") {
      // e.g. a photo over 10 MB or a voice note that isn't OGG/Opus: send it as a plain document instead.
      this.log.warn(`telegram: ${method} failed (${r.status}): ${r.description ?? ""}; sending as a document`);
      r = await this.api.upload<{ message_id: number }>("sendDocument", fields, "document", file.path, file.name);
    }
    if (!r.ok || !r.result) { this.log.error(`telegram: file upload failed (${r.status}): ${r.description ?? ""}`); return undefined; }
    return this.ref(target, r.result.message_id);
  }

  private targetFields(target: Target, withReply: boolean): Record<string, unknown> {
    return {
      chat_id: target.chatId,
      ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
      ...(withReply && target.replyToMessageId
        ? { reply_parameters: { message_id: Number(target.replyToMessageId), allow_sending_without_reply: true } }
        : {}),
    };
  }

  private ref(target: Target, messageId: number): MsgRef {
    return { platform: "telegram", chatId: target.chatId, messageId: String(messageId), ...(target.threadId ? { threadId: target.threadId } : {}) };
  }
}

/** Fire `typing` now and every `intervalMs` until the returned stop() is called.
 *  Telegram's chat action expires after ~5s. */
export function startTypingPulse(adapter: Pick<PlatformAdapter, "typing">, target: Target, intervalMs = 4000): () => void {
  if (!adapter.typing) return () => {};
  void adapter.typing(target);
  const t = setInterval(() => void adapter.typing?.(target), intervalMs);
  return () => clearInterval(t);
}

/** "[photo]", "[voice]", "[document: report.pdf]" … for a message without text. */
export function mediaLabel(m: TgMessage): string {
  if (m.photo?.length) return "[photo]";
  if (m.voice) return "[voice]";
  if (m.video_note) return "[video note]";
  if (m.video) return m.video.file_name ? `[video: ${m.video.file_name}]` : "[video]";
  if (m.animation) return "[animation]";
  if (m.audio) return m.audio.file_name ? `[audio: ${m.audio.file_name}]` : "[audio]";
  if (m.document) return m.document.file_name ? `[document: ${m.document.file_name}]` : "[document]";
  if (m.sticker) return m.sticker.emoji ? `[sticker ${m.sticker.emoji}]` : "[sticker]";
  if (m.poll) return m.poll.question ? `[poll: ${replySnippet(m.poll.question)}]` : "[poll]";
  if (m.location) return "[location]";
  if (m.contact) return "[contact]";
  return "[message]";
}

function displayName(u: TgUser): string {
  return [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.username || String(u.id);
}

function extFromName(name: string): string {
  const m = /\.[a-zA-Z0-9]+$/.exec(name);
  return m ? m[0].toLowerCase() : "";
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
