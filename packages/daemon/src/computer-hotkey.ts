// A key combination that stops computer use from anywhere on the desktop (docs §18.6n), through the GlobalShortcuts
// portal (Linux). The system asks the person before it gives one, and may give another combination than the one wished
// for. No portal: none, and a shortcut in the system's own settings that runs `uniqlaw desktop halt` does the same.
import type { Logger } from "@uniqlaw/core";
import type { ComputerUse } from "./computer.ts";
import { DBus, Variant } from "./dbus.ts";

const PORTAL = "org.freedesktop.portal.Desktop", PATH = "/org/freedesktop/portal/desktop";
const SHORTCUTS = "org.freedesktop.portal.GlobalShortcuts", BUS = "org.freedesktop.DBus";
/** The desktop entry the desktop app installs: portals name an app by it. */
const APP_ID = "uniqlaw-desktop";
const ID = "stop-computer-use";
/** The person may take a while to answer the system's question. */
const ANSWER_MS = 5 * 60_000;
const INSTEAD = "a shortcut in the system's keyboard settings that runs `uniqlaw desktop halt` does the same";

export interface StopHotkeyOptions { computer: ComputerUse; log: Logger; /** As the shortcuts spec writes it: "CTRL+ALT+Escape". */ keys: string; address?: string }

export class StopHotkey {
  private constructor(private readonly bus: DBus, readonly trigger: string) {}

  static async start(o: StopHotkeyOptions, signal?: AbortSignal): Promise<StopHotkey | undefined> {
    let bus: DBus | undefined;
    const drop = () => bus?.close();
    try {
      const b = bus = await DBus.session(o.address);
      if (signal?.aborted) throw new Error("UniQlaw stops");
      signal?.addEventListener("abort", drop, { once: true });
      const call = (iface: string, member: string, signature: string, body: unknown[]) => b.call({ destination: PORTAL, path: PATH, interface: iface, member, signature, body });
      let session = "";
      const answers = new Map<string, (body: unknown[]) => void>();
      const [owner] = await b.call({ destination: BUS, path: "/org/freedesktop/DBus", interface: BUS, member: "StartServiceByName", signature: "su", body: [PORTAL, 0] })
        .then(() => b.call({ destination: BUS, path: "/org/freedesktop/DBus", interface: BUS, member: "GetNameOwner", signature: "s", body: [PORTAL] }));
      b.onSignal((m) => {
        if (m.sender !== owner) return;
        if (m.interface === "org.freedesktop.portal.Request" && m.member === "Response") answers.get(m.path ?? "")?.(m.body);
        if (m.interface === SHORTCUTS && m.member === "Activated" && session && m.body[0] === session && m.body[1] === ID && !o.computer.halt.state) o.computer.control("halt", { by: "the shortcut at this computer" });
      });
      for (const iface of ["org.freedesktop.portal.Request", SHORTCUTS]) await b.call({ destination: BUS, path: "/org/freedesktop/DBus", interface: BUS, member: "AddMatch", signature: "s", body: [`type='signal',sender='${PORTAL}',interface='${iface}'`] });
      // Must come first, and only newer portals have it; without a name some desktops give no shortcuts.
      await call("org.freedesktop.host.portal.Registry", "Register", "sa{sv}", [APP_ID, []]).catch((e: unknown) => o.log.debug("the portal doesn't take our name", { e: String(e) }));

      /** A portal call: its answer comes as a signal from an object named after our token. */
      const ask = async (member: string, signature: string, body: unknown[], options: [string, Variant][]) => {
        const token = `uq${crypto.randomUUID().replaceAll("-", "")}`;
        const path = `${PATH}/request/${b.uniqueName.slice(1).replaceAll(".", "_")}/${token}`;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const answer = new Promise<unknown[]>((res, rej) => {
          answers.set(path, res);
          timer = setTimeout(() => rej(new Error("no answer")), ANSWER_MS);
          (timer as { unref?: () => void }).unref?.();
          signal?.addEventListener("abort", () => rej(new Error("UniQlaw stops")), { once: true });
        });
        answer.catch(() => undefined);
        try {
          await call(SHORTCUTS, member, signature, [...body, [...options, ["handle_token", new Variant("s", token)]]]);
          const [code, results] = await answer as [number, [string, Variant][]];
          if (code !== 0) throw new Error(code === 1 ? "it was declined" : "the system refused it");
          return new Map(results);
        } finally { clearTimeout(timer); answers.delete(path); }
      };
      session = String((await ask("CreateSession", "a{sv}", [], [["session_handle_token", new Variant("s", `uq${process.pid}`)]])).get("session_handle")?.value ?? "");
      if (!session) throw new Error("the portal gave no session");
      const bound = (await ask("BindShortcuts", "oa(sa{sv})sa{sv}", [session, [[ID, [["description", new Variant("s", "Stop all computer use by agents")], ["preferred_trigger", new Variant("s", o.keys)]]]], ""], []))
        .get("shortcuts")?.value as [string, [string, Variant][]][] | undefined;
      const mine = bound?.find(([id]) => id === ID);
      if (!mine) throw new Error("it was declined");
      const trigger = String(new Map(mine[1]).get("trigger_description")?.value ?? "") || o.keys;
      o.log.info("a shortcut stops computer use", { keys: trigger });
      return new StopHotkey(b, trigger);
    } catch (e) {
      drop();
      if (!signal?.aborted) o.log.warn(`no shortcut to stop computer use (${INSTEAD})`, { e: e instanceof Error ? e.message : String(e) });
      return undefined;
    } finally { signal?.removeEventListener("abort", drop); }
  }

  /** The session, and with it the shortcut, ends with the connection. */
  close() { this.bus.close(); }
}
