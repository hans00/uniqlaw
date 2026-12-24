import { expect, test } from "bun:test";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { rfbPicture } from "../src/index.ts";
import { SCREEN } from "./fake-rfb.ts";

const server = (...a: string[]) => [process.execPath, join(import.meta.dir, "fake-rfb.ts"), "", ...a];

test("a picture of the whole screen, whatever the pieces it comes in", async () => {
  const png = await rfbPicture(server());
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([3, 2]);
  const at = png.indexOf("IDAT"), rows = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  expect([...rows]).toEqual([0, ...SCREEN.slice(0, 3).flat(), 0, ...SCREEN.slice(3).flat()]);
});

test("a server with a password, one that says nothing, none at all", async () => {
  await expect(rfbPicture(server("password"))).rejects.toThrow("password");
  await expect(rfbPicture(server("silent"), 700)).rejects.toThrow("no picture after 0.7 s");
  await expect(rfbPicture(["true"])).rejects.toThrow("closed");
});
