#!/bin/sh
# One prototype on the display it is given: its "ready" line (time to the tree being set or compiled), its memory
# a moment later, and on X11 a picture of the screen. Usage: measure-run.sh <binary> <name>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
"$1" "$here/screen.json" > "$here/../work/run-$2.out" 2>/dev/null &
pid=$!
sleep 3
ready=$(head -1 "$here/../work/run-$2.out")
rss=$(awk '/VmRSS/ { printf "%.0f MB", $2 / 1024 }' /proc/$pid/status)
if [ -z "${WAYLAND_DISPLAY:-}" ]; then mkdir -p "$here/../work/shots"; import -window root "$here/../work/shots/$2.png"; fi
kill $pid 2>/dev/null || true
echo "$2 on ${WAYLAND_DISPLAY:+wayland}${WAYLAND_DISPLAY:-x11}: $ready  RSS $rss"
