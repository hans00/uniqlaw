// A stand-in VNC server on stdin/stdout with a screen of 3x2, for tests: `fake-rfb.ts [<file for what it gets>] [mode]`.
import { appendFileSync } from "node:fs";

export const SCREEN = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [10, 20, 30], [40, 50, 60], [70, 80, 90]];
if (import.meta.main) {
  const [log, mode] = process.argv.slice(2);
  const u16 = (...n: number[]) => n.flatMap((x) => [x >> 8, x & 255]), u32 = (n: number) => [...u16(n >>> 16, n & 0xffff)];
  // Two bytes at a time: nothing may rely on how the stream is cut.
  const say = async (b: number[]) => { for (let i = 0; i < b.length; i += 2) { process.stdout.write(Buffer.from(b.slice(i, i + 2))); if (i % 16 === 0) await Bun.sleep(0); } };
  const rect = (x: number, y: number, w: number, h: number) => [...u16(x, y, w, h), ...u32(0), ...Array.from({ length: w * h }, (_, i) => [...SCREEN[(y + Math.floor(i / w)) * 3 + x + (i % w)]!, 0]).flat()];
  let got = Buffer.alloc(0), at = 0, pictures = 0;
  const steps = [
    { n: 12, then: () => say([1, mode === "password" ? 2 : 1]) },
    { n: 1, then: () => say(u32(0)) },
    { n: 1, then: () => say([...u16(3, 2), ...Array(16).fill(0), ...u32(4), 110, 97, 109, 101]) },
  ];
  await say([...Buffer.from("RFB 003.008\n")]);
  // Read and written down as it comes, also while an answer is still being said.
  const input: Buffer[] = [];
  let more = () => {}, over = false;
  process.stdin.on("data", (c: Buffer) => { if (log) appendFileSync(log, c); input.push(c); more(); }).on("end", () => { over = true; more(); });
  for (;;) {
    const c = input.shift();
    if (!c) { if (over) process.exit(0); await new Promise<void>((r) => { more = r; }); continue; }
    got = Buffer.concat([got, c]);
    for (;;) {
      const s = steps[at], type = got[0], n = s ? s.n : type === undefined ? Infinity : type === 0 ? 20 : type === 2 ? (got.length < 4 ? Infinity : 4 + 4 * got.readUInt16BE(2)) : type === 3 ? 10 : type === 4 ? 8 : type === 5 ? 6 : 8;
      if (got.length < n) break;
      const head = got.subarray(0, n);
      got = got.subarray(n);
      if (s) { at++; await s.then(); continue; }
      // still: nothing on the screen changes. stall: after the first picture it says nothing at all.
      if (type === 3 && ((mode === "still" && head[1]) || (mode === "stall" && pictures++))) continue;
      if (type === 3 && head[1]) await Bun.sleep(20); // only what is new
      if (type === 3 && mode !== "silent") await say([2, 3, 0, 0, 0, ...u32(2), 104, 105, 0, 0, ...u16(1), ...rect(0, 0, 3, 1), 0, 0, ...u16(2), ...rect(0, 1, 1, 1), ...rect(1, 1, 2, 1)]);
    }
  }
}
