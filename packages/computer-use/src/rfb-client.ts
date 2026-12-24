// The client's side of a desktop's own VNC server (RFB, RFC 6143): what it shows, and keys to it, over one connection.

/** Reads exact numbers of bytes off a stream. */
function reader(s: ReadableStream<Uint8Array>) {
  const r = s.getReader();
  let rest: Uint8Array = new Uint8Array(0);
  const into = async (out: Uint8Array) => {
    for (let at = 0; at < out.length;) {
      if (!rest.length) { const { value, done } = await r.read(); if (done) throw new Error("the desktop's screen closed"); rest = value; }
      const n = Math.min(rest.length, out.length - at);
      out.set(rest.subarray(0, n), at); rest = rest.subarray(n); at += n;
    }
    return out;
  };
  return async (n: number) => Buffer.from((await into(new Uint8Array(n))).buffer as ArrayBuffer);
}

const MAX_PIXELS = 64_000_000;
export interface Area { x: number; y: number; width: number; height: number }

export class RfbClient {
  private constructor(private p: Bun.Subprocess<"pipe", "pipe", "ignore">, private read: (n: number) => Promise<Buffer>, readonly width: number, readonly height: number) {}

  /** `command`: a pipe to the server's socket. `red`: the bit red starts at in a pixel of 32 (0: bytes come as RGBX, 16: BGRX). */
  static async open(command: string[], red: 0 | 16, onSpawn?: (kill: () => void) => void): Promise<RfbClient> {
    const p = Bun.spawn(command, { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    onSpawn?.(() => p.kill());
    try {
      const read = reader(p.stdout), send = async (b: Buffer) => { p.stdin.write(b); await p.stdin.flush(); };
      const version = await read(12);
      if (!version.toString("latin1").startsWith("RFB 003.")) throw new Error("no VNC server");
      await send(Buffer.from("RFB 003.008\n"));
      const types = await read((await read(1))[0]!);
      if (!types.includes(1)) throw new Error("the VNC server wants a password");
      await send(Buffer.from([1]));
      if ((await read(4)).readUInt32BE(0)) throw new Error("the VNC server refused");
      await send(Buffer.from([1])); // shared: others stay connected
      const init = await read(24), w = init.readUInt16BE(0), h = init.readUInt16BE(2);
      await read(init.readUInt32BE(20));
      if (!w || !h || w * h > MAX_PIXELS) throw new Error(`a screen of ${w}x${h}`);
      // 32 bits a pixel; raw pixels only.
      await send(Buffer.from([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, red, 8, 16 - red, 0, 0, 0, 2, 0, 0, 1, 0, 0, 0, 0]));
      return new RfbClient(p, read, w, h);
    } catch (e) { p.kill(); throw e; }
  }

  private async send(b: Buffer) { this.p.stdin.write(b); await this.p.stdin.flush(); }

  /** Ask for an area: all of it, or (`changes`) an answer as soon as something in it is new. */
  async request(a: Area, changes = false) {
    const b = Buffer.alloc(10);
    b[0] = 3; b[1] = changes ? 1 : 0;
    b.writeUInt16BE(a.x, 2); b.writeUInt16BE(a.y, 4); b.writeUInt16BE(a.width, 6); b.writeUInt16BE(a.height, 8);
    await this.send(b);
  }

  /** The next answer, rectangle by rectangle; returns how many pixels it had. */
  async update(paint: (r: Area, pixels: Buffer) => void): Promise<number> {
    for (;;) {
      const type = (await this.read(1))[0]!;
      if (type === 2) continue; // bell
      if (type === 3) { await this.read((await this.read(7)).readUInt32BE(3)); continue; } // what was copied there
      if (type !== 0) throw new Error(`unexpected VNC message ${type}`);
      let pixels = 0;
      for (let n = (await this.read(3)).readUInt16BE(1); n > 0; n--) {
        const b = await this.read(12), r = { x: b.readUInt16BE(0), y: b.readUInt16BE(2), width: b.readUInt16BE(4), height: b.readUInt16BE(6) };
        if (b.readInt32BE(8) !== 0 || r.x + r.width > this.width || r.y + r.height > this.height) throw new Error("unexpected VNC picture");
        paint(r, await this.read(r.width * r.height * 4));
        pixels += r.width * r.height;
      }
      return pixels;
    }
  }

  async key(sym: number, down: boolean) {
    const b = Buffer.alloc(8);
    b[0] = 4; b[1] = down ? 1 : 0; b.writeUInt32BE(sym, 4);
    await this.send(b);
  }

  /** What was sent still arrives: the pipe is closed first. */
  close() { try { this.p.stdin.end(); } catch { /* gone */ } const p = this.p; setTimeout(() => p.kill(), 1000).unref?.(); }
  kill() { this.p.kill(); }
}
