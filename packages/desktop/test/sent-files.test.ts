// Files sent from here, remembered by name so sent pictures can be drawn.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SentFiles } from "../src/sent-files.ts";

test("a sent picture by its name while the file is there; the newest path wins; the last 300 kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-sent-"));
  try {
    const store = join(dir, "state", "desktop-files.json");
    const a = join(dir, "a.PNG"), b = join(dir, "b", "a.PNG"), txt = join(dir, "n.txt");
    writeFileSync(a, "x"); writeFileSync(txt, "x");
    const s = new SentFiles(store);
    s.remember([a, txt]);
    expect(s.imageOf("a.PNG")).toBe(a);
    expect(s.imageOf("n.txt")).toBeUndefined();
    // Read back by the next window.
    expect(new SentFiles(store).imageOf("a.PNG")).toBe(a);
    // Sent again from elsewhere (and not there): that one counts, so none to draw.
    s.remember([b]);
    expect(new SentFiles(store).imageOf("a.PNG")).toBeUndefined();
    s.remember(Array.from({ length: 310 }, (_, i) => join(dir, `f${i}.jpg`)));
    const kept = JSON.parse(readFileSync(store, "utf8")) as [string, string][];
    expect([kept.length, kept[0]![0], kept.at(-1)![0]]).toEqual([300, "f10.jpg", "f309.jpg"]);
    // A file gone after it was looked at: noticed on a later look.
    const s2 = new SentFiles(store);
    writeFileSync(join(dir, "f309.jpg"), "x");
    expect(s2.imageOf("f309.jpg", 1000)).toBe(join(dir, "f309.jpg"));
    rmSync(join(dir, "f309.jpg"));
    expect(s2.imageOf("f309.jpg", 2000)).toBe(join(dir, "f309.jpg"));
    expect(s2.imageOf("f309.jpg", 40_000)).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
