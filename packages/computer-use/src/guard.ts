// The Guard (docs §18.5): a driver's tools as the agent gets them. For each call: say in words what it does, ask the
// permission layer (every step of a batch, before anything is sent), run it, write it down. Whether something may
// happen is only ever decided there; the Guard refuses nothing on its own but calls it can't describe.
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger, ScreenFacts, ScreenRequest } from "@uniqlaw/core";
import { DriverConnection, NotSent, OutcomeUnknown } from "./connection.ts";
import type { HaltSwitch, Hold } from "./control.ts";
import type { ShotStore } from "./shots.ts";
import { parseTask, runTask, taskReport, taskTool, TASK_TOOL, type Decider } from "./task.ts";
import { obj, SeenElements, type Args, type ElementInfo, type DriverDescriptor, type Outcome, type Send, type Step, type StepKind } from "./descriptor.ts";

export interface DriverSettings {
  /** The program (and what comes before it, e.g. `podman exec -i box`); the driver's own arguments are added. */
  command?: string[] | (() => Promise<string[]>);
  /** agent-desktop: move the real pointer and take the focus. */
  headed?: boolean;
  /** The screen is the agents' own (the container desktop). */
  own?: boolean;
  env?: Record<string, string>;
}

/** `tool`: `mcp__<driver>__<tool>`, what permission rules match as `Mcp(<driver>/<tool>)`. `call`: the call as the
 *  provider made it (a batch step has its batch's). */
export interface PermissionRequest { tool: string; input: Record<string, unknown>; call: { tool: string; input: unknown }; screen?: ScreenRequest }
export type PermissionAnswer = { behavior: "allow" } | { behavior: "deny"; message?: string };
export type AskPermission = (caller: string, req: PermissionRequest, signal?: AbortSignal) => Promise<PermissionAnswer>;

export interface ActionStep { tool: string; kind: string; role?: string; element?: string; app?: string; window?: string; point?: string; chars?: number; command?: string }
/** One line of the action log. Text that was typed is not in it, only its length. */
export interface ActionRecord {
  /** Names its screenshots: `<id>-before.png`, `<id>-after.png` (`shots`). */
  id: string; shots?: boolean;
  ts: string; driver: string; caller: string; tool: string; steps: ActionStep[];
  decision: "allow" | "deny" | "cancelled" | "timeout" | "stopped"; deniedStep?: number;
  /** The `desktop_task` it was part of. */
  task?: string;
  outcome?: Outcome | { ok: false; code: "outcome_unknown" | "error" }; fallbacks?: number;
  /** Milliseconds: waiting for permission, for the desktop to be free, and for the driver. */
  ms: { permission: number; queue?: number; driver?: number };
}

/** `<dir>/YYYY-MM.jsonl`, like the approvals log. */
export class ActionLog {
  constructor(private dir: string) {}
  append(r: ActionRecord) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(this.dir, `${r.ts.slice(0, 7)}.jsonl`), JSON.stringify(r) + "\n", { mode: 0o600 });
  }
  /** The newest records, newest first. */
  recent(limit: number): ActionRecord[] {
    let files: string[];
    try { files = readdirSync(this.dir).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort().reverse(); } catch { return []; }
    const out: ActionRecord[] = [];
    for (const f of files.slice(0, 2)) {
      const path = join(this.dir, f), size = statSync(path).size, n = Math.min(size, 1024 * 1024), b = Buffer.alloc(n);
      const fd = openSync(path, "r");
      try { readSync(fd, b, 0, n, size - n); } finally { closeSync(fd); }
      for (const l of b.toString("utf8").split("\n").reverse()) {
        if (out.length >= limit) return out;
        try { if (l) out.push(JSON.parse(l) as ActionRecord); } catch { /* the cut first line */ }
      }
    }
    return out;
  }
}

/** One screen, one pointer: calls of every session and driver on a desktop go one after the other. */
export class Turnstile {
  private last: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.last.then(fn);
    this.last = r.catch(() => undefined);
    return r;
  }
}

const RETRY_MS = 60_000;
const HOLD_GRACE_MS = 2000;
/** A whole tool call, permission and waiting for the desktop included: the MCP gateway closes a request without traffic
 *  after 255 s, and what an action did must still reach the agent. */
const CALL_MS = 245_000;
/** For reading what a permission request says about the screen; what isn't there by then is left out. */
const FACTS_MS = 1500;
/** A picture for the person asked: not begun later than this. */
const PICTURE_MS = 4000;
const ASIDE_CALL_MS = 15_000;
/** Of that, at most this for permission (all steps of a batch together), so that there is time left to act. */
const ASK_MS = 170_000;
const TEXT_ARGS = ["text", "value"];
/** Text from the screen, on one line and not endless: it goes into a question to a person. */
const oneLine = (s: string) => { const t = s.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim(); return t.length > 120 ? `${t.slice(0, 119)}…` : t; };
const refusal = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A tool the Guard has besides the driver's (the container desktop's `desktop_exec`): same permission, same log. */
export interface LocalTool {
  tool: Tool;
  /** It operates the screen itself: it waits its turn there, and a person who takes over ends it. */
  live?: boolean;
  /** Throws on arguments it can't use, before anyone is asked. */
  check?(args: Args): void;
  /** Said along with the permission request. */
  about?: Record<string, string>;
  run(args: Args, o: { timeoutMs: number; signal?: AbortSignal }): Promise<CallToolResult>;
}

export interface GuardOptions {
  descriptor: DriverDescriptor;
  /** The name rules and the agent know it by, when it isn't the driver's (the same driver on another desktop). */
  name?: string;
  prompt?: () => string;
  local?: LocalTool[];
  before?: (signal: AbortSignal) => Promise<void>;
  settings: DriverSettings;
  ask: AskPermission;
  log: Logger;
  record?: (r: ActionRecord) => void;
  turnstile?: Turnstile;
  halt?: HaltSwitch;
  hold?: Hold;
  shots?: ShotStore;
  /** A person who is asked gets a picture of the screen with it. */
  askWithPicture?: boolean;
  /** Whether the screen is locked, for the person's own desktop. */
  locked?: () => Promise<boolean | undefined>;
  /** The whole screen as a PNG, where the desktop gives it better than the driver does. */
  picture?: () => Promise<Buffer>;
  /** Turns on `desktop_task`, for drivers that support it. */
  decider?: Decider;
  /** Ends the driver where killing the process here doesn't (inside a container). */
  onInterrupt?: () => void;
  /** An action is sent (true), or is over (false). */
  onActive?: (caller: string, tool: string, active: boolean) => void;
  idleMs?: number;
  callMs?: number;
  askMs?: number;
}

const newRecord = (driver: string, caller: string, tool: string): Omit<ActionRecord, "steps"> => ({ id: `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`, ts: new Date().toISOString(), driver, caller, tool, decision: "allow", ms: { permission: 0 } });

interface CallOptions {
  /** The tool's name as the provider knows it. */
  exposed?: string;
  signal?: AbortSignal;
}
/** One action of a task. */
interface PartOf { id: string; call: PermissionRequest["call"]; ms: number; onRecord: (r: ActionRecord) => void }

const TASK_PROMPT = " Several plain steps in one app (forms, settings, dialogs): hand them over together with `desktop_task`; it costs far less than doing each click yourself. Check what it reports.";

export class Guard {
  private main: DriverConnection;
  /** Headed agent-desktop: a second process without `--headed` (fixed at its start), for the click fallback. */
  private semantic?: DriverConnection;
  private seen = new SeenElements();
  private turnstile: Turnstile;
  private list: Tool[] = [];
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastFailure = "";
  /** Aborted when a person stops the agents or takes over; then replaced. */
  private cut = new AbortController();
  /** Aborted by the stop switch only: a command that runs goes on while a person uses the screen. */
  private kill = new AbortController();
  private running = 0;
  /** A person acted on the screen: element handles from before are not used any more. */
  private changedHands = false;
  private unsubscribe: (() => void)[] = [];
  private afterShot?: ReturnType<typeof setTimeout>;
  private noShots = false;
  /** The last action whose "after" picture is still to come. */
  private noAfter?: string;
  private grace?: ReturnType<typeof setTimeout>;

  constructor(private o: GuardOptions) {
    const d = o.descriptor, s = o.settings;
    const conn = (headed: boolean) => new DriverConnection({ name: this.name, ...(o.before ? { before: o.before } : {}), command: async () => [...(typeof s.command === "function" ? await s.command() : s.command ?? d.program), ...d.args({ headed })], env: { ...d.env, ...s.env }, log: o.log,
      ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}) });
    this.main = conn(!!s.headed);
    if (s.headed && d.run) this.semantic = conn(false);
    this.turnstile = o.turnstile ?? new Turnstile();
    if (o.halt) this.unsubscribe.push(o.halt.onChange(() => { if (o.halt!.state) { this.withdraw(); this.kill.abort(); this.kill = new AbortController(); this.interrupt(); } }));
    if (o.hold) this.unsubscribe.push(o.hold.onChange(() => {
      clearTimeout(this.grace);
      if (o.hold!.state) {
        this.withdraw();
        // An action cut in the middle can leave a key or a button down: let a short one end.
        this.grace = setTimeout(() => this.interrupt(), HOLD_GRACE_MS);
      } else { this.seen = new SeenElements(); this.changedHands = true; }
    }));
  }

  /** What waits for permission or for its turn is not done any more. */
  private withdraw() { this.cut.abort(); this.cut = new AbortController(); }

  /** Stop the driver in the middle of what it does. */
  private interrupt() {
    if (!this.running) return;
    this.main.interrupt(); this.semantic?.interrupt();
    this.o.onInterrupt?.();
  }

  /** Why an agent can't do this now. */
  private barred(kinds: StepKind[]): string | undefined {
    const held = this.o.hold?.state, halted = this.o.halt?.state;
    if (held) return `${held.by} has taken over this desktop. Leave it to them: end your turn and say that you wait, or go on with work that doesn't need it. When they are done, read the screen again before you act`;
    if (halted && kinds.includes("input")) return "The user stopped computer use. Don't look for another way to do this; tell them what is left to do. You can still read the screen";
    return undefined;
  }

  private get canPicture() { return !!(this.o.picture ?? this.o.descriptor.screenshot); }
  private async wholeScreen(timeoutMs: number): Promise<Buffer> {
    if (this.o.picture) return this.o.picture();
    const s = this.o.descriptor.screenshot!;
    const r = await this.main.call(s.tool, s.args, timeoutMs);
    const img = r.content.find((c) => c.type === "image");
    if (img?.type !== "image") throw new Error(r.content.find((c) => c.type === "text")?.text?.slice(0, 200) ?? "no image");
    return Buffer.from(img.data, "base64");
  }
  /** The agent asks for the whole screen, and the desktop gives that itself. */
  private ownPicture(tool: string, args: Args) {
    const s = this.o.descriptor.screenshot;
    return this.o.picture && s?.tool === tool && Object.keys(s.args).every((k) => args[k] !== undefined) ? this.o.picture : undefined;
  }

  private async picture(id: string, when: "before" | "after") {
    if (!this.canPicture || !this.o.shots || this.noShots) return false;
    try {
      const png = await this.wholeScreen(8000);
      this.o.shots.put(id, when, png);
      // How the last action left the screen is how this one found it.
      if (when === "before" && this.noAfter) this.o.shots.put(this.noAfter, "after", png);
      this.noAfter = undefined;
      return true;
    } catch (e) {
      if (!this.cut.signal.aborted && !this.barred(["input"])) {
        this.noShots = true;
        this.o.log.warn("screenshots around actions are off until the next start: the driver can't take them", { driver: this.name, e: e instanceof Error ? e.message : String(e) });
      }
      return false;
    }
  }

  /** Why the driver could not be started. */
  get failure() { return this.lastFailure; }
  get name() { return this.o.name ?? this.o.descriptor.name; }
  get prompt() { return (this.o.prompt?.() ?? this.o.descriptor.prompt) + (this.hasTasks ? TASK_PROMPT : ""); }
  private get hasTasks() { return this.list.some((t) => t.name === TASK_TOOL); }
  private local(tool: string) { return this.o.local?.find((l) => l.tool.name === tool); }
  /** The driver's tools the agent gets, with the driver's own names; empty until it could be started. */
  get tools(): Tool[] { return this.list; }

  /** Start the driver to read its tools. When that fails (not installed yet, no desktop session), try again later;
   *  `onTools` is told once they are there. */
  async start(onTools: () => void): Promise<void> {
    try {
      const all = await this.main.listTools();
      if (this.closed) return;
      const d = this.o.descriptor;
      this.list = all.filter((t) => d.tools[t.name]).map((t) => {
        const hidden = d.hiddenArgs[t.name] ?? [];
        const properties = Object.fromEntries(Object.entries(t.inputSchema.properties ?? {}).filter(([k]) => !hidden.includes(k)));
        return { name: t.name, description: t.description ?? "", inputSchema: { ...t.inputSchema, properties } };
      });
      if (!this.list.length) throw new Error(`${d.name} has none of the tools UniQlaw knows (another version?)`);
      const { decider } = this.o;
      if (decider && d.task?.reads.every((r) => this.list.some((t) => t.name === r))) this.list.push(taskTool(decider.name, d.task.scrolls));
      this.list.push(...(this.o.local ?? []).map((l) => l.tool));
      this.o.log.info("driver ready", { driver: this.name, tools: this.list.length });
      onTools();
    } catch (e) {
      if (this.closed) return;
      const why = e instanceof Error ? e.message : String(e);
      if (why !== this.lastFailure) this.o.log.warn("driver unavailable; trying again every minute", { driver: this.name, e: why });
      this.lastFailure = why;
      this.retry = setTimeout(() => void this.start(onTools), RETRY_MS);
      this.retry.unref?.();
    }
  }

  /** Arguments the tool doesn't have (or that were left out of it): named, not passed on. */
  private unknownArg(step: Step, inBatch: boolean): string | undefined {
    const props = this.list.find((t) => t.name === step.tool)?.inputSchema.properties;
    if (!props) return `${step.tool} is not available`;
    const extra = inBatch ? this.o.descriptor.batchArgs ?? [] : [];
    const hidden = this.o.descriptor.hiddenArgs[step.tool] ?? [];
    const bad = Object.keys(step.args).find((k) => { const n = k.replaceAll("-", "_"); return hidden.includes(n) || (!(n in props) && !extra.includes(n)); });
    return bad && `${step.tool} has no argument ${bad}`;
  }

  private describe(s: Step) {
    const e = s.handle ? this.seen.get(s.handle) : s.named;
    const element = e?.name ? oneLine(e.name) : undefined;
    const app = s.app ?? (e as { app?: string } | undefined)?.app, window = (e as { window?: string } | undefined)?.window ?? s.window;
    return { ...(e?.role ? { role: oneLine(e.role) } : {}), ...(element ? { element } : {}), ...(app ? { app: oneLine(app) } : {}), ...(window ? { window: oneLine(window) } : {}),
      ...(s.point ? { point: s.point } : {}), known: !!e };
  }

  private input(s: Step, i: number, n: number): Record<string, unknown> {
    const { known, ...d } = this.describe(s);
    const target = { ...d, ...(s.handle && !known ? { element: `unknown (${s.handle}: not in a recent reading of the screen)` } : {}), ...(s.point ? { element: "none: input at a bare point" } : {}) };
    return { kind: s.kind, ...(n > 1 ? { step: `${i + 1} of ${n}` } : {}), ...(Object.keys(target).length ? { target } : {}), args: this.hideSecrets(s) };
  }

  /** What is typed into a password field is nobody's to read: not the judge's service, not the chat's. */
  private hideSecrets(s: Step): Args {
    if (!s.handle || !this.seen.get(s.handle)?.secure) return s.args;
    return Object.fromEntries(Object.entries(s.args).map(([k, v]) => [k, TEXT_ARGS.includes(k) && typeof v === "string" ? `(${v.length} characters for a password field)` : v]));
  }

  /** A look at the screen for a permission request: in turn with everything else on this desktop, and not at all when its
   *  turn doesn't come in time. Once begun it may take longer than anyone waits for it: giving up on a call ends the
   *  driver's connection, and with it another session's action. */
  private aside<T>(waitMs: number, look: () => Promise<T>): Promise<T | undefined> {
    const late = performance.now() + waitMs;
    return this.turnstile.run(async () => (this.closed || performance.now() > late || this.barred(["read"]) ? undefined : look()));
  }

  /** The screen as it is now, for a person. Undefined: the driver is busy or the desktop taken over. A desktop's own
   *  picture doesn't go through the driver, so it waits for neither. */
  async look(): Promise<Buffer | undefined> {
    return this.o.picture ? this.o.picture() : this.aside(PICTURE_MS, () => this.wholeScreen(ASIDE_CALL_MS));
  }

  /** What is known about the screen, for a request no rule has decided. */
  private screen(s: Step, local: boolean): ScreenRequest {
    const facts = async (): Promise<ScreenFacts> => {
      const own = !!this.o.settings.own, desktop = own ? "agent" as const : "user" as const;
      if (local) return { desktop };
      const e = s.handle ? this.seen.get(s.handle) : s.named;
      const app = s.app ?? (e as ElementInfo | undefined)?.app, window = (e as ElementInfo | undefined)?.window ?? s.window;
      const within = <T>(p: Promise<T> | undefined) => Promise.race([Promise.resolve(p).catch(() => undefined), Bun.sleep(FACTS_MS).then(() => undefined)]);
      const { front } = this.o.descriptor;
      const [locked, now] = await Promise.all([
        within(own ? undefined : this.o.locked?.()),
        within(s.kind === "input" && !e && !app ? front && this.aside(FACTS_MS, () => front((t, a) => this.main.call(t, a, ASIDE_CALL_MS))) : undefined),
      ]);
      const secure = e ? (e as ElementInfo).secure : now?.focus?.secure;
      const focus = now?.focus;
      return { desktop, ...(e ? { element: { ...(e.role ? { role: e.role } : {}), ...(e.name ? { name: oneLine(e.name) } : {}) } } : s.handle ? { element: "unknown" as const } : s.kind === "input" && !app ? { element: "none" as const } : {}),
        ...(app ? { app: oneLine(app) } : {}), ...(window ? { window: oneLine(window) } : {}),
        ...(secure ? { passwordField: true as const } : {}), ...(locked !== undefined ? { locked } : {}),
        ...(now?.app || now?.window ? { front: { ...(now.app ? { app: oneLine(now.app) } : {}), ...(now.window ? { window: oneLine([now.window, focus?.name].filter(Boolean).join(" › ")) } : {}) } } : {}) };
    };
    return { facts, ...(this.o.askWithPicture && this.canPicture && !local ? { picture: () => this.look() } : {}) };
  }

  async call(caller: string, tool: string, args: Args, o: CallOptions = {}): Promise<CallToolResult> {
    return tool === TASK_TOOL && this.hasTasks ? this.task(caller, args, o) : this.single(caller, tool, args, o);
  }

  /** `desktop_task`: asked for its reading once; each action it takes is a call of its own. */
  private async task(caller: string, args: Args, o: CallOptions): Promise<CallToolResult> {
    const { task: support } = this.o.descriptor, decider = this.o.decider!;
    let t: ReturnType<typeof parseTask>;
    try { t = parseTask(args); } catch (e) { return refusal(`${(e as Error).message}. Nothing was done.`); }
    const t0 = performance.now(), app = oneLine(t.app), call = { tool: o.exposed ?? TASK_TOOL, input: args };
    const rec: ActionRecord = { ...newRecord(this.name, caller, TASK_TOOL), steps: [{ tool: TASK_TOOL, kind: "read", app }] };
    const done = (text: string, isError: boolean): CallToolResult => {
      try { this.o.record?.(rec); } catch (e) { this.o.log.warn("action log failed", { e: String(e) }); }
      return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
    };
    const no = this.barred(["input"]);
    if (no) { rec.decision = "stopped"; return done(`${no}. Nothing was done.`, true); }
    const cut = this.cut.signal, callMs = this.o.callMs ?? CALL_MS, late = AbortSignal.timeout(Math.max(1, callMs - 5000));
    const signal = AbortSignal.any([cut, late, ...(o.signal ? [o.signal] : [])]);
    // What it reads again and again is asked once; a rule against one of the reading tools holds here too.
    const asks = [{ tool: TASK_TOOL, args: { goal: t.goal, steps: t.steps, values: t.values, sends_window_text_to: decider.name, actions: "each is asked for separately" } as Args }, ...support!.reads.map((tool) => ({ tool, args: { app: t.app } as Args }))];
    for (const a of asks) {
      const r = signal.aborted ? undefined : await this.o.ask(caller, { tool: `mcp__${this.name}__${a.tool}`, input: { kind: "read", target: { app }, args: a.args }, call }, signal);
      rec.ms.permission = Math.round(performance.now() - t0);
      if (cut.aborted) { rec.decision = "stopped"; return done(`${this.barred(["input"]) ?? "The user stopped this"}. Nothing was done.`, true); }
      if (!r || signal.aborted) { rec.decision = late.aborted ? "timeout" : "cancelled"; return done(`${late.aborted ? "No one answered the permission request in time" : "Cancelled while waiting for permission"}. Nothing was done.`, true); }
      if (r.behavior === "deny") { rec.decision = "deny"; return done(`${a.tool}: ${r.message ?? "denied"}. Nothing was done.`, true); }
    }
    const left = () => Math.max(1, callMs - (performance.now() - t0));
    const read: Send = (tool, a) => this.turnstile.run(async () => {
      if (signal.aborted) throw new Error("stopped");
      this.running++;
      try {
        const r = await this.main.call(tool, a, Math.min(15_000, left()), signal);
        if (!r.isError) this.learned(tool, a, r);
        return r;
      } finally { this.running--; }
    });
    const result = await runTask(t, {
      decider, signal, screen: () => support!.screen(t.app, read), apps: () => support!.apps(read),
      act: async (tool, a) => {
        let sub: ActionRecord | undefined;
        const r = await this.single(caller, tool, a, { ...o, signal }, { id: rec.id, call, ms: left(), onRecord: (x) => { sub = x; } });
        const text = r.content[0]?.type === "text" ? r.content[0].text : "";
        const askedMs = sub?.ms.permission ?? 0;
        if (sub?.decision === "deny" || sub?.decision === "timeout") return { ok: false, denied: text, askedMs };
        if (sub?.decision === "stopped" || sub?.decision === "cancelled") return { ok: false, stopped: text, askedMs };
        const outcome = sub?.outcome, code = outcome?.code;
        return { ok: outcome?.ok === true, ...(outcome ? { outcome } : {}), note: code && code !== "error" && code !== "outcome_unknown" ? code : text.slice(0, 300), askedMs };
      },
    });
    if (cut.aborted) { result.status = "stopped"; result.why = this.barred(["input"]) ?? "The user stopped this"; }
    else if (late.aborted && result.status === "stopped") { result.status = "limit"; result.why = "a single call can't take longer than this"; }
    rec.ms.permission += result.ms.permission;
    rec.ms.driver = Math.round(performance.now() - t0) - rec.ms.permission;
    rec.outcome = { ok: result.status === "done", code: result.status };
    return done(JSON.stringify(taskReport(result)), false);
  }

  /** What a reading showed; element handles from before a person used the screen come back only with it. */
  private learned(tool: string, args: Args, r: CallToolResult) {
    try { this.o.descriptor.learn(tool, args, r, this.seen); } catch (e) { this.o.log.warn("driver result not understood", { driver: this.o.descriptor.name, tool, e: String(e) }); }
    // Emptied when they gave it back: something in it means the elements were read again.
    if (!this.seen.empty) this.changedHands = false;
  }

  private async single(caller: string, tool: string, args: Args, o: CallOptions = {}, part?: PartOf): Promise<CallToolResult> {
    const d = this.o.descriptor;
    const local = this.local(tool);
    let steps: Step[];
    try {
      if (!d.tools[tool] && !local) throw new Error(`${tool} is not available`);
      if (!this.list.length) throw new Error(this.lastFailure || `${this.name} isn't ready yet; try again in a moment`);
      steps = local ? [{ tool, args, kind: "input" }] : d.steps(tool, args);
      for (const [i, s] of steps.entries()) { const bad = this.unknownArg(s, d.tools[tool] === "batch"); if (bad) throw new Error(steps.length > 1 ? `step ${i + 1}: ${bad}` : bad); }
      if (d.tools[tool] === "batch") {
        const props = this.list.find((t) => t.name === tool)?.inputSchema.properties ?? {};
        const bad = Object.keys(args).find((k) => !(k in props));
        if (bad) throw new Error(`${tool} has no argument ${bad}`);
      }
      local?.check?.(args);
    } catch (e) { return refusal(`${(e as Error).message}. Nothing was done.`); }

    const t0 = performance.now();
    const rec: ActionRecord = { ...newRecord(this.name, caller, tool), ...(part ? { task: part.id } : {}),
      steps: steps.map((s) => { const { known: _, ...x } = this.describe(s); const typed = TEXT_ARGS.map((k) => s.args[k]).find((v) => typeof v === "string") as string | undefined;
        return { tool: s.tool, kind: s.kind, ...x, ...(local && typeof s.args.cmd === "string" ? { command: s.args.cmd.slice(0, 1000) } : {}), ...(typed !== undefined && s.kind === "input" ? { chars: typed.length } : {}) }; }) };
    const since = (t: number) => Math.round(performance.now() - t);
    const done = (r: CallToolResult) => { part?.onRecord(rec); try { this.o.record?.(rec); } catch (e) { this.o.log.warn("action log failed", { e: String(e) }); } return r; };
    const kinds = steps.map((s) => s.kind);
    const stopped = (why: string, what = "Nothing was done.") => { if (rec.decision === "allow" && what === "Nothing was done.") rec.decision = "stopped"; return done(refusal(`${why}. ${what}`)); };
    const no = this.barred(kinds);
    if (no) return stopped(no);
    if (this.changedHands && steps.some((s) => s.kind === "input" && s.handle && !this.seen.get(s.handle))) return stopped("A person used this desktop since you read it, so this element may not be what it was. Read the screen again");
    const cut = this.cut.signal, kill = this.kill.signal;
    const callMs = part?.ms ?? this.o.callMs ?? CALL_MS, askMs = Math.min(this.o.askMs ?? ASK_MS, callMs);
    const late = AbortSignal.timeout(askMs);
    const signal = AbortSignal.any([late, cut, ...(o.signal ? [o.signal] : [])]);
    for (const [i, s] of steps.entries()) {
      const a = signal.aborted ? undefined : await this.o.ask(caller, { tool: `mcp__${this.name}__${s.tool}`, input: { ...this.input(s, i, steps.length), ...local?.about }, call: part?.call ?? { tool: o.exposed ?? tool, input: args }, screen: this.screen(s, !!local && !local.live) }, signal);
      rec.ms.permission = since(t0);
      if (cut.aborted) return stopped(this.barred(kinds) ?? "The user stopped this");
      if (late.aborted && !o.signal?.aborted) { rec.decision = "timeout"; return done(refusal("No one answered the permission request in time. Nothing was done.")); }
      if (!a || o.signal?.aborted) { rec.decision = "cancelled"; return done(refusal("Cancelled while waiting for permission. Nothing was done.")); }
      if (a.behavior === "deny") {
        rec.decision = "deny";
        if (steps.length > 1) rec.deniedStep = i + 1;
        return done(refusal(`${steps.length > 1 ? `Step ${i + 1} (${s.tool}): ` : ""}${a.message ?? "denied"}. Nothing was done.`));
      }
    }
    const t1 = performance.now();
    // Not on the screen, so it doesn't wait for it, nor hold it up (an install takes minutes).
    const own = async (end: AbortSignal) => {
      try {
        const r = await local!.run(args, { timeoutMs: callMs - (performance.now() - t0), signal: AbortSignal.any([end, ...(o.signal ? [o.signal] : [])]) });
        rec.ms.driver = since(t1);
        rec.outcome = { ok: !r.isError };
        return done(r);
      } catch (e) {
        rec.ms.driver = since(t1);
        rec.outcome = { ok: false, code: "error" };
        return done(refusal(e instanceof Error ? e.message : String(e)));
      }
    };
    if (local && !local.live) return own(kill);
    return this.turnstile.run(async () => {
      rec.ms.queue = since(t1);
      if (cut.aborted) return stopped(this.barred(kinds) ?? "The user stopped this");
      if (o.signal?.aborted) { rec.decision = "cancelled"; return done(refusal("Cancelled before it was sent. Nothing was done.")); }
      if (local) {
        this.o.onActive?.(caller, tool, true);
        try {
          const r = await own(cut);
          const why = cut.aborted && this.barred(kinds);
          return why ? { ...r, content: [{ type: "text" as const, text: `${why}.` }, ...r.content] } : r;
        } finally { this.o.onActive?.(caller, tool, false); }
      }
      const acts = kinds.includes("input");
      this.running++;
      if (acts) this.o.onActive?.(caller, tool, true);
      let t2 = performance.now(), sent = false;
      const left = () => callMs - (performance.now() - t0);
      try {
        // Other sessions' actions took the time this one had.
        if (left() < (callMs - askMs) / 2) { rec.decision = "timeout"; return done(refusal("The desktop was busy with other sessions' actions. Nothing was done; try again.")); }
        // The picture still to come for the action before is this one. Reading leaves it alone.
        if (acts) clearTimeout(this.afterShot);
        if (acts && await this.picture(rec.id, "before")) rec.shots = true;
        if (cut.aborted) return stopped(this.barred(kinds) ?? "The user stopped this");
        t2 = performance.now();
        const to = (c: DriverConnection): Send => async (n, a) => {
          const own = this.ownPicture(n, a);
          const r: CallToolResult = own ? { content: [{ type: "image", mimeType: "image/png", data: (await own()).toString("base64") }] } : await c.call(n, a, Math.max(1, left()), cut);
          sent = true;
          return r;
        };
        const send = to(this.main);
        const r = d.run ? await d.run(tool, args, send, this.semantic && to(this.semantic), { own: !!this.o.settings.own, role: (h) => this.seen.get(h)?.role }) : { result: await send(tool, args) };
        rec.ms.driver = since(t2);
        rec.outcome = d.outcome(r.result);
        if (r.fallbacks) rec.fallbacks = r.fallbacks;
        this.learned(tool, args, r.result);
        // Both drivers send the same data twice, as text and as structuredContent: the model needs it once.
        const content = r.result.content.length || !obj(r.result.structuredContent) ? r.result.content : [{ type: "text" as const, text: JSON.stringify(r.result.structuredContent) }];
        return done({ content, ...(r.result.isError ? { isError: true } : {}) });
      } catch (e) {
        rec.ms.driver = since(t2);
        rec.outcome = { ok: false, code: e instanceof OutcomeUnknown ? "outcome_unknown" : "error" };
        if (e instanceof NotSent && !sent) return stopped(this.barred(kinds) ?? "The user stopped this");
        if (cut.aborted) return stopped(this.barred(kinds) ?? "The user stopped this", "What was under way may or may not have happened.");
        return done(refusal(e instanceof Error ? e.message : String(e)));
      } finally {
        this.running--;
        if (acts) this.o.onActive?.(caller, tool, false);
        // Once the screen has settled; an action that comes sooner takes it as its "before".
        if (rec.shots) this.noAfter = rec.id;
        if (rec.shots) this.afterShot = setTimeout(() => void this.turnstile.run(async () => { if (!this.closed && !this.barred(["read"])) await this.picture(rec.id, "after"); }), 500);
        (this.afterShot as { unref?: () => void } | undefined)?.unref?.();
      }
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retry); clearTimeout(this.afterShot); clearTimeout(this.grace);
    for (const f of this.unsubscribe) f();
    await Promise.all([this.main.close(), this.semantic?.close()]);
  }
}
