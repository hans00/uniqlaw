import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
const Q = await newQuickJSWASMModuleFromVariant(variant);
const code = process.argv[2]!, mem = Number(process.argv[3] ?? 32) << 20;
const rt = Q.newRuntime(); rt.setMemoryLimit(mem); rt.setMaxStackSize(512 << 10); rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 1500));
const vm = rt.newContext(); const t = performance.now();
const r = vm.evalCode(code); let out: string;
if (r.error) { out = "ERR " + JSON.stringify(vm.dump(r.error)).slice(0, 70); r.error.dispose(); } else { out = "OK " + JSON.stringify(vm.dump(r.value)).slice(0, 60); r.value.dispose(); }
console.log(code.slice(0, 58).padEnd(60), (performance.now() - t).toFixed(0).padStart(5), "ms wasm", (Q.getWasmMemory().buffer.byteLength / 1e6).toFixed(0), "MB rss", (process.memoryUsage().rss / 1e6).toFixed(0), out);
console.log(rt.dumpMemoryUsage().split("\n").slice(0, 4).join(" | "));
