// The resident part of the desktop app (docs §18.6d): one process per node project that stays running (tray icon,
// started at login by an XDG autostart entry), runs the node daemon as its child and opens the window as another
// child. No service manager: the app is the supervisor. GPUIX ends its process when its window closes, so the
// window is a separate process; closing it leaves this one (and the daemon) running. Signals from other processes
// of the app: SIGUSR1 opens the window (a second launch), SIGUSR2 starts the daemon (the window's Start button).
import { existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import { isAlive, nodeSettingsPath, readRuntime, stateDirOf } from "@uniqlaw/daemon";
import { locateNode, type NodeClient, type NodeStatus } from "./client.ts";
import { installAppImageEntry } from "./desktop-entry.ts";
import { resolveLang, systemLang } from "./i18n.ts";
import { connection, linkLabel } from "./model.ts";
import { prefsFileOf, readPrefs } from "./prefs.ts";
import { Tray, type TrayApp } from "./tray.ts";
import { askOpenApp } from "./app-open.ts";

/** Exit code of a daemon that wants to be started again (`UNIQLAW_RESTART_MODE=exit`). */
const RESTART_EXIT = 75;
const MAX_BACKOFF_MS = 60_000;
/** How often the main daemons are asked for their pinned apps (the tray's menu). */
const PINNED_EVERY_MS = 10_000;

export const residentLockOf = (projectDir: string) => join(stateDirOf(projectDir), "desktop.pid");

/** Whether a live process is this app's resident part (not a reused pid, not its window or daemon). Its command
 * is the app's binary or main.ts; it needn't name the project (an AppImage launch has no arguments), the lock is
 * the project's own. Without /proc (not Linux), a live pid is taken as the app. */
function isResident(pid: number): boolean {
  if (!isAlive(pid)) return false;
  if (!existsSync("/proc/self/cmdline")) return true;
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    if (cmd.includes("--window") || cmd.includes("--daemon")) return false;
    return cmd.some((a) => /(^|\/)uniqlaw-desktop$/.test(a) || /(^|\/)main\.ts$/.test(a));
  } catch { return false; }
}

const lockPid = (projectDir: string) => { try { return Number(readFileSync(residentLockOf(projectDir), "utf8").trim()) || 0; } catch { return 0; } };

/** The resident app of this project, if one runs (pid from its lock, checked to be this app). */
export function runningResident(projectDir: string): number | undefined {
  const pid = lockPid(projectDir);
  return pid && pid !== process.pid && isResident(pid) ? pid : undefined;
}

/** Takes this project's resident lock; or, when a resident app holds it, returns that app's pid. The lock is made
 * by a hard link of a file already holding this pid, so of two apps started at once (a double click, the
 * taskbar's "New Window") only one gets it; a lock left by an app that is gone is taken over. */
export function claimResident(projectDir: string): number | undefined {
  const lock = residentLockOf(projectDir);
  mkdirSync(dirname(lock), { recursive: true });
  const mine = `${lock}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    for (let i = 0; i < 5; i++) {
      try { linkSync(mine, lock); return undefined; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      const holder = lockPid(projectDir);
      if (holder && holder !== process.pid && isResident(holder)) return holder;
      // Stale: removed only while it still names the app that is gone (another app may have just taken it).
      if (lockPid(projectDir) === holder) rmSync(lock, { force: true });
    }
    return runningResident(projectDir);
  } finally { rmSync(mine, { force: true }); }
}

export interface ResidentOptions {
  projectDir: string;
  /** How to run this app again (its binary, or bun + main.ts). */
  self: string[];
  background: boolean;
  pollMs?: number;
  log?: (s: string) => void;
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
    // Run from an AppImage: a menu entry and icon of its own, so the taskbar shows the app's icon.
    try { installAppImageEntry(); } catch (e) { this.log(`desktop entry not written: ${e instanceof Error ? e.message : e}`); }
    if (process.env.UNIQLAW_DESKTOP_TRAY !== "0") {
      this.tray = await Tray.start({
        toggle: () => void this.client().then((c) => c?.status().then((s) => c.setAccess(s.access === "disconnected" ? "connect" : "disconnect"))).catch(() => {}),
        stopAll: () => this.openWindow(["--ask", "kill"]),
        computerUse: () => void this.toggleComputerUse(),
        open: () => this.openWindow(),
        quit: () => void this.quit(),
        // The window reads which app is meant (app-open.ts); opened or raised, it shows it.
        openApp: (id, link) => { try { askOpenApp(stateDirOf(this.o.projectDir), { app: id, link }); } catch (e) { this.log(`open app: ${e instanceof Error ? e.message : e}`); } this.openWindow(); },
      }, { log: (s) => this.log(s) });
    }
  }

  /** The main agents' pinned apps, for the menu: asked for now and then (the main daemon is asked over the link). */
  private pinned: TrayApp[] = [];
  private pinnedAt = 0;
  private async pinnedApps(c: NodeClient, s: NodeStatus): Promise<TrayApp[]> {
    if (Date.now() - this.pinnedAt < PINNED_EVERY_MS) return this.pinned;
    this.pinnedAt = Date.now();
    const links = s.links?.length ? s.links : s.paired === false ? [] : [{ id: "", linked: s.linked }];
    const out: TrayApp[] = [];
    for (const l of links) {
      // A link that is down, or a main daemon without apps: what was known of it stays.
      const r = l.linked ? await c.apps(l.id).catch(() => undefined) : undefined;
      // Several agents: the menu says whose app each is.
      const of = s.links && s.links.length > 1 ? s.links.find((x) => x.id === l.id) : undefined, whose = of ? linkLabel(of) : undefined;
      // The order is the window's: agent after agent, each one's pinned apps as its daemon orders them.
      if (r) out.push(...r.apps.filter((a) => a.pinned).map((a) => ({ id: a.id, name: a.name, link: l.id, ...(whose ? { agent: whose } : {}) })));
      else out.push(...this.pinned.filter((a) => a.link === l.id).map(({ off: _, ...a }) => ({ ...a, ...(l.linked ? {} : { off: true }) })));
    }
    return (this.pinned = out);
  }

  /** What the menu showed when it was clicked. */
  private computerUse?: "on" | "halted";
  private async toggleComputerUse() {
    await (await this.client())?.controlComputerUse(this.computerUse === "halted" ? "resume" : "halt").catch((e) => this.log(`computer use: ${e instanceof Error ? e.message : e}`));
    await this.syncTray();
  }

  private async client() { try { return await locateNode(this.o.projectDir); } catch { return undefined; } }

  private async syncTray() {
    if (!this.tray) return;
    // The window keeps the language setting; read on every poll, so a change there reaches the menu.
    const lang = resolveLang(readPrefs(prefsFileOf(this.o.projectDir)).lang, systemLang());
    const c = await this.client();
    try {
      if (!c) throw new Error(existsSync(nodeSettingsPath(this.o.projectDir)) ? "not running" : "not set up");
      const [s, computerUse] = await Promise.all([c.status(), c.computerUse()]);
      this.computerUse = computerUse;
      // Paired with several main agents: all their names (the icon stays the first one's).
      const agent = s.links && s.links.length > 1 ? s.links.map(linkLabel).join(" · ") : s.identity?.name;
      const apps = await this.pinnedApps(c, s);
      this.tray.update({ lang, connection: connection(s), ...(s.computer ? { computer: s.computer } : {}), ...(agent ? { agent } : {}), ...(computerUse ? { computerUse } : {}),
        approvals: s.approvals.length, workers: s.workers.length, ...(apps.length ? { apps } : {}) });
      // The main agent's avatar as the icon; fetched again only when it changed.
      const avatar = s.identity?.avatar ?? "";
      if (avatar !== this.avatarHash) {
        this.avatarHash = avatar;
        this.tray.setAvatar(avatar ? await c.avatar().catch(() => undefined) : undefined);
      }
    } catch (e) { this.tray.update({ lang, connection: connection(undefined, String(e)), approvals: 0, workers: 0 }); }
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
      stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, UNIQLAW_DESKTOP_RESIDENT: String(process.pid) },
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
