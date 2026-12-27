#!/bin/sh
# A .deb for Linux x64 with both programs as single binaries: `uniqlaw` (CLI and daemon) and `uniqlaw-desktop`
# (the computer-node app, with a menu entry). Usage: scripts/package-deb.sh [out-dir]   (default: dist/)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/dist}
version=$(bun -e "console.log(require('$root/packages/cli/package.json').version)")
work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
pkg=$work/uniqlaw
mkdir -p "$pkg/DEBIAN" "$pkg/usr/bin" "$pkg/usr/share/applications" "$pkg/usr/share/icons/hicolor/scalable/apps"
# Native modules the programs don't load from a binary (whisper.cpp: transcription runs with an installed binding only).
# dns-sd (A2A LAN discovery): the linux-x64-gnu addon is embedded; the other platforms' packages are left out.
# The second entry point is the thread apps' scripts run in (packages/apps/src/scripts.ts finds it in the binary).
bun build --compile --minify "$root/packages/cli/src/main.ts" "$root/packages/apps/src/script-worker.ts" --outfile "$pkg/usr/bin/uniqlaw" --external @fugood/whisper.node \
  --external '@fugood/dns-sd-darwin-*' --external '@fugood/dns-sd-win32-*' --external '@fugood/dns-sd-linux-arm64-*' --external '@fugood/dns-sd-linux-x64-musl'
sh "$root/packages/desktop/scripts/build.sh" "$pkg/usr/bin/uniqlaw-desktop"
cp "$root/packages/desktop/assets/uniqlaw.svg" "$pkg/usr/share/icons/hicolor/scalable/apps/uniqlaw.svg"
cat > "$pkg/usr/share/applications/uniqlaw-desktop.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=UniQlaw
Comment=This computer as a UniQlaw node: chat with your main agent, approvals, Connect / Disconnect
Exec=uniqlaw-desktop
Icon=uniqlaw
Categories=Development;Utility;
Terminal=false
StartupWMClass=uniqlaw-desktop
DESKTOP
# Package modes, whatever the umask.
find "$pkg" -type d -exec chmod 0755 {} +
find "$pkg" -type f -exec chmod 0644 {} +
chmod 0755 "$pkg/usr/bin/uniqlaw" "$pkg/usr/bin/uniqlaw-desktop" "$pkg/usr/bin/uniqlaw-window"
# An HTML app's own window, when this machine could build it: it needs WebKitGTK where it runs (recommended, not
# required: without it such apps open in the browser).
webkit=
if [ -f "$pkg/usr/bin/uniqlaw-webview" ]; then chmod 0755 "$pkg/usr/bin/uniqlaw-webview"; webkit=", libwebkit2gtk-4.1-0, libgtk-3-0"; fi
size=$(du -sk "$pkg/usr" | cut -f1)
cat > "$pkg/DEBIAN/control" <<CONTROL
Package: uniqlaw
Version: $version
Architecture: amd64
Maintainer: UniQlaw <me@hans00.me>
Installed-Size: $size
Depends: libc6, libfontconfig1, libfreetype6, libxkbcommon0, libegl1
Recommends: tmux, mesa-vulkan-drivers$webkit
Section: devel
Priority: optional
Homepage: https://github.com/hans00/uniqlaw
Description: one daemon for your coding agents, across chats and computers
 UniQlaw runs Claude Code, Codex and other coding agents behind your chat
 platforms. This package also has the desktop app that pairs this computer
 with a main UniQlaw agent as a node.
CONTROL
mkdir -p "$out"
dpkg-deb --root-owner-group --build "$pkg" "$out/uniqlaw_${version}_amd64.deb"
