// The thread an app's logic.js runs in (docs/design/apps.md §4.12, appendix C): QuickJS compiled to WebAssembly.
// The script is JavaScript that nobody read; what holds it is not QuickJS's own care but the walls around it:
//  - its memory is one WebAssembly.Memory that this file makes, with a maximum. QuickJS's own limit counts what its
//    allocator reports, and in this build that is nothing, so by itself it stops only single large requests;
//  - its time is cut by QuickJS's interrupt, which is asked between steps of the interpreter. A few scripts get
//    past that for a while (a stack that overflows inside `catch`, again and again): for those, whoever started
//    this thread ends it (scripts.ts);
//  - it has no way out: nothing of the host is put into its world but two strings.
// A new runtime for every call: nothing a script leaves behind is there for the next one.
/// <reference path="./wasm.d.ts" />
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSWASMModule } from "quickjs-emscripten-core";
import base from "@jitl/quickjs-wasmfile-release-sync";
import wasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };

declare const self: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(m: unknown): void };

/** 64 KiB each. All that a script and the engine can ever hold. */
const MEMORY_PAGES = 1024;
const STACK_BYTES = 256 * 1024;
/** One request above this is refused by QuickJS itself, with an error the script could catch. */
const ONE_ALLOCATION = 32 * 1024 * 1024;
const OUTPUT_MAX = 2 * 1024 * 1024;
const LOG_LINES = 20;
const LOG_LINE = 300;

export interface ScriptRequest {
  id: number; code: string; ms: number;
  /** Call this function with these (JSON texts)... */
  fn?: string; data?: string; context?: string;
  /** ...or only say which of these names are functions. */
  check?: string[];
  now: number; seed: number;
}
export type ScriptReply =
  | { id: number; ok: true; out?: string; missing?: string[]; logs: string[]; ms: number }
  | { id: number; ok: false; error: string; line?: number; logs: string[]; ms: number; /** The engine itself broke: start another thread. */ broken?: boolean };

// The clock and the dice are the caller's: the same input gives the same output. `Date` with no argument and
// `Date.now()` are the moment the call was made; `Math.random()` is a sequence that starts from the call's seed.
const PRELUDE = `(function (now, seed, lines, lineMax) {
  const D = Date; let s = seed >>> 0;
  Math.random = function random() { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const Clock = function Date(...a) { if (!new.target) return new D(now).toString(); return a.length ? new D(...a) : new D(now); };
  Clock.prototype = D.prototype; Clock.now = function () { return now; }; Clock.parse = D.parse; Clock.UTC = D.UTC;
  globalThis.Date = Clock;
  const logs = [];
  const say = (...a) => { if (logs.length < lines) logs.push(a.map((x) => { try { return typeof x === "string" ? x : JSON.stringify(x); } catch (e) { return String(x); } }).join(" ").slice(0, lineMax)); };
  globalThis.console = { log: say, info: say, warn: say, error: say, debug: say };
  globalThis.__logs = () => JSON.stringify(logs);
})`;
const CALL = `(function (f, name) {
  if (typeof f !== "function") throw new TypeError("logic.js has no function " + name);
  const r = f(JSON.parse(__data), JSON.parse(__context));
  if (r && typeof r.then === "function") throw new TypeError(name + " returned a promise: a script answers at once, without async");
  return r === undefined ? "null" : JSON.stringify(r);
})`;

let engine: QuickJSWASMModule | undefined;
async function load(): Promise<QuickJSWASMModule> {
  const wasmBinary = await Bun.file(wasmPath).arrayBuffer();
  return newQuickJSWASMModuleFromVariant(newVariant(base, { wasmBinary, wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: MEMORY_PAGES }) }));
}

/** "TypeError: x is not a function (logic.js line 12)". */
function told(e: unknown): { error: string; line?: number } {
  const o = (typeof e === "object" && e !== null ? e : { message: String(e) }) as { name?: unknown; message?: unknown; stack?: unknown };
  const name = typeof o.name === "string" ? o.name : "Error", message = typeof o.message === "string" ? o.message : JSON.stringify(e) ?? String(e);
  const at = /logic\.js:(\d+)/.exec(typeof o.stack === "string" ? o.stack : "");
  const line = at ? Number(at[1]) : undefined;
  const plain = name === "InternalError" && message === "interrupted" ? "took too long and was stopped" : name === "InternalError" && message === "out of memory" ? "ran out of memory" : name === "InternalError" && message === "stack overflow" ? "called itself too deep" : `${name}: ${message}`;
  return { error: `${plain}${line !== undefined ? ` (logic.js line ${line})` : ""}`.slice(0, 500), ...(line !== undefined ? { line } : {}) };
}

function run(q: QuickJSWASMModule, m: ScriptRequest): ScriptReply {
  const started = performance.now(), deadline = Date.now() + m.ms;
  const rt = q.newRuntime();
  rt.setMemoryLimit(ONE_ALLOCATION);
  rt.setMaxStackSize(STACK_BYTES);
  rt.setInterruptHandler(() => Date.now() > deadline);
  const vm = rt.newContext();
  let logs: string[] = [];
  const text = (code: string, file: string): { value: string } | { error: unknown } => {
    const r = vm.evalCode(code, file);
    if (r.error) { const e = vm.dump(r.error) as unknown; r.error.dispose(); return { error: e }; }
    const t = vm.typeof(r.value), value = t === "string" ? vm.getString(r.value) : "";
    r.value.dispose();
    return { value };
  };
  const takeLogs = (): void => { const l = text("__logs()", "host.js"); if ("value" in l) try { logs = JSON.parse(l.value) as string[]; } catch { /* none */ } };
  const done = (r: Omit<Extract<ScriptReply, { ok: true }>, "id" | "logs" | "ms" | "ok">): ScriptReply => ({ id: m.id, ok: true, ...r, logs, ms: performance.now() - started });
  const failed = (e: unknown): ScriptReply => ({ id: m.id, ok: false, ...told(e), logs, ms: performance.now() - started });
  try {
    const pre = text(`${PRELUDE}(${Number(m.now)}, ${Number(m.seed) >>> 0}, ${LOG_LINES}, ${LOG_LINE}); ""`, "host.js");
    if ("error" in pre) return failed(pre.error);
    const own = text(`${m.code}\n;""`, "logic.js");
    if ("error" in own) { takeLogs(); return failed(own.error); }
    if (m.check) {
      const names = m.check.filter(isName), found = text(`JSON.stringify([${names.map((n) => `typeof ${n} === "function"`).join(",")}])`, "host.js");
      takeLogs();
      if ("error" in found) return failed(found.error);
      const is = JSON.parse(found.value) as boolean[];
      return done({ missing: m.check.filter((n) => !isName(n) || !is[names.indexOf(n)]) });
    }
    if (!m.fn || !isName(m.fn)) return failed({ name: "TypeError", message: `"${m.fn}" is not a function's name` });
    put(vm, "__data", m.data ?? "null");
    put(vm, "__context", m.context ?? "{}");
    const out = text(`${CALL}(typeof ${m.fn} === "undefined" ? undefined : ${m.fn}, ${JSON.stringify(m.fn)})`, "host.js");
    takeLogs();
    if ("error" in out) return failed(out.error);
    if (out.value.length > OUTPUT_MAX) return failed({ name: "RangeError", message: `the answer is ${out.value.length} characters; the most is ${OUTPUT_MAX}` });
    return done({ out: out.value });
  } finally {
    vm.dispose();
    rt.dispose();
  }
}
function put(vm: QuickJSContext, name: string, value: string): void {
  const h = vm.newString(value);
  vm.setProp(vm.global, name, h);
  h.dispose();
}
const isName = (s: string): boolean => /^[A-Za-z_$][\w$]{0,63}$/.test(s);

self.onmessage = (ev) => {
  const m = ev.data as ScriptRequest;
  void (async () => {
    try {
      engine ??= await load();
      self.postMessage(run(engine, m));
    } catch (e) {
      // Not the script's own error (those come back as a reply): the engine trapped, or could not clean up. What
      // is left of it is not used again.
      engine = undefined;
      self.postMessage({ id: m.id, ok: false, error: `the script's engine stopped: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), logs: [], ms: 0, broken: true } satisfies ScriptReply);
    }
  })();
};
