#!/bin/sh
# The desktop app's window test, on a private X server (Xvfb) with software Vulkan (lavapipe) and a private D-Bus
# session bus: it never touches the user's own desktop, display or session bus.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
# Its own runtime dir too: services the private bus starts (portal, keyring) must not find the user's sockets.
rt=$(mktemp -d)
chmod 700 "$rt"
home=$(mktemp -d)
trap 'rm -rf "${rt:?}" "${home:?}"' EXIT
# A throwaway HOME and XDG dirs: nothing the bus starts reads or writes the user's config, cache or data.
env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS -u XDG_SESSION_TYPE -u GNOME_KEYRING_CONTROL -u SSH_AUTH_SOCK \
  HOME="$home" XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" XDG_DATA_HOME="$home/.local/share" XDG_RUNTIME_DIR="$rt" \
  VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json UNIQLAW_GUI_TEST=1 \
  xvfb-run -a -s "-screen 0 1280x900x24" dbus-run-session -- bun test "$here/test/gui.test.ts" "$@"
