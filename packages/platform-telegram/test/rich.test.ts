import { expect, test } from "bun:test";
import { chunkRichMarkdown } from "../src/rich.ts";

test("chunkRichMarkdown: a line over the limit is split, not cut short", () => {
  const long = "x".repeat(25);
  const chunks = chunkRichMarkdown(`intro\n\n${long}\nend`, 10);
  expect(chunks.every((c) => c.length <= 10)).toBe(true);
  expect(chunks.join("").replace(/\n/g, "")).toBe(`intro${long}end`);
  expect(chunkRichMarkdown("y".repeat(40_000)).join("")).toBe("y".repeat(40_000));
});

test("chunkRichMarkdown: paragraphs are kept whole when they fit", () => {
  expect(chunkRichMarkdown("aaaa\n\nbbbb\n\ncccc", 10)).toEqual(["aaaa\n\nbbbb", "cccc"]);
});
