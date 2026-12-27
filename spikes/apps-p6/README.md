# Apps P6 (logic) spike

Throwaway prototypes behind appendix C of `docs/design/apps.md`. Not for merging; the real thing is the P6 pull request
(`packages/apps/src/scripts.ts`, `script-worker.ts`).

Run with Bun 1.5.0 after `bun install` in this folder.

| file | what it answers |
|---|---|
| `spike.ts` | does `quickjs-emscripten-core` + the `release-sync` wasm load in Bun; what a call costs (a new runtime each time, a kept context, native JavaScriptCore for comparison); which limits stop what |
| `mem.ts`, `mem1.ts` | `setMemoryLimit` does not hold in this build: scripts that grow the wasm heap past it |
| `cap.ts` | the fix: a `WebAssembly.Memory` made by the host, with a `maximum` |
| `over.ts` | the interrupt handler overrunning its deadline (a stack that overflows inside `catch`, over and over) |
| `w.ts`, `host.ts` | the same in a `Worker`, with `terminate()` as the hard stop; also built with `bun build --compile host.ts w.ts` to check a compiled binary |
| `latency-daemon.ts` | a throwaway daemon and hub with one app whose button runs a `state` action, for timing a press from the phone. Run it from the repository (it imports the daemon's source); `HOST=0.0.0.0` to reach it from a phone on the same network |

The phone side of the timing was a temporary change to `apps/mobile/src/screens/app.tsx` (not kept): `console.log` of the
time from a press to the action's answer, to the data event and to the next frame, read with `adb logcat -s ReactNativeJS`
from a release build under another application id.
