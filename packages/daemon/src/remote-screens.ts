// A paired computer's desktop in the main daemon's console (docs §18.6j). The computer's link asks for the screen; the
// computer then opens a second WebSocket (`/api/nodes/screen/<stream>`) that carries only it, so pictures never hold
// up the link. What a viewer may send to the desktop is decided on the computer (its input gate, its Hold).
import type { ServerWebSocket } from "bun";
import type { Logger } from "@uniqlaw/core";

/** A console page watching a paired computer's desktop. */
export interface RemoteViewerData { kind: "remote-viewer"; stream: string; computer: string; viewer: string; by: string; desktop?: string }
/** The computer's side of it. */
export interface NodeScreenData { kind: "node-screen"; stream: string }

export interface ScreenLink { deviceId: string; openScreen(o: { stream: string; viewer: string; by: string; desktop?: string }): Promise<void> }
interface Pipe { deviceId: string; client: ServerWebSocket<RemoteViewerData>; node?: ServerWebSocket<NodeScreenData>; timer: ReturnType<typeof setTimeout> }

/** The computer has this long to bring the screen (it may first have to be asked over a slow link). */
const OPEN_MS = 20_000;
/** A close reason holds at most 123 bytes. */
const reason = (e: unknown) => Buffer.from(e instanceof Error ? e.message : String(e)).subarray(0, 120).toString("utf8").replace(/\uFFFD+$/, "");

export class RemoteScreens {
  private readonly pipes = new Map<string, Pipe>();
  constructor(private readonly linkOf: (computer: string) => ScreenLink | undefined, private readonly log: Logger) {}

  viewerData(computer: string, viewer: string, by: string, desktop?: string): RemoteViewerData {
    return { kind: "remote-viewer", stream: crypto.randomUUID(), computer, viewer, by, ...(desktop ? { desktop } : {}) };
  }

  /** Is this stream waiting for this computer? (Checked before the upgrade.) */
  awaits(stream: string, deviceId: string): boolean {
    const p = this.pipes.get(stream);
    return !!p && p.deviceId === deviceId && !p.node;
  }

  /** Pairing revoked, or the daemon stops. */
  drop(deviceId?: string) { for (const [id, p] of this.pipes) if (deviceId === undefined || p.deviceId === deviceId) this.end(id, "the computer is gone"); }

  private end(stream: string, why: string) {
    const p = this.pipes.get(stream);
    if (!p) return;
    this.pipes.delete(stream);
    clearTimeout(p.timer);
    for (const s of [p.client, p.node]) { try { s?.close(1000, why); } catch { /* gone */ } }
  }
  /** A dropped piece would garble everything after it: end instead. */
  private pass(stream: string, to: { sendBinary(b: Uint8Array): number } | undefined, m: string | Buffer) {
    if (typeof m === "string" || !to || to.sendBinary(m) === 0) this.end(stream, typeof m === "string" ? "binary frames only" : "the connection is too slow");
  }

  readonly viewer = {
    open: (ws: ServerWebSocket<RemoteViewerData>) => {
      const { stream, computer, viewer, by, desktop } = ws.data, link = this.linkOf(computer);
      if (!link) { ws.close(1000, "no such computer"); return; }
      this.pipes.set(stream, { deviceId: link.deviceId, client: ws, timer: setTimeout(() => this.end(stream, "the computer did not bring its screen"), OPEN_MS) });
      link.openScreen({ stream, viewer, by, ...(desktop ? { desktop } : {}) }).catch((e: unknown) => { this.log.warn("a computer's screen can't be shown", { computer, e: e instanceof Error ? e.message : String(e) }); this.end(stream, reason(e)); });
    },
    // RFB's server speaks first: nothing is to come from a viewer before the computer is there.
    message: (ws: ServerWebSocket<RemoteViewerData>, m: string | Buffer) => this.pass(ws.data.stream, this.pipes.get(ws.data.stream)?.node, m),
    close: (ws: ServerWebSocket<RemoteViewerData>) => this.end(ws.data.stream, "the viewer is gone"),
  };

  readonly node = {
    open: (ws: ServerWebSocket<NodeScreenData>) => {
      const p = this.pipes.get(ws.data.stream);
      if (!p || p.node) { ws.close(1000, "nobody is watching"); return; }
      clearTimeout(p.timer);
      p.node = ws;
    },
    message: (ws: ServerWebSocket<NodeScreenData>, m: string | Buffer) => this.pass(ws.data.stream, this.pipes.get(ws.data.stream)?.client, m),
    close: (ws: ServerWebSocket<NodeScreenData>) => { if (this.pipes.get(ws.data.stream)?.node === ws) this.end(ws.data.stream, "the desktop's screen is gone"); },
  };
}

/** The other way round, on a computer: a main daemon's desktop for the person here (docs §18.6p). The viewer is this
 *  computer's own app; the screen comes from the main daemon over a socket this computer opens to it. */
export interface MainScreenData { kind: "main-screen"; link: { openMainScreen(viewer: string, desktop?: string): Promise<WebSocket> }; viewer: string; desktop?: string; up?: WebSocket; early: (string | Buffer)[]; closed?: boolean }

export const mainScreen = {
  open: (ws: ServerWebSocket<MainScreenData>) => {
    const d = ws.data;
    d.link.openMainScreen(d.viewer, d.desktop).then((up) => {
      if (d.closed) { up.close(); return; }
      d.up = up;
      const timer = setTimeout(() => ws.close(1000, "the main daemon did not bring its screen"), OPEN_MS);
      up.onopen = () => { clearTimeout(timer); for (const m of d.early.splice(0)) up.send(m as Uint8Array<ArrayBuffer>); };
      // 0: dropped, and a dropped piece would garble everything after it.
      up.onmessage = (e) => { if (typeof e.data === "string" || ws.sendBinary(new Uint8Array(e.data as ArrayBuffer)) === 0) ws.close(1000, "the connection is too slow"); };
      up.onclose = (e) => { clearTimeout(timer); ws.close(1000, reason(e.reason || "the desktop's screen is gone")); };
      up.onerror = () => { /* onclose follows */ };
    }).catch((e: unknown) => ws.close(1000, reason(e)));
  },
  message: (ws: ServerWebSocket<MainScreenData>, m: string | Buffer) => {
    const { up, early } = ws.data;
    if (up?.readyState === WebSocket.OPEN) up.send(m as Uint8Array<ArrayBuffer>);
    else if (early.length < 32) early.push(m);
    else ws.close(1000, "too much before the screen is there");
  },
  close: (ws: ServerWebSocket<MainScreenData>) => { ws.data.closed = true; ws.data.up?.close(); },
};
