// Desktop notifications on a computer node (docs §18.6d): every approval waiting at this computer (a worker's, or a
// prompt in this computer's chat with the main agent) is pushed to the desktop's notification service
// (org.freedesktop.Notifications on the session bus) with its options as buttons, when the service has actions.
// A button answers it; an answer from anywhere else withdraws the notification. No session bus or no service: off.
import type { ChannelManager, Logger, RuntimeEvent } from "@uniqlaw/core";
import { COMPUTER_CHAT_PREFIX } from "@uniqlaw/core";
import { DBus, Variant } from "./dbus.ts";
import type { NodeLinks } from "./node-links.ts";

const DEST = { destination: "org.freedesktop.Notifications", path: "/org/freedesktop/Notifications", interface: "org.freedesktop.Notifications" };

/** Markdown and code fences as plain notification text, short. */
export function plainBody(md: string, max = 300): string {
  const t = md.replace(/```[a-z]*\n?/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export class NodeNotifications {
  /** Notification id → how to answer it, by action key (the option index). */
  private readonly open = new Map<number, { tag: string; answer(i: number): void }>();
  private readonly byTag = new Map<string, number>();
  private readonly onEvent = (ev: RuntimeEvent) => this.chatEvent(ev);

  private constructor(private readonly bus: DBus, private readonly actions: boolean, private readonly links: NodeLinks,
    private readonly manager: ChannelManager, private readonly log: Logger) {}

  static async start(o: { links: NodeLinks; manager: ChannelManager; log: Logger; address?: string }): Promise<NodeNotifications | undefined> {
    let bus: DBus;
    try { bus = await DBus.session(o.address); } catch (e) { o.log.info("notifications: no session bus; approvals are not pushed to the desktop", { e: String(e) }); return undefined; }
    let caps: string[];
    try { caps = (await bus.call({ ...DEST, member: "GetCapabilities" }))[0] as string[]; }
    catch (e) { o.log.info("notifications: no notification service on the session bus", { e: String(e) }); bus.close(); return undefined; }
    await bus.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s",
      body: ["type='signal',interface='org.freedesktop.Notifications'"] });
    const n = new NodeNotifications(bus, caps.includes("actions"), o.links, o.manager, o.log);
    bus.onSignal((m) => n.signal(m.member ?? "", m.body));
    o.links.onApproval((e) => {
      if (e.op === "open") n.post(`a:${e.approval.id}`, `Approval needed: ${e.approval.title}`, e.approval.body ?? "", e.approval.options, (i) => o.links.answer(e.approval.id, i));
      else n.withdraw(`a:${e.id}`);
    });
    o.manager.events.on("event", n.onEvent);
    o.log.info("notifications: approvals are pushed to the desktop", { buttons: n.actions });
    return n;
  }

  close() { this.manager.events.off("event", this.onEvent); this.bus.close(); }

  /** A prompt in this computer's chat with the main agent (its live events come over the link). */
  private chatEvent(ev: RuntimeEvent) {
    if (ev.type !== "console" || !ev.channelKey.startsWith(COMPUTER_CHAT_PREFIX)) return;
    // Tagged with the link it came over (NodeUplink): the answer goes back to that main daemon.
    const link = (ev as { link?: string }).link;
    const u = (() => { try { return this.links.pick(link); } catch { return undefined; } })();
    if (ev.op === "choice" && u) this.post(`c:${link ?? ""}:${ev.id}`, `The main agent asks: ${ev.title ?? "a question"}`, ev.text ?? "", ev.options ?? [], (i) => { void u.chatChoice(ev.id, i).catch(() => {}); });
    else if (ev.op === "choice_done") this.withdraw(`c:${link ?? ""}:${ev.id}`);
  }

  private post(tag: string, summary: string, body: string, options: string[], answer: (i: number) => void) {
    const actions = this.actions ? options.flatMap((o, i) => [String(i), o]) : [];
    const text = plainBody(body) + (this.actions ? "" : "\n\nAnswer in the UniQlaw app or with `uniqlaw node approvals`.");
    // Critical: it stays until answered (GNOME keeps critical notifications on screen).
    void this.bus.call({ ...DEST, member: "Notify", signature: "susssasa{sv}i",
      body: ["UniQlaw", this.byTag.get(tag) ?? 0, "dialog-question", summary.slice(0, 120), text, actions, [["urgency", new Variant("y", 2)]], 0] })
      .then(([id]) => { const n = Number(id); this.byTag.set(tag, n); this.open.set(n, { tag, answer }); })
      .catch((e) => this.log.warn("notifications: Notify failed", { e: String(e) }));
  }

  private withdraw(tag: string) {
    const id = this.byTag.get(tag);
    if (id === undefined) return;
    this.byTag.delete(tag);
    this.open.delete(id);
    void this.bus.call({ ...DEST, member: "CloseNotification", signature: "u", body: [id] }).catch(() => {});
  }

  private signal(member: string, body: unknown[]) {
    const id = Number(body[0]);
    const n = this.open.get(id);
    if (!n) return;
    if (member === "ActionInvoked") {
      const i = Number(body[1]);
      if (Number.isInteger(i)) { this.open.delete(id); this.byTag.delete(n.tag); n.answer(i); }
    } else if (member === "NotificationClosed") {
      // Dismissed without an answer: the approval stays open (app, CLI, the main agent's human).
      this.open.delete(id); this.byTag.delete(n.tag);
    }
  }
}
