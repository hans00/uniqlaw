// The sign that an agent works on this computer's desktop (docs §18.5): a desktop notification with a Stop button, from
// the first action until none came for a while. Through org.freedesktop.Notifications on the session bus (Linux); no
// bus or no service: none, and the other ways to stop remain.
import type { Logger } from "@uniqlaw/core";
import { DESKTOP_NAME } from "@uniqlaw/computer-use";
import type { ComputerUse } from "./computer.ts";
import { DBus, Variant } from "./dbus.ts";

const DEST = { destination: "org.freedesktop.Notifications", path: "/org/freedesktop/Notifications", interface: "org.freedesktop.Notifications" };
const QUIET_MS = 10_000;

export class ActivityNotice {
  private id = 0;
  private shown = false;
  private quiet?: ReturnType<typeof setTimeout>;
  private last: Promise<unknown> = Promise.resolve();
  private readonly off: () => void;

  private constructor(private bus: DBus, private buttons: boolean, private o: { computer: ComputerUse; log: Logger; quietMs?: number }) {
    bus.onSignal((m) => {
      if (Number(m.body[0]) !== this.id || !this.id) return;
      if (m.member === "ActionInvoked" && m.body[1] === "stop") o.computer.control("halt", { by: "someone at this computer" });
      // Dismissed: not shown again before the next time an agent starts.
      if (m.member === "NotificationClosed") this.id = 0;
    });
    this.off = o.computer.onEvent((e) => {
      if (e.op === "control") { if (o.computer.halt.state) this.withdraw(); return; }
      if (e.desktop === DESKTOP_NAME) return;
      clearTimeout(this.quiet);
      if (e.op === "start") this.show(e.channelKey ?? "an agent");
      else this.quiet = setTimeout(() => this.withdraw(), o.quietMs ?? QUIET_MS);
    });
  }

  static async start(o: { computer: ComputerUse; log: Logger; address?: string; quietMs?: number }): Promise<ActivityNotice | undefined> {
    let bus: DBus | undefined;
    try {
      bus = await DBus.session(o.address);
      const caps = (await bus.call({ ...DEST, member: "GetCapabilities" }))[0] as string[];
      await bus.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s", body: ["type='signal',interface='org.freedesktop.Notifications'"] });
      return new ActivityNotice(bus, caps.includes("actions"), o);
    } catch (e) {
      bus?.close();
      o.log.info("no notification while an agent uses this desktop: there is no notification service", { e: String(e) });
      return undefined;
    }
  }

  private show(caller: string) {
    if (this.shown) return;
    this.shown = true;
    this.last = this.last.then(async () => {
      const [id] = await this.bus.call({ ...DEST, member: "Notify", signature: "susssasa{sv}i", body: ["UniQlaw", 0, "input-mouse", "An agent is using this computer",
        `Session ${caller}.${this.buttons ? "" : " Stop it with `uniqlaw desktop halt`."}`, this.buttons ? ["stop", "Stop"] : [], [["resident", new Variant("b", true)]], 0] });
      this.id = Number(id);
    }).catch((e) => this.o.log.warn("notification failed", { e: String(e) }));
  }

  private withdraw() {
    clearTimeout(this.quiet);
    if (!this.shown) return;
    this.shown = false;
    this.last = this.last.then(async () => {
      const id = this.id;
      this.id = 0;
      if (id) await this.bus.call({ ...DEST, member: "CloseNotification", signature: "u", body: [id] });
    }).catch(() => undefined);
  }

  async close() { this.off(); this.withdraw(); await Promise.race([this.last, Bun.sleep(500)]); this.bus.close(); }
}
