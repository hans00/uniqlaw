#!/usr/bin/env bun
// `uniqlaw-desktop [--project DIR] [--background]`: the desktop app of this computer's UniQlaw node (docs §18.6d).
// It stays running (tray icon; start at login is an XDG autostart entry, no service manager) and runs the node
// daemon itself (resident.ts); the window is its own process (window.ts, which runs the Slint window in packages/desktop/window). Without --project: the current
// directory when it is a UniQlaw project, else the default node project (launch.ts). A second launch opens the
// window of the running app. Internal modes: `--window` (the window), `--daemon` (the node daemon).
import { runForever, selfCommand } from "@uniqlaw/daemon";
import { projectDirOf } from "./launch.ts";
import { claimResident, Resident } from "./resident.ts";

const argv = process.argv;
const projectDir = projectDirOf(argv, process.cwd());
if (argv.includes("--daemon")) await runForever(projectDir);
else if (argv.includes("--window")) await import("./window.ts");
else {
  const background = argv.includes("--background");
  // One app per project: a second launch opens (or raises) the running app's window and exits.
  const running = claimResident(projectDir);
  if (running) {
    if (!background) process.kill(running, "SIGUSR1");
    process.exit(0);
  }
  const pollMs = Number(process.env.UNIQLAW_DESKTOP_POLL_MS);
  await new Resident({ projectDir, self: selfCommand(import.meta.path), background, ...(pollMs ? { pollMs } : {}) }).start();
}
