// `uniqlaw service`: per-user service files (systemd user unit / launchd LaunchAgent) and the commands that load them.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildService, installService, uninstallService, controlService, type Run } from "../src/service.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uq-svc-")); dirs.push(d); return d; };
const inputs = (home: string, platform: NodeJS.Platform, projectDir = "/home/u/my claw 100%") => ({
  projectDir, instanceId: "abc123", cli: ["/opt/bun/bin/bun", "/opt/uniqlaw/packages/cli/src/main.ts"],
  path: "/opt/bun/bin:/usr/bin:/opt/bun/bin:/bin", platform, home, xdgConfigHome: "" });
const fakeRun = () => { const calls: string[][] = []; const run: Run = async (a) => { calls.push(a); return { code: 0, out: a[0] === "loginctl" ? "Linger=no" : "" }; }; return { calls, run }; };

test("systemd unit: exit-mode restart, tmux survives stop, env file sourced, quoting of spaces / % / $", () => {
  const s = buildService(inputs("/home/u", "linux"));
  expect(s.name).toBe("uniqlaw-abc123.service");
  expect(s.file).toBe("/home/u/.config/systemd/user/uniqlaw-abc123.service");
  const c = s.content;
  expect(c).toContain("Environment=UNIQLAW_RESTART_MODE=exit");
  expect(c).toContain("Restart=on-failure\nSuccessExitStatus=75\nRestartForceExitStatus=75");
  expect(c).toContain("KillMode=process");
  expect(c).toContain("WantedBy=default.target");
  expect(c).toContain("WorkingDirectory=/home/u/my claw 100%%\n"); // not quoted: systemd rejects quotes here
  expect(c).toContain('Environment="PATH=/opt/bun/bin:/usr/bin:/bin"'); // de-duplicated
  const exec = c.split("\n").find((l) => l.startsWith("ExecStart="))!;
  expect(exec).toContain('f=$$1; shift;'); // $ escaped from systemd's own expansion
  expect(exec).toContain('"/home/u/my claw 100%%/.uniqlaw/service.env" "/opt/bun/bin/bun" "/opt/uniqlaw/packages/cli/src/main.ts" "run" "--project" "/home/u/my claw 100%%"');
});

test("launchd plist: label, args, restart on non-zero exit only, process group abandoned, XML-escaped", () => {
  const s = buildService(inputs("/Users/u", "darwin", "/Users/u/a&b"));
  expect(s.name).toBe("dev.uniqlaw.abc123");
  expect(s.file).toBe("/Users/u/Library/LaunchAgents/dev.uniqlaw.abc123.plist");
  const c = s.content;
  expect(c).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  expect(c).toContain("<key>RunAtLoad</key><true/>");
  expect(c).toContain("<key>AbandonProcessGroup</key><true/>");
  expect(c).toContain("<key>UNIQLAW_RESTART_MODE</key><string>exit</string>");
  expect(c).toContain("<string>/Users/u/a&amp;b/.uniqlaw/service.env</string>");
  expect(c).toContain("<string>f=$1; shift; if [ -f &quot;$f&quot; ]");
  expect(c).not.toContain("a&b");
});

test("unsupported platform is refused", () => {
  expect(() => buildService(inputs("/x", "win32"))).toThrow(/Linux \(systemd\) and macOS \(launchd\)/);
});

test("the wrapper sources the env file only when it exists, then execs the command", async () => {
  const d = tmp();
  const s = buildService(inputs(d, "darwin", d));
  const argv = [...s.content.matchAll(/^    <string>(.*)<\/string>$/gm)].map((m) => m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  const wrapper = argv.slice(0, 5); // sh -c WRAPPER sh envFile
  const run = async () => { const p = Bun.spawn([...wrapper, "/bin/sh", "-c", 'printf %s "$UQ_W"'], { stdout: "pipe" }); return (await new Response(p.stdout).text()); };
  expect(await run()).toBe("");
  await Bun.write(join(d, ".uniqlaw", "service.env"), "UQ_W='from file'\n");
  expect(await run()).toBe("from file");
});

test("systemd install / control / uninstall commands; linger hint", async () => {
  const home = tmp();
  const s = buildService({ ...inputs(home, "linux"), xdgConfigHome: join(home, "cfg") });
  const { calls, run } = fakeRun();
  const notes = await installService(s, run);
  expect(readFileSync(s.file, "utf8")).toBe(s.content);
  expect(calls.slice(0, 3)).toEqual([["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", s.name], ["systemctl", "--user", "restart", s.name]]);
  expect(notes.join()).toContain("loginctl enable-linger");
  await controlService(s, "stop", run);
  expect(calls.at(-1)).toEqual(["systemctl", "--user", "stop", s.name]);
  expect(await uninstallService(s, run)).toBe(true);
  expect(existsSync(s.file)).toBe(false);
  expect(calls).toContainEqual(["systemctl", "--user", "disable", "--now", s.name]);
  expect(await uninstallService(s, run)).toBe(false);
});

test("launchd install bootstraps into the user's GUI domain; reinstall boots the old one out first", async () => {
  const home = tmp();
  const s = buildService(inputs(home, "darwin"));
  const { calls, run } = fakeRun();
  await installService(s, run);
  const uid = process.getuid!();
  expect(calls[0]).toEqual(["launchctl", "bootstrap", `gui/${uid}`, s.file]);
  calls.length = 0;
  await installService(s, run);
  expect(calls[0]).toEqual(["launchctl", "bootout", `gui/${uid}/${s.name}`]);
  await controlService(s, "start", run);
  expect(calls.at(-1)).toEqual(["launchctl", "kickstart", `gui/${uid}/${s.name}`]);
});

test("a failing service manager command is reported", async () => {
  const home = tmp();
  const s = buildService({ ...inputs(home, "linux"), xdgConfigHome: join(home, "cfg") });
  await expect(installService(s, async () => ({ code: 1, out: "Failed to connect to bus" }))).rejects.toThrow(/daemon-reload failed \(1\): Failed to connect to bus/);
});

test("doctor warns when service.env is readable by other users", async () => {
  const { runDoctor } = await import("../src/doctor.ts");
  const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
  const d = tmp();
  mkdirSync(join(d, ".uniqlaw"), { recursive: true });
  writeFileSync(join(d, ".uniqlaw", "settings.json"), JSON.stringify({ profiles: { main: { provider: "pi" } } }));
  writeFileSync(join(d, ".uniqlaw", "service.env"), "X=1\n");
  chmodSync(join(d, ".uniqlaw", "service.env"), 0o644);
  const text = () => runDoctor(d, { which: () => "/usr/bin/x", portFree: () => true }).then((c) => c.map((x) => x.message).join("\n"));
  expect(await text()).toContain("service.env is readable by other users");
  chmodSync(join(d, ".uniqlaw", "service.env"), 0o600);
  expect(await text()).not.toContain("service.env");
});
