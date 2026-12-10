// Minimal raw Telegram Bot API client (no third-party library).

export interface TgUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgFile {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
  file_name?: string;
}

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  user?: TgUser;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TgUser;
  chat: TgChat;
  date: number;
  /** Bot API 10.1: set instead of `text` for a rich message. */
  rich_message?: { blocks?: unknown[]; is_rtl?: boolean };
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  reply_to_message?: TgMessage;
  photo?: TgPhotoSize[];
  voice?: TgFile;
  audio?: TgFile;
  video?: TgFile;
  video_note?: TgFile;
  animation?: TgFile;
  document?: TgFile;
  sticker?: TgFile & { emoji?: string };
  /** The part of reply_to_message the user selected to quote (Bot API 7.0 TextQuote). */
  quote?: { text: string; position?: number; is_manual?: boolean };
  location?: unknown;
  contact?: unknown;
  poll?: { question?: string };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: { message_id: number; chat: TgChat };
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface ApiResult<T> {
  ok: boolean;
  result?: T;
  status: number;
  description?: string;
}

/** Default deadline of one Bot API request: an unresponsive Telegram must not hang startup, shutdown or a send. */
export const TG_CALL_TIMEOUT_MS = 30_000;
/** Uploads move more data. */
export const TG_UPLOAD_TIMEOUT_MS = 120_000;

/** `signal` plus a deadline: whichever fires first aborts the request. */
function deadline(timeoutMs: number, signal?: AbortSignal | null): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}

export class TelegramApi {
  constructor(private readonly apiBase: string, private readonly token: string) {}

  /** POST a Bot API method. Never throws on HTTP/API errors; network errors and the deadline (`timeoutMs`, default
   *  TG_CALL_TIMEOUT_MS) do throw. */
  async call<T = unknown>(method: string, body: Record<string, unknown> = {}, signal?: AbortSignal | null, timeoutMs = TG_CALL_TIMEOUT_MS): Promise<ApiResult<T>> {
    const res = await fetch(`${this.apiBase}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: deadline(timeoutMs, signal),
    });
    type Body = { ok?: boolean; result?: T; description?: string };
    const data = (await res.json().catch(() => null)) as Body | null; // non-JSON error body → null
    return { ok: res.ok && !!data?.ok, result: data?.result, status: res.status, description: data?.description };
  }

  /** multipart/form-data upload of one local file as `field` (objects in `fields` are sent as JSON). */
  async upload<T = unknown>(method: string, fields: Record<string, unknown>, field: string, path: string, name: string): Promise<ApiResult<T>> {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    form.append(field, Bun.file(path), name);
    const res = await fetch(`${this.apiBase}/bot${this.token}/${method}`, { method: "POST", body: form, signal: deadline(TG_UPLOAD_TIMEOUT_MS) });
    type Body = { ok?: boolean; result?: T; description?: string };
    const data = (await res.json().catch(() => null)) as Body | null;
    return { ok: res.ok && !!data?.ok, result: data?.result, status: res.status, description: data?.description };
  }

  fileUrl(filePath: string): string {
    return `${this.apiBase}/file/bot${this.token}/${filePath}`;
  }
}
