// Workers' own desktops (`computers.desktop.perWorker`, docs §18.6m): made when a worker first uses one, stopped while
// the worker isn't open, removed with its home when the worker is forgotten.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { WORKER_PREFIX, type Logger } from "@uniqlaw/core";
import type { DesktopContainer, Guard } from "@uniqlaw/computer-use";
import { workerDesktop, type ComputerUse } from "./computer.ts";

/** A worker there is: `name` without its prefix. */
export interface DeskOwner { name: string; created: number; open: boolean }
export interface WorkerDesktopsOptions {
  sweepMs?: number;
  /** Off: workers share the instance's desktop; desktops from when it was on are stopped. */
  on: boolean;
  box: DesktopContainer;
  computer: ComputerUse;
  workers(): DeskOwner[];
  boxFor(w: DeskOwner): DesktopContainer;
  guardFor(w: DeskOwner, box: DesktopContainer, desktop: string): Guard;
  log: Logger;
}
interface Own { owner: DeskOwner; box: DesktopContainer; guard: Guard; ready: Promise<void> }

const SWEEP_MS = 60_000;

export class WorkerDesktops {
  private readonly own = new Map<string, Own>();
  private readonly timer: ReturnType<typeof setInterval>;
  private soon?: ReturnType<typeof setTimeout>;
  private sweeping?: Promise<void>;
  private closed = false;
  private lastWarning = "";

  constructor(private readonly o: WorkerDesktopsOptions) {
    // Also when it is off: a worker that is forgotten later leaves its desktop from before.
    this.timer = setInterval(() => void this.sweep(), o.sweepMs ?? SWEEP_MS);
    this.timer.unref?.();
  }

  private owner(caller: string) { return this.o.on && caller.startsWith(WORKER_PREFIX) ? this.o.workers().find((w) => WORKER_PREFIX + w.name === caller) : undefined; }
  /** Does this session have a desktop of its own? */
  has(caller: string) { return !!this.owner(caller); }

  async call(caller: string, tool: string, args: Record<string, unknown>, o: { exposed?: string; signal?: AbortSignal }): Promise<CallToolResult> {
    // One of this worker's that is being stopped or removed right now is not to be used.
    await this.sweeping;
    const w = this.owner(caller);
    if (!w) return refusal("This worker is gone. Nothing was done.");
    let d = this.own.get(w.name);
    if (d && d.owner.created !== w.created) { await this.drop(w.name); d = undefined; }
    if (!d) {
      const box = this.o.boxFor(w), name = workerDesktop(w.name);
      this.o.computer.addDesk(name, box);
      const guard = this.o.guardFor(w, box, name);
      this.o.computer.canLook(name, () => guard.look());
      d = { owner: w, box, guard, ready: guard.start(() => undefined) };
      this.own.set(w.name, d);
    }
    await d.ready;
    if (!d.guard.tools.length) {
      const why = d.guard.failure;
      if (this.own.get(w.name) === d) await this.drop(w.name); // the next call tries again
      return refusal(`Your desktop can't be started: ${why || "it was closed"}. Nothing was done.`);
    }
    return d.guard.call(caller, tool, args, o);
  }

  private async drop(name: string) {
    const d = this.own.get(name);
    if (!d) return;
    this.own.delete(name);
    this.o.computer.removeDesk(workerDesktop(name));
    await d.guard.close();
  }

  /** A worker was closed or forgotten. */
  changed() {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => void this.sweep(), 1000);
    this.soon.unref?.();
  }

  /** Stop the desktops of workers that aren't open, remove those of workers there are no more. Also ones left from
   *  before a restart. */
  sweep(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.sweeping ??= this.tidy().then(() => { this.lastWarning = ""; }, (e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      if (why !== this.lastWarning) this.o.log.warn("workers' desktops could not be tidied up", { e: why });
      this.lastWarning = why;
    }).finally(() => { this.sweeping = undefined; });
  }
  private async tidy() {
    const there = await this.o.box.workers();
    if (!there.length && !this.own.size) return;
    const workers = this.o.workers(), of = new Map(workers.map((w) => [this.o.boxFor(w).name, w]));
    for (const [name, d] of this.own) if (of.get(d.box.name)?.open !== true) await this.drop(name);
    for (const { container, running } of there) {
      const w = of.get(container);
      if (!w) { this.o.log.info("removing the desktop of a worker that is gone", { container }); await this.o.box.removeWorker(container); }
      else if (running && !(this.o.on && w.open)) await this.o.box.stopWorker(container);
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer); clearTimeout(this.soon);
    await Promise.all([...this.own.keys()].map((n) => this.drop(n)));
  }
}

/** The desktop's tools as last read from its driver. Each worker's own Guard checks calls against what its driver has. */
export class KnownTools {
  constructor(private readonly file: string) {}
  /** `without`: tools that are turned off now. */
  read(without: string[]): Tool[] {
    try { return (JSON.parse(readFileSync(this.file, "utf8")) as Tool[]).filter((t) => typeof t.name === "string" && t.inputSchema?.type === "object" && !without.includes(t.name)); } catch { return []; }
  }
  write(tools: Tool[]) { try { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); writeFileSync(this.file, JSON.stringify(tools), { mode: 0o600 }); } catch { /* read from the driver again next time */ } }
}

const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
