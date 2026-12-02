// Human names for sessions and chats (docs §17 M7): "telegram:116013788" → "Telegram: Hans <@HansX>".
import { routed } from "./api.ts";
import { t } from "./i18n.ts";

export interface ChatInfo { channelKey: string; platform: string; chatId: string; dm: boolean; title?: string;
  sender?: { id: string; name: string; username?: string }; updatedAt: number }

export interface AgentRow {
  name: string; kind?: string; role?: "channel" | "job" | "worker" | "a2a" | "remote"; profile: string; provider: string; state: string;
  queue?: number; lastActivityAt?: number; multiparty?: boolean; cwd?: string; owner?: string; heldBy?: string;
  providerSessionId?: string | null; lastTarget?: { platform: string; chatId: string } | null; pending?: number; createdAt?: number | null;
  chat?: ChatInfo; health?: { process: string; blocked?: string; mcp?: string; issues: string[] };
  /** Remote agents: where they are reached. */ url?: string;
}

// Full names, also for the short ids some setups use ("tg"), never an abbreviation.
const PLATFORMS: Record<string, string> = { telegram: "Telegram", tg: "Telegram", discord: "Discord", dc: "Discord", slack: "Slack", line: "LINE",
  console: "Console", a2a: "A2A" };
export const platformName = (p: string) => PLATFORMS[p] ?? (p ? p[0]!.toUpperCase() + p.slice(1) : p);

/** "Hans <@HansX>" for a DM, the group's title for a group. */
export function chatName(c: ChatInfo): string {
  if (!c.dm) return c.title ?? t("group {id}", { id: c.chatId });
  const s = c.sender;
  if (!s) return c.chatId;
  return s.username ? `${s.name} <@${s.username}>` : s.name;
}
export const chatLabel = (c: ChatInfo) => `${platformName(c.platform)}: ${chatName(c)}`;

/** A target or session key ("telegram:123", "discord:dm:42", "slack:C1:171.2") as a readable label. */
export function keyLabel(key: string, chats?: Iterable<ChatInfo>): string {
  for (const c of chats ?? []) if (c.channelKey === key) return chatLabel(c);
  if (key.startsWith("worker:")) return `🛠 ${key.slice(7)}`;
  const m = key.match(/^([a-z0-9-]+):(?:(dm):)?(.+)$/i);
  if (!m || !(m[1]!.toLowerCase() in PLATFORMS)) return key;
  return `${platformName(m[1]!.toLowerCase())}: ${m[2] ? t("DM {id}", { id: m[3]! }) : m[3]}`;
}

/** Title for a session row: its chat's name when it is a chat, else the session's own name. */
export function sessionTitle(a: AgentRow): string {
  if (a.chat && a.chat.channelKey === a.name) return chatLabel(a.chat);
  if (a.name.startsWith("worker:")) return a.name.slice(7);
  if (a.name.startsWith("a2a:")) return a.name.slice(4);
  return keyLabel(a.name);
}

/** Relative time ("3 min ago") in the console language. */
export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "—";
  const s = Math.round((now - ms) / 1000);
  const rtf = new Intl.RelativeTimeFormat(document.documentElement.lang || undefined, { numeric: "auto" });
  if (Math.abs(s) < 45) return rtf.format(-s, "second");
  const m = Math.round(s / 60); if (Math.abs(m) < 45) return rtf.format(-m, "minute");
  const h = Math.round(m / 60); if (Math.abs(h) < 36) return rtf.format(-h, "hour");
  return rtf.format(-Math.round(h / 24), "day");
}

/** URL of a chat user's or group's picture on its platform (served by the daemon); undefined for the console. */
export function pictureUrl(platform: string, kind: "user" | "chat", id: string | undefined): string | undefined {
  if (!id || platform === "console") return undefined;
  return routed(`/api/pictures/${encodeURIComponent(platform)}/${kind}/${encodeURIComponent(id)}`);
}
/** A chat's picture: the person for a DM, the group's for a group. */
export const chatPicture = (c?: ChatInfo) => (!c ? undefined : c.dm ? pictureUrl(c.platform, "user", c.sender?.id) : pictureUrl(c.platform, "chat", c.chatId));
