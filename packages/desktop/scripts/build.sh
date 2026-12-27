#!/bin/sh
# The desktop app for Linux x64, as binaries in one directory: `uniqlaw-desktop` (the app: tray, daemon,
# the window's logic; bun), `uniqlaw-window` (the window, Slint; cargo, from packages/desktop/window) and, where it
# can be built, `uniqlaw-webview` (an HTML app's own window, GTK + WebKitGTK; cargo, from packages/desktop/webview).
# Native modules the app never loads (the daemon's whisper binding) are left out.
# Usage: scripts/build.sh [out]   (default: dist/uniqlaw-desktop; the others go next to it)
# UNIQLAW_WEBVIEW=1: fail when the webview can't be built; =0: leave it out; unset: build it where WebKitGTK's
# development files are (libwebkit2gtk-4.1-dev, libgtk-3-dev), else leave it out and say so.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/dist/uniqlaw-desktop}
mkdir -p "$(dirname "$out")"
# The second entry point is the thread apps' scripts run in (packages/apps/src/scripts.ts finds it in the binary).
bun build --compile --minify "$here/src/main.ts" "$here/../../packages/apps/src/script-worker.ts" --outfile "$out" --external @fugood/whisper.node \
  --external '@fugood/dns-sd-darwin-*' --external '@fugood/dns-sd-win32-*' --external '@fugood/dns-sd-linux-arm64-*' --external '@fugood/dns-sd-linux-x64-musl'
# In its own folder, so its rust-toolchain.toml (the Rust it needs) applies.
"$here/window/patch-slint.sh"
(cd "$here/window" && cargo build --release --locked)
cp "$here/window/target/release/uniqlaw-window" "$(dirname "$out")/uniqlaw-window"
# The webview: without it the app is whole, and says of an HTML app that it opens in the browser.
webview=$(dirname "$out")/uniqlaw-webview
rm -f "$webview"
case "${UNIQLAW_WEBVIEW:-auto}" in
  0) built_webview="left out (UNIQLAW_WEBVIEW=0)" ;;
  *)
    if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists webkit2gtk-4.1 gtk+-3.0; then
      (cd "$here/webview" && cargo build --release --locked)
      cp "$here/webview/target/release/uniqlaw-webview" "$webview"
      built_webview=$webview
    elif [ "${UNIQLAW_WEBVIEW:-auto}" = 1 ]; then
      echo "uniqlaw-webview can't be built here: WebKitGTK's development files are missing (libwebkit2gtk-4.1-dev, libgtk-3-dev)" >&2
      exit 1
    else
      built_webview="left out: WebKitGTK's development files are missing here (libwebkit2gtk-4.1-dev, libgtk-3-dev); HTML apps will open in the browser"
    fi ;;
esac
echo "built $out and $(dirname "$out")/uniqlaw-window; uniqlaw-webview: $built_webview"
