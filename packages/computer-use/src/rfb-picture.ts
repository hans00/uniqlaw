// One picture of a desktop from its own VNC server (RFB, RFC 6143): the whole screen as it is shown. For the container
// desktop, where the driver takes none: it refuses the whole screen as soon as a compositor runs.
import { deflateSync } from "node:zlib";
import { RfbClient } from "./rfb-client.ts";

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

/** `command`: a pipe to the server's socket. The picture is a PNG. */
export async function rfbPicture(command: string[], timeoutMs = 8000): Promise<Buffer> {
  let late = false, kill = () => {};
  const timer = setTimeout(() => { late = true; kill(); }, timeoutMs);
  try {
    const c = await RfbClient.open(command, 0, (k) => { kill = k; }), w = c.width, h = c.height;
    await c.request({ x: 0, y: 0, width: w, height: h });
    const rows = Buffer.alloc((w * 3 + 1) * h);
    for (let left = w * h; left > 0;) {
      left -= await c.update((r, px) => {
        for (let j = 0, i = 0; j < r.height; j++) for (let k = 0, o = (r.y + j) * (w * 3 + 1) + 1 + r.x * 3; k < r.width; k++, i += 4, o += 3) { rows[o] = px[i]!; rows[o + 1] = px[i + 1]!; rows[o + 2] = px[i + 2]!; }
      });
    }
    return png(w, h, rows);
  } catch (e) { throw late ? new Error(`no picture after ${timeoutMs / 1000} s`) : e; } finally { clearTimeout(timer); kill(); }
}
