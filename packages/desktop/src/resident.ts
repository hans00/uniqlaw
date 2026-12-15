// The resident part of the desktop app (docs §18.6d): one process per node project that stays running (tray icon,
// started at login by an XDG autostart entry), runs the node daemon as its child and opens the window as another
// child. No service manager: the app is the supervisor. GPUIX ends its process when its window closes, so the
// window is a separate process; closing it leaves this one (and the daemon) running. Signals from other processes
// of the app: SIGUSR1 opens the window (a second launch), SIGUSR2 starts the daemon (the window's Start button).
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { isAlive, nodeSettingsPath, readRuntime, stateDirOf } from "@uniqlaw/daemon";
import { locateNode } from "./client.ts";
import { connection, linkLabel } from "./model.ts";
import { Tray } from "./tray.ts";

/** Exit code of a daemon that wants to be started again (`UNIQLAW_RESTART_MODE=exit`). */
const RESTART_EXIT = 75;
const MAX_BACKOFF_MS = 60_000;

export const residentLockOf = (projectDir: string) => join(stateDirOf(projectDir), "desktop.pid");

/** The resident app of this project, if one runs (pid from its lock, checked to be this app, not a reused pid). */
export function runningResident(projectDir: string): number | undefined {
  try {
    const pid = Number(readFileSync(residentLockOf(projectDir), "utf8").trim());
    if (!pid || pid === process.pid || !isAlive(pid)) return undefined;
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return cmd.includes(projectDir) && !cmd.includes("--window") && !cmd.includes("--daemon") ? pid : undefined;
  } catch { return undefined; }
}

export interface ResidentOptions {
  projectDir: string;
  /** How to run this app again (its binary, or bun + main.tsx). */
  self: string[];
  background: boolean;
  pollMs?: number;
  log?: (s: string) => void;
}

/** The window's environment. On Wayland GPUI draws no title bar of its own and GNOME draws none for it (no server-side
 *  decorations there), so the window could not be moved, minimized or closed: it runs on XWayland instead when there
 *  is one, where the window manager adds its usual title bar. UNIQLAW_DESKTOP_WAYLAND=1 keeps it on Wayland. */
export function windowEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.UNIQLAW_DESKTOP_WAYLAND === "1" || !env.DISPLAY || !env.WAYLAND_DISPLAY) return { ...env };
  const { WAYLAND_DISPLAY: _, ...rest } = env;
  return rest;
}

export class Resident {
  private daemon?: Subprocess;
  private window?: Subprocess;
  private wantDaemon = true;
  private backoffMs = 0;
  private respawnAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private tray?: Tray;
  private avatarHash = "";
  private quitting = false;
  constructor(private readonly o: ResidentOptions) {}
  private log(s: string) { (this.o.log ?? ((x) => console.error(x)))(`uniqlaw-desktop: ${s}`); }

  async start() {
    mkdirSync(stateDirOf(this.o.projectDir), { recursive: true });
    writeFileSync(residentLockOf(this.o.projectDir), String(process.pid));
    process.on("SIGUSR1", () => this.openWindow());
    process.on("SIGUSR2", () => { this.wantDaemon = true; this.backoffMs = 0; this.respawnAt = 0; this.supervise(); });
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void this.quit());
    this.supervise();
    this.timer = setInterval(() => { this.supervise(); void this.syncTray(); }, this.o.pollMs ?? 1500);
    if (!this.o.background) this.openWindow();
    if (process.env.UNIQLAW_DESKTOP_TRAY !== "0") {
      this.tray = await Tray.start({
        toggle: () => void this.client().then((c) => c?.status().then((s) => c.setAccess(s.access === "disconnected" ? "connect" : "disconnect"))).catch(() => {}),
        stopAll: () => this.openWindow(["--ask", "kill"]),
        open: () => this.openWindow(),
        quit: () => void this.quit(),
      }, { log: (s) => this.log(s) });
    }
  }

  private async client() { try { return await locateNode(this.o.projectDir); } catch { return undefined; } }

  private async syncTray() {
    if (!this.tray) return;
    const c = await this.client();
    try {
      if (!c) throw new Error(existsSync(nodeSettingsPath(this.o.projectDir)) ? "not running" : "not set up");
      const s = await c.status();
      // Paired with several main agents: all their names (the icon stays the first one's).
      const agent = s.links && s.links.length > 1 ? s.links.map(linkLabel).join(" · ") : s.identity?.name;
      this.tray.update({ connection: connection(s), ...(s.computer ? { computer: s.computer } : {}), ...(agent ? { agent } : {}),
        approvals: s.approvals.length, workers: s.workers.length });
      // The main agent's avatar as the icon; fetched again only when it changed.
      const avatar = s.identity?.avatar ?? "";
      if (avatar !== this.avatarHash) {
        this.avatarHash = avatar;
        this.tray.setAvatar(avatar ? await c.avatar().catch(() => undefined) : undefined);
      }
    } catch (e) { this.tray.update({ connection: connection(undefined, String(e)), approvals: 0, workers: 0 }); }
  }

  /** Keep the daemon running: once the project is set up, unless one already runs for it (the CLI, a service) or
   *  it was stopped on purpose (exit 0: `uniqlaw stop`; the window's Start button asks again). */
  private supervise() {
    if (this.quitting || this.daemon || !this.wantDaemon || Date.now() < this.respawnAt) return;
    if (!existsSync(nodeSettingsPath(this.o.projectDir))) return;
    const rt = readRuntime(this.o.projectDir);
    if (rt && isAlive(rt.pid)) return;
    const logs = join(stateDirOf(this.o.projectDir), "logs");
    mkdirSync(logs, { recursive: true });
    const out = openSync(join(logs, "stdout.log"), "a");
    const p = Bun.spawn([...this.o.self, "--daemon", "--project", this.o.projectDir], {
      stdio: ["ignore", out, out], env: { ...process.env, UNIQLAW_RESTART_MODE: "exit" },
    });
    this.daemon = p;
    this.log(`node daemon started (pid ${p.pid})`);
    void p.exited.then((code) => {
      if (this.daemon === p) this.daemon = undefined;
      if (this.quitting) return;
      if (code === RESTART_EXIT) { this.backoffMs = 0; this.log("node daemon restarting"); }
      else if (code === 0) { this.wantDaemon = false; this.log("node daemon stopped"); }
      else {
        this.backoffMs = Math.min(Math.max(this.backoffMs * 2, 2000), MAX_BACKOFF_MS);
        this.respawnAt = Date.now() + this.backoffMs;
        this.log(`node daemon exited with ${code}; starting it again in ${this.backoffMs / 1000}s`);
      }
      this.supervise();
    });
  }

  /** The window: brought to the front when it is open, else opened. */
  openWindow(extra: string[] = []) {
    if (this.quitting) return;
    if (this.window) {
      try { process.kill(this.window.pid, extra.includes("kill") ? "SIGUSR2" : "SIGUSR1"); } catch { /* exiting */ }
      return;
    }
    const w = Bun.spawn([...this.o.self, "--window", "--project", this.o.projectDir, ...extra], {
      // stdin / stdout too: GPUIX automation (tests) talks to the window over them; this process never writes to stdout.
      stdio: ["inherit", "inherit", "inherit"], env: { ...windowEnv(process.env), UNIQLAW_DESKTOP_RESIDENT: String(process.pid) },
    });
    this.window = w;
    void w.exited.then(() => { if (this.window === w) this.window = undefined; });
  }

  /** Quit (tray): the window closes and the daemon this app started stops (its workers' tmux sessions stay). */
  async quit() {
    if (this.quitting) return;
    this.quitting = true;
    clearInterval(this.timer);
    try { this.window?.kill("SIGTERM"); } catch { /* gone */ }
    const d = this.daemon;
    if (d) {
      d.kill("SIGTERM");
      await Promise.race([d.exited, Bun.sleep(15_000)]);
      if (d.exitCode === null) d.kill("SIGKILL");
    }
    this.tray?.close();
    rmSync(residentLockOf(this.o.projectDir), { force: true });
    process.exit(0);
  }
}
