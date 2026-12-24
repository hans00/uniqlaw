// An agent's desktop for the window (docs §18.6p): its screen comes from the node daemon over a WebSocket and goes on
// to the window over a unix socket in a folder only this user can open (never a port: RFB has no sign-in here).
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DeskScreen { /** Where the window connects, once. */ socket: string; close(): void }

/** `onEnd`: it ended by itself, and why. */
export async function openDeskScreen(o: { url: string; headers: Record<string, string>; onEnd(why: string): void }): Promise<DeskScreen> {
  const dir = mkdtempSync(join(tmpdir(), "uq-desk-")), socket = join(dir, "rfb.sock");
  let ws: WebSocket | undefined, client: Socket | undefined, over = false;
  const close = () => { if (over) return; over = true; server.close(); client?.destroy(); ws?.close(); rmSync(dir, { recursive: true, force: true }); };
  const end = (why: string) => { if (over) return; close(); o.onEnd(why); };
  const server = createServer((s) => {
    if (client) { s.destroy(); return; }
    client = s;
    s.on("error", () => undefined);
    ws = new WebSocket(o.url, { headers: o.headers } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    // The desktop speaks first in RFB: nothing of the window's comes before this is open.
    ws.onmessage = (e) => { s.write(Buffer.from(e.data as ArrayBuffer)); };
    ws.onclose = (e) => end(e.reason);
    s.on("data", (b) => { if (ws?.readyState === WebSocket.OPEN) ws.send(b as Uint8Array<ArrayBuffer>); });
    s.on("close", () => end(""));
  });
  try { await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(socket, res); }); }
  catch (e) { close(); throw e; }
  return { socket, close };
}
