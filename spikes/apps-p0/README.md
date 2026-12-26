# Apps P0 spike

Throwaway prototypes that test four assumptions of the Apps design (`docs/design/apps.md`, P0) before anything
is built. Nothing in `packages/` or `apps/` depends on this folder, and nothing here ships. The results, with the
numbers, are in the design document's appendix "P0 結果"; this file says what is here and how to run it.

Everything downloaded or built goes to `work/` (ignored by git). Versions are pinned and downloads are checked
against a SHA-256.

| Folder | Question | Run |
|---|---|---|
| `slint-tree/` | Can the Slint window draw a tree it only learns at run time? Two ways: `flat` (compiled components, one per level up to a cap, fed a flattened list) and `interp` (`slint-interpreter` compiling generated `.slint`). `baseline` is the same widgets with no tree, for size. | `packages/desktop/window/patch-slint.sh` once, then in `slint-tree/`: `SLINT_EMIT_DEBUG_INFO=1 cargo test -p tree-flat -p tree-interp`; sizes: `./measure-sizes.sh` |
| `a2ui-model/` | A module with no imports that checks A2UI v1.0 messages, keeps the data, resolves bindings, applies JSON Patch and builds the tree. Tested against the specification's own cases and examples. | `./a2ui-model/fetch-spec.sh`, then `bun test a2ui-model` |
| `html-isolation/` | An HTML app behind a ticket address and `Content-Security-Policy: sandbox allow-scripts; connect-src 'none'`: what it can reach, and the MCP Apps bridge with the official `App` class. In Chrome (iframe, and as a top document with a WebView-style shim), and in a React Native WebView on a phone (`rn-app/`). | in `html-isolation/`: `bun install && bun run build && bun test` (needs Google Chrome) |
| `desktop-webview/` | How the desktop app can show an HTML app: `gtk-window` (a window of its own, wry + WebKitGTK), `slint-child` (web view as a child of the Slint window), `stream` (frames from a headless browser), `servo-check` (can Servo and our Slint be in one program). | in `desktop-webview/`: `cargo build`, then from here `./tools/with-x11.sh bun test desktop-webview/test` and `./tools/with-wayland.sh bun test desktop-webview/test`; `bun test desktop-webview/stream` |

`tools/with-x11.sh` and `tools/with-wayland.sh` run a command on a private display (Xvfb; GNOME Shell started
headless as a Wayland compositor) with its own D-Bus session, runtime directory and home, so no window appears
on the desktop of the person at the machine.

Chrome refuses a profile directory with a long path: if `TMPDIR` is deep, set it to something short for the
browser tests.

On a phone: `html-isolation/rn-app/` is a small React Native app (its own package name,
`me.hans00.uniqlaw.spike`) that opens the sample HTML app in a WebView in several ways and posts what each found
back to this computer. `./build.sh`, then `ANDROID_SERIAL=<serial> bun run-on-phone.ts`: it forwards three ports
with `adb reverse`, installs, runs, prints the report, and removes the app and the ports again. Run on a Pixel 7
Pro (Android 17, Vanadium WebView 158).

Typing with an input method: `desktop-webview/gtk-window/src/bin/ime_check.rs` checks the path without anyone
typing (the web view's input-method context, a `committed` signal, and key events through one of GTK's own
input-method modules). `GTK_IM_MODULE=cyrillic_translit ./tools/with-x11.sh work/target-webview/debug/ime_check zh`
(and the same with `with-wayland.sh`).

Not done here, and said so in the results: iOS, a real input method (ibus, fcitx) with a person typing, and
Servo drawing a page (it built and fetched the page, the page stayed blank on a software GPU).
