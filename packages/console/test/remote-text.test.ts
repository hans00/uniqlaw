import { expect, test } from "bun:test";
import { keysyms, typeText } from "../src/app/remote-text.ts";

test("a text as keys: Latin-1 as it is, the rest by Unicode number, line ends as Return", () => {
  expect(keysyms("aé\r\n\t你😀\u0007")).toEqual([0x61, 0xe9, 0xff0d, 0xff09, 0x1004f60, 0x101f600]);
});
test("one after the other, and no further once the desktop is given back", async () => {
  const sent: number[] = [], waits: number[] = [];
  expect(await typeText((k) => sent.push(k), "abc", () => sent.length < 2, async (ms) => { waits.push(ms); })).toBe(2);
  expect(sent).toEqual([0x61, 0x62]);
  expect(waits.every((w) => w >= 5)).toBe(true);
});
