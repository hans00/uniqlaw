// What the window shows (the Rust window draws it, window/src/lib.rs `State`), built from the node's status and the
// chat with each main agent. Pure, so it is tested without a window.
import type { NodeLink, NodeStatus } from "./client.ts";
import { chatBlocked, internalRow, linkLabel, rows, type ChatState } from "./model.ts";

/** The app's own settings (the window's look, what the chat shows), kept by the app (prefs.ts). */
export type ThemeSetting = "system" | "light" | "dark";

export interface ChatItemV { id: string; name: string; avatar: string; preview: string; time: string; unread: number; state: "connected" | "disconnected" | "link-down" }
export interface MsgV { key: string; kind: string; who: string; text: string; time: string; live: boolean; tone: string; /** Names of files sent with it. */ files: string[] }
export interface AskV { id: string; kind: "approval" | "choice"; title: string; body: string; options: string[] }
export interface WorkerV { name: string; detail: string; state: string }
export interface LinkV { id: string; name: string; address: string; computer: string; state: string }

export interface ViewState {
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
  unavailableMessage: string;
  /** The look to draw ("system" already resolved), and the setting. */
  theme: "light" | "dark";
  themeSetting: ThemeSetting;
  showInternal: boolean;
  /** Files picked for the next message of the open chat (names). */
  attachments: string[];
}

export const emptyView = (): ViewState => ({
  view: "app", computer: "", error: "", busy: false, chats: [], current: "", linked: false, access: "connected", headerStatus: "",
  messages: [], asks: [], workers: [], working: false, blocked: "", links: [], atLogin: false, atLoginError: "", pairingCode: "",
  pairingError: "", pairReset: 0, setupDir: "", setupAgents: "", unavailableMessage: "", theme: "dark", themeSetting: "system", showInternal: false, attachments: [],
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
  /** Rows of other agents, jobs and tools shown too. */
  showInternal?: boolean;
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
/** A time in the chat list or a bubble: the hour today, else the day. */
export function timeText(at: number, now = new Date(), withDay = false): string {
  if (!at) return "";
  const d = new Date(at);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return hm;
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  const day = d.toDateString() === yesterday.toDateString() ? "Yesterday"
    : now.getTime() - at < 6 * 86_400_000 ? d.toLocaleDateString("en", { weekday: "short" })
    : d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return withDay ? `${day} ${hm}` : day;
}

/** One line of a message for the chat list. */
export function previewText(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "[code]").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

const linkState = (l: NodeLink): ChatItemV["state"] => (l.access === "disconnected" ? "disconnected" : l.linked ? "connected" : "link-down");
const home = process.env.HOME ?? "";
const tilde = (p: string) => (home && p.startsWith(home) ? `~${p.slice(home.length)}` : p);

export function buildView(a: AppView): ViewState {
  const st = a.status;
  const now = a.now ?? new Date();
  const shown = (r: ReturnType<typeof rows>) => (a.showInternal ? r : r.filter((x) => !internalRow(x)));
  const base = { ...emptyView(), busy: a.busy, atLogin: a.atLogin, atLoginError: a.atLoginError ?? "", pairReset: a.pairReset, error: a.problem ?? "" };
  if (st?.paired === false) {
    const p = st.pairing ?? { state: "idle" };
    return { ...base, view: "pair", pairingCode: p.state === "waiting" ? p.code : "", pairingError: p.state === "failed" ? p.error : "" };
  }
  const links = linksOf(st);
  const current = currentOf(links, a.current);
  const several = links.length > 1;
  const chats: ChatItemV[] = links.map((l) => {
    const r = shown(rows(a.chats.get(l.id) ?? { entries: [], lastId: 0, drafts: {}, choices: [], working: false }));
    const last = r.at(-1);
    return {
      id: l.id, name: linkLabel(l), avatar: a.avatars.get(l.id) ?? "", unread: l.id === current ? 0 : a.unread.get(l.id) ?? 0, state: linkState(l),
      preview: last ? `${last.kind === "me" ? "You: " : ""}${previewText(last.text) || ((last.kind === "me" || last.kind === "other") && last.files?.length ? `📎 ${last.files.join(", ")}` : "")}` : "", time: last ? timeText(last.at, now) : "",
    };
  });
  const link = links.find((l) => l.id === current);
  const chat = a.chats.get(current);
  const messages: MsgV[] = (chat ? shown(rows(chat)) : []).map((r) => ({
    key: r.key, kind: r.kind, who: r.kind === "other" ? r.who : "", text: r.kind === "tools" ? `🛠 ${r.text}` : r.text, time: timeText(r.at, now, true),
    live: r.kind === "agent" ? !!r.live : false, tone: r.kind === "note" ? r.tone : "", files: (r.kind === "me" || r.kind === "other") && r.files ? r.files : [],
  }));
  const ownWorkers = (st?.workers ?? []).filter((w) => !several || (w.link ?? "") === current);
  const approvals = (st?.approvals ?? []).filter((x) => !several || (x.link ?? "") === current);
  const asks: AskV[] = [
    ...approvals.map((x) => ({ id: x.id, kind: "approval" as const, title: x.title, body: x.body ?? "", options: x.options })),
    ...(chat?.choices ?? []).map((c) => ({ id: c.id, kind: "choice" as const, title: c.title, body: c.body ?? "", options: c.options })),
  ];
  const access = link?.access === "disconnected" ? "disconnected" : "connected";
  const n = ownWorkers.length;
  const headerStatus = !st ? "Not reachable" : !link?.linked ? "Link down — reconnecting" : access === "disconnected" ? "Access revoked on this computer"
    : n ? `Linked · ${n} worker${n === 1 ? "" : "s"} on this computer` : "Linked";
  return {
    ...base,
    view: "app",
    computer: link?.computer ?? st?.computer ?? links.find((l) => l.computer)?.computer ?? "",
    error: a.problem ?? (a.statusError ? `The UniQlaw daemon on this computer is not reachable: ${a.statusError}` : ""),
    chats, current, linked: !!link?.linked, access, headerStatus, messages, asks,
    workers: ownWorkers.map((w) => ({ name: w.name, detail: `${w.profile} · ${tilde(w.cwd)}${w.heldBy ? ` · held by ${w.heldBy}` : ""}`, state: w.state })),
    working: !!chat?.working,
    blocked: chatBlocked(st, current) ?? "",
    links: links.map((l) => ({ id: l.id, name: linkLabel(l), address: l.main, computer: l.computer ?? "", state: linkState(l) })),
    pairingCode: st?.pairing?.state === "waiting" ? st.pairing.code : "",
    pairingError: st?.pairing?.state === "failed" ? st.pairing.error : "",
  };
}
