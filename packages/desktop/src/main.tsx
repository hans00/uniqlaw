#!/usr/bin/env bun
// `uniqlaw-desktop [--project DIR]`: the desktop app of this computer's UniQlaw node (docs §18.6d): its window and its
// tray icon. It talks to the node daemon already running for DIR (default: the current directory) through its
// loopback API. Closing the window quits the app; the node daemon (and its workers) keep running.
import { resolve } from "node:path";
import { render } from "@gpuix/react";
import { App, Unavailable, type AppRequest } from "./app.tsx";
import { locateNode } from "./client.ts";
import { connection } from "./model.ts";
import { Tray } from "./tray.ts";

const i = process.argv.indexOf("--project");
const projectDir = resolve(i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : process.cwd());
const located = await locateNode(projectDir).then((c) => ({ client: c }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
if ("error" in located) {
  // Nothing to talk to: say so and how to start it, instead of failing silently.
  render(<Unavailable message={located.error} />, { title: "UniQlaw", width: 460, height: 320, focus: process.env.GPUIX_BACKGROUND !== "1" });
  await new Promise(() => {}); // stays until closed
}
const client = (located as { client: Awaited<ReturnType<typeof locateNode>> }).client;
const pollMs = Number(process.env.UNIQLAW_DESKTOP_POLL_MS) || 1500;

const requests = new EventTarget();
const ask = (detail: AppRequest) => requests.dispatchEvent(new CustomEvent("request", { detail }));

// Desktop notifications for approvals come from the node daemon itself (it runs without this app too).
render(<App client={client} pollMs={pollMs} requests={requests} />, {
  title: "UniQlaw", width: 460, height: 720,
  // Automation (tests, agents) runs it in the background; a person gets the window in front.
  focus: process.env.GPUIX_BACKGROUND !== "1",
});

// The tray: Connect / Disconnect at once; Stop all asks in the window first.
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
