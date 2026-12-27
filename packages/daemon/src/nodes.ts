// Main daemon side of computer nodes (docs §18.1): every paired computer is a ComputerLink in the manager; a node
// dials in over a WebSocket (`/api/nodes/link`, authenticated with its `uqn_` token before the upgrade) and the
// link carries requests both ways. The node's task table is the source of truth: on every (re)connect the hub asks
// it about each task still open here, so a dropped link or a restart of either side loses no result.
import type { ServerWebSocket } from "bun";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_EVENTS, CHAT_FILES_MAX, CHAT_OPS, LINK_FILE_CHUNK, LINK_FILE_TIMEOUT_MS, COMPUTER_CHAT_PREFIX, COMPUTER_NAME, DISCONNECTED, NODE_PROTOCOL, parseFrame, type RuntimeEvent, type ChannelManager, type ComputerLink, type ConsoleDevice, type Logger, type NodeFrame, type NodeOp, type RemoteWorkerInfo, type StateStore, type ComputerProfile, type NodeAccess, type MainIdentity,
  type InterruptOutcome,
} from "@uniqlaw/core";
import { randomUUID } from "node:crypto";
import { ACTION_NAME, APP_ID, type Apps } from "@uniqlaw/apps";
import { APP_VIEW_FILE_MAX } from "./node-uplink.ts";
import { APP_PARAMS_MAX, type AppsApi } from "./apps-api.ts";
import type { ComputerUse, ScreenSocketData } from "./computer.ts";
import { RemoteScreens } from "./remote-screens.ts";

/** What a computer answers about its desktops (its ComputerUse.remoteState), passed on to the console as it is. */
export type RemoteComputerState = Record<string, unknown>;

export interface NodeSocketData { kind: "node"; deviceId: string }

const REQUEST_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 10_000;
/** send_file uploads from a computer: unfinished ones are dropped after this. */
const UPLOAD_TTL_MS = 10 * 60_000;
const FILE_KINDS = new Set(["image", "audio", "voice", "video", "file"]);
const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};
/** What a file is, by its name (the agents see images as images). */
export function fileKind(name: string): { kind: "image" | "audio" | "video" | "file"; mime?: string } {
  const mime = MIME[name.split(".").pop()!.toLowerCase()];
  const kind = mime?.startsWith("image/") && mime !== "image/svg+xml" ? "image" : mime?.startsWith("audio/") ? "audio" : mime?.startsWith("video/") ? "video" : "file";
  return { kind, ...(mime ? { mime } : {}) };
}

/** A device name as a computer name: lowercase, [a-z0-9._-], at most 32 characters. */
export function computerNameOf(deviceName: string): string {
  const n = deviceName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 32).replace(/-+$/, "");
  return COMPUTER_NAME.test(n) ? n : "computer";
}

class NodeLink implements ComputerLink {
  private ws?: ServerWebSocket<NodeSocketData>;
  /** Connected but not yet said hello. */
  private pendingSocket?: ServerWebSocket<NodeSocketData>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private list: RemoteWorkerInfo[] = [];
  private offered: { profiles: ComputerProfile[]; roots: string[] } = { profiles: [], roots: [] };
  /** Requests from the node in flight (an approval waiting for a human), by request id; aborted when the link goes,
   *  when the user disconnects the computer, or when the node cancels one (answered at the computer). */
  private readonly inbound = new Map<string, AbortController>();
  private accessState: NodeAccess = "connected";
  /** Pending "offline" notice (sent only if the link stays down a while: a blip is not news). */
  private downTimer?: ReturnType<typeof setTimeout>;
  /** Whether the askers were told this computer is gone (offline or disconnected); reset when it is usable again. */
  private told = false;

  constructor(readonly deviceId: string, readonly name: string, private readonly hub: NodeHub) {}

  online() { return !!this.ws; }
  access() { return this.accessState; }
  workers() { return this.list; }
  offers() { return this.offered; }

  open(ws: ServerWebSocket<NodeSocketData>) {
    if (this.ws && this.ws !== ws) { try { this.ws.close(4000, "replaced by a newer connection"); } catch { /* gone */ } this.dropped(); }
    this.ws = undefined; // online only after its hello
    clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => { try { ws.close(4001, "no hello"); } catch { /* gone */ } }, HELLO_TIMEOUT_MS);
    this.pendingSocket = ws;
  }

  close(ws: ServerWebSocket<NodeSocketData>) {
    if (ws === this.pendingSocket) { this.pendingSocket = undefined; clearTimeout(this.helloTimer); }
    if (ws !== this.ws) return;
    this.ws = undefined;
    this.dropped();
    this.hub.log.info("computer offline", { computer: this.name });
    this.hub.emitState();
    clearTimeout(this.downTimer);
    if (this.accessState === "connected" && !this.told) {
      this.downTimer = setTimeout(() => {
        if (this.ws || this.told || this.hub.closed) return;
        this.told = true;
        this.hub.manager.computerNotice(this.name, `Computer "${this.name}" is offline (link down). Its workers keep running there; their results come when it is back. You can't start, ask or stop workers there meanwhile.`);
      }, this.hub.linkDownNoticeMs);
    }
  }

  private dropped() {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`computer "${this.name}" went offline`)); this.pending.delete(id); }
    this.withdraw();
    this.appLeases.clear(); this.appsAsked = false;
    for (const x of this.appPictures.values()) clearTimeout(x.timer);
    this.appPictures.clear();
  }

  private withdraw() {
    for (const ac of this.inbound.values()) ac.abort();
    this.inbound.clear();
  }

  /** The node reports Connect / Disconnect. */
  private setAccess(a: NodeAccess, initial: boolean) {
    const was = this.accessState;
    this.accessState = a === "disconnected" ? "disconnected" : "connected";
    if (this.accessState === "disconnected") {
      // Approvals asked here are now the person at the computer's to answer: the node asks them there.
      this.withdraw();
      if (was !== "disconnected" || initial) this.hub.log.info("computer disconnected by its user", { computer: this.name });
      if (!this.told) {
        this.told = true;
        this.hub.manager.computerNotice(this.name, `The user disconnected computer "${this.name}". Its workers keep running there, decoupled from you; their results come when the user connects it again. Until then you can't start, ask or stop workers there.`);
      }
    } else {
      this.told = false;
      clearTimeout(this.downTimer);
      if (!initial && was === "disconnected") this.hub.log.info("computer connected again by its user", { computer: this.name });
      void this.sync();
    }
    this.hub.emitState();
  }

  async message(ws: ServerWebSocket<NodeSocketData>, raw: string | Buffer) {
    const f = parseFrame(raw);
    if (!f) return;
    if (f.t === "hello") {
      if (ws !== this.pendingSocket) return;
      clearTimeout(this.helloTimer);
      if (f.v !== NODE_PROTOCOL) { ws.close(4002, `protocol ${f.v} is not supported (main speaks ${NODE_PROTOCOL}); update UniQlaw on one side`); return; }
      this.pendingSocket = undefined;
      this.ws = ws;
      this.list = Array.isArray(f.workers) ? f.workers : [];
      this.offered = { profiles: Array.isArray(f.profiles) ? f.profiles.slice(0, 50) : [], roots: Array.isArray(f.roots) ? f.roots.map(String).slice(0, 50) : [] };
      this.send({ t: "welcome", v: NODE_PROTOCOL, computer: this.name });
      this.hub.log.info("computer online", { computer: this.name, version: f.version, access: f.access ?? "connected" });
      clearTimeout(this.downTimer);
      // Connected: sync its open tasks (setAccess). Disconnected: its results wait until the user connects it.
      this.setAccess(f.access ?? "connected", true);
      return;
    }
    if (ws !== this.ws) return;
    if (f.t === "ping") { this.send({ t: "pong" }); return; }
    if (f.t === "access") { this.setAccess(f.access, false); return; }
    if (f.t === "cancel") { this.inbound.get(String(f.id))?.abort(); return; }
    if (f.t === "res") {
      const p = this.pending.get(f.id);
      if (!p) return;
      this.pending.delete(f.id);
      clearTimeout(p.timer);
      if (f.ok) p.resolve(f.result); else p.reject(new Error(f.error ?? "failed on the computer"));
      return;
    }
    if (f.t === "evt") {
      if (f.type === "task.done" && this.accessState === "disconnected") return; // not acked: the node sends it again on connect
      if (f.type === "notify" && this.accessState === "disconnected") return; // held there until connect
      if (f.type === "attach.reply" && this.accessState === "disconnected") return; // likewise
      if (f.type === "worker.output" && this.accessState === "disconnected") return; // likewise
      if (f.type === "worker.output") this.workerOutput(f.data);
      if (f.type === "attach.reply") await this.hub.manager.remoteAttachReply(this.name, String(f.data.chat ?? ""), String(f.data.text ?? "")).catch((e: unknown) => this.hub.log.warn("attach reply not delivered", { computer: this.name, e: String(e) }));
      if (f.type === "task.done") this.hub.manager.computerTaskResult(this.name, f.data.mainTaskId, f.data.ok, String(f.data.text ?? ""));
      else if (f.type === "notify") await this.queuedNotify(f.data);
      else if (f.type === "workers") { this.list = Array.isArray(f.data.workers) ? f.data.workers : this.list; this.hub.emitState(); }
      this.send({ t: "ack", seq: f.seq });
      return;
    }
    if (f.t === "req") {
      const ac = new AbortController();
      const id = String(f.id);
      this.inbound.get(id)?.abort();
      this.inbound.set(id, ac);
      try {
        if (this.accessState === "disconnected" && !CHAT_OPS.has(f.op)) throw new Error("this computer is disconnected");
        const result = await this.serve(f.op, f.args, ac.signal);
        this.send({ t: "res", id: f.id, ok: true, result });
      } catch (e) {
        this.send({ t: "res", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
      } finally { if (this.inbound.get(id) === ac) this.inbound.delete(id); }
    }
  }

  /** agent_ask from a session there, as a task that outlives the link: accepted at once (again when the node sends
   *  it again after a reconnect: same askId, run once), its result delivered with `ask.result` until the node has
   *  it (kv `node-ask:<computer>:<askId>`, so it outlives this daemon's restart too). */
  private readonly asksRunning = new Set<string>();
  private askKey(askId: string) { return `node-ask:${this.name}:${askId}`; }
  private relayedAsk(askId: string, from: string, to: string, message: string, hop: number) {
    if (!/^[\w-]{8,64}$/.test(askId)) throw new Error("bad ask id");
    const raw = this.hub.store.get(this.askKey(askId));
    if (raw) {
      const rec = JSON.parse(raw) as { done?: { ok: boolean; text: string } };
      if (!rec.done && !this.asksRunning.has(askId)) {
        // Known but not running: this daemon restarted while it was being answered.
        this.hub.store.set(this.askKey(askId), JSON.stringify({ done: { ok: false, text: "the main daemon restarted before this was answered; ask again" } }));
      }
      void this.deliverAsk(askId);
      return { accepted: true };
    }
    this.hub.store.set(this.askKey(askId), JSON.stringify({}));
    this.asksRunning.add(askId);
    void this.hub.manager.askFromComputer(this.name, from, to, message, hop)
      .catch((e: unknown) => ({ ok: false, text: e instanceof Error ? e.message : String(e) }))
      .then((done) => {
        this.asksRunning.delete(askId);
        this.hub.store.set(this.askKey(askId), JSON.stringify({ done }));
        void this.deliverAsk(askId);
      });
    return { accepted: true };
  }
  private async deliverAsk(askId: string) {
    const raw = this.hub.store.get(this.askKey(askId));
    const done = raw ? (JSON.parse(raw) as { done?: { ok: boolean; text: string } }).done : undefined;
    if (!done || !this.ws || this.accessState === "disconnected") return; // sent at the next sync
    try {
      await this.request("ask.result", { askId, ok: done.ok, text: done.text });
      this.hub.store.del(this.askKey(askId));
    } catch (e) { this.hub.log.warn("relayed ask result not delivered yet", { computer: this.name, askId, e: String(e) }); }
  }

  /** A notify the node queued while the link was down: posted once (a replay after a lost ack is skipped). */
  private readonly notified: string[] = [];
  /** A worker's own output (docs §8.6): given to its owner once (a replay after a lost ack is skipped). */
  private workerOutput(d: { id: string; worker: string; why: string; text: string }) {
    const id = String(d?.id ?? "");
    if (!id || this.notified.includes(id)) return;
    this.notified.push(id);
    if (this.notified.length > 1000) this.notified.shift();
    try { this.hub.manager.computerWorkerOutput(this.name, { worker: String(d.worker ?? ""), why: String(d.why ?? ""), text: String(d.text ?? "") }); }
    catch (e) { this.hub.log.warn("node: a worker's output could not be delivered", { computer: this.name, e: String(e) }); }
  }

  /** send_file from the computer: pieces in order into a temp file, at most files.maxMB in all. */
  private readonly uploads = new Map<string, { dir: string; path: string; size: number; next: number; timer: ReturnType<typeof setTimeout> }>();
  private uploadChunk(id: string, index: number, data: string) {
    if (!/^[\w-]{8,64}$/.test(id)) throw new Error("bad upload id");
    let u = this.uploads.get(id);
    if (!u) {
      if (index !== 0) throw new Error("unknown upload");
      if (this.uploads.size >= 4) throw new Error("too many uploads from this computer at once");
      const dir = mkdtempSync(join(tmpdir(), "uniqlaw-node-file-"));
      u = { dir, path: join(dir, "upload"), size: 0, next: 0, timer: setTimeout(() => this.dropUpload(id), UPLOAD_TTL_MS) };
      this.uploads.set(id, u);
    }
    if (index !== u.next) { this.dropUpload(id); throw new Error(`upload piece ${index} out of order (expected ${u.next})`); }
    const bytes = Buffer.from(data, "base64");
    u.size += bytes.length;
    if (u.size > this.hub.manager.maxFileBytes()) { this.dropUpload(id); throw new Error(`the file is over this daemon's limit (${this.hub.manager.maxFileBytes() / 1048576} MB, settings files.maxMB)`); }
    appendFileSync(u.path, bytes);
    u.next++;
  }
  /** A chat file, uploaded in full: moved where it stays (the agent reads it during its turn, maybe later). */
  private keepUpload(id: string, rawName: string) {
    const u = this.uploads.get(id);
    if (!u) throw new Error("unknown upload (it expired, or the link dropped meanwhile; send the file again)");
    const name = rawName.replace(/[/\\\0]/g, "_").replace(/^\.+/, "_").slice(0, 200) || "file";
    const dir = join(this.hub.attachmentsDir, "computer", this.name.replace(/[^\w.-]/g, "_"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${Date.now().toString(36)}-${id.slice(0, 8)}-${name}`);
    try { renameSync(u.path, path); } catch { copyFileSync(u.path, path); }
    this.dropUpload(id);
    return { ...fileKind(name), path, name };
  }
  private dropUpload(id: string) {
    const u = this.uploads.get(id);
    if (!u) return;
    clearTimeout(u.timer);
    this.uploads.delete(id);
    rmSync(u.dir, { recursive: true, force: true });
  }
  /** Uploads waiting (tests). */
  uploadsOpen() { return this.uploads.size; }
  private async queuedNotify(d: { id: string; from: string; target: string; text: string; at: number }) {
    const id = String(d.id ?? "");
    if (!id || this.notified.includes(id) || !/^[\w:.-]{1,120}$/.test(String(d.from ?? ""))) return;
    this.notified.push(id);
    if (this.notified.length > 1000) this.notified.shift();
    const late = Date.now() - Number(d.at || 0) > 60_000 ? `\n\n(written ${new Date(Number(d.at)).toISOString()} on ${this.name}; delayed while its link was down)` : "";
    try { await this.hub.manager.notify(`${d.from}@${this.name}`, String(d.target ?? ""), `${String(d.text ?? "")}${late}`); }
    catch (e) { this.hub.log.warn("node: a queued notify could not be posted", { computer: this.name, e: String(e) }); }
  }

  /** Live output of this computer's chat session: forwarded while linked (missed output is in chat.history). */
  forwardChat(ev: Record<string, unknown>) { if (this.ws) this.send({ t: "chat", ev }); }

  // ── the main agent's apps, shown at this computer (docs §23) ──
  /** Apps a screen at this computer shows (app → until when), and whether its app has asked for the list at all:
   *  only then are their events worth a frame. Forgotten with the link. */
  private readonly appLeases = new Map<string, number>();
  private appsAsked = false;
  /** Pictures on their way to the computer, a piece at a time. */
  private readonly appPictures = new Map<string, { type: string; body: Uint8Array; timer: ReturnType<typeof setTimeout> }>();
  forwardApp(ev: { op?: unknown; app?: unknown }) {
    if (!this.ws || !this.appsAsked) return;
    // A changed or removed definition also changes the list; data and runs only matter to a screen that shows it.
    if (ev.op !== "def" && ev.op !== "removed" && !((this.appLeases.get(String(ev.app)) ?? 0) > Date.now())) return;
    this.send({ t: "app", ev: ev as Record<string, unknown> });
  }
  private async apps(a: Record<string, unknown>): Promise<unknown> {
    const o = this.hub.apps;
    if (!o) throw new Error("this daemon has no apps");
    const { apps, store } = o, what = String(a.do ?? ""), device = { id: this.deviceId, name: this.name };
    this.appsAsked = true;
    const text = () => { const t = typeof a.text === "string" ? a.text.trim().slice(0, 20_000) : ""; if (!t) throw new Error("text is required"); return t; };
    if (what === "list") return { apps: apps.list() };
    if (what === "ask") return apps.ask(text(), device);
    const id = String(a.id ?? "");
    if (!APP_ID.test(id) || !store.has(id)) throw new Error(`there is no app "${id}"`);
    switch (what) {
      case "get": return { app: apps.view(id) };
      case "open": {
        const r = apps.open(id, typeof a.sub === "string" ? a.sub : undefined, typeof a.ticket === "string" ? a.ticket : undefined);
        if (!r) throw new Error(`there is no app "${id}"`);
        this.appLeases.set(id, Date.now() + r.ttlMs + 5000);
        return r;
      }
      case "close": if (typeof a.sub === "string") apps.close(id, a.sub); this.appLeases.delete(id); return {};
      case "action": {
        const name = String(a.name ?? ""), params = a.params === undefined ? {} : a.params;
        if (!ACTION_NAME.test(name)) throw new Error("no such action");
        if (typeof params !== "object" || params === null || Array.isArray(params) || JSON.stringify(params).length > APP_PARAMS_MAX) throw new Error("params must be an object");
        // The outcome as it is: a failed run is an answer, not a failed request.
        return apps.run(id, name, params as Parameters<Apps["run"]>[2], { device });
      }
      case "say": return apps.say(id, text(), device);
      // An HTML app (docs/design/apps.md §4.4): what its page says to the agent, and the data it keeps itself.
      case "message": return apps.message(id, text(), device);
      case "state": {
        if (!("data" in a)) throw new Error("data is required");
        return apps.setState(id, a.data as Parameters<Apps["setState"]>[1]);
      }
      case "view": {
        // A file of an HTML app for the computer's own window, by the ticket `open` gave it: read from the disk a
        // piece at a time (a frame holds 8 MB at most), and the ticket is looked at again for every piece.
        const index = Number(a.index) || 0, f = apps.viewFile(id, String(a.ticket ?? ""), typeof a.path === "string" ? a.path : "");
        if (!f || index < 0 || !Number.isInteger(index)) throw new Error("not found");
        const size = statSync(f.file).size;
        if (size > APP_VIEW_FILE_MAX) throw new Error("not found (the file is too large to show at a computer)");
        if (index * LINK_FILE_CHUNK > size) throw new Error("not found");
        const fh = await open(f.file, "r");
        try {
          const buf = Buffer.alloc(Math.min(LINK_FILE_CHUNK, size - index * LINK_FILE_CHUNK));
          const { bytesRead } = await fh.read(buf, 0, buf.length, index * LINK_FILE_CHUNK);
          return { type: f.type, size, last: (index + 1) * LINK_FILE_CHUNK >= size, data: buf.subarray(0, bytesRead).toString("base64") };
        } finally { await fh.close(); }
      }
      case "pin": {
        if (typeof a.pinned !== "boolean") throw new Error("pinned is required");
        return { pinned: !!store.pin(id, { pinned: a.pinned }).pinned };
      }
      case "delete": store.delete(id); return {};
      case "image": {
        // A picture the app shows, fetched by this daemon and sent in pieces (a frame holds 8 MB at most).
        const index = Number(a.index) || 0;
        let token = typeof a.token === "string" ? a.token : "", p = this.appPictures.get(token);
        if (!p) {
          if (index !== 0) throw new Error("that picture is no longer kept (ask for it again)");
          if (this.appPictures.size >= 8) throw new Error("too many pictures asked for at once");
          const r = await apps.image(id, String(a.url ?? ""));
          token = randomUUID();
          p = { type: r.type, body: r.body, timer: setTimeout(() => this.appPictures.delete(token), 60_000) };
          if (r.body.length > LINK_FILE_CHUNK) this.appPictures.set(token, p); else clearTimeout(p.timer);
        }
        const last = (index + 1) * LINK_FILE_CHUNK >= p.body.length;
        if (last) { clearTimeout(p.timer); this.appPictures.delete(token); }
        return { type: p.type, size: p.body.length, token, last, data: Buffer.from(p.body.subarray(index * LINK_FILE_CHUNK, (index + 1) * LINK_FILE_CHUNK)).toString("base64") };
      }
      case "file": {
        // A file picked at the computer for a FilePicker (sent before with chat.file pieces): kept by the apps, which
        // name it for the action.
        const upload = String(a.upload ?? ""), u = this.uploads.get(upload);
        if (!u) throw new Error("unknown upload (it expired, or the link dropped meanwhile; pick the file again)");
        try { return { file: await apps.keepFile(id, device, String(a.name ?? "file"), Bun.file(u.path).stream()) }; }
        finally { this.dropUpload(upload); }
      }
    }
    throw new Error(`unknown apps request "${what}"`);
  }

  /** Requests a node may make: only these. */
  private async serve(op: NodeOp, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const chatKey = `${COMPUTER_CHAT_PREFIX}${this.name}`;
    if (op === "chat.file") { this.uploadChunk(String(args.upload ?? ""), Number(args.index), String(args.data ?? "")); return { ok: true }; }
    if (op === "chat.download") {
      // A file sent into this computer's chat, a piece at a time: only this chat's files.
      const f = this.hub.manager.chatFile(String(args.id ?? ""));
      if (!f || f.chat !== chatKey) throw new Error("no such file in this chat");
      const index = Number(args.index) || 0;
      const fh = await open(f.path, "r");
      try {
        const buf = Buffer.alloc(LINK_FILE_CHUNK);
        const { bytesRead } = await fh.read(buf, 0, LINK_FILE_CHUNK, index * LINK_FILE_CHUNK);
        const size = (await fh.stat()).size;
        return { name: f.name, kind: f.kind, size, data: buf.subarray(0, bytesRead).toString("base64"), last: (index + 1) * LINK_FILE_CHUNK >= size };
      } finally { await fh.close(); }
    }
    if (op === "chat.drop") { for (const id of Array.isArray(args.uploads) ? args.uploads.slice(0, 16) : []) this.dropUpload(String(id)); return { ok: true }; }
    if (op === "chat.send") {
      const files = Array.isArray(args.files) ? (args.files as { upload?: unknown; name?: unknown }[]).slice(0, CHAT_FILES_MAX) : [];
      const attachments = files.map((f) => this.keepUpload(String(f.upload ?? ""), String(f.name ?? "")));
      // What the message replies to (newer apps): shortened and capped by computerChat.
      const r = args.reply as { snippet?: unknown; author?: unknown; fromBot?: unknown; messageId?: unknown } | undefined;
      const reply = r && typeof r.snippet === "string" && r.snippet.trim()
        ? { snippet: r.snippet.slice(0, 1000), author: String(r.author ?? ""), fromBot: r.fromBot === true, messageId: typeof r.messageId === "string" ? r.messageId : "" } : undefined;
      await this.hub.manager.computerChat(this.name, String(args.text ?? ""), String(args.sender ?? ""), attachments, reply);
      return { key: chatKey };
    }
    if (op === "chat.history") {
      const limit = Math.min(Number(args.limit) || 200, 500);
      return { key: chatKey, entries: this.hub.manager.transcript?.list(chatKey, limit, Number(args.after) || 0) ?? [],
        choices: this.hub.manager.console.openChoices(chatKey) };
    }
    if (op === "desktop.state" || op === "desktop.control" || op === "desktop.open") return this.hub.desktopFor(this, op, args);
    if (op === "apps") return this.apps(args);
    if (op === "identity") return this.hub.identity ? await this.hub.identity() : { name: "UniQlaw" };
    if (op === "chat.choice") {
      // Only prompts of this computer's own chat.
      const id = String(args.id ?? "");
      if (!this.hub.manager.console.openChoices(chatKey).some((c) => c.id === id)) throw new Error("that question is no longer open");
      return { ok: this.hub.manager.console.answer(id, Number(args.index)) };
    }
    if (op === "agents.list" || op === "agent.ask" || op === "agent.trigger" || op === "notify" || op === "file.chunk" || op === "file.send" || op === "agent.file") {
      // Tools of the computer's sessions: refused here too while it is disconnected (the node refuses first).
      if (this.accessState === "disconnected") throw new Error(DISCONNECTED);
      const from = String(args.from ?? "");
      if (op !== "agents.list" && op !== "file.chunk" && !/^[\w:.-]{1,120}$/.test(from)) throw new Error("bad caller");
      if (op === "agents.list") {
        return { agents: this.hub.manager.listAgents()
          .filter((a) => a.computer !== this.name && !a.name.startsWith(COMPUTER_CHAT_PREFIX))
          .map((a) => ({ name: a.name, kind: a.kind, profile: a.profile, state: a.state })) };
      }
      if (op === "agent.ask") {
        const hop = Math.max(1, Number(args.hop) || 1);
        if (args.askId === undefined) return this.hub.manager.askFromComputer(this.name, from, String(args.to ?? ""), String(args.message ?? ""), hop);
        return this.relayedAsk(String(args.askId), from, String(args.to ?? ""), String(args.message ?? ""), hop);
      }
      if (op === "agent.trigger") {
        const rt = args.replyTo as { platform?: unknown; chatId?: unknown; threadId?: unknown } | undefined;
        const replyTo = rt && typeof rt.platform === "string" && typeof rt.chatId === "string"
          ? { platform: rt.platform, chatId: rt.chatId, ...(typeof rt.threadId === "string" ? { threadId: rt.threadId } : {}) } : undefined;
        return this.hub.manager.triggerFromComputer(this.name, from, String(args.to ?? ""), String(args.prompt ?? ""), Math.max(1, Number(args.hop) || 1), replyTo);
      }
      if (op === "file.chunk") { this.uploadChunk(String(args.upload ?? ""), Number(args.index), String(args.data ?? "")); return { ok: true }; }
      if (op === "file.send" || op === "agent.file") {
        const u = this.uploads.get(String(args.upload ?? ""));
        if (!u) throw new Error("unknown upload (it expired, or the link dropped meanwhile; send the file again)");
        const name = String(args.name ?? "").replace(/[/\\\0]/g, "_").slice(0, 200) || "file";
        const kind = FILE_KINDS.has(String(args.kind)) ? String(args.kind) as "file" : undefined;
        try {
          return await this.hub.manager.sendFileFromComputer(this.name, from, { path: u.path, target: String(args.target ?? ""), name, ...(op === "agent.file" ? { agent: true } : {}),
            ...(kind ? { kind } : {}), ...(typeof args.caption === "string" ? { caption: args.caption.slice(0, 4000) } : {}) });
        } finally { this.dropUpload(String(args.upload)); }
      }
      await this.hub.manager.notify(`${from}@${this.name}`, String(args.target ?? ""), String(args.text ?? ""));
      return { ok: true };
    }
    if (op === "approval.ask") {
      const options = Array.isArray(args.options) ? args.options.map(String).slice(0, 10) : ["Allow", "Deny"];
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 0, 0), 24 * 3600_000);
      const choice = await this.hub.manager.askComputerApproval(this.name, String(args.mainTaskId ?? ""), {
        title: String(args.title ?? "Permission request").slice(0, 200), body: String(args.body ?? "").slice(0, 4000), options, timeoutMs,
        ...(typeof args.worker === "string" ? { worker: args.worker.slice(0, 64) } : {}),
      }, signal);
      // Withdrawn (disconnected, answered at the computer, link replaced): not an answer; the node keeps asking there.
      return signal.aborted ? { choice: null, withdrawn: true } : { choice };
    }
    throw new Error(`unknown request "${op}"`);
  }

  private send(f: NodeFrame) { try { this.ws?.send(JSON.stringify(f)); } catch { /* closed */ } }

  request<T>(op: NodeOp, args: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.ws) return Promise.reject(new Error(`computer "${this.name}" is offline`));
    const id = `m${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`computer "${this.name}" did not answer ${op} in ${timeoutMs / 1000}s`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ t: "req", id, op, args });
    });
  }

  /** After a (re)connect, or the user connecting the computer again: ask about every task still open here. */
  private async sync() {
    if (this.accessState === "disconnected") return;
    for (const [k] of this.hub.store.entries(`node-ask:${this.name}:`)) void this.deliverAsk(k.slice(`node-ask:${this.name}:`.length));
    // Holds of chats that detached while the link was down are dropped there.
    const chats = this.hub.manager.remoteAttaches().filter(([, a]) => a.computer === this.name).map(([c]) => c);
    await this.request("attach.sync", { chats }).catch((e: unknown) => this.hub.log.warn("attach sync failed", { computer: this.name, e: String(e) }));
    for (const taskId of this.hub.manager.openComputerTasks(this.name)) {
      try {
        const s = await this.taskState(taskId);
        if (s.state === "completed" || s.state === "failed") this.hub.manager.computerTaskResult(this.name, taskId, s.state === "completed", s.text ?? "");
        else if (s.state === "unknown") this.hub.manager.computerTaskResult(this.name, taskId, false, `the computer "${this.name}" has no record of this task (it never arrived, or the computer's state was reset)`);
      } catch (e) { this.hub.log.warn("computer task sync failed", { computer: this.name, taskId, e: String(e) }); }
    }
  }

  async startWorker(o: { name: string; profile?: string; cwd?: string; from: string }) {
    const r = await this.request<{ worker: string; cwd: string; profile: string; created: boolean }>("worker.start", o);
    void this.refreshWorkers();
    return r;
  }
  async ask(o: { worker: string; message: string; mainTaskId: string; hop: number; from: string; interrupt?: boolean }) {
    const r = await this.request<{ interrupt?: InterruptOutcome }>("worker.ask", o);
    // Only what a computer of this version says: outcome and reason, nothing else of its answer.
    const i = r?.interrupt;
    return i && (i.outcome === "interrupted" || i.outcome === "started" || i.outcome === "queued")
      ? { interrupt: { outcome: i.outcome, ...(typeof i.why === "string" ? { why: i.why.slice(0, 200) } : {}) } } : {};
  }
  async stopWorker(o: { name: string; forget: boolean }) {
    const r = await this.request<{ forgotten: boolean }>("worker.stop", o);
    void this.refreshWorkers();
    return r;
  }
  async attach(o: { worker: string; chat: string }) {
    const r = await this.request<{ profile: string; cwd: string }>("worker.attach", o);
    void this.refreshWorkers();
    return r;
  }
  async detach(chat: string) { await this.request("worker.detach", { chat }); void this.refreshWorkers(); }
  async say(o: { chat: string; text: string; sender: string }) { await this.request("worker.say", o); }
  /** send_file to a worker there: the file in pieces, then kept in the worker's inbox on the computer. */
  async sendFile(o: { worker: string; from: string; path: string; name: string; kind: string; caption?: string }) {
    const upload = crypto.randomUUID();
    const fh = await open(o.path, "r");
    try {
      const buf = Buffer.alloc(LINK_FILE_CHUNK);
      for (let index = 0, pos = 0; ; index++) {
        const { bytesRead } = await fh.read(buf, 0, LINK_FILE_CHUNK, pos);
        pos += bytesRead;
        await this.request("file.put", { upload, index, data: buf.subarray(0, bytesRead).toString("base64") }, LINK_FILE_TIMEOUT_MS).catch((e: unknown) => {
          throw e instanceof Error && e.message.includes('unknown request "file.put"') ? new Error(`computer "${this.name}" can't take files yet (its UniQlaw is too old; update it)`) : e;
        });
        if (bytesRead < LINK_FILE_CHUNK) break;
      }
    } finally { await fh.close(); }
    try {
      return await this.request<{ path: string }>("worker.file", { upload, worker: o.worker, from: o.from, name: o.name, kind: o.kind,
        ...(o.caption ? { caption: o.caption } : {}) }, LINK_FILE_TIMEOUT_MS);
    } catch (e) {
      if (e instanceof Error && e.message.includes('unknown request "worker.file"')) throw new Error(`computer "${this.name}" can't take files yet (its UniQlaw is too old; update it)`);
      throw e;
    }
  }
  taskState(mainTaskId: string) { return this.request<{ state: "unknown" | "working" | "completed" | "failed"; text?: string }>("task.get", { mainTaskId }); }
  /** People's side of computer use there (docs §18.6j). */
  private async desk<T>(op: "computer.state" | "computer.control" | "computer.screen", args: Record<string, unknown>): Promise<T> {
    if (this.accessState === "disconnected") throw new Error(`the user disconnected computer "${this.name}"`);
    try { return await this.request<T>(op, args); } catch (e) {
      throw e instanceof Error && e.message.includes(`unknown request "${op}"`) ? new Error(`computer "${this.name}" can't show its desktop yet (its UniQlaw is too old; update it)`) : e;
    }
  }
  computerState(viewer?: string) { return this.desk<RemoteComputerState>("computer.state", viewer ? { viewer } : {}); }
  computerControl(action: string, o: { by: string; viewer?: string; desktop?: string }) { return this.desk<RemoteComputerState>("computer.control", { action, ...o }); }
  async openScreen(o: { stream: string; viewer: string; by: string; desktop?: string }) { await this.desk("computer.screen", o); }
  private async refreshWorkers() {
    try { this.list = (await this.request<{ workers: RemoteWorkerInfo[] }>("workers.list", {})).workers; this.hub.emitState(); } catch { /* offline */ }
  }
  /** Revoked: close and forget. */
  /** The daemon is stopping: no more timers. */
  shutdown() { clearTimeout(this.downTimer); clearTimeout(this.helloTimer); for (const id of [...this.uploads.keys()]) this.dropUpload(id); }
  kick(reason: string) { try { (this.ws ?? this.pendingSocket)?.close(4003, reason); } catch { /* gone */ } }
}

/** This daemon's desktops, and which paired computers' people may see and use them (by name). */
export interface DesktopForComputers { computer: ComputerUse; allowed(computer: string): boolean }

/** The main daemon's paired computers. */
export class NodeHub {
  private readonly links = new Map<string, NodeLink>();
  /** How long a computer's link may be down before the sessions waiting on it are told (default 60 s). */
  readonly linkDownNoticeMs: number;

  /** This daemon's agent identity, for the computers' apps. */
  readonly identity?: () => Promise<MainIdentity>;
  /** Where files sent from the computers' chats are kept (`<state>/attachments`, like the chat platforms'). */
  readonly attachmentsDir: string;
  /** This daemon's apps, for the people at the computers (docs §23). */
  readonly apps?: AppsApi;

  constructor(readonly manager: ChannelManager, readonly log: Logger, readonly store: StateStore, o: { linkDownNoticeMs?: number; identity?: () => Promise<MainIdentity>; attachmentsDir?: string; desktop?: DesktopForComputers; apps?: AppsApi } = {}) {
    if (o.apps) this.apps = o.apps;
    this.desktop = o.desktop;
    this.linkDownNoticeMs = o.linkDownNoticeMs ?? 60_000;
    this.screens = new RemoteScreens((computer) => this.linkOf(computer), log.child("screens"));
    this.attachmentsDir = o.attachmentsDir ?? join(tmpdir(), "uniqlaw-attachments");
    if (o.identity) this.identity = o.identity;
    manager.events.on("event", this.onEvent);
    for (const d of manager.nodeDevices.list()) this.ensure(d);
  }

  /** The link for a paired device (registers it with the manager the first time). Its computer name is chosen
   *  once, at first sight, and kept (kv `node-name:<deviceId>`): tasks and `worker:x@<name>` refer to it. */
  private ensure(d: ConsoleDevice): NodeLink {
    let l = this.links.get(d.id);
    if (l) return l;
    let name = this.store.get(`node-name:${d.id}`);
    if (!name) {
      const taken = new Set(this.store.entries("node-name:").map(([, v]) => v));
      name = computerNameOf(d.name);
      for (let i = 2; taken.has(name); i++) name = `${computerNameOf(d.name).slice(0, 28)}-${i}`;
      this.store.set(`node-name:${d.id}`, name);
    }
    l = new NodeLink(d.id, name, this);
    this.links.set(d.id, l);
    this.manager.addComputer(l);
    return l;
  }

  /** A paired computer's name, by device id (while it has a link object here). */
  nameOf(deviceId: string): string | undefined { return this.links.get(deviceId)?.name; }

  // ── this daemon's desktops for the people at paired computers (docs §18.6p) ──
  private readonly desktop: DesktopForComputers | undefined;
  /** Screens a computer was told it may fetch: once, and soon. */
  private readonly offered = new Map<string, { deviceId: string; data: ScreenSocketData; timer: ReturnType<typeof setTimeout> }>();
  async desktopFor(l: { deviceId: string; name: string }, op: "desktop.state" | "desktop.control" | "desktop.open", a: Record<string, unknown>): Promise<unknown> {
    const d = this.desktop;
    if (!d) return { desktop: null, workers: [], allowed: true };
    if (!d.allowed(l.name)) {
      if (op === "desktop.state") return { desktop: null, workers: [], allowed: false };
      throw new Error(`the main daemon doesn't show its desktop to this computer (computers.desktop.fromComputers there: true, or a list with "${l.name}")`);
    }
    const viewer = a.viewer === undefined ? undefined : String(a.viewer), desktop = typeof a.desktop === "string" ? a.desktop : undefined;
    if (viewer !== undefined && !/^[\w-]{16,64}$/.test(viewer)) throw new Error("bad viewer id");
    if (op === "desktop.open") {
      if (!viewer) throw new Error("viewer is required");
      if ([...this.offered.values()].filter((x) => x.deviceId === l.deviceId).length >= 8) throw new Error("too many screens asked for at once");
      const stream = crypto.randomUUID();
      this.offered.set(stream, { deviceId: l.deviceId, data: d.computer.screenForComputer(l.deviceId, viewer, l.name, desktop), timer: setTimeout(() => this.offered.delete(stream), 20_000) });
      return { stream };
    }
    if (op === "desktop.control") {
      d.computer.controlFromComputer(l.deviceId, String(a.action), { by: l.name, ...(viewer ? { viewer } : {}), ...(desktop ? { desktop } : {}) });
      this.log.info("computer use: control from a paired computer", { computer: l.name, action: String(a.action) });
    }
    return { ...await d.computer.stateForComputer(l.deviceId, viewer), allowed: true };
  }
  /** What a computer's screen socket is for: a desktop here it was told it may fetch, or its own that is waited for. */
  screenSocket(stream: string, deviceId: string): ScreenSocketData | { kind: "node-screen"; stream: string } | undefined {
    const o = this.offered.get(stream);
    if (o?.deviceId === deviceId) { clearTimeout(o.timer); this.offered.delete(stream); return o.data; }
    return this.screens.awaits(stream, deviceId) ? { kind: "node-screen", stream } : undefined;
  }

  /** The device behind a `uqn_` token, or undefined (checked before the WebSocket upgrade). */
  verify(token: string, ip?: string): ConsoleDevice | undefined {
    return token.startsWith("uqn_") ? this.manager.nodeDevices.verify(token, ip ? { ip } : undefined) : undefined;
  }

  /** Paired computers' desktops, watched in this daemon's console. */
  readonly screens: RemoteScreens;

  closed = false;
  private readonly onEvent = (ev: RuntimeEvent) => {
    // Everything live about a computer's chat session (transcript rows, turns, tools, replies, prompts).
    if (ev.type === "app") { for (const l of this.links.values()) l.forwardApp(ev as unknown as { op?: unknown; app?: unknown }); return; }
    const key = "channelKey" in ev ? ev.channelKey : undefined;
    if (!key?.startsWith(COMPUTER_CHAT_PREFIX) || !CHAT_EVENTS.has(ev.type)) return;
    this.linkOf(key.slice(COMPUTER_CHAT_PREFIX.length))?.forwardChat(ev as unknown as Record<string, unknown>);
  };
  /** The daemon is stopping (its store closes next): drop pending timers. */
  close() { this.closed = true; this.screens.drop(); for (const x of this.offered.values()) clearTimeout(x.timer); this.offered.clear(); this.manager.events.off("event", this.onEvent); for (const l of this.links.values()) l.shutdown(); }

  /** The link of a computer by name (tests: drive the protocol directly, past the manager's own checks). */
  linkOf(computer: string) { return [...this.links.values()].find((l) => l.name === computer); }

  revoke(id: string): boolean {
    const ok = this.manager.nodeDevices.revoke(id);
    const l = this.links.get(id);
    for (const [s, x] of this.offered) if (x.deviceId === id) { clearTimeout(x.timer); this.offered.delete(s); }
    this.desktop?.computer.dropComputer(id);
    if (l) { l.kick("pairing revoked"); this.screens.drop(id); this.links.delete(id); this.manager.removeComputer(l.name); }
    // The name stays reserved (an old `worker:x@<name>` must never reach a newly paired computer).
    return ok;
  }

  list() {
    return this.manager.nodeDevices.list().map((d) => {
      const l = this.ensure(d);
      return { id: d.id, name: d.name, computer: l.name, online: l.online(), access: l.access(), approvedBy: d.approvedBy, lastSeenAt: d.lastSeenAt, ...(d.lastIp ? { lastIp: d.lastIp } : {}), workers: l.workers() };
    });
  }

  emitState() { /* live UIs: the console's Computers page comes with C3 */ }

  readonly websocket = {
    open: (ws: ServerWebSocket<NodeSocketData>) => {
      const d = this.manager.nodeDevices.get(ws.data.deviceId);
      if (!d) { ws.close(4003, "not paired"); return; }
      this.ensure(d).open(ws);
    },
    message: (ws: ServerWebSocket<NodeSocketData>, msg: string | Buffer) => { void this.links.get(ws.data.deviceId)?.message(ws, msg); },
    close: (ws: ServerWebSocket<NodeSocketData>) => { this.links.get(ws.data.deviceId)?.close(ws); },
  };
}
