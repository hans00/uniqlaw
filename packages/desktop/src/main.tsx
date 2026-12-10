#!/usr/bin/env bun
// `uniqlaw-desktop [--project DIR]`: the desktop app of this computer's UniQlaw node (docs §18.6d): its window and its
// tray icon. It talks to the node daemon running for DIR through its loopback API. Without --project: the current
// directory when it is a UniQlaw project, else the default node project (launch.ts). First run (no settings there
// yet): a setup page writes them and starts the daemon; a stopped daemon gets a Start button. Closing the window
// quits the app; the node daemon (and its workers) keep running.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { useState } from "react";
import { render } from "@gpuix/react";
import { detectNodeAgents, nodeSettingsPath, parseRoots, writeNodeProject } from "@uniqlaw/daemon";
import { App, SetupView, Unavailable, type AppRequest } from "./app.tsx";
import { locateNode, type NodeClient } from "./client.ts";
import { projectDirOf, startNodeDaemon } from "./launch.ts";
import { connection } from "./model.ts";
import { Tray } from "./tray.ts";

const projectDir = projectDirOf(process.argv, process.cwd());
const pollMs = Number(process.env.UNIQLAW_DESKTOP_POLL_MS) || 1500;
const requests = new EventTarget();
const ask = (detail: AppRequest) => requests.dispatchEvent(new CustomEvent("request", { detail }));
const locate = () => locateNode(projectDir).then((client) => ({ client }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));

/** Starts the daemon, then waits until its API answers. */
async function startAndLocate(): Promise<NodeClient> {
  await startNodeDaemon(projectDir);
  for (let i = 0; ; i++) {
    const r = await locate();
    if ("client" in r) return r.client;
    if (i >= 50) throw new Error(r.error);
    await Bun.sleep(200);
  }
}

function Boot({ initial }: { initial: { client: NodeClient } | { error: string } }) {
  const [client, setClient] = useState("client" in initial ? initial.client : undefined);
  const ready = (c: NodeClient) => { setClient(c); void startTray(c); };
  if (client) return <App client={client} pollMs={pollMs} requests={requests} />;
  if (!existsSync(nodeSettingsPath(projectDir))) {
    return <SetupView projectDir={projectDir} agents={detectNodeAgents()} defaultRoots="~" onSetup={async (roots) => {
      writeNodeProject(projectDir, { roots: parseRoots(roots), agents: detectNodeAgents() }, process.env.HOME || homedir());
      ready(await startAndLocate());
    }} />;
  }
  return <Unavailable message={"error" in initial ? initial.error : ""} onStart={async () => ready(await startAndLocate())} />;
}

const initial = await locate();
// Desktop notifications for approvals come from the node daemon itself (it runs without this app too).
render(<Boot initial={initial} />, {
  title: "UniQlaw", width: 460, height: 720,
  // Automation (tests, agents) runs it in the background; a person gets the window in front.
  focus: process.env.GPUIX_BACKGROUND !== "1",
});
if ("client" in initial) void startTray(initial.client);

// The tray (once there is a daemon): Connect / Disconnect at once; Stop all asks in the window first.
async function startTray(client: NodeClient) {
  const tray = process.env.UNIQLAW_DESKTOP_TRAY === "0" ? undefined : await Tray.start({
    toggle: () => { void client.status().then((s) => client.setAccess(s.access === "disconnected" ? "connect" : "disconnect")).catch(() => {}); },
    stopAll: () => ask("kill"),
    open: () => ask("open"),
    quit: () => process.exit(0),
  }, { log: (s) => console.error(s) });
  if (tray) {
    const sync = async () => {
      try {
        const s = await client.status();
        tray.update({ connection: connection(s), ...(s.computer ? { computer: s.computer } : {}), approvals: s.approvals.length, workers: s.workers.length });
      } catch (e) { tray.update({ connection: connection(undefined, String(e)), approvals: 0, workers: 0 }); }
    };
    void sync();
    setInterval(() => void sync(), pollMs);
  }
}
