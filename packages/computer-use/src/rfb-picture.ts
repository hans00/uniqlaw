// One picture of a desktop from its own VNC server (RFB, RFC 6143): the whole screen as it is shown. For the container
// desktop, where the driver takes none: it refuses the whole screen as soon as a compositor runs.
import { deflateSync } from "node:zlib";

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

function png(w: number, h: number, rgb: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0); b.write(type, 4, "latin1"); data.copy(b, 8);
    b.writeUInt32BE(Bun.hash.crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rgb, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

const MAX_PIXELS = 64_000_000;

/** `command`: a pipe to the server's socket. The picture is a PNG. */
export async function rfbPicture(command: string[], timeoutMs = 8000): Promise<Buffer> {
  const p = Bun.spawn(command, { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let late = false;
  const timer = setTimeout(() => { late = true; p.kill(); }, timeoutMs);
  const send = async (b: Buffer) => { p.stdin.write(b); await p.stdin.flush(); };
  try {
    const read = reader(p.stdout);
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
    // 32 bits, red first; raw pixels only; everything once.
    const ask = Buffer.alloc(20 + 8 + 10);
    ask.set([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16], 0);
    ask.set([2, 0, 0, 1, 0, 0, 0, 0], 20);
    ask[28] = 3; ask.writeUInt16BE(w, 34); ask.writeUInt16BE(h, 36);
    await send(ask);
    const rows = Buffer.alloc((w * 3 + 1) * h);
    for (let left = w * h; left > 0;) {
      const type = (await read(1))[0]!;
      if (type === 2) continue; // bell
      if (type === 3) { await read((await read(7)).readUInt32BE(3)); continue; } // what was copied there
      if (type !== 0) throw new Error(`unexpected VNC message ${type}`);
      for (let n = (await read(3)).readUInt16BE(1); n > 0; n--) {
        const r = await read(12), x = r.readUInt16BE(0), y = r.readUInt16BE(2), rw = r.readUInt16BE(4), rh = r.readUInt16BE(6);
        if (r.readInt32BE(8) !== 0 || x + rw > w || y + rh > h) throw new Error("unexpected VNC picture");
        const px = await read(rw * rh * 4);
        for (let j = 0, i = 0; j < rh; j++) for (let k = 0, o = (y + j) * (w * 3 + 1) + 1 + x * 3; k < rw; k++, i += 4, o += 3) { rows[o] = px[i]!; rows[o + 1] = px[i + 1]!; rows[o + 2] = px[i + 2]!; }
        left -= rw * rh;
      }
    }
    return png(w, h, rows);
  } catch (e) { throw late ? new Error(`no picture after ${timeoutMs / 1000} s`) : e; } finally { clearTimeout(timer); p.kill(); }
}
