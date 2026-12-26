// The QR encoder of the shared module, read back by a decoder (jsQR): every version it makes, and text that is not
// ASCII.
import { expect, test } from "bun:test";
import jsQR from "jsqr";
import { QR_MAX_VERSION, qrCapacity, qrCode, qrPath, type QR } from "../src/app/apps-qr.ts";

function read(qr: QR, scale = 4, quiet = 4): string | undefined {
  const side = (qr.size + quiet * 2) * scale, px = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
    if (!qr.modules[y]![x]) continue;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = (((y + quiet) * scale + dy) * side + (x + quiet) * scale + dx) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  return jsQR(px, side, side)?.data;
}

test("every version is read back as the text that went in", () => {
  for (let version = 1; version <= QR_MAX_VERSION; version++) {
    // As long as the version holds, so the last block is full too.
    const text = Array.from({ length: qrCapacity(version) }, (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789:/?=&."[(i * 7 + version) % 42]).join("");
    const qr = qrCode(text)!;
    expect(qr.version).toBe(version);
    expect(qr.size).toBe(version * 4 + 17);
    expect(read(qr)).toBe(text);
  }
});

test("short texts, a URL, and text beyond ASCII", () => {
  for (const text of ["a", "https://example.com/pair?code=ABCD-1234", "WIFI:T:WPA;S:家裡;P:p@ss word;;", "晚安 🌙 – ça va"]) expect(read(qrCode(text)!)).toBe(text);
});

test("too long a text gives no code; the path draws runs of dark modules inside the quiet zone", () => {
  expect(qrCode("x".repeat(qrCapacity(QR_MAX_VERSION) + 1))).toBeUndefined();
  const qr = qrCode("hi")!, d = qrPath(qr, 290, 4);
  // 21 modules and 4 of quiet zone on each side: 10 units a module. The finder's top row is one rectangle of 7.
  expect(d.startsWith("M40 40h70v10h-70z")).toBe(true);
  expect(d).not.toContain("NaN");
});
