#!/bin/sh
# Runs a command on a private X server (Xvfb) with its own D-Bus session, runtime dir and HOME, as
# packages/desktop/scripts/gui-test.sh does. Usage: with-x11.sh cmd …
set -eu
rt=$(mktemp -d)
chmod 700 "$rt"
home=$(mktemp -d)
trap 'rm -rf "${rt:?}" "${home:?}"' EXIT
env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS -u XDG_SESSION_TYPE -u GNOME_KEYRING_CONTROL -u SSH_AUTH_SOCK \
  HOME="$home" XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" XDG_DATA_HOME="$home/.local/share" XDG_RUNTIME_DIR="$rt" XDG_SESSION_TYPE=x11 \
  xvfb-run -a -s "-screen 0 1280x900x24" dbus-run-session -- "$@"
