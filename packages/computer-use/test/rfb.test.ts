// The input gate: what a viewer sends reaches the desktop only as far as it may.
import { expect, test } from "bun:test";
import { RfbGate } from "../src/index.ts";

const key = (down: number, sym: number) => Buffer.from([4, down, 0, 0, 0, 0, 0, sym]);
const pointer = (mask: number) => Buffer.from([5, mask, 0, 10, 0, 20]);
const cut = (t: string) => Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, t.length]), Buffer.from(t)]);
const update = Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const encodings = (...e: number[]) => { const b = Buffer.alloc(4 + 4 * e.length); b[0] = 2; b.writeUInt16BE(e.length, 2); e.forEach((x, i) => b.writeInt32BE(x, 4 + 4 * i)); return b; };
const HELLO = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 0])]);
function open(control = false) {
  const s = { control };
  const g = new RfbGate(() => s.control);
  expect(g.feed(HELLO)).toEqual(Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])])); // always shared
  return { g, s };
}

test("a viewer that only watches: drawing passes, input of every kind doesn't", () => {
  const { g } = open();
  const resize = Buffer.concat([Buffer.from([251, 0, 4, 0, 3, 0, 1, 0]), Buffer.alloc(16)]);
  const qemu = Buffer.from([255, 0, 0, 1, 0, 0, 0, 97, 0, 0, 0, 30]);
  expect(g.feed(Buffer.concat([key(1, 97), pointer(1), cut("secret"), resize, qemu, Buffer.from([250, 0, 1, 2]), update]))).toEqual(update);
  expect(g.letGo().length).toBe(0);
});

test("in control, input passes; the power switch never; extended buttons are not negotiated", () => {
  const { g } = open(true);
  expect(g.feed(Buffer.concat([key(1, 97), pointer(1), cut("hi"), Buffer.from([250, 0, 1, 2])]))).toEqual(Buffer.concat([key(1, 97), pointer(1), cut("hi")]));
  expect(g.feed(encodings(7, -316, -313, 0))).toEqual(encodings(7, -313, 0));
});

test("messages cut anywhere come out whole; control is asked for each", () => {
  const { g, s } = open();
  const all = Buffer.concat([key(1, 97), update, cut("hello"), encodings(7, 0), pointer(0)]);
  const out: Buffer[] = [];
  for (const b of all) out.push(g.feed(Buffer.from([b])));
  expect(Buffer.concat(out)).toEqual(Buffer.concat([update, encodings(7, 0)]));
  s.control = true;
  expect(g.feed(key(1, 97))).toEqual(key(1, 97));
});

test("letting go releases the keys and buttons still held", () => {
  const { g } = open(true);
  g.feed(Buffer.concat([key(1, 97), key(1, 98), key(0, 98), pointer(1)]));
  expect(g.letGo()).toEqual(Buffer.concat([key(0, 97), pointer(0)]));
  expect(g.letGo().length).toBe(0);
});

test("what can't be followed ends the connection", () => {
  expect(() => open().g.feed(Buffer.from([99]))).toThrow("unknown");
  expect(() => open().g.feed(Buffer.from([255, 9]))).toThrow("unknown");
  expect(() => open().g.feed(Buffer.from([6, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff]))).toThrow("oversized");
  expect(() => new RfbGate(() => true).feed(Buffer.from("GET / HTTP/1"))).toThrow("version");
});
