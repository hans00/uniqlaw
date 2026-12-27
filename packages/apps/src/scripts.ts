// An app's own logic (docs/design/apps.md §4.12): functions of its logic.js, run in a sandbox. This is the side
// that asks; the sandbox is a thread of its own (script-worker.ts), so a script that spins takes none of the
// daemon's time, and one that does not stop when told is ended with its thread.
import { equal, type Json, type Obj, type PatchOp } from "@uniqlaw/console/apps-model";
import type { ScriptReply, ScriptRequest } from "./script-worker.ts";

/** A script's time, when its action names none; and the most one may ask for. */
export const SCRIPT_MS = 250;
export const SCRIPT_MAX_MS = 2000;
/** After its time and this much more, a script that is still running is ended with its thread. */
const GRACE_MS = 400;
/** A thread that has to load the engine first gets this long for it. */
const START_MS = 5000;
/** Calls that wait for the one before them. */
const WAITING_MAX = 64;
/** The name of the file. */
export const LOGIC_FILE = "logic.js";

export type ScriptResult = { ok: true; value: Json; logs: string[]; ms: number } | { ok: false; error: string; line?: number; logs: string[]; ms: number };
export type ScriptCheck = { ok: true; missing: string[] } | { ok: false; error: string; line?: number };
export interface ScriptCall { code: string; fn: string; data: Json; context: Json; timeoutMs?: number; now: number; seed: number }

type MinimalWorker = { postMessage(m: unknown): void; terminate(): void; onmessage: ((ev: { data: unknown }) => void) | null; onerror: ((ev: unknown) => void) | null; unref?: () => void };

export class Scripts {
  private worker: MinimalWorker | undefined;
  private fresh = true;
  private seq = 0;
  private waiting = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private current: { id: number; settle(r: ScriptReply): void } | undefined;
  private stopped = false;
  /** How many threads were ended because a script would not stop. */
  ended = 0;

  constructor(private o: { make?: () => MinimalWorker } = {}) {}

  /** Call one function of a script with the data and a context. Never throws. */
  async run(c: ScriptCall): Promise<ScriptResult> {
    const r = await this.ask({ code: c.code, fn: c.fn, data: JSON.stringify(c.data ?? null), context: JSON.stringify(c.context ?? {}), ms: clampMs(c.timeoutMs), now: c.now, seed: c.seed });
    if (!r.ok) return { ok: false, error: r.error, ...(r.line !== undefined ? { line: r.line } : {}), logs: r.logs, ms: r.ms };
    let value: Json;
    try { value = JSON.parse(r.out ?? "null") as Json; } catch { return { ok: false, error: "the answer is not JSON", logs: r.logs, ms: r.ms }; }
    return { ok: true, value, logs: r.logs, ms: r.ms };
  }

  /** Whether a script can be read at all, and which of these names are not functions of it. */
  async check(code: string, names: string[]): Promise<ScriptCheck> {
    const r = await this.ask({ code, check: names, ms: SCRIPT_MS, now: 0, seed: 0 });
    return r.ok ? { ok: true, missing: r.missing ?? [] } : { ok: false, error: r.error, ...(r.line !== undefined ? { line: r.line } : {}) };
  }

  stop(): void {
    this.stopped = true;
    this.worker?.terminate();
    this.worker = undefined;
    this.current?.settle({ id: this.current.id, ok: false, error: "the daemon is stopping", logs: [], ms: 0 });
  }

  /** One at a time: the engine holds one script's memory, and a thread ended for one must not take another's call. */
  private ask(m: Omit<ScriptRequest, "id">): Promise<ScriptReply> {
    if (this.stopped) return Promise.resolve({ id: 0, ok: false, error: "the daemon is stopping", logs: [], ms: 0 });
    if (this.waiting >= WAITING_MAX) return Promise.resolve({ id: 0, ok: false, error: "too many scripts are waiting to run", logs: [], ms: 0 });
    this.waiting++;
    const next = this.tail.then(() => this.one(m)).finally(() => { this.waiting--; });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private one(m: Omit<ScriptRequest, "id">): Promise<ScriptReply> {
    return new Promise((resolve) => {
      const id = ++this.seq, started = Date.now();
      // It waited in the line while the engine was stopped: no new thread for it.
      if (this.stopped) { resolve({ id, ok: false, error: "the daemon is stopping", logs: [], ms: 0 }); return; }
      let worker: MinimalWorker;
      try { worker = this.thread(); } catch (e) { resolve({ id, ok: false, error: `scripts can't run here: ${e instanceof Error ? e.message : String(e)}`, logs: [], ms: 0 }); return; }
      const budget = m.ms + GRACE_MS + (this.fresh ? START_MS : 0);
      const settle = (r: ScriptReply): void => {
        if (this.current?.id !== id) return;
        this.current = undefined;
        clearTimeout(timer);
        if (!r.ok && r.broken) this.end();
        resolve(r);
      };
      // The interrupt did not stop it: the thread goes, with the engine and whatever the script built in it.
      const timer = setTimeout(() => { this.ended++; this.end(); settle({ id, ok: false, error: "took too long and was stopped", logs: [], ms: Date.now() - started }); }, budget);
      this.current = { id, settle };
      worker.postMessage({ ...m, id } satisfies ScriptRequest);
    });
  }

  private thread(): MinimalWorker {
    if (this.worker) return this.worker;
    const w: MinimalWorker = this.o.make ? this.o.make() : (new Worker(workerUrl()) as unknown as MinimalWorker);
    w.unref?.();
    w.onmessage = (ev) => { const r = ev.data as ScriptReply; this.fresh = false; if (this.current?.id === r.id) this.current.settle(r); };
    w.onerror = (ev) => {
      const cur = this.current;
      if (this.worker === w) this.end();
      cur?.settle({ id: cur.id, ok: false, error: `the script's engine stopped: ${String((ev as { message?: unknown } | undefined)?.message ?? "unknown error")}`.slice(0, 300), logs: [], ms: 0 });
    };
    this.worker = w;
    this.fresh = true;
    return w;
  }
  private end(): void {
    const w = this.worker;
    this.worker = undefined;
    if (w) { w.onmessage = null; w.onerror = null; w.terminate(); }
  }
}

/** Where the thread's program is. From source it is the file beside this one. In a compiled binary (`bun build
 *  --compile`, where this module is part of one bundle) it is the extra entry point the build names, which Bun
 *  keeps under its path from the folder all entry points share: `packages/` (scripts/package-*.sh). */
function workerUrl(): string {
  const bundled = !/\/scripts\.[cm]?[jt]s$/.test(new URL(import.meta.url).pathname);
  return new URL(bundled ? "./apps/src/script-worker.ts" : "./script-worker.ts", import.meta.url).href;
}

const clampMs = (ms: number | undefined): number => Math.max(10, Math.min(SCRIPT_MAX_MS, Math.floor(ms ?? SCRIPT_MS)));

// ── from a script's answer to a change of the data ─────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const escape = (t: string): string => t.replace(/~/g, "~0").replace(/\//g, "~1");
/** A list is sent whole unless only a few of its places changed. */
const LIST_PART = 0.34;

/** The JSON Patch that makes `before` into `after`, small where the change is small: keys of objects one by one,
 *  a list place by place when it kept its length and most of it stayed. Screens get this, not the whole model. */
export function diffPatch(before: Json | undefined, after: Json, path = ""): PatchOp[] {
  if (before === undefined) return [{ op: "add", path, value: after }];
  if (isObj(before) && isObj(after)) {
    const ops: PatchOp[] = [];
    for (const k of Object.keys(before)) if (!Object.prototype.hasOwnProperty.call(after, k)) ops.push({ op: "remove", path: `${path}/${escape(k)}` });
    for (const k of Object.keys(after)) {
      const at = `${path}/${escape(k)}`;
      if (!Object.prototype.hasOwnProperty.call(before, k)) ops.push({ op: "add", path: at, value: after[k]! });
      else ops.push(...diffPatch(before[k], after[k]!, at));
    }
    return ops;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && after.length > 0) {
    const ops: PatchOp[] = [];
    let changed = 0;
    for (let i = 0; i < after.length; i++) {
      if (equal(before[i], after[i])) continue;
      if (++changed > Math.max(1, after.length * LIST_PART)) return [{ op: "replace", path, value: after }];
      ops.push(...diffPatch(before[i], after[i]!, `${path}/${i}`));
    }
    return ops;
  }
  return equal(before, after) ? [] : [{ op: "replace", path, value: after }];
}

/** What a script may answer. */
export interface ScriptAnswer { patch: PatchOp[]; actions: { name: string; params: Obj }[]; toast?: string }
export const SCRIPT_ACTIONS_MAX = 8;

/** A script's answer, checked: `{data}` (the whole model as it is now) or `{patch}` (JSON Patch), `{actions}` (the
 *  app's own actions to run next: `[{name, params}]` or names), `{toast}`. Nothing, `null` or `{}`: no change. */
export function scriptAnswer(value: Json, before: Json, fn: string): ScriptAnswer | { error: string } {
  if (value === null) return { patch: [], actions: [] };
  if (!isObj(value)) return { error: `${fn} must answer an object like {data} or {patch}; it answered ${Array.isArray(value) ? "a list" : `a ${typeof value}`}` };
  const unknown = Object.keys(value).filter((k) => !["data", "patch", "actions", "toast"].includes(k));
  if (unknown.length) return { error: `${fn} answered ${unknown.map((k) => `"${k}"`).join(", ")}: an answer has "data" (the whole data model) or "patch", and may have "actions" and "toast"` };
  if (value.data !== undefined && value.patch !== undefined) return { error: `${fn} answered both "data" and "patch": give one` };
  let patch: PatchOp[] = [];
  if (value.patch !== undefined) {
    if (!Array.isArray(value.patch) || !value.patch.every((o) => isObj(o) && typeof o.op === "string" && typeof o.path === "string")) return { error: `${fn}'s "patch" must be JSON Patch: [{"op": "add", "path": "/…", "value": …}]` };
    patch = value.patch as unknown as PatchOp[];
  } else if (value.data !== undefined) patch = diffPatch(before, value.data);
  const actions: ScriptAnswer["actions"] = [];
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions)) return { error: `${fn}'s "actions" must be a list: [{"name": "…", "params": {…}}]` };
    if (value.actions.length > SCRIPT_ACTIONS_MAX) return { error: `${fn} asked for ${value.actions.length} actions; the most is ${SCRIPT_ACTIONS_MAX}` };
    for (const a of value.actions) {
      if (typeof a === "string") actions.push({ name: a, params: {} });
      else if (isObj(a) && typeof a.name === "string" && (a.params === undefined || isObj(a.params))) actions.push({ name: a.name, params: (a.params as Obj | undefined) ?? {} });
      else return { error: `${fn}'s "actions" must be names or {"name": "…", "params": {…}}` };
    }
  }
  if (value.toast !== undefined && typeof value.toast !== "string") return { error: `${fn}'s "toast" must be a text` };
  return { patch, actions, ...(typeof value.toast === "string" && value.toast ? { toast: value.toast.slice(0, 200) } : {}) };
}
