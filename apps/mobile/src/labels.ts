// Names people recognise for sessions and senders.
import type { Agent, ChatInfo } from "./api.ts";
import type { From } from "./shared.ts";
import { t } from "./i18n.ts";

const PLATFORMS: Record<string, string> = { telegram: "Telegram", tg: "Telegram", discord: "Discord", slack: "Slack", line: "LINE", a2a: "A2A" };
export const platformName = (p: string) => (p === "console" ? t("Console") : p === "phone" ? t("Phone") : PLATFORMS[p] ?? (p ? p[0]!.toUpperCase() + p.slice(1) : p));

export function chatName(c: ChatInfo): string {
  if (!c.dm) return c.title ?? c.chatId;
  return c.sender?.name ?? c.chatId;
}
export function keyLabel(key: string): string {
  if (key.startsWith("worker:")) return key.slice(7);
  if (key === "heartbeat") return t("Heartbeat");
  if (key.startsWith("cron:")) return key.slice(5);
  const [p = "", ...rest] = key.split(":");
  return rest.length ? `${platformName(p)} ${rest.join(":")}` : key;
}
/** Title and second line of a session. */
export function sessionLabel(a: Agent): { title: string; sub: string } {
  if (a.role === "worker") return { title: keyLabel(a.name), sub: a.owner ? t("Worker of {name}", { name: keyLabel(a.owner) }) : t("Worker") };
  if (a.role === "job") return { title: keyLabel(a.name), sub: t("Scheduled") };
  if (a.chat) return { title: chatName(a.chat), sub: platformName(a.chat.platform) };
  return { title: keyLabel(a.name), sub: a.role === "a2a" ? t("A2A agent") : "" };
}
export function senderOf(f: From): { name: string; sub?: string } {
  switch (f.kind) {
    case "human": return { name: f.name, sub: platformName(f.platform) };
    case "peer": return { name: keyLabel(f.session), sub: t("Agent") };
    case "scheduler": return { name: f.job === "heartbeat" ? t("Heartbeat") : f.job, sub: t("Scheduled") };
    case "a2a": return { name: f.remote, sub: t("A2A agent") };
    default: return { name: "UniQlaw", ...(f.label ? { sub: f.label } : {}) };
  }
}
export const isRefusal = (option: string) => /^(no|deny|cancel|reject)\b/i.test(option.trim());
export const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
