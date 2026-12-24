// What the daemon does for phones (docs §22), besides the console API they use:
//  - alerts: a question waiting for an operator, and the agent's messages to that phone, once they are finished.
//    They go out as "alert" runtime events (GET /api/events?only=alert, the phone's own connection) and stay
//    readable for a while (GET /api/alerts?after=), for a phone that was away or was woken by a push;
//  - push (web.push.fcm): a phone with a push token is woken through Firebase. The push says only which instance has
//    something; the phone then fetches the alert itself, so no text of a chat passes through Google;
//  - files sent from the phone, kept until the message they belong to is sent.
import { createSign } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CHAT_FILES_MAX, PHONE_CHAT_PREFIX, resolveSecret, safeFileName, type Attachment, type ChannelManager, type Logger, type Phone, type RuntimeEvent, type SecretRef } from "@uniqlaw/core";
import { fileKind } from "./nodes.ts";

export type Alert = Extract<RuntimeEvent, { type: "alert" }>;
const KEEP = 100;
const TEXT_MAX = 1000;
/** Messages posted outside a turn (a notify) are sent on after a moment without edits. */
const QUIET_MS = 1200;

/** Markdown as a notification shows it. */
export const plainText = (s: string) => s.replace(/^\s*(`{3,}|~{3,}).*$/gm, "").replace(/\u200b/g, "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`\n]+)`/g, "$1")
  .replace(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/\n{2,}/g, "\n").trim();

export interface PhoneAlertsOptions { manager: ChannelManager; log: Logger; agentName: () => string; instanceId?: string; push?: FcmSender; quietMs?: number }

export class PhoneAlerts {
  private readonly recent: Alert[] = [];
  private last = 0;
  private readonly busy = new Set<string>();
  /** The newest message to a phone in a session, until its turn ends: `<session>\n<phone>`. */
  private readonly drafts = new Map<string, { channelKey: string; phone: string; msgs: Map<string, string>; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly o: PhoneAlertsOptions) { o.manager.events.on("event", this.onEvent); }
  stop() {
    this.o.manager.events.off("event", this.onEvent);
    for (const d of this.drafts.values()) clearTimeout(d.timer);
    this.drafts.clear();
  }

  /** Alerts for this phone after `after` (an alert's `at`): answered questions and their "done" are left out. */
  since(phone: string, after = 0): Alert[] {
    const open = new Set(this.o.manager.console.openChoices().map((c) => c.id));
    return this.recent.filter((a) => a.at > after && (!a.phone || a.phone === phone) && (a.kind === "message" || (a.kind === "choice" && open.has(a.choice!))));
  }

  private onEvent = (ev: RuntimeEvent) => {
    if (ev.type === "turn_start") this.busy.add(ev.channelKey);
    else if (ev.type === "turn_end") { this.busy.delete(ev.channelKey); for (const [k, d] of this.drafts) if (d.channelKey === ev.channelKey) this.flush(k); }
    else if (ev.type === "transcript") this.file(ev);
    else if (ev.type === "console") {
      if (ev.op === "choice") this.add({ kind: "choice", choice: ev.id, channelKey: ev.channelKey, title: `${this.o.agentName()}: ${ev.title ?? ""}`, text: plainText(ev.text ?? "").slice(0, TEXT_MAX),
        options: ev.options ?? [], ...(ev.expiresAt ? { expiresAt: ev.expiresAt } : {}) });
      else if (ev.op === "choice_done") this.add({ kind: "done", choice: ev.id, channelKey: ev.channelKey, title: "", text: "" });
      else if (ev.op === "send" || ev.op === "edit" || ev.op === "delete") this.draft(ev);
    }
  };

  private draft(ev: Extract<RuntimeEvent, { type: "console" }>) {
    const key = `${ev.channelKey}\n${ev.deviceId}`;
    let d = this.drafts.get(key);
    if (!d) {
      if (ev.op !== "send" || !this.o.manager.phones.get(ev.deviceId)) return;
      this.drafts.set(key, d = { channelKey: ev.channelKey, phone: ev.deviceId, msgs: new Map() });
    }
    if (ev.op === "delete") d.msgs.delete(ev.id); else if (ev.op === "send" || d.msgs.has(ev.id)) d.msgs.set(ev.id, ev.text ?? "");
    clearTimeout(d.timer);
    if (!this.busy.has(ev.channelKey)) { d.timer = setTimeout(() => this.flush(key), this.o.quietMs ?? QUIET_MS); d.timer.unref?.(); }
  }

  private flush(key: string) {
    const d = this.drafts.get(key);
    if (!d) return;
    this.drafts.delete(key);
    clearTimeout(d.timer);
    const text = plainText([...d.msgs.values()].filter((t) => t.trim()).at(-1) ?? "");
    if (text) this.add({ kind: "message", phone: d.phone, channelKey: d.channelKey, title: this.o.agentName(), text: text.slice(0, TEXT_MAX) });
  }

  /** A file sent into a phone's own chat (send_file): a row in its transcript, no console message. */
  private file(ev: Extract<RuntimeEvent, { type: "transcript" }>) {
    if (ev.entry.kind !== "system" || !ev.entry.meta?.file || !ev.channelKey.startsWith(PHONE_CHAT_PREFIX)) return;
    this.add({ kind: "message", phone: ev.channelKey.slice(PHONE_CHAT_PREFIX.length), channelKey: ev.channelKey, title: this.o.agentName(), text: ev.entry.text.slice(0, TEXT_MAX) });
  }

  private add(a: Omit<Alert, "type" | "at" | "id">) {
    // `at` orders them and marks how far a phone has read: always increasing.
    const at = this.last = Math.max(Date.now(), this.last + 1);
    const alert: Alert = { type: "alert", id: `a${at.toString(36)}`, at, ...a };
    this.recent.push(alert);
    if (this.recent.length > KEEP) this.recent.shift();
    this.o.manager.events.emit("event", alert);
    const push = this.o.push;
    if (!push) return;
    for (const p of this.o.manager.phones.list()) {
      if (!p.push || (alert.phone && alert.phone !== p.id)) continue;
      const token = p.push.token;
      void push.send(token, { instance: this.o.instanceId ?? "", at: String(at) }, alert.kind !== "done").then((r) => {
        if (r === "gone") { this.o.manager.phones.dropPush(p.id, token); this.o.log.info("push: a phone's token no longer works, dropped", { phone: p.id }); }
      }).catch((e) => this.o.log.warn("push failed", { phone: p.id, e: String(e) }));
    }
  }
}

// ── Firebase Cloud Messaging (HTTP v1) ──

/** What the app needs to receive from this Firebase project (all of it is in every published Android app; no secret). */
export interface FcmApp { projectId: string; appId: string; apiKey: string; senderId: string }
export const APP_PACKAGE = "me.hans00.uniqlaw";

/** The app's part of `google-services.json`. */
export function fcmApp(googleServices: string): FcmApp {
  const g = JSON.parse(googleServices) as { project_info?: { project_id?: string; project_number?: string };
    client?: { client_info?: { mobilesdk_app_id?: string; android_client_info?: { package_name?: string } }; api_key?: { current_key?: string }[] }[] };
  const c = g.client?.find((x) => x.client_info?.android_client_info?.package_name === APP_PACKAGE);
  if (!c) throw new Error(`google-services.json has no Android app "${APP_PACKAGE}" (add one with that package name to the Firebase project)`);
  const app = { projectId: g.project_info?.project_id, senderId: g.project_info?.project_number, appId: c.client_info?.mobilesdk_app_id, apiKey: c.api_key?.[0]?.current_key };
  for (const [k, v] of Object.entries(app)) if (!v) throw new Error(`google-services.json: ${k} is missing`);
  return app as FcmApp;
}

interface ServiceAccount { client_email: string; private_key: string; project_id: string; token_uri?: string }
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const TOKEN_URI = "https://oauth2.googleapis.com/token";

export class FcmSender {
  private readonly sa: ServiceAccount;
  private access?: { token: string; until: number };
  private pending?: Promise<string>;

  constructor(serviceAccount: string, readonly app: FcmApp, private readonly fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch) {
    const sa = JSON.parse(serviceAccount) as Partial<ServiceAccount>;
    if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error("the service account file needs client_email, private_key and project_id");
    if (sa.project_id !== app.projectId) throw new Error(`the service account is of project "${sa.project_id}", google-services.json of "${app.projectId}"`);
    this.sa = sa as ServiceAccount;
  }

  /** "gone": this token will never work again. */
  async send(token: string, data: Record<string, string>, urgent: boolean): Promise<"sent" | "gone"> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.fetcher(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.sa.project_id)}/messages:send`, { method: "POST", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${await this.accessToken()}`, "content-type": "application/json" },
        // Data only: the app shows the notification, after fetching what it is about.
        body: JSON.stringify({ message: { token, data, android: { priority: urgent ? "HIGH" : "NORMAL", ttl: "3600s" } } }) });
      if (r.ok) return "sent";
      const text = await r.text().catch(() => "");
      if (r.status === 404 && text.includes("UNREGISTERED")) return "gone";
      if (r.status === 401) this.access = undefined;
      if (attempt < 1 && (r.status === 401 || r.status === 429 || r.status >= 500)) { if (r.status !== 401) await Bun.sleep(2000); continue; }
      throw new Error(`FCM: HTTP ${r.status} ${text.slice(0, 300)}`);
    }
  }

  private accessToken(): Promise<string> {
    if (this.access && this.access.until > Date.now()) return Promise.resolve(this.access.token);
    return (this.pending ??= this.fetchToken().finally(() => { this.pending = undefined; }));
  }
  private async fetchToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claim = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: this.sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: TOKEN_URI, iat: now, exp: now + 3600 })}`;
    const assertion = `${claim}.${createSign("RSA-SHA256").update(claim).sign(this.sa.private_key, "base64url")}`;
    const r = await this.fetcher(TOKEN_URI, { method: "POST", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() });
    const b = await r.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
    if (!r.ok || !b.access_token) throw new Error(`Google sign-in for push failed: ${b.error_description ?? b.error ?? `HTTP ${r.status}`}`);
    this.access = { token: b.access_token, until: Date.now() + ((b.expires_in ?? 3600) - 300) * 1000 };
    return b.access_token;
  }
}

// ── files sent from a phone ──

export const PHONE_FILE_MAX = 100 * 1024 * 1024;
const UPLOAD_TTL_MS = 3600_000;

export class PhoneUploads {
  private readonly open = new Map<string, { by: string; path: string; name: string; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly dir: string, private readonly max = PHONE_FILE_MAX) {}

  async keep(by: string, rawName: string, body: ReadableStream<Uint8Array> | null): Promise<string> {
    if ([...this.open.values()].filter((u) => u.by === by).length >= CHAT_FILES_MAX * 2) throw new Error("too many files waiting to be sent");
    const id = crypto.randomUUID(), name = safeFileName(rawName);
    mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, `${Date.now().toString(36)}-${id.slice(0, 8)}-${name}`);
    const out = createWriteStream(path, { mode: 0o600 });
    try {
      let size = 0;
      if (body) for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        if ((size += chunk.length) > this.max) throw new Error(`the file is larger than ${Math.round(this.max / 1048576)} MB`);
        if (!out.write(chunk)) await new Promise<void>((res, rej) => { out.once("drain", res); out.once("error", rej); });
      }
      if (!size) throw new Error("the file is empty");
      await new Promise<void>((res, rej) => { out.once("error", rej); out.end(() => res()); });
    } catch (e) { out.destroy(); rmSync(path, { force: true }); throw e; }
    const timer = setTimeout(() => this.drop(id), UPLOAD_TTL_MS);
    timer.unref?.();
    this.open.set(id, { by, path, name, timer });
    return id;
  }

  /** The files of a message, theirs from now on. Only what the same caller uploaded. */
  take(by: string, ids: string[]): Attachment[] {
    const files = ids.map((id) => this.open.get(id));
    if (files.some((u) => !u || u.by !== by || !existsSync(u.path))) throw new Error("a file is no longer here (it is kept for an hour); send it again");
    for (const id of ids) { clearTimeout(this.open.get(id)!.timer); this.open.delete(id); }
    return files.map((u) => ({ ...fileKind(u!.name), path: u!.path, name: u!.name }));
  }
  private drop(id: string) { const u = this.open.get(id); if (!u) return; this.open.delete(id); rmSync(u.path, { force: true }); }
  stop() { for (const [id, u] of this.open) { clearTimeout(u.timer); this.drop(id); } }
}

/** How notifications reach a phone, as its app is told. */
export const deliveryOf = (push: FcmSender | undefined, os: Phone["os"]) => (push && os === "android" ? { kind: "fcm" as const, app: push.app } : { kind: "direct" as const });

/** The push sender from settings. A key that can't be used is no reason not to start: phones then keep their own
 *  connection, and the log says why. */
export async function phonePush(cfg: { fcm?: { serviceAccount: SecretRef; googleServices: SecretRef } }, log: Logger): Promise<FcmSender | undefined> {
  if (!cfg.fcm) return undefined;
  try { return new FcmSender(await resolveSecret(cfg.fcm.serviceAccount), fcmApp(await resolveSecret(cfg.fcm.googleServices))); }
  catch (e) { log.error("web.push.fcm can't be used; phones keep their own connection instead", { e: e instanceof Error ? e.message : String(e) }); return undefined; }
}
