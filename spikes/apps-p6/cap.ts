import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import base from "@jitl/quickjs-wasmfile-release-sync";
import wasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
const bytes = await Bun.file(wasmPath).arrayBuffer();
const PAGES = Number(process.env.PAGES ?? 1024);
const make = async () => { const memory = new WebAssembly.Memory({ initial: 256, maximum: PAGES }); const Q = await newQuickJSWASMModuleFromVariant(newVariant(base, { wasmBinary: bytes, wasmMemory: memory })); return { Q, memory }; };
let { Q, memory } = await make();
const run = (code: string, ms = 1500): string => {
  const t = performance.now();
  try {
    const rt = Q.newRuntime(); rt.setMemoryLimit(16 << 20); rt.setMaxStackSize(256 << 10); rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + ms));
    const vm = rt.newContext();
    const r = vm.evalCode(code); let out: string;
    if (r.error) { out = "ERR " + JSON.stringify(vm.dump(r.error)).slice(0, 60); r.error.dispose(); } else { out = "OK " + JSON.stringify(vm.dump(r.value)).slice(0, 60); r.value.dispose(); }
    vm.dispose(); rt.dispose();
    return `${(performance.now() - t).toFixed(0).padStart(5)} ms wasm ${(memory.buffer.byteLength / 1e6).toFixed(0)} MB rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} ${out}`;
  } catch (e) { return `HOST EXCEPTION ${(e as Error).name}: ${String((e as Error).message).slice(0, 120)}`; }
};
const cases = ['const a = []; while (true) a.push(new Array(1000).fill("x" + a.length));', 'const a = []; while (true) a.push(new Uint8Array(1 << 20));', 'let s = []; for (let i = 0; i < 300; i++) s.push("y".repeat(1 << 20) + i); s.length',
  'const a = []; while (true) a.push({i: a.length, s: "abc" + a.length});', 'function f(){ try { return f(); } catch (e) { return f(); } } f()', 'const m = new Map(); for (let i = 0;; i++) m.set("k" + i, [i, i, i]);', 'let a = [1]; while (true) a = a.concat(a);',
  'JSON.stringify(Array.from({length: 2e6}, (_, i) => ({i}))).length', '1 + 1'];
for (let round = 0; round < 3; round++) for (const c of cases) { const r = run(c); console.log(c.slice(0, 50).padEnd(52), r); if (r.startsWith("HOST")) { ({ Q, memory } = await make()); console.log("   (new module)"); } }
