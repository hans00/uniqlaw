#!/bin/sh
# Runs a command on a private GNOME Shell (mutter) started headless as a Wayland compositor, with its own D-Bus
# session, runtime dir and HOME: the same compositor as the desktop's, nothing of the person's session touched and
# nothing shown on their screen. No X server (so nothing can fall back to XWayland). Usage: with-wayland.sh cmd …
set -eu
rt=$(mktemp -d)
chmod 700 "$rt"
home=$(mktemp -d)
trap 'rm -rf "${rt:?}" "${home:?}"' EXIT
# The compositor's own messages go to a file, so the command's output is all the caller sees.
exec env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS -u XDG_SESSION_TYPE -u GNOME_KEYRING_CONTROL -u SSH_AUTH_SOCK \
  HOME="$home" XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" XDG_DATA_HOME="$home/.local/share" XDG_RUNTIME_DIR="$rt" \
  dbus-run-session -- sh -c '
    gnome-shell --headless --wayland-display=wl-spike --virtual-monitor 1280x900 --no-x11 >"$XDG_RUNTIME_DIR/shell.log" 2>&1 &
    shell=$!
    i=0
    while [ ! -S "$XDG_RUNTIME_DIR/wl-spike" ]; do
      i=$((i + 1))
      if [ $i -gt 100 ] || ! kill -0 $shell 2>/dev/null; then echo "the compositor did not start:" >&2; tail -5 "$XDG_RUNTIME_DIR/shell.log" >&2; exit 1; fi
      sleep 0.1
    done
    status=0
    WAYLAND_DISPLAY=wl-spike XDG_SESSION_TYPE=wayland "$@" || status=$?
    kill $shell 2>/dev/null; wait $shell 2>/dev/null
    exit $status
  ' sh "$@"
