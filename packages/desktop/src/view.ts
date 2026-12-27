// What the window shows (the Rust window draws it, window/src/lib.rs `State`), built from the node's status and the
// chat with each main agent. Pure, so it is tested without a window.
import { sameTool, type ToolCall } from "@uniqlaw/console/chat-model";
import type { NodeLink, NodeStatus } from "./client.ts";
import { EN, tr, type Lang, type LangSetting, type T } from "./i18n.ts";
import { chatBlocked, internalRow, linkLabel, rows, type ChatState, type Row, type RowReply } from "./model.ts";
import { noApps, type AppsV } from "./app-view.ts";

// An app's rows (the app shown in Apps) are made apart from the rest of the state: app-view.ts.
export { appRows, emptyUi, ROW_KINDS, EXTRA_KINDS, type AppUi, type RowV } from "./app-view.ts";

/** The app's own settings (the window's look, what the chat shows), kept by the app (prefs.ts). */
export type ThemeSetting = "system" | "light" | "dark";

export interface ChatItemV { id: string; name: string; avatar: string; preview: string; time: string; unread: number; state: "connected" | "disconnected" | "link-down" }
export interface CallV { name: string; line: string; state: "run" | "ok" | "err" | "ended"; /** The start of its result (else its input). */ detail: string }
export interface MsgV {
  key: string;
  /** day: a date line before the first message of each day. */
  kind: "me" | "agent" | "other" | "tools" | "note" | "day";
  who: string; text: string; time: string; live: boolean; tone: string;
  /** Names of files sent with it (not shown as pictures). */
  files: string[];
  /** Local paths of pictures sent from this computer. */
  images: string[];
  /** The message it replies to (empty strings: none). */
  reply: { who: string; text: string; /** The row it answers ("": unknown): a click on the quote goes there. */ key: string };
  /** A tools row's calls. */
  calls: CallV[];
  /** A file the agent sent (id "": none). state: "" to download, "loading", "saved" (a click opens it), "error". */
  file: FileV;
  /** First / last of consecutive messages of one sender within a few minutes. */
  groupStart: boolean; groupEnd: boolean;
}
export interface FileV { id: string; name: string; size: string; state: "" | "loading" | "saved" | "error" }
export interface AskV { id: string; kind: "approval" | "choice"; title: string; body: string; options: string[] }
export interface WorkerV { name: string; detail: string; state: string }
export interface LinkV { id: string; name: string; address: string; computer: string; state: string }
/** An agent's desktop in the info column. */
export interface DeskV { id: string; name: string; state: string; note: string }
/** The one shown instead of the chat. mine: taken over here; held: by whom else; socket: where its screen comes from. */
export interface DeskViewV extends DeskV { error: string; mine: boolean; held: string; socket: string }
export interface AttachmentV { name: string; path: string; image: boolean }

export interface ViewState extends AppsV {
  view: "app" | "setup" | "unavailable" | "pair";
  computer: string;
  error: string;
  busy: boolean;
  chats: ChatItemV[];
  current: string;
  linked: boolean;
  access: "connected" | "disconnected";
  headerStatus: string;
  messages: MsgV[];
  asks: AskV[];
  workers: WorkerV[];
  working: boolean;
  blocked: string;
  links: LinkV[];
  atLogin: boolean;
  atLoginError: string;
  pairingCode: string;
  pairingError: string;
  pairReset: number;
  setupDir: string;
  setupAgents: string;
  /** This computer's permission level ("" until known), whether the running daemon has it yet, and why not. */
  level: string;
  levelPending: boolean;
  levelError: string;
  unavailableMessage: string;
  /** The look to draw ("system" already resolved), and the setting. */
  theme: "light" | "dark";
  themeSetting: ThemeSetting;
  showInternal: boolean;
  /** Files picked for the next message of the open chat. */
  attachments: AttachmentV[];
  /** The message the next one replies to, in the open chat (empty key: none). */
  replying: { key: string; who: string; text: string };
  /** The message a click on a quote went to: shown and lit for a moment (tick: one per jump; key "": none lit). */
  jump: { key: string; index: number; tick: number };
  /** A worker's session shown instead of the chat (empty name: none); read-only. */
  workerView: { name: string; state: string; detail: string };
  desks: DeskV[];
  /** Why the main agent's desktop can't be seen here. */
  deskHint: string;
  desk: DeskViewV;
  /** The language to draw in ("system" resolved), and the setting. */
  lang: Lang;
  langSetting: LangSetting;
  /** The family to draw with (the setting, else the system's UI font); the setting ("" = system); the choices. */
  fontFamily: string;
  fontSetting: string;
  fonts: string[];
  fontSize: number;
  /** Widths of the chat list and the info column. */
  sideWidth: number;
  infoWidth: number;
}

export const NO_DESK: DeskViewV = { id: "", name: "", state: "", note: "", error: "", mine: false, held: "", socket: "" };

export const emptyView = (): ViewState => ({
  view: "app", computer: "", error: "", busy: false, chats: [], current: "", linked: false, access: "connected", headerStatus: "",
  messages: [], asks: [], workers: [], working: false, blocked: "", links: [], atLogin: false, atLoginError: "", pairingCode: "",
  pairingError: "", pairReset: 0, setupDir: "", setupAgents: "", level: "", levelPending: false, levelError: "", unavailableMessage: "", theme: "dark", themeSetting: "system", showInternal: false, attachments: [],
  replying: { key: "", who: "", text: "" }, jump: { key: "", index: -1, tick: 0 }, workerView: { name: "", state: "", detail: "" }, desks: [], deskHint: "", desk: NO_DESK, lang: "en", langSetting: "system",
  fontFamily: "", fontSetting: "", fonts: [], fontSize: 14, sideWidth: 300, infoWidth: 300, ...noApps(),
});

/** What the app knows besides the status: each main agent's chat, which one is open, unread replies, avatars. */
export interface AppView {
  status?: NodeStatus;
  /** Why the status could not be read. */
  statusError?: string;
  chats: Map<string, ChatState>;
  current: string;
  unread: Map<string, number>;
  /** Avatar files by link. */
  avatars: Map<string, string>;
  problem?: string;
  busy: boolean;
  atLogin: boolean;
  atLoginError?: string;
  pairReset: number;
  /** Rows of other agents, jobs and answers to them shown too. */
  showInternal?: boolean;
  /** A worker's session open instead of the chat. */
  worker?: { name: string; chat: ChatState };
  /** The local picture a file name sent from here was (sent-files.ts). */
  imageOf?: (name: string) => string | undefined;
  /** A file the agent sent: on this computer yet? (received-files.ts) */
  fileOf?: MsgCtx["fileOf"];
  sentReply?: MsgCtx["sentReply"];
  lang?: Lang;
  now?: Date;
}

/** The main agents of a status (an old daemon reports only the first). */
export function linksOf(st: NodeStatus | undefined): NodeLink[] {
  if (!st || st.paired === false) return [];
  if (st.links?.length) return st.links;
  return [{ id: "", main: st.main, ...(st.computer ? { computer: st.computer } : {}), linked: st.linked, access: st.access, ...(st.identity ? { identity: st.identity } : {}) }];
}

/** The chat open: the one picked, else the first. */
export function currentOf(links: NodeLink[], picked: string): string {
  return links.some((l) => l.id === picked) ? picked : links[0]?.id ?? "";
}

const pad = (n: number) => String(n).padStart(2, "0");
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DAY = 86_400_000;
const yesterdayOf = (now: Date) => { const y = new Date(now); y.setDate(now.getDate() - 1); return y; };

/** A time in the chat list or a bubble: the hour today, else the day. */
export function timeText(at: number, now = new Date(), withDay = false, lang: Lang = "en"): string {
  if (!at) return "";
  const d = new Date(at);
  if (d.toDateString() === now.toDateString()) return hm(d);
  const day = d.toDateString() === yesterdayOf(now).toDateString() ? tr(lang)("Yesterday")
    : now.getTime() - at < 6 * DAY ? d.toLocaleDateString(lang, { weekday: "short" })
    : d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return withDay ? `${day} ${hm(d)}` : day;
}

/** The date line above a day's first message. */
export function dayLabel(at: number, now = new Date(), lang: Lang = "en"): string {
  const d = new Date(at);
  const t = tr(lang);
  if (d.toDateString() === now.toDateString()) return t("Today");
  if (d.toDateString() === yesterdayOf(now).toDateString()) return t("Yesterday");
  if (now.getTime() - at < 6 * DAY && at < now.getTime()) return d.toLocaleDateString(lang, { weekday: "long" });
  return d.toLocaleDateString(lang, { ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }), month: "long", day: "numeric" });
}

const dayKey = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** One line of a message for the chat list. */
export function previewText(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "[code]").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

const linkState = (l: NodeLink): ChatItemV["state"] => (l.access === "disconnected" ? "disconnected" : l.linked ? "connected" : "link-down");
const home = process.env.HOME ?? "";
const tilde = (p: string) => (home && p.startsWith(home) ? `~${p.slice(home.length)}` : p);

/** The chat model's notes are English keys (chat-model.ts); an error may follow the key. */
const NOTE_KEYS = ["Stopped.", "The turn failed."];
const noteText = (text: string, t: T) => {
  const k = NOTE_KEYS.find((x) => text === x || text.startsWith(`${x} `));
  return k ? `${t(k)}${text.slice(k.length)}` : text;
};

const callState = (c: ToolCall): CallV["state"] => (c.ok === true ? "ok" : c.ok === false ? "err" : c.ended ? "ended" : "run");
/** Messages of one sender this close together are one group. */
const GROUP_MS = 5 * 60_000;

interface MsgCtx {
  now: Date; lang: Lang; t: T; /** The agent's name (a reply to its message names it). */ agent: string; imageOf?: (name: string) => string | undefined;
  /** A sent file on this computer: its state, and its picture once fetched. */
  fileOf?: (id: string) => { state: FileV["state"]; picture?: string };
  /** What a message sent from here replied to, as remembered here (an older main daemon doesn't keep it). */
  sentReply?: (text: string, at: number) => RowReply | undefined;
}

/** 2048 → "2 KB". */
export const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** The rows as the window draws them: date lines between days, consecutive messages of a sender grouped. */
export function messagesOf(list: Row[], c: MsgCtx): MsgV[] {
  // Replies to the person's own messages name "You" (the console names them by the computer's sender name).
  const mine = new Set(list.flatMap((r) => (r.kind === "me" ? [r.name] : [])));
  const out: MsgV[] = [];
  let lastDay = "";
  let prev: { m: MsgV; at: number } | undefined;
  for (const r of list) {
    const day = dayKey(r.at);
    if (day !== lastDay) {
      lastDay = day;
      out.push(blank({ key: `day:${day}`, kind: "day", text: dayLabel(r.at, c.now, c.lang) }));
      prev = undefined;
    }
    const m = blank({ key: r.key, kind: r.kind, time: hm(new Date(r.at)) });
    if (r.kind === "tools") {
      m.text = r.calls.length === 1 ? r.calls[0]!.line : sameTool(r.calls) ?? c.t("Used {n} tools", { n: r.calls.length });
      m.calls = r.calls.map((x) => ({ name: x.name, line: x.line, state: callState(x), detail: (x.result ?? x.input ?? "").slice(0, 400) }));
    } else if (r.kind === "note") { m.text = noteText(r.text, c.t); m.tone = r.tone; }
    else {
      m.text = r.text;
      if (r.kind === "agent") {
        m.who = c.agent; m.live = !!r.live;
        if (r.file) {
          const f = c.fileOf?.(r.file.id);
          m.file = { id: r.file.id, name: r.file.name, size: fileSize(r.file.size), state: f?.state ?? "" };
          if (f?.picture) m.images.push(f.picture);
        }
      }
      else {
        if (r.kind === "other") m.who = r.who;
        const reply = r.reply ?? (r.kind === "me" ? c.sentReply?.(r.text, r.at) : undefined);
        if (reply) m.reply = { who: reply.fromBot ? c.agent : !reply.author || mine.has(reply.author) ? c.t("You") : reply.author, text: reply.snippet, key: reply.messageId ?? "" };
        for (const name of r.files ?? []) {
          const img = r.kind === "me" ? c.imageOf?.(name) : undefined;
          if (img) m.images.push(img); else m.files.push(name);
        }
      }
      if (prev && prev.m.kind === m.kind && prev.m.who === m.who && r.at - prev.at <= GROUP_MS) { prev.m.groupEnd = false; m.groupStart = false; }
    }
    prev = r.kind === "me" || r.kind === "agent" || r.kind === "other" ? { m, at: r.at } : undefined;
    out.push(m);
  }
  return out;
}

const blank = (o: Partial<MsgV> & Pick<MsgV, "key" | "kind">): MsgV => ({
  who: "", text: "", time: "", live: false, tone: "", files: [], images: [], reply: { who: "", text: "", key: "" }, calls: [], file: { id: "", name: "", size: "", state: "" },
  groupStart: true, groupEnd: true, ...o,
});

const emptyState = (): ChatState => ({ entries: [], lastId: 0, drafts: {}, choices: [], working: false });

export function buildView(a: AppView): ViewState {
  const st = a.status;
  const now = a.now ?? new Date();
  const lang = a.lang ?? "en";
  const t = lang === "en" ? EN : tr(lang);
  const shown = (r: Row[]) => (a.showInternal ? r : r.filter((x) => !internalRow(x)));
  const base = { ...emptyView(), busy: a.busy, atLogin: a.atLogin, atLoginError: a.atLoginError ?? "", pairReset: a.pairReset, error: a.problem ?? "" };
  if (st?.paired === false) {
    const p = st.pairing ?? { state: "idle" };
    return { ...base, view: "pair", pairingCode: p.state === "waiting" ? p.code : "", pairingError: p.state === "failed" ? p.error : "" };
  }
  const links = linksOf(st);
  const current = currentOf(links, a.current);
  const several = links.length > 1;
  const chats: ChatItemV[] = links.map((l) => {
    // The newest message (a tool card is no message to preview).
    const last = shown(rows(a.chats.get(l.id) ?? emptyState())).findLast((x) => x.kind !== "tools");
    const files = last && (last.kind === "me" || last.kind === "other") && last.files?.length ? `📎 ${last.files.join(", ")}`
      : last?.kind === "agent" && last.file ? `📎 ${last.file.name}` : "";
    const line = !last ? "" : previewText(last.kind === "note" ? noteText(last.text, t) : last.text) || files;
    return {
      id: l.id, name: linkLabel(l), avatar: a.avatars.get(l.id) ?? "", unread: l.id === current ? 0 : a.unread.get(l.id) ?? 0, state: linkState(l),
      preview: last?.kind === "me" ? t("You: {text}", { text: line }) : line, time: last ? timeText(last.at, now, false, lang) : "",
    };
  });
  const link = links.find((l) => l.id === current);
  const chat = a.chats.get(current);
  const worker = a.worker && st?.workers.find((w) => w.name === a.worker!.name);
  const ctx = { now, lang, t, ...(a.imageOf ? { imageOf: a.imageOf } : {}), ...(a.fileOf ? { fileOf: a.fileOf } : {}), ...(a.sentReply ? { sentReply: a.sentReply } : {}) };
  // A worker's session: everything in it (its answers all go to no chat for people, they are what it is for).
  const messages = worker ? messagesOf(rows(a.worker!.chat), { ...ctx, agent: worker.name })
    : messagesOf(chat ? shown(rows(chat)) : [], { ...ctx, agent: link ? linkLabel(link) : "" });
  const ownWorkers = (st?.workers ?? []).filter((w) => !several || (w.link ?? "") === current);
  const approvals = (st?.approvals ?? []).filter((x) => !several || (x.link ?? "") === current);
  const asks: AskV[] = [
    ...approvals.map((x) => ({ id: x.id, kind: "approval" as const, title: x.title, body: x.body ?? "", options: x.options })),
    // An older server also asks a worker's approval in this computer's chat: that question is the approval card's.
    ...(chat?.choices ?? []).filter((c) => !approvals.some((x) => x.title === c.title))
      .map((c) => ({ id: c.id, kind: "choice" as const, title: c.title, body: c.body ?? "", options: c.options })),
  ];
  const access = link?.access === "disconnected" ? "disconnected" : "connected";
  const n = ownWorkers.length;
  const headerStatus = !st ? t("not running") : !link?.linked ? t("reconnecting…") : access === "disconnected" ? t("access revoked")
    : n === 1 ? t("1 worker") : n ? t("{n} workers", { n }) : t("online");
  return {
    ...base,
    view: "app",
    computer: link?.computer ?? st?.computer ?? links.find((l) => l.computer)?.computer ?? "",
    error: a.problem ?? (a.statusError ? t("UniQlaw isn't running on this computer: {error}", { error: a.statusError }) : ""),
    chats, current, linked: !!link?.linked, access, headerStatus, messages, asks,
    workers: ownWorkers.map((w) => ({ name: w.name, detail: `${w.profile} · ${tilde(w.cwd)}${w.heldBy ? ` · ${t("held by {name}", { name: w.heldBy })}` : ""}`, state: w.state })),
    working: worker ? !!a.worker!.chat.working || worker.state === "working" : !!chat?.working,
    blocked: chatBlocked(st, current, t) ?? "",
    links: links.map((l) => ({ id: l.id, name: linkLabel(l), address: l.main, computer: l.computer ?? "", state: linkState(l) })),
    pairingCode: st?.pairing?.state === "waiting" ? st.pairing.code : "",
    pairingError: st?.pairing?.state === "failed" ? st.pairing.error : "",
    ...(worker ? { workerView: { name: worker.name, state: worker.state, detail: `${worker.profile} · ${tilde(worker.cwd)}` } } : {}),
    lang,
  };
}
