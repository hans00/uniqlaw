// The Guard (docs §18.5): a driver's tools as the agent gets them. For each call: say in words what it does, ask the
// permission layer (every step of a batch, before anything is sent), run it, write it down. Whether something may
// happen is only ever decided there; the Guard refuses nothing on its own but calls it can't describe.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "@uniqlaw/core";
import { DriverConnection, OutcomeUnknown } from "./connection.ts";
import { obj, SeenElements, type Args, type DriverDescriptor, type Outcome, type Send, type Step } from "./descriptor.ts";

export interface DriverSettings {
  /** The program (and what comes before it, e.g. `podman exec -i box`); the driver's own arguments are added. */
  command?: string[];
  /** agent-desktop: move the real pointer and take the focus. */
  headed?: boolean;
  env?: Record<string, string>;
}

/** `tool`: `mcp__<driver>__<tool>`, what permission rules match as `Mcp(<driver>/<tool>)`. `call`: the call as the
 *  provider made it (a batch step has its batch's). */
export interface PermissionRequest { tool: string; input: Record<string, unknown>; call: { tool: string; input: unknown } }
export type PermissionAnswer = { behavior: "allow" } | { behavior: "deny"; message?: string };
export type AskPermission = (caller: string, req: PermissionRequest, signal?: AbortSignal) => Promise<PermissionAnswer>;

export interface ActionStep { tool: string; kind: string; role?: string; element?: string; app?: string; window?: string; point?: string; chars?: number; command?: string }
/** One line of the action log. Text that was typed is not in it, only its length. */
export interface ActionRecord {
  ts: string; driver: string; caller: string; tool: string; steps: ActionStep[];
  decision: "allow" | "deny" | "cancelled" | "timeout"; deniedStep?: number;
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
/** A whole tool call, permission and waiting for the desktop included: the MCP gateway closes a request without traffic
 *  after 255 s, and what an action did must still reach the agent. */
const CALL_MS = 245_000;
/** Of that, at most this for permission (all steps of a batch together), so that there is time left to act. */
const ASK_MS = 170_000;
const TEXT_ARGS = ["text", "value"];
/** Text from the screen, on one line and not endless: it goes into a question to a person. */
const oneLine = (s: string) => { const t = s.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim(); return t.length > 120 ? `${t.slice(0, 119)}…` : t; };
const refusal = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A tool the Guard has besides the driver's (the container desktop's `desktop_exec`): same permission, same log. */
export interface LocalTool { tool: Tool; run(args: Args, o: { timeoutMs: number; signal?: AbortSignal }): Promise<CallToolResult> }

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
  idleMs?: number;
  callMs?: number;
  askMs?: number;
}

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

  constructor(private o: GuardOptions) {
    const d = o.descriptor, s = o.settings;
    const conn = (headed: boolean) => new DriverConnection({ name: this.name, ...(o.before ? { before: o.before } : {}), command: [...(s.command ?? d.program), ...d.args({ headed })], env: { ...d.env, ...s.env }, log: o.log,
      ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}) });
    this.main = conn(!!s.headed);
    if (s.headed && d.run) this.semantic = conn(false);
    this.turnstile = o.turnstile ?? new Turnstile();
  }

  get name() { return this.o.name ?? this.o.descriptor.name; }
  get prompt() { return this.o.prompt?.() ?? this.o.descriptor.prompt; }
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
    return { kind: s.kind, ...(n > 1 ? { step: `${i + 1} of ${n}` } : {}), ...(Object.keys(target).length ? { target } : {}), args: s.args };
  }

  /** `exposed`: the tool's name as the provider knows it. */
  async call(caller: string, tool: string, args: Args, o: { exposed?: string; signal?: AbortSignal } = {}): Promise<CallToolResult> {
    const d = this.o.descriptor;
    const local = this.local(tool);
    let steps: Step[];
    try {
      if (!d.tools[tool] && !local) throw new Error(`${tool} is not available`);
      steps = local ? [{ tool, args, kind: "input" }] : d.steps(tool, args);
      for (const [i, s] of steps.entries()) { const bad = this.unknownArg(s, d.tools[tool] === "batch"); if (bad) throw new Error(steps.length > 1 ? `step ${i + 1}: ${bad}` : bad); }
      if (d.tools[tool] === "batch") {
        const props = this.list.find((t) => t.name === tool)?.inputSchema.properties ?? {};
        const bad = Object.keys(args).find((k) => !(k in props));
        if (bad) throw new Error(`${tool} has no argument ${bad}`);
      }
    } catch (e) { return refusal(`${(e as Error).message}. Nothing was done.`); }

    const t0 = performance.now();
    const rec: ActionRecord = { ts: new Date().toISOString(), driver: this.name, caller, tool, decision: "allow", ms: { permission: 0 },
      steps: steps.map((s) => { const { known: _, ...x } = this.describe(s); const typed = TEXT_ARGS.map((k) => s.args[k]).find((v) => typeof v === "string") as string | undefined;
        return { tool: s.tool, kind: s.kind, ...x, ...(local && typeof s.args.cmd === "string" ? { command: s.args.cmd.slice(0, 1000) } : {}), ...(typed !== undefined && s.kind === "input" ? { chars: typed.length } : {}) }; }) };
    const since = (t: number) => Math.round(performance.now() - t);
    const done = (r: CallToolResult) => { try { this.o.record?.(rec); } catch (e) { this.o.log.warn("action log failed", { e: String(e) }); } return r; };
    const callMs = this.o.callMs ?? CALL_MS, askMs = Math.min(this.o.askMs ?? ASK_MS, callMs);
    const late = AbortSignal.timeout(askMs);
    const signal = o.signal ? AbortSignal.any([o.signal, late]) : late;
    for (const [i, s] of steps.entries()) {
      const a = signal.aborted ? undefined : await this.o.ask(caller, { tool: `mcp__${this.name}__${s.tool}`, input: this.input(s, i, steps.length), call: { tool: o.exposed ?? tool, input: args } }, signal);
      rec.ms.permission = since(t0);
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
    if (local) {
      try {
        const r = await local.run(args, { timeoutMs: callMs - (performance.now() - t0), ...(o.signal ? { signal: o.signal } : {}) });
        rec.ms.driver = since(t1);
        rec.outcome = { ok: !r.isError };
        return done(r);
      } catch (e) {
        rec.ms.driver = since(t1);
        rec.outcome = { ok: false, code: "error" };
        return done(refusal(e instanceof Error ? e.message : String(e)));
      }
    }
    return this.turnstile.run(async () => {
      rec.ms.queue = since(t1);
      if (o.signal?.aborted) { rec.decision = "cancelled"; return done(refusal("Cancelled before it was sent. Nothing was done.")); }
      const t2 = performance.now();
      const left = () => callMs - (performance.now() - t0);
      // Other sessions' actions took the time this one had.
      if (left() < (callMs - askMs) / 2) { rec.decision = "timeout"; return done(refusal("The desktop was busy with other sessions' actions. Nothing was done; try again.")); }
      try {
        const to = (c: DriverConnection): Send => (n, a) => c.call(n, a, Math.max(1, left()));
        const send = to(this.main);
        const r = d.run ? await d.run(tool, args, send, this.semantic && to(this.semantic)) : { result: await send(tool, args) };
        rec.ms.driver = since(t2);
        rec.outcome = d.outcome(r.result);
        if (r.fallbacks) rec.fallbacks = r.fallbacks;
        try { d.learn(tool, args, r.result, this.seen); } catch (e) { this.o.log.warn("driver result not understood", { driver: d.name, tool, e: String(e) }); }
        // Both drivers send the same data twice, as text and as structuredContent: the model needs it once.
        const content = r.result.content.length || !obj(r.result.structuredContent) ? r.result.content : [{ type: "text" as const, text: JSON.stringify(r.result.structuredContent) }];
        return done({ content, ...(r.result.isError ? { isError: true } : {}) });
      } catch (e) {
        rec.ms.driver = since(t2);
        rec.outcome = { ok: false, code: e instanceof OutcomeUnknown ? "outcome_unknown" : "error" };
        return done(refusal(e instanceof Error ? e.message : String(e)));
      }
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    await Promise.all([this.main.close(), this.semantic?.close()]);
  }
}
