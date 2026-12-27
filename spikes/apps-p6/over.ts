import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import base from "@jitl/quickjs-wasmfile-release-sync";
const Q = await newQuickJSWASMModuleFromVariant(newVariant(base, { wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: 1024 }) }));
const run = (code: string, ms: number, stack: number): string => {
  const t = performance.now(); let polls = 0;
  const rt = Q.newRuntime(); rt.setMemoryLimit(16 << 20); rt.setMaxStackSize(stack); const dl = Date.now() + ms; rt.setInterruptHandler(() => { polls++; return Date.now() > dl; });
  const vm = rt.newContext(); const r = vm.evalCode(code); let out: string;
  if (r.error) { out = "ERR " + JSON.stringify(vm.dump(r.error)).slice(0, 50); r.error.dispose(); } else { out = "OK"; r.value.dispose(); }
  vm.dispose(); rt.dispose(); return `limit ${ms} stack ${stack >> 10}K: ${(performance.now() - t).toFixed(0)} ms, ${polls} polls ${out}`;
};
const cases = { tryrec: 'function f(){ try { return f(); } catch (e) { return f(); } } f()', spin: "while(true){}", sort: "const a = Array.from({length: 3e5}, (_, i) => (i * 7919) % 1000003); while (true) a.sort((x, y) => x - y);", regex: '/^(a+)+$/.test("a".repeat(40) + "b")',
  native: 'const a = new Array(4e6).fill(0); while (true) { a.indexOf(1); a.join(""); }', json: 'const o = Array.from({length: 2e5}, (_, i) => ({i, s: "x" + i})); while (true) JSON.parse(JSON.stringify(o));', finally: 'function g(){ try { while(true){} } finally { while(true){} } } g()', catchint: 'try { while(true){} } catch (e) { while(true){} }' };
for (const [name, code] of Object.entries(cases)) for (const [ms, stack] of [[100, 256 << 10], [100, 64 << 10]] as const) console.log(name.padEnd(9), run(code, ms, stack));
