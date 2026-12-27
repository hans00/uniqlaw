#!/bin/sh
# An AppImage for Linux x64: the desktop app (uniqlaw-desktop and its window, uniqlaw-window) with the `uniqlaw` CLI
# next to it. Also uniqlaw-webview (an HTML app's own window) when this machine can build it; it uses the WebKitGTK
# of the computer it runs on (libwebkit2gtk-4.1), which is not put into the image: where that is missing, the app
# opens such apps in the browser. Needs cargo besides bun. Needs appimagetool (APPIMAGETOOL=/path/to/appimagetool, or on PATH).
# Usage: scripts/package-appimage.sh [out-dir]   (default: dist/)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/dist}
tool=${APPIMAGETOOL:-$(command -v appimagetool || true)}
[ -n "$tool" ] || { echo "appimagetool not found (set APPIMAGETOOL)" >&2; exit 1; }
version=$(bun -e "console.log(require('$root/packages/cli/package.json').version)")
work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
app=$work/UniQlaw.AppDir
mkdir -p "$app/usr/bin"
# The second entry point is the thread apps' scripts run in (packages/apps/src/scripts.ts finds it in the binary).
bun build --compile --minify "$root/packages/cli/src/main.ts" "$root/packages/apps/src/script-worker.ts" --outfile "$app/usr/bin/uniqlaw" --external @fugood/whisper.node \
  --external '@fugood/dns-sd-darwin-*' --external '@fugood/dns-sd-win32-*' --external '@fugood/dns-sd-linux-arm64-*' --external '@fugood/dns-sd-linux-x64-musl'
sh "$root/packages/desktop/scripts/build.sh" "$app/usr/bin/uniqlaw-desktop"
cp "$root/packages/desktop/assets/uniqlaw.svg" "$app/uniqlaw.svg"
# A PNG too: appimaged (and other AppImage integrators) read .DirIcon and can't use an SVG; with no usable icon its
# menu entry, which claims the same StartupWMClass, shows a generic gear in the GNOME dock.
mkdir -p "$app/usr/share/icons/hicolor/256x256/apps"
cp "$root/packages/desktop/assets/uniqlaw.png" "$app/.DirIcon"
cp "$root/packages/desktop/assets/uniqlaw.png" "$app/usr/share/icons/hicolor/256x256/apps/uniqlaw.png"
# No StartupWMClass: AppImage integrators (appimaged) copy this entry under their own name, and GNOME matches the
# window (app_id uniqlaw-desktop) to whichever entry claims that class, keeping that entry's icon. Without it the
# window can only match the entry the app installs (uniqlaw-desktop.desktop, src/desktop-entry.ts) by its name.
cat > "$app/uniqlaw-desktop.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=UniQlaw
Comment=This computer as a UniQlaw node: chat with your main agent, approvals, Connect / Disconnect
Exec=uniqlaw-desktop
Icon=uniqlaw
Categories=Development;Utility;
Terminal=false
DESKTOP
# The app; `AppRun uniqlaw …` runs the CLI instead.
cat > "$app/AppRun" <<'APPRUN'
#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
if [ "${1:-}" = "uniqlaw" ]; then shift; exec "$here/usr/bin/uniqlaw" "$@"; fi
exec "$here/usr/bin/uniqlaw-desktop" "$@"
APPRUN
find "$app" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod 0644 {} +
chmod 0755 "$app/AppRun" "$app/usr/bin/uniqlaw" "$app/usr/bin/uniqlaw-desktop" "$app/usr/bin/uniqlaw-window"
[ ! -f "$app/usr/bin/uniqlaw-webview" ] || chmod 0755 "$app/usr/bin/uniqlaw-webview"
mkdir -p "$out"
# No FUSE needed to build; the runtime is fetched by appimagetool.
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$tool" --no-appstream "$app" "$out/UniQlaw-${version}-x86_64.AppImage"
