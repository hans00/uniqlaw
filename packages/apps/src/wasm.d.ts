// The engine's WebAssembly file, as a path (Bun's `with { type: "file" }`: kept inside a compiled binary too).
declare module "@jitl/quickjs-wasmfile-release-sync/wasm" {
  const path: string;
  export default path;
}
