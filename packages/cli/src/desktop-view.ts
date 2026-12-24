// `uniqlaw desktop view` in a native VNC viewer (docs §18.6k). The viewer gets a unix socket in a folder only this user
// can open, never a port: RFB has no sign-in here, and another user of this machine could connect to a port. What it
// sends goes through the daemon's input gate like the console's.
import { createServer, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** TigerVNC's viewer: the one that is known to take a unix socket (not on Windows). */
export function nativeViewer(env: Record<string, string | undefined> = process.env): string | undefined {
  if (process.platform === "win32" || (process.platform !== "darwin" && !env.DISPLAY && !env.WAYLAND_DISPLAY)) return undefined;
  for (const n of ["xtigervncviewer", "vncviewer"]) {
    const bin = Bun.which(n, { PATH: env.PATH ?? "" });
    if (!bin) continue;
    try { const r = Bun.spawnSync([bin, "-h"], { stdin: "ignore", timeout: 5000 }); if (/TigerVNC/i.test(`${r.stdout}${r.stderr}`)) return bin; } catch { /* not this one */ }
  }
  return undefined;
}

/** Which desktop, as the daemon's API takes it: the screen in the address, an action's `desktop` in its body. */
export function whichDesktop(o: { computer?: string; worker?: string }) {
  const body: Record<string, string> = o.worker ? { desktop: `container-desktop/${o.worker}` } : {};
  const q = new URLSearchParams({ ...(o.computer ? { computer: o.computer } : {}), ...body });
  return { query: q.size ? `?${q}` : "", body };
}

export interface ViewOptions {
  viewer: string;
  /** The desktop's screen at the daemon, without `viewer=`. */
  url: string; headers: Record<string, string>;
  /** Take the desktop over for as long as the viewer is open. */
  control?: boolean;
  act(action: "take" | "release", viewer: string): Promise<{ ok?: unknown; error?: unknown }>;
}

/** Resolves when the viewer is closed. */
export async function viewDesktop(o: ViewOptions): Promise<void> {
  const id = crypto.randomUUID().replaceAll("-", ""), dir = mkdtempSync(join(tmpdir(), "uq-view-")), path = join(dir, "rfb.sock");
  let ws: WebSocket | undefined, client: Socket | undefined, problem: string | undefined, taken = false, proc: Bun.Subprocess | undefined;
  const fail = (m: string) => { problem ??= m; client?.destroy(); proc?.kill(); };
  const server = createServer((s) => {
    if (client) { s.destroy(); return; }
    client = s;
    s.on("error", () => undefined);
    const up = ws = new WebSocket(`${o.url}${o.url.includes("?") ? "&" : "?"}viewer=${id}`, { headers: o.headers } as unknown as string[]);
    up.binaryType = "arraybuffer";
    // The desktop speaks first in RFB, so nothing of the viewer's comes before this is open.
    let shown = false;
    up.onmessage = (e) => {
      s.write(Buffer.from(e.data as ArrayBuffer));
      // Only now does the computer whose desktop it is know this viewer: a paired one connects back after this opened.
      if (o.control && !shown) void o.act("take", id).then((r) => { if (r.ok) taken = true; else fail(String(r.error)); }, (e: unknown) => fail(String(e)));
      shown = true;
    };
    s.on("data", (b) => { if (up.readyState === WebSocket.OPEN) up.send(b as Uint8Array<ArrayBuffer>); });
    s.on("close", () => up.close());
    up.onclose = (e) => { if (up === ws && !s.destroyed) fail(e.reason || "the desktop's screen can't be shown (is it running? `uniqlaw desktop up`)"); };
  });
  const release = async () => { if (taken) { taken = false; await o.act("release", id).catch(() => undefined); } };
  // Ctrl+C here closes the viewer; giving the desktop back follows below.
  const stop = () => proc?.kill();
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(path, res); });
    // RemoteResize would make the desktop as large as the viewer's window.
    proc = Bun.spawn([o.viewer, ...(o.control ? [] : ["-ViewOnly"]), "-RemoteResize=0", "-SecurityTypes=None", path], { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await proc.exited;
    await release();
    if (problem) throw new Error(problem);
    if (!client) throw new Error(`the viewer ended before it connected (${o.viewer})`);
  } finally {
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
    server.close(); client?.destroy(); ws?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
