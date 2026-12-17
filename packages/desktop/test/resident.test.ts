// The resident app without a window or tray (--background, UNIQLAW_DESKTOP_TRAY=0): it supervises the node daemon.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isAlive, readRuntime, writeNodeProject } from "@uniqlaw/daemon";
import { autostartEnabled, autostartEntry, autostartFile, execArg, setAutostart } from "../src/autostart.ts";
import { claimResident, residentLockOf, runningResident } from "../src/resident.ts";

const tmp = mkdtempSync(join(tmpdir(), "uq-desktop-resident-"));
const kills: number[] = [];
afterAll(() => {
  for (const pid of kills) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  rmSync(tmp, { recursive: true, force: true });
});
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const waitFor = async (cond: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await Bun.sleep(100); }
};

test("autostart: an XDG autostart entry that starts the app in the background", () => {
  const env = { XDG_CONFIG_HOME: join(tmp, "cfg") };
  expect(autostartFile(env)).toBe(join(tmp, "cfg", "autostart", "uniqlaw-desktop.desktop"));
  expect(execArg("/usr/bin/uniqlaw-desktop")).toBe("/usr/bin/uniqlaw-desktop");
  expect(execArg("/home/a b/x")).toBe('"/home/a b/x"');
  expect(execArg('/p/$x"\\%')).toBe('"/p/\\\\$x\\\\"\\\\\\\\%%"');
  expect(autostartEntry(["/usr/bin/uniqlaw-desktop"], "/home/u/n")).toContain("Exec=/usr/bin/uniqlaw-desktop --project /home/u/n --background\n");
  expect(autostartEnabled(env)).toBe(false);
  setAutostart(true, ["/usr/bin/uniqlaw-desktop"], "/home/u/n", env);
  expect(autostartEnabled(env)).toBe(true);
  expect(readFileSync(autostartFile(env), "utf8")).toStartWith("[Desktop Entry]\nType=Application\n");
  setAutostart(false, [], "", env);
  expect(autostartEnabled(env)).toBe(false);
});

test("resident: runs the node daemon, starts it again after a crash, leaves it stopped after `uniqlaw stop`, quits with it", async () => {
  const dir = join(tmp, "node");
  writeNodeProject(dir, { roots: ["~"], agents: ["claude"] }, tmp);
  const env = { ...process.env, UNIQLAW_DESKTOP_TRAY: "0", UNIQLAW_DESKTOP_POLL_MS: "200", XDG_STATE_HOME: join(tmp, "state") };
  const app = Bun.spawn([process.execPath, MAIN, "--project", dir, "--background"], { env, stdio: ["ignore", "ignore", "pipe"] });
  kills.push(app.pid);
  const daemonPid = () => { const rt = readRuntime(dir); return rt && isAlive(rt.pid) ? rt.pid : undefined; };
  await waitFor(() => !!daemonPid(), 15_000, "daemon up");
  const first = daemonPid()!;
  kills.push(first);
  expect(runningResident(dir)).toBe(app.pid);
  // A second launch hands over to the running app and exits.
  const second = Bun.spawn([process.execPath, MAIN, "--project", dir, "--background"], { env, stdio: ["ignore", "ignore", "ignore"] });
  expect(await second.exited).toBe(0);
  // Crashed: started again (after a short backoff).
  process.kill(first, "SIGKILL");
  await waitFor(() => !!daemonPid() && daemonPid() !== first, 15_000, "daemon restarted");
  const again = daemonPid()!;
  kills.push(again);
  // Stopped on purpose (`uniqlaw stop` sends SIGTERM, exit 0): it stays stopped until Start (SIGUSR2, the window's button).
  process.kill(again, "SIGTERM");
  await waitFor(() => !isAlive(again), 15_000, "stopped");
  await Bun.sleep(1000);
  expect(daemonPid()).toBeUndefined();
  process.kill(app.pid, "SIGUSR2");
  await waitFor(() => !!daemonPid(), 15_000, "started again");
  const last = daemonPid()!;
  kills.push(last);
  // Quit: the daemon it runs stops with it.
  process.kill(app.pid, "SIGTERM");
  expect(await app.exited).toBe(0);
  expect(isAlive(last)).toBe(false);
  expect(existsSync(residentLockOf(dir))).toBe(false);
}, 90_000);

test("one app per project: of apps started at once one stays; a lock left by another program is taken over", async () => {
  const dir = join(tmp, "once");
  writeNodeProject(dir, { roots: ["~"], agents: ["claude"] }, tmp);
  const lock = residentLockOf(dir);
  mkdirSync(dirname(lock), { recursive: true });
  // The lock names a live program that isn't the app: not a running app; claiming takes the lock over.
  const other = Bun.spawn(["sleep", "30"]);
  writeFileSync(lock, String(other.pid));
  expect(runningResident(dir)).toBeUndefined();
  expect(claimResident(dir)).toBeUndefined();
  expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  other.kill();
  rmSync(lock);
  // Three launches at the same moment (a double click, the taskbar's New Window): one app.
  const env = { ...process.env, UNIQLAW_DESKTOP_TRAY: "0", UNIQLAW_DESKTOP_POLL_MS: "200", XDG_STATE_HOME: join(tmp, "state-once") };
  const apps = [0, 1, 2].map(() => Bun.spawn([process.execPath, MAIN, "--project", dir, "--background"], { env, stdio: ["ignore", "ignore", "ignore"] }));
  for (const a of apps) kills.push(a.pid);
  await waitFor(() => apps.filter((a) => a.exitCode === null).length === 1, 15_000, "one app left");
  const left = apps.find((a) => a.exitCode === null)!;
  expect(apps.filter((a) => a !== left).map((a) => a.exitCode)).toEqual([0, 0]);
  expect(runningResident(dir)).toBe(left.pid);
  const rt = () => readRuntime(dir);
  await waitFor(() => !!rt() && isAlive(rt()!.pid), 15_000, "daemon up");
  kills.push(rt()!.pid);
  process.kill(left.pid, "SIGTERM");
  expect(await left.exited).toBe(0);
}, 60_000);
