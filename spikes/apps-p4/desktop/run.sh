#!/bin/sh
# Runs the spike on a private X server (as packages/desktop/scripts/gui-test.sh does).
rt=$(mktemp -d); chmod 700 "$rt"; home=$(mktemp -d)
trap 'rm -rf "${rt:?}" "${home:?}"' EXIT
env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS -u XDG_SESSION_TYPE HOME="$home" XDG_RUNTIME_DIR="$rt"   xvfb-run -a -s "-screen 0 1280x900x24" "$@"
