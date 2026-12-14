// The window of the desktop app (`--window`, opened by the resident app, resident.ts): first-run setup, Start,
// pairing, and the app itself. It talks to the node daemon through its loopback API. Closing it ends only this
// process. SIGUSR1 brings it to the front, SIGUSR2 asks to stop everything (both from the tray).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { useMemo, useState } from "react";
import { render } from "@gpuix/react";
import { detectNodeAgents, isAlive, nodeSettingsPath, parseRoots, selfCommand, writeNodeProject } from "@uniqlaw/daemon";
import { App, SetupView, Unavailable, type AppRequest, type AtLogin } from "./app.tsx";
import { autostartEnabled, setAutostart } from "./autostart.ts";
import { locateNode, type NodeClient } from "./client.ts";
import { projectDirOf, startNodeDaemon } from "./launch.ts";
import { runningResident } from "./resident.ts";

const projectDir = projectDirOf(process.argv, process.cwd());
const pollMs = Number(process.env.UNIQLAW_DESKTOP_POLL_MS) || 1500;
const requests = new EventTarget();
const ask = (detail: AppRequest) => requests.dispatchEvent(new CustomEvent("request", { detail }));
const locate = () => locateNode(projectDir).then((client) => ({ client }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
const residentPid = Number(process.env.UNIQLAW_DESKTOP_RESIDENT) || undefined;
/** The app's own command, for the autostart entry (the resident app, not this window). In an AppImage, the image
 *  file itself: the binary runs from a mount point that changes with every start. */
const self = process.env.APPIMAGE ? [process.env.APPIMAGE] : selfCommand(process.argv[1]);

/** The resident app starts the daemon (it supervises it); without one (a window started by hand), `uniqlaw start`. */
async function startDaemon() {
  const pid = residentPid && isAlive(residentPid) ? residentPid : runningResident(projectDir);
  if (pid) process.kill(pid, "SIGUSR2");
  else await startNodeDaemon(projectDir);
}

async function startAndLocate(): Promise<NodeClient> {
  await startDaemon();
  for (let i = 0; ; i++) {
    const r = await locate();
    if ("client" in r) return r.client;
    if (i >= 75) throw new Error(r.error);
    await Bun.sleep(200);
  }
}

const atLogin: AtLogin = {
  get: async () => autostartEnabled(),
  set: async (on) => setAutostart(on, self, projectDir),
};

function Boot({ initial, initialRequest }: { initial: { client: NodeClient } | { error: string }; initialRequest?: AppRequest }) {
  const [client, setClient] = useState("client" in initial ? initial.client : undefined);
  const setup = useMemo(() => !existsSync(nodeSettingsPath(projectDir)), []);
  if (client) return <App client={client} pollMs={pollMs} requests={requests} atLogin={atLogin} {...(initialRequest ? { initialRequest } : {})} />;
  if (setup && !existsSync(nodeSettingsPath(projectDir))) {
    return <SetupView projectDir={projectDir} agents={detectNodeAgents()} defaultRoots="~" onSetup={async (roots, login) => {
      writeNodeProject(projectDir, { roots: parseRoots(roots), agents: detectNodeAgents() }, process.env.HOME || homedir());
      if (login) setAutostart(true, self, projectDir);
      setClient(await startAndLocate());
    }} />;
  }
  return <Unavailable message={"error" in initial ? initial.error : ""} onStart={async () => setClient(await startAndLocate())} />;
}

// Opened right after the resident app started the daemon: give it a moment to come up.
let initial = await locate();
for (let i = 0; i < 25 && "error" in initial && existsSync(nodeSettingsPath(projectDir)) && residentPid; i++) { await Bun.sleep(200); initial = await locate(); }
const a = process.argv.indexOf("--ask");
const initialRequest = a >= 0 && process.argv[a + 1] === "kill" ? "kill" as const : undefined;
render(<Boot initial={initial} {...(initialRequest ? { initialRequest } : {})} />, {
  title: "UniQlaw", width: 460, height: 720,
  // WM_CLASS / app_id: the desktop matches the window to uniqlaw-desktop.desktop (StartupWMClass) for its icon.
  appId: "UniQlaw",
  // Automation (tests, agents) runs it in the background; a person gets the window in front.
  focus: process.env.GPUIX_BACKGROUND !== "1",
});
process.on("SIGUSR1", () => ask("open"));
process.on("SIGUSR2", () => ask("kill"));
// Gone with the resident app (quit, or killed).
if (residentPid) setInterval(() => { if (!isAlive(residentPid)) process.exit(0); }, 1000);
