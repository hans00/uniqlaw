// The agent's own desktop as a container image (docs §18.3): X server, window manager, session bus with accessibility,
// the GUI driver and a few apps. No agent, no login, no UniQlaw in it. As text here, so that a compiled binary has it.

const DRIVER_URL = "https://registry.npmjs.org/agent-desktop/-/agent-desktop-1.4.1.tgz";
const DRIVER_SHA256 = "27ea031124b5f7eacb687644f122ffc1545dd967837e783085539f37465449c9";

const APT = ["tigervnc-standalone-server", "openbox", "xcompmgr", "tint2", "feh", "librsvg2-bin", "dbus", "dbus-x11", "at-spi2-core", "dconf-gsettings-backend", "libglib2.0-bin", "sudo", "ca-certificates", "curl", "procps", "socat", "tzdata", "xdg-utils", "x11-utils",
  "adwaita-icon-theme", "fonts-dejavu-core", "fonts-noto-cjk", "fonts-noto-color-emoji", "firefox-esr", "mousepad", "pcmanfm", "xfce4-terminal"];

/** Who the desktop runs as: the host's user (`sudo` needs the name to exist, and docker gives a new
 *  volume the owner the folder has in the image). */
export interface ImageUser { name: string; uid: number; gid: number; home: string }

/** The driver comes from npm's archive (its binaries for every system) without installing node, checked by hash. */
export const containerfile = (packages: readonly string[], user: ImageUser): string => `FROM docker.io/library/debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends ${APT.join(" ")} && rm -rf /var/lib/apt/lists/*
RUN set -eu; case "$(dpkg --print-architecture)" in amd64) a=x64;; arm64) a=arm64;; *) echo "no agent-desktop for this machine" >&2; exit 1;; esac; \\
  curl -fsSL --retry 3 -o /tmp/ad.tgz ${DRIVER_URL}; echo "${DRIVER_SHA256}  /tmp/ad.tgz" | sha256sum -c -; \\
  mkdir -p /opt/agent-desktop /tmp/ad; tar -xzf /tmp/ad.tgz -C /tmp/ad; \\
  install -m755 /tmp/ad/package/bin/agent-desktop-linux-$a /opt/agent-desktop/agent-desktop; \\
  install -m755 /tmp/ad/package/bin/agent-desktop-linux-clipboard-owner-linux-$a /opt/agent-desktop/agent-desktop-linux-clipboard-owner; \\
  ln -s /opt/agent-desktop/agent-desktop /usr/local/bin/agent-desktop; rm -rf /tmp/ad /tmp/ad.tgz; agent-desktop version
RUN getent passwd ${user.uid} >/dev/null || { getent group ${user.gid} >/dev/null || echo '${user.name}:x:${user.gid}:' >>/etc/group; echo '${user.name}:x:${user.uid}:${user.gid}::${user.home}:/bin/bash' >>/etc/passwd; echo '${user.name}:*:20000:0:99999:7:::' >>/etc/shadow; }; \\
  mkdir -p '${user.home}'; chown ${user.uid}:${user.gid} '${user.home}'; chmod 700 '${user.home}'
RUN echo 'ALL ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent
COPY uq-desktop uq-session /usr/local/bin/
COPY policies.json /etc/firefox/policies/policies.json
COPY wallpaper.svg tint2rc files.desktop /usr/share/uq/
RUN rsvg-convert -w 2560 /usr/share/uq/wallpaper.svg -o /usr/share/uq/wallpaper.png
RUN chmod 755 /usr/local/bin/uq-desktop /usr/local/bin/uq-session
${packages.length ? `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*\n` : ""}ENTRYPOINT ["/usr/local/bin/uq-desktop"]
`;

const SESSION_ENV = "DISPLAY=:1 NO_AT_BRIDGE=0 GTK_A11Y=atspi GNOME_ACCESSIBILITY=1 GDK_BACKEND=x11 XDG_SESSION_TYPE=x11 XDG_RUNTIME_DIR=/run/uq/xdg";

/** The container's main process. /run/uq is a tmpfs: what is in it is from this start. The screen has no TCP port,
 *  only a unix socket in there, for a viewer that comes through UniQlaw. */
const DESKTOP = `#!/bin/bash
set -eu
umask 022
export ${SESSION_ENV}
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
mkdir -p /tmp/.X11-unix 2>/dev/null || true
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
Xvnc :1 -geometry "$UQ_SIZE" -depth 24 -SecurityTypes None -rfbport -1 -rfbunixpath /run/uq/rfb.sock -rfbunixmode 0600 >/run/uq/xvnc.log 2>&1 &
for _ in $(seq 100); do [ -S /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
exec dbus-run-session -- bash -c '
  /usr/libexec/at-spi-bus-launcher --launch-immediately >/run/uq/atspi.log 2>&1 &
  gsettings set org.gnome.desktop.interface toolkit-accessibility true || true
  openbox >/run/uq/openbox.log 2>&1 &
  # Without a compositor GTK 4 reports its elements further from where they are: clicks on small ones miss.
  xcompmgr >/run/uq/xcompmgr.log 2>&1 &
  # What a person sees who looks: a wallpaper, and a bar with the apps and the open windows. Neither holds up the rest.
  feh --no-fehbg --bg-fill /usr/share/uq/wallpaper.png >/run/uq/feh.log 2>&1 &
  while sleep 0.5; do tint2 -c /usr/share/uq/tint2rc; done >/run/uq/tint2.log 2>&1 &
  echo "$DBUS_SESSION_BUS_ADDRESS" >/run/uq/bus.tmp && mv /run/uq/bus.tmp /run/uq/bus
  exec sleep infinity'
`;

/** Runs a command in the desktop's session (\`podman exec\` starts outside it), once the session is up. */
const SESSION = `#!/bin/bash
for _ in $(seq 150); do [ -s /run/uq/bus ] && break; sleep 0.1; done
[ -s /run/uq/bus ] || { echo "the desktop did not start:" >&2; tail -n 5 /run/uq/*.log >&2; exit 125; }
umask 022
export ${SESSION_ENV} DBUS_SESSION_BUS_ADDRESS="$(cat /run/uq/bus)"
exec "$@"
`;

/** 16:10 like the default size; the mark is the app's (packages/desktop/assets/uniqlaw.svg). */
const WALLPAPER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800">
  <defs>
    <linearGradient id="b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b2150"/><stop offset=".55" stop-color="#34409a"/><stop offset="1" stop-color="#6b84ff"/></linearGradient>
    <radialGradient id="g" cx=".82" cy=".12" r=".7"><stop offset="0" stop-color="#b79bff" stop-opacity=".55"/><stop offset="1" stop-color="#b79bff" stop-opacity="0"/></radialGradient>
    <radialGradient id="h" cx=".1" cy="1" r=".7"><stop offset="0" stop-color="#3cc8e0" stop-opacity=".4"/><stop offset="1" stop-color="#3cc8e0" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="1280" height="800" fill="url(#b)"/><rect width="1280" height="800" fill="url(#g)"/><rect width="1280" height="800" fill="url(#h)"/>
  <g transform="translate(580 300) scale(1.875)" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round">
    <rect x="4" y="4" width="56" height="56" rx="14" fill="#fff" fill-opacity=".14" stroke="none"/>
    <path d="M20 18v16a12 12 0 0 0 24 0V18M38 40l8 8"/>
  </g>
</svg>
`;

/** The bar: apps, open windows, clock. It keeps its height free of maximized windows. */
const BAR = `rounded = 0
border_width = 0
background_color = #10142e 78
border_color = #000000 0

rounded = 8
border_width = 0
background_color = #ffffff 10
border_color = #000000 0
background_color_hover = #ffffff 20

rounded = 8
border_width = 0
background_color = #ffffff 26
border_color = #000000 0

panel_items = LTC
panel_size = 100% 44
panel_position = bottom center horizontal
panel_padding = 8 4 8
panel_background_id = 1
panel_layer = top
panel_dock = 0
strut_policy = follow_size
wm_menu = 0

launcher_padding = 2 2 8
launcher_background_id = 0
launcher_icon_size = 30
launcher_icon_theme = Adwaita
launcher_tooltip = 1
launcher_item_app = /usr/share/applications/firefox-esr.desktop
launcher_item_app = /usr/share/uq/files.desktop
launcher_item_app = /usr/share/applications/xfce4-terminal.desktop
launcher_item_app = /usr/share/applications/org.xfce.mousepad.desktop

taskbar_mode = single_desktop
taskbar_padding = 6 0 6
taskbar_background_id = 0
taskbar_active_background_id = 0
task_text = 1
task_icon = 1
task_maximum_size = 190 34
task_padding = 8 4 6
task_font = sans 9
task_font_color = #ffffff 85
task_active_font_color = #ffffff 100
task_background_id = 2
task_active_background_id = 3
task_iconified_background_id = 2
mouse_left = toggle_iconify
mouse_middle = none
mouse_right = close

time1_format = %H:%M
time1_font = sans bold 10
time2_format = %Y-%m-%d
time2_font = sans 8
clock_font_color = #ffffff 100
clock_padding = 10 0
clock_background_id = 0

tooltip_show_timeout = 0.4
tooltip_padding = 8 5
tooltip_background_id = 1
tooltip_font_color = #ffffff 100
tooltip_font = sans 9
`;

/** pcmanfm's own entry names an icon the theme only has a gear for. */
const FILES = `[Desktop Entry]
Type=Application
Name=Files
Exec=pcmanfm
Icon=folder
`;

/** No welcome pages, no telemetry. */
const FIREFOX = JSON.stringify({ policies: { DisableTelemetry: true, DisableFirefoxStudies: true, DontCheckDefaultBrowser: true, OverrideFirstRunPage: "", OverridePostUpdatePage: "", SkipTermsOfUse: true,
  UserMessaging: { WhatsNew: false, ExtensionRecommendations: false, FeatureRecommendations: false, SkipOnboarding: true, MoreFromMozilla: false } } });

export const imageFiles = (packages: readonly string[], user: ImageUser): Record<string, string> => ({ Dockerfile: containerfile(packages, user), "uq-desktop": DESKTOP, "uq-session": SESSION, "policies.json": FIREFOX, "wallpaper.svg": WALLPAPER, tint2rc: BAR, "files.desktop": FILES });
