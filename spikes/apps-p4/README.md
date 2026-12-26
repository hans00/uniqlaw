# Apps P4 (Canvas): the spike

Prototypes behind appendix B of `docs/design/apps.md`. Not for merging: the real thing is in the P4 pull request,
which this branch sits on (the scripts here import its shared module).

| folder | what it answers | how to run |
|---|---|---|
| `desktop/` | Which of three ways draws a scene in the Slint window: (a) a `Path` per node, (b) tiny-skia into an `Image`, (c) SVG text into an `Image`. Frame times at 200, 1000 and 5000 nodes, text, binary size | `cd desktop && (cd ../../../packages/desktop/window && ./patch-slint.sh) && cargo build --release --features direct && sh run.sh target/release/canvas-spike <mode> <nodes>` (a private X server; see `src/main.rs` for the modes) |
| `demo/run.ts` | A throwaway daemon (fake provider, its own state directory) with Canvas apps: benches of 300 / 1000 / 2000 nodes where one node or every node follows the pointer, a board with pieces to drag, the gallery's canvases | `PORT=38761 SPIKE_DIR=<an empty directory> bun demo/run.ts` |
| `demo/prof.ts` | What one update of a 1000-node scene costs in the shared code | `bun demo/prof.ts` |
| `web/web.ts` | Headless Chrome with a profile of its own against that daemon: `bench <app>…` (frame times while dragging), `oracle` (the shared `hitTest` against Chrome's `isPointInPath` / `isPointInStroke` on 40 random scenes, 20000 points; build `lib.js` first: `bun build web/lib.ts --outfile web/lib.js --format iife`), `shot`, `drag` | `bun web/web.ts bench bench-1000-all` |

The phone was measured by hand with a release APK built under another application id (`sh apps/mobile/scripts/apk.sh`
after changing `android.package` in `app.json`), `adb reverse` to the demo daemon, `adb shell input swipe … 3000` across
the canvas and `adb shell dumpsys gfxinfo <package>` before and after.
