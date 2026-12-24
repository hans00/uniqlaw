// People's side of computer use (docs §18.5, §18.6): the stop switch for every desktop agents use here, the container
// desktop's screen for viewers, taking it over, and what was done with its screenshots. What an agent may do is
// decided elsewhere (permissions.json, judge, operator).
import { join } from "node:path";
import type { Subprocess } from "bun";
import { WORKER_PREFIX, type ChatCommand, type Logger, type RuntimeEvent } from "@uniqlaw/core";
import { ActionLog, DESKTOP_NAME, HaltSwitch, Hold, RfbGate, ShotStore, type DesktopContainer, type GuardOptions } from "@uniqlaw/computer-use";

type ComputerEvent = Omit<Extract<RuntimeEvent, { type: "computer" }>, "type" | "at">;

/** A viewer of the desktop's screen: a WebSocket whose binary frames are the RFB stream. */
export interface ScreenSocketData {
  kind: "screen"; desk: Desk; viewer: string; by: string; gate: RfbGate;
  proc?: Subprocess<"pipe", "pipe", "ignore">; early: Uint8Array[]; closed?: boolean;
}

/** What a viewer's socket is here: one this daemon accepted, or one it opened to a main daemon. */
interface ScreenSocket { data: ScreenSocketData; sendBinary(b: Uint8Array): unknown; close(code?: number, reason?: string): void; getBufferedAmount(): number }
/** A main daemon asking on behalf of its console's viewer: `id` names it among this computer's links. */
export interface RemoteSide { id: string; nameOf(caller: string): string | undefined }

/** After its viewer is gone (a reload, a bad connection), a desktop that was taken over goes back to the agents. */
const HOLD_LINGER_MS = 30_000;
/** Pictures for watching are at least this far apart. */
const FRAME_MS = 700;
/** A driver in the middle of a long action takes no picture: who asked is told so after this. */
const FRAME_WAIT_MS = 3000;
/** Bytes a slow viewer may be behind before reading from the desktop waits. */
const BACKLOG = 4 * 1024 * 1024;

/** An agent's desktop people can watch and take over: the instance's, or a worker's own. */
class Desk {
  readonly hold = new Hold();
  readonly viewers = new Set<ScreenSocket>();
  lingering?: ReturnType<typeof setTimeout>;
  starting?: Promise<void>;
  startError?: string;
  status?: { at: number; of: Promise<Awaited<ReturnType<DesktopContainer["status"]>> | { error: string }> };
  constructor(readonly name: string, readonly box: DesktopContainer | undefined) {}

  async state(viewer?: string) {
    const held = this.hold.state, { box } = this;
    // Asking the engine starts processes: a few seconds old will do for the pages that ask all the time.
    if (box && (!this.status || Date.now() - this.status.at > 3000)) this.status = { at: Date.now(), of: box.status().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })) };
    const s = await this.status?.of;
    return s ? { ...("error" in s ? { state: "error", error: s.error } : { state: this.starting ? "starting" : s.state, container: s.container, engine: s.engine, ...(s.outdated ? { outdated: s.outdated } : {}) }),
      ...(this.startError ? { error: this.startError } : {}), hold: held ? { by: held.by, at: held.at, mine: held.viewer === viewer } : null, viewers: new Set([...this.viewers].map((v) => v.data.viewer)).size } : null;
  }
}

/** A worker's own desktop, by the name events, pictures and calls have for it. */
export const workerDesktop = (worker: string) => `${DESKTOP_NAME}/${worker}`;
const workerOf = (desktop: string) => (desktop.startsWith(`${DESKTOP_NAME}/`) ? desktop.slice(DESKTOP_NAME.length + 1) : undefined);

export class ComputerUse {
  readonly halt: HaltSwitch;
  private readonly desks = new Map<string, Desk>();
  private readonly actions: ActionLog;
  private readonly shots: ShotStore;
  /** Sockets to main daemons that are still connecting. */
  private readonly opening = new Set<ScreenSocket>();
  private active = new Map<string, { caller: string; since: number }>();
  private listeners = new Set<(e: ComputerEvent) => void>();

  constructor(private o: { dir: string; log: Logger; drivers: string[]; box?: DesktopContainer; emit: (e: RuntimeEvent) => void; lingerMs?: number }) {
    this.halt = new HaltSwitch(join(o.dir, "control.json"));
    this.actions = new ActionLog(o.dir);
    this.shots = new ShotStore(join(o.dir, "shots"));
    this.halt.onChange(() => this.tell({ op: "control" }));
    this.addDesk(DESKTOP_NAME, o.box);
    if (this.halt.state) o.log.warn("computer use is stopped (since before this start): `uniqlaw desktop resume` or the console's Computers page lets agents act again");
  }

  private get main() { return this.desks.get(DESKTOP_NAME)!; }
  get hold() { return this.main.hold; }
  private desk(name = DESKTOP_NAME): Desk {
    const d = this.desks.get(name);
    if (!d) throw new Error(`there is no desktop "${name}" now`);
    return d;
  }
  addDesk(name: string, box: DesktopContainer | undefined) {
    const d = new Desk(name, box);
    this.desks.set(name, d);
    d.hold.onChange(() => {
      const holder = d.hold.state?.viewer;
      for (const v of d.viewers) if (v.data.viewer !== holder) this.toDesktop(v, v.data.gate.letGo());
      this.tell({ op: "control", desktop: name });
    });
  }
  removeDesk(name: string) {
    const d = this.desks.get(name);
    if (!d || d === this.main) return;
    this.desks.delete(name); this.looks.delete(name); this.frames.delete(name); this.active.delete(name);
    clearTimeout(d.lingering);
    for (const v of d.viewers) v.close(1000, "this desktop is gone");
    this.tell({ op: "control", desktop: name });
  }

  onEvent(f: (e: ComputerEvent) => void): () => void { this.listeners.add(f); return () => this.listeners.delete(f); }
  private tell(e: ComputerEvent) {
    for (const f of this.listeners) f(e);
    this.o.emit({ type: "computer", ...e, at: Date.now() });
  }

  /** What a driver's Guard needs from here. */
  guard(name: string, o: { screenshots: boolean }): Pick<GuardOptions, "halt" | "hold" | "shots" | "record" | "onActive" | "onInterrupt"> {
    const d = this.desks.get(name), box = d?.box;
    return { halt: this.halt, record: (r) => this.actions.append(r), ...(o.screenshots ? { shots: this.shots } : {}),
      ...(d && box ? { hold: d.hold, onInterrupt: () => void box.killDriver() } : {}),
      onActive: (caller, _tool, on) => {
        if (on) this.active.set(name, { caller, since: Date.now() }); else this.active.delete(name);
        this.tell({ op: on ? "start" : "end", desktop: name, channelKey: caller });
      } };
  }

  // ── single pictures, for a live view of a driver's desktop and the office's desks ──
  private readonly looks = new Map<string, () => Promise<Buffer | undefined>>();
  private readonly frames = new Map<string, { at: number; of: Promise<Buffer | undefined>; done?: boolean }>();
  /** A desktop people may see here. */
  canLook(name: string, look: () => Promise<Buffer | undefined>) { this.looks.set(name, look); }
  /** One picture serves everyone who watches. Undefined: none now; throws when there is no such desktop to see. */
  async frame(name: string): Promise<Buffer | undefined> {
    const look = this.looks.get(name), f = this.frames.get(name);
    if (!look) throw new Error(`"${name}" is not shown (computers.drivers.*.liveView)`);
    // One that still waits for the driver is not asked for a second time.
    const soon = (of: Promise<Buffer | undefined>) => Promise.race([of, Bun.sleep(FRAME_WAIT_MS).then(() => undefined)]);
    if (f && (!f.done || Date.now() - f.at < FRAME_MS)) return soon(f.of);
    // Kept before anything is waited for: who asks meanwhile gets the same one.
    const of = (async () => {
      // Looking doesn't start the container.
      const d = this.desks.get(name);
      if (d && (await d.state())?.state !== "running") return undefined;
      return look();
    })().catch((e: unknown) => { this.o.log.warn("no picture of a desktop", { desktop: name, e: e instanceof Error ? e.message : String(e) }); return undefined; });
    const mine: { at: number; of: typeof of; done?: boolean } = { at: Date.now(), of };
    this.frames.set(name, mine);
    void of.then(() => { mine.done = true; });
    return soon(of);
  }

  /** Is there a screen to show? */
  hasScreen(desktop = DESKTOP_NAME) { return !!this.desks.get(desktop)?.box; }

  async state(viewer?: string) {
    const own = [...this.desks.values()].filter((d) => d !== this.main);
    const [desktop, ...workers] = await Promise.all([this.main, ...own].map((d) => d.state(viewer)));
    return {
      halted: this.halt.state ?? null, drivers: this.o.drivers, live: [...this.looks.keys()].filter((n) => !this.desks.has(n)),
      active: [...this.active].map(([desktop, a]) => ({ desktop, ...a })),
      desktop: desktop ?? null,
      /** Workers' own desktops. */
      workers: own.flatMap((d, i) => (workers[i] ? [{ worker: workerOf(d.name)!, desktop: d.name, ...workers[i] }] : [])),
    };
  }

  recent(limit: number) { return this.actions.recent(limit); }
  shot(name: string) { return this.shots.read(name); }

  // ── the same for a paired main daemon's console (docs §18.6j) ──
  private remoteViewer(id: string, viewer: string) { return `${id}/${viewer}`; }
  /** Without what is only this computer's business: other sessions' names, and the pictures and log of what was done. */
  async remoteState(r: RemoteSide, viewer?: string) {
    const s = await this.state(viewer === undefined ? undefined : this.remoteViewer(r.id, viewer));
    return { ...s, live: [], halted: s.halted && { by: s.halted.by, at: s.halted.at, ...(s.halted.from !== r.id ? { elsewhere: true } : {}) }, 
      active: s.active.map((a) => ({ ...a, caller: r.nameOf(a.caller) ?? "", desktop: this.theirs(r, a.desktop) ? a.desktop : DESKTOP_NAME })),
      workers: s.workers.filter((w) => this.theirs(r, w.desktop)) };
  }
  /** Of the workers' desktops a main daemon has only those of its own workers. */
  private theirs(r: RemoteSide, desktop = DESKTOP_NAME) { const w = workerOf(desktop); return w === undefined || r.nameOf(`${WORKER_PREFIX}${w}`) !== undefined; }
  private checked(r: RemoteSide, desktop?: string) { if (!this.theirs(r, desktop)) throw new Error(`there is no desktop "${desktop}" now`); return this.desk(desktop); }
  remoteControl(r: RemoteSide, action: string, o: { by: string; viewer?: string; desktop?: string }) {
    this.control(action, { desktop: this.checked(r, o.desktop).name, by: o.by, from: r.id, ...(o.viewer === undefined ? {} : { viewer: this.remoteViewer(r.id, o.viewer) }) });
  }
  /** Shows the desktop to a main daemon's viewer over a socket opened to that daemon. */
  remoteScreen(r: RemoteSide, ws: WebSocket, viewer: string, by: string, desktop?: string) {
    const d = this.checked(r, desktop);
    const v = this.remoteViewer(r.id, viewer);
    const sock: ScreenSocket = { data: { ...this.socketData(v, by, d.name), gate: new RfbGate(() => d.hold.state?.viewer === v, { onRequestOnly: true }) },
      sendBinary: (b) => ws.send(b as Uint8Array<ArrayBuffer>), getBufferedAmount: () => ws.bufferedAmount,
      close: (_code, reason) => { try { ws.close(1000, reason); } catch { /* gone */ } } };
    ws.binaryType = "arraybuffer";
    this.opening.add(sock);
    // Cut off while it was still connecting: it must not begin.
    ws.onopen = () => { if (this.opening.delete(sock)) this.screen.open(sock); else sock.close(); };
    ws.onmessage = (e) => this.screen.message(sock, typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer));
    ws.onclose = () => { this.opening.delete(sock); this.screen.close(sock); };
    ws.onerror = () => { /* onclose follows */ };
  }
  // ── and for the person at a paired computer, whose desktop app shows this daemon's desktops (docs §18.6p) ──
  /** Workers' desktops are all shown; other sessions stay unnamed. */
  private person(deviceId: string): RemoteSide { return { id: `computer:${deviceId}`, nameOf: (c) => (c.startsWith(WORKER_PREFIX) ? c.slice(WORKER_PREFIX.length) : undefined) }; }
  stateForComputer(deviceId: string, viewer?: string) { return this.remoteState(this.person(deviceId), viewer); }
  controlFromComputer(deviceId: string, action: string, o: { by: string; viewer?: string; desktop?: string }) {
    if (action !== "take" && action !== "release" && action !== "start") throw new Error("action must be take, release or start");
    this.remoteControl(this.person(deviceId), action, o);
  }
  screenForComputer(deviceId: string, viewer: string, by: string, desktop?: string): ScreenSocketData {
    const r = this.person(deviceId), d = this.checked(r, desktop), v = this.remoteViewer(r.id, viewer);
    return { ...this.socketData(v, by, d.name), gate: new RfbGate(() => d.hold.state?.viewer === v, { onRequestOnly: true }) };
  }
  /** Unpaired. */
  dropComputer(deviceId: string) { this.dropRemote(this.person(deviceId).id); }

  /** That main daemon is cut off (disconnected, unpaired, link down): its viewers go, and what one held goes back. */
  dropRemote(id: string) {
    const its = (v: string) => v.startsWith(`${id}/`);
    for (const d of this.desks.values()) if (d.hold.state && its(d.hold.state.viewer)) d.hold.release();
    for (const v of [...[...this.desks.values()].flatMap((d) => [...d.viewers]), ...this.opening]) if (its(v.data.viewer)) { this.opening.delete(v); v.close(1000, "this computer was disconnected"); }
  }

  /** What a person does. Throws when it can't be done now. */
  control(action: string, o: { by: string; viewer?: string; from?: string; /** Default: the instance's. */ desktop?: string }) {
    const d = this.desk(o.desktop);
    switch (action) {
      case "halt": return this.halt.halt(o.by, o.from);
      case "resume": return this.halt.resume(o.from);
      case "take":
        if (!o.viewer || ![...d.viewers].some((v) => v.data.viewer === o.viewer)) throw new Error("open the screen first");
        return d.hold.take(o.viewer, o.by);
      case "release":
        if (d.hold.state && !d.hold.release(o.viewer ?? "")) throw new Error(`${d.hold.state.by} operates it`);
        return;
      case "start": {
        const { box } = d;
        if (!box) throw new Error("computers.desktop is not set");
        d.startError = undefined;
        d.starting ??= box.ensure().then(() => undefined, (e: unknown) => { d.startError = e instanceof Error ? e.message : String(e); })
          .finally(() => { d.starting = undefined; d.status = undefined; this.tell({ op: "control", desktop: d.name }); });
        return;
      }
      default: throw new Error("action must be halt, resume, take, release or start");
    }
  }

  /** `/desktop …` in an operator's chat. */
  chatCommand(): ChatCommand {
    return { name: "desktop", operatorsOnly: true, description: "Stop or resume computer use: /desktop halt | resume | status", run: async (arg) => {
      const a = arg.trim().toLowerCase();
      if (a === "halt" || a === "resume") this.control(a, { by: "an operator (chat)" });
      else if (a && a !== "status") return "Usage: /desktop halt | resume | status";
      const s = await this.state();
      return [s.halted ? `Computer use is stopped (by ${s.halted.by}). Agents can look at a screen, not act on it. /desktop resume lets them again.` : "Agents may use the desktops they have. /desktop halt stops that at once.",
        ...s.active.map((x) => `Now: ${x.caller} on ${x.desktop}.`), ...[s.desktop, ...s.workers].flatMap((d) => (d?.hold ? [`${d.hold.by} has taken over ${"worker" in d ? `${d.worker}'s` : "the agent's"} desktop.`] : []))].join("\n");
    } };
  }

  socketData(viewer: string, by: string, desktop?: string): ScreenSocketData {
    const desk = this.desk(desktop);
    return { kind: "screen", desk, viewer, by, early: [], gate: new RfbGate(() => desk.hold.state?.viewer === viewer) };
  }

  private toDesktop(ws: ScreenSocket, b: Uint8Array) {
    if (!b.length) return;
    const d = ws.data;
    if (!d.proc) { d.early.push(b); return; }
    try { d.proc.stdin.write(b); void d.proc.stdin.flush(); } catch { ws.close(1000, "the desktop is gone"); }
  }

  readonly screen = {
    open: (ws: ScreenSocket) => {
      const { desk } = ws.data;
      if (this.desks.get(desk.name) !== desk) { ws.close(1000, "this desktop is gone"); return; }
      desk.viewers.add(ws);
      if (desk.hold.state?.viewer === ws.data.viewer) clearTimeout(desk.lingering);
      void this.pump(ws).catch((e) => this.o.log.warn("screen viewer failed", { e: e instanceof Error ? e.message : String(e) })).finally(() => ws.close(1000, "the desktop's screen is gone"));
    },
    message: (ws: ScreenSocket, m: string | Buffer) => {
      if (typeof m === "string") { ws.close(1003, "binary frames only"); return; }
      try { this.toDesktop(ws, ws.data.gate.feed(m)); }
      catch (e) { this.o.log.warn("screen viewer closed", { e: e instanceof Error ? e.message : String(e) }); ws.close(1002, "unsupported RFB message"); }
    },
    close: (ws: ScreenSocket) => {
      const d = ws.data, { desk } = d;
      d.closed = true;
      this.toDesktop(ws, d.gate.letGo());
      desk.viewers.delete(ws);
      const p = d.proc;
      if (p) { try { void p.stdin.end(); } catch { /* gone */ } setTimeout(() => p.kill(), 2000).unref?.(); }
      if (desk.hold.state?.viewer !== d.viewer || [...desk.viewers].some((v) => v.data.viewer === d.viewer)) return;
      clearTimeout(desk.lingering);
      desk.lingering = setTimeout(() => desk.hold.release(d.viewer), this.o.lingerMs ?? HOLD_LINGER_MS);
      (desk.lingering as { unref?: () => void }).unref?.();
    },
  };

  private async pump(ws: ScreenSocket) {
    const d = ws.data;
    const cmd = await d.desk.box!.screen();
    if (d.closed) return;
    const p = d.proc = Bun.spawn(cmd, { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    for (const b of d.early.splice(0)) this.toDesktop(ws, b);
    for await (const chunk of p.stdout) {
      if (d.closed) break;
      ws.sendBinary(chunk);
      while (!d.closed && ws.getBufferedAmount() > BACKLOG) await Bun.sleep(20);
    }
  }

  close() {
    this.shots.close();
    for (const d of this.desks.values()) clearTimeout(d.lingering);
    for (const v of [...this.desks.values()].flatMap((d) => [...d.viewers])) { v.close(1001, "UniQlaw stops"); v.data.proc?.kill(); }
  }
}
