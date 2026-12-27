import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
const Q = await newQuickJSWASMModuleFromVariant(variant);
const run = (code: string, mem: number, ms = 1500) => {
  const rt = Q.newRuntime(); rt.setMemoryLimit(mem); rt.setMaxStackSize(512 << 10); rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + ms));
  const vm = rt.newContext(); const before = process.memoryUsage().rss, t = performance.now();
  const r = vm.evalCode(code); let out: string;
  if (r.error) { out = "ERR " + JSON.stringify(vm.dump(r.error)).slice(0, 90); r.error.dispose(); } else { out = "OK " + JSON.stringify(vm.dump(r.value)).slice(0, 60); r.value.dispose(); }
  const usage = vm.dump(vm.unwrapResult(vm.evalCode("0"))); void usage;
  const mu = rt.computeMemoryUsage(); const m = vm.dump(mu) as { malloc_size: number; malloc_limit: number; memory_used_size: number }; mu.dispose();
  console.log(code.slice(0, 60).padEnd(62), (performance.now() - t).toFixed(0).padStart(5), "ms rss+" + ((process.memoryUsage().rss - before) / 1e6).toFixed(0) + "MB", "malloc", (m.malloc_size / 1e6).toFixed(1), "limit", m.malloc_limit, out);
  vm.dispose(); rt.dispose();
};
run(`const a = []; while (true) a.push(new Array(1000).fill("x" + a.length)); `, 32 << 20);
run(`const a = []; while (true) a.push({i: a.length, s: "abc" + a.length});`, 32 << 20);
run(`const a = []; for (let i = 0; i < 1e9; i++) a.push(i); a.length`, 32 << 20);
run(`const a = []; while (true) a.push(new Uint8Array(1 << 20));`, 32 << 20);
run(`const a = []; while (true) a.push(new Array(1000).fill("x" + a.length)); `, 8 << 20);
run(`let s = []; for (let i = 0; i < 300; i++) s.push("y".repeat(1 << 20) + i); s.length`, 32 << 20);
console.log("wasm heap after", (Q.getWasmMemory?.().buffer.byteLength ?? 0) / 1e6, "MB; rss", (process.memoryUsage().rss / 1e6).toFixed(0));
