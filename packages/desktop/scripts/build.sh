#!/bin/sh
# The desktop app for Linux x64, as two binaries in one directory: `uniqlaw-desktop` (the app: tray, daemon,
# the window's logic; bun) and `uniqlaw-window` (the window, Slint; cargo, from packages/desktop/window). Native
# modules the app never loads (the daemon's whisper binding) are left out.
# Usage: scripts/build.sh [out]   (default: dist/uniqlaw-desktop; the window goes next to it)
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$here/dist/uniqlaw-desktop}
mkdir -p "$(dirname "$out")"
bun build --compile --minify "$here/src/main.ts" --outfile "$out" --external @fugood/whisper.node \
  --external '@fugood/dns-sd-darwin-*' --external '@fugood/dns-sd-win32-*' --external '@fugood/dns-sd-linux-arm64-*' --external '@fugood/dns-sd-linux-x64-musl'
# In its own folder, so its rust-toolchain.toml (the Rust it needs) applies.
"$here/window/patch-slint.sh"
(cd "$here/window" && cargo build --release --locked)
cp "$here/window/target/release/uniqlaw-window" "$(dirname "$out")/uniqlaw-window"
echo "built $out and $(dirname "$out")/uniqlaw-window"
