# C0 spike: computer nodes (2026-12-09)

Design: `docs/architecture.md` §18. Code: `spikes/computer/` (`Containerfile`, `entrypoint.sh`, `x.sh` runs a command in the desktop's session, `mcp-probe.sh`, `pipe/`). Host: Ubuntu 26.04, GNOME Wayland, podman 5.7.0 rootless (subuid 100000:65536), uid 1000.

## 1. Container desktop (podman `--userns=keep-id`) — mostly done

The driver was reached from the host via `podman exec`, which is now the design (2026-12-10: the container holds the desktop only, §18.3), so no provider runs inside it. Same-path mount checked (2026-12-10): a directory mounted at its host path; a file written by the host shell opened in mousepad launched via `podman exec` (its text read back through agent-desktop), and a file written in the container is uid 1000 on the host. Still to build: `desktop_exec` in the Guard.

Image: ubuntu 24.04 + tigervnc-standalone-server, openbox, dbus, at-spi2-core, sudo, nodejs/npm, `agent-desktop` 1.4.0 (npm), mousepad, gnome-calculator. Entrypoint: Xvnc `:1` (localhost only) → `dbus-run-session` → `at-spi-bus-launcher --launch-immediately` → openbox; the bus address is written to `/tmp/dbus.addr` for `podman exec`.

| check | result |
|---|---|
| uid in container | 1000 (keep-id), home on a named volume |
| file written to the mounted work dir | owned by 1000 on the host ✅ |
| file written with `sudo` to the work dir | owned by 100000 (subuid) on the host, as predicted → Guard must flag it |
| `sudo apt-get install cowsay` | works in the container; not on the host ✅ |
| `agent-desktop status` | accessibility `granted`, `platform: linux` ✅ (the session bus + AT-SPI launcher is enough) |
| `list-apps` / `list-windows` | both GTK apps, with window ids and bounds ✅ |
| ref actions (headless, semantic) | 7 + 8 = via refs, `get <ref> --property value` → `"15"` ✅ |
| physical click (`mouse-click --headed --xy`) on Xvnc (X11) | `physical_synthetic`, succeeded ✅ |
| screenshot `--screen 0` / `--app` | PNG 1280×800 / window size ✅ |
| a ref from an older snapshot, UI unchanged | still resolves and acts (refs are not invalidated by a newer snapshot) |
| a ref after an in-app change (calculator Basic → Programming) | `STALE_REF` (`retained_object_stale`) for both a removed and a still-shown button: the keypad was rebuilt ✅ |
| opening a menu without `--headed` | `POLICY_DENIED` (`focus_steal`, `opens_popup`); works with `--headed`; menu items appear under `--surface menu` (`popover` / `focused` unsupported on Linux) |
| restarting the same container after SIGKILL | Xvnc fails on a stale `/tmp/.X1-lock`; entrypoint now removes it; run with `--init` |
| a ref whose app exited | `STALE_REF`, `retry: safe`, `delivery: not_delivered` ✅ |
| successful click disposition | `delivered_unverified`, `retry: unsafe` (so a click is never auto-retried; matches §18.4's "no replay") |
| `podman stop` | SIGTERM ignored (dbus-run-session is PID 1) → SIGKILL after the timeout; the real image should run with `--init` (or tini) |
| zsh gotcha | `@$SID:e4` is read as a zsh modifier; write `@${SID}:e4` |

Snapshot sizes (bytes of JSON; ≈ tokens / 4):

| app | full | `-i` | `--skeleton` | refs |
|---|---|---|---|---|
| gnome-calculator | 7.9 KB | 5.5 KB | 7.9 KB | 36 |
| mousepad | 47.5 KB | 46.4 KB | 15.5 KB (79 refs) | 271 |

Menus dominate mousepad (≈ 12k tokens full). The worker prompt should prefer `-i`, `--skeleton` then `--root`, or `find`.

## 4. Provider side — done (claude, codex); others pending

- `agent-desktop mcp`: 75 tools, **44.5 KB of tool schemas (≈ 11k tokens)**, **no MCP annotations** (no `readOnlyHint`). So the Guard must (a) filter the tool list (drop `sandbox_*`, `skills_*` once injected, notifications, `trace_*`, `session_gc`, …) and (b) carry its own read/input descriptor. `desktop_screenshot` returns `text` + `image/png` content.
- Image tool results: **Claude Code** (`claude -p --model haiku`, only `desktop_screenshot` allowed) answered `7+8 = 15` from the image ✅. **Codex** (`codex exec`, `enabled_tools=["desktop_screenshot"]`, `default_tools_approval_mode="approve"`) answered `7 + 8 = 15` ✅ (≈ 43k tokens for the run). opencode / acp / pi: not yet tested.
- Claude Agent SDK 0.3.316 (the pinned version) has `spawnClaudeCodeProcess(options: SpawnOptions) => SpawnedProcess`: needs only stdin / stdout / kill / exit events, so a node pipe fits.
- `agent-desktop sandbox`: providers list only `macos` ("not available on this platform yet"), so it does not overlap with §18.3 on Linux.

## 3. Detachable pipe — stand-in child only

`spikes/computer/pipe/`: `node.ts` (WebSocket; one child; stdout journaled with `seq`; `attach{from}` replays then goes live; `stdin{cseq}` applied once), `child.ts` (ticks every 100 ms for 3 s, acks stdin lines, exits 7), `test.ts` (drops the link at seq 9, writes stdin while detached, reconnects after 1.2 s).

Result: 30/30 ticks, journal seq contiguous, 35 entries received exactly once, stdin `a b c d` each applied once (b, c written while detached), exit code 7 delivered. The child never noticed the drop.

Since nodes became satellites (2026-12-10, §18.4) this mechanism is the node's outbox, not provider stdio, and Claude Code's MCP stays on the node. Not yet: a real Claude Code worker on a node with a cut longer than 60 s (node-local tools keep working, relayed tools return `link_down`); local approval prompt while detached; journal bound / persistence across a node restart.

## 2. User's desktop (GNOME Wayland): isolated stand-in done, the real session not tested

The user asked not to touch their desktop (2026-12-10). Stand-in: `spikes/computer/wayland/`, a container with the host's own versions (Ubuntu 26.04, GNOME Shell 50.1) running `gnome-shell --headless --wayland --virtual-monitor 1280x800`, its own session bus and a private stand-in for the system bus. Nothing from the host session is passed in: no Wayland socket, no session bus, no `/run/user`, no `/dev/uinput`, `--network none`. The real session's portal consent, its other apps and the GNOME extensions installed there remain untested (C5).

agent-desktop 1.4.0:

| check | result |
|---|---|
| `status`, `list-apps` | Calculator found through AT-SPI |
| semantic ref clicks (7 + 8 =) | ✅ `15` in the history; same refs, `retry: unsafe` |
| window screenshot | `PLATFORM_NOT_SUPPORTED` ("a single window cannot be captured on a Wayland session") |
| screen screenshot (`--screen 0`) | timed out waiting on the portal (`xdg-desktop-portal-gtk` was the backend running): `TIMEOUT` after 30 s; the tool guesses a consent dialog (`dialog_may_be_open`) and says "do not retry automatically" |
| `press` without a target | `POLICY_DENIED` |
| `press --headed` | accepted through Mutter `RemoteDesktop` (`physical_synthetic`, `delivered_unverified`), no consent asked, but **no effect observed**: `4`, `2` left the calculator field empty, since the window was not focused |
| `focus-window --headed` | `ACTION_NOT_SUPPORTED`: "a Wayland session lets no client activate another client's window" |
| `press --app` | refused: the app's active window could not be confirmed on Wayland |
| `mouse-click --headed` | `ACTION_NOT_SUPPORTED` (no physical pointer through the compositor on Wayland) |

Cua Driver 0.73.7 (`CUA_DRIVER_RS_ENABLE_WAYLAND=1`, `CUA_DRIVER_PERMISSION_MODE=standard`, binary release):

| check | result |
|---|---|
| `tools/list` | 66 tools, **all with MCP annotations** (21 read-only), but 235 KB of schemas (≈ 59k tokens) |
| `doctor` | warns that `list_windows` / `get_window_state` need XWayland; they worked anyway (AT-SPI) |
| telemetry | **on by default** ("content-free product telemetry"); the container had no network. The node must start it with telemetry off |
| `get_window_state` (AX) | ✅ 38 elements, tokens `s<N>:<row>`; a new read invalidates the previous snapshot's tokens |
| `click` by `element_token` (8 + 7 =) | ✅ the calculator showed `78+7 = 85` (the `7` left from the agent-desktop run) |
| read again in the same MCP session right after | still showed the pre-click field (`78+`) with an unchanged `ui_tree_revision`; a fresh session read `85`. Seen once; the worker prompt should re-read before trusting a result |
| window screenshot | `surface_identity_unproven`: on GNOME it needs the WinRects Shell helper (not installed here), which Cua's `LINUX.md` says supports GNOME Shell 45–49 only (the host runs 50.1) |
| pixel click | background unavailable; needs `delivery_mode: "foreground"` (portal / libei, consent) |

So on a GNOME 50 desktop both drivers act **semantically only** (AT-SPI): no window screenshot, no background pointer input, and keys only reach whichever window the user has focused. Whether a portal grant gives screenshots and foreground input was not tested. Cua Driver's GNOME helper is an extension installed into the user's Shell; per its docs it does not support 50 and should not be installed.

Not covered by the stand-in: XWayland apps (it ran `--no-x11`; Cua's `doctor` ties its X11 path to XWayland), the portal consent flow, the real session's apps and extensions.

## Changes for §18

- Guard: tool-list filter + per-driver descriptor are required (agent-desktop: no annotations, 11k tokens of schemas; Cua Driver: annotated, but ≈ 59k tokens of schemas).
- Cua Driver is started with telemetry off.
- User's desktop on GNOME 50: semantic actions only by default; screenshots and pointer input only after a portal grant.
- `toolResultImages`: true for claude (CLI) and codex; still to measure for opencode / acp / pi.
- Worker prompt: snapshot strategy (`-i`, `--skeleton`, `--root`, `find`) to keep tokens down.
