// Files the main agent sent into the chat: saved to Downloads under a free name (never over a file there, never
// executable), remembered by id; pictures cached to be drawn.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReceivedFiles, freeName, isPicture, plainName } from "../src/received-files.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "uq-received-")); dirs.push(d); return d; };

test("names: plain, and a free one next to files already there", () => {
  expect(plainName("../../.bashrc")).toBe("_bashrc");
  expect(plainName("a\\b/c\u0007.txt")).toBe("c_.txt");
  expect(plainName("")).toBe("file");
  const long = plainName(`${"報".repeat(84)}.txt`);
  expect([Buffer.byteLength(long) <= 230, long.endsWith("報.txt")]).toEqual([true, true]);
  const d = scratch();
  writeFileSync(join(d, "r.pdf"), "");
  writeFileSync(join(d, "r (2).pdf"), "");
  expect(freeName(d, "r.pdf")).toBe(join(d, "r (3).pdf"));
  expect(freeName(d, "new")).toBe(join(d, "new"));
  expect([isPicture("a.PNG", 10), isPicture("a.svg", 10), isPicture("a.jpg", 9 * 1024 * 1024)]).toEqual([true, false, false]);
});

test("saved to Downloads (not over a file there, not executable), remembered by id across a restart; pictures cached", () => {
  const d = scratch();
  const downloads = join(d, "Downloads");
  const opened: string[] = [];
  const deps = { file: join(d, "state", "received.json"), downloads: () => downloads, cache: join(d, "cache"), open: (p: string) => opened.push(p) };
  const r = new ReceivedFiles(deps);
  const a = r.save("f-1", "run.sh", new TextEncoder().encode("echo hi"));
  const b = r.save("f-2", "run.sh", new TextEncoder().encode("other"));
  expect([a, b]).toEqual([join(downloads, "run.sh"), join(downloads, "run (2).sh")]);
  expect(statSync(a).mode & 0o111).toBe(0);
  expect(readFileSync(b, "utf8")).toBe("other");
  expect(new ReceivedFiles(deps).savedPath("f-1")).toBe(a);
  rmSync(a);
  expect(r.savedPath("f-1")).toBeUndefined(); // moved away: downloaded again on the next click
  expect(r.picture("f-3")).toBeUndefined();
  const p = r.keepPicture("f-3", new Uint8Array([1, 2]));
  expect(new ReceivedFiles(deps).picture("f-3")).toBe(p);
});
