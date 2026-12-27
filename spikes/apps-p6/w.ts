// The worker: one engine, a fresh runtime for every call.
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import base from "@jitl/quickjs-wasmfile-release-sync";
import wasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
declare const self: Worker;
const bytes = await Bun.file(wasmPath).arrayBuffer();
const Q = await newQuickJSWASMModuleFromVariant(newVariant(base, { wasmBinary: bytes, wasmMemory: new WebAssembly.Memory({ initial: 256, maximum: 1024 }) }));
self.onmessage = (ev: MessageEvent) => {
  const { id, code, fn, data, context, ms } = ev.data as { id: number; code: string; fn: string; data: string; context: string; ms: number };
  const rt = Q.newRuntime(); rt.setMemoryLimit(32 << 20); rt.setMaxStackSize(256 << 10); const dl = Date.now() + ms; rt.setInterruptHandler(() => Date.now() > dl);
  const vm = rt.newContext();
  try {
    const a = vm.evalCode(code, "logic.js"); if (a.error) { const e = vm.dump(a.error); a.error.dispose(); self.postMessage({ id, error: e }); return; } a.value.dispose();
    const r = vm.evalCode(`JSON.stringify(${fn}(${data}, ${context}))`, "call.js");
    if (r.error) { const e = vm.dump(r.error); r.error.dispose(); self.postMessage({ id, error: e }); return; }
    const out = vm.getString(r.value); r.value.dispose(); self.postMessage({ id, out });
  } finally { vm.dispose(); rt.dispose(); }
};
self.postMessage({ ready: true });
