import { describe, expect, test } from "bun:test";
import { alignedWidth, replaceTables, splitMarkdownTables, splitTableRow, tableToAligned, tableToCsv, tableToList, visibleWidth } from "../src/tables.ts";

describe("splitMarkdownTables", () => {
  test("text and tables in order, alignment from the separator row", () => {
    const parts = splitMarkdownTables("Intro\n\n| a | b | c | d |\n|---|:--|:-:|--:|\n| 1 | 2 | 3 | 4 |\n\nOutro");
    expect(parts.map((p) => p.kind)).toEqual(["text", "table", "text"]);
    const t = parts[1]!.kind === "table" ? parts[1]!.table : undefined;
    expect(t).toEqual({ header: ["a", "b", "c", "d"], rows: [["1", "2", "3", "4"]], align: [undefined, "left", "center", "right"] });
  });

  test("outer pipes optional; ragged rows padded or cut to the header", () => {
    const [p] = splitMarkdownTables("a | b\n--|--\n1 |\n1 | 2 | 3");
    expect(p).toMatchObject({ kind: "table", table: { rows: [["1", ""], ["1", "2"]] } });
  });

  test("escaped pipes stay in the cell", () => {
    expect(splitTableRow("| a \\| b | c |")).toEqual(["a | b", "c"]);
  });

  test("not tables: fenced code, a separator with another cell count, a setext heading", () => {
    expect(splitMarkdownTables("```\n| a | b |\n|---|---|\n```").every((p) => p.kind === "text")).toBe(true);
    expect(splitMarkdownTables("| a | b |\n|---|\n| 1 | 2 |").every((p) => p.kind === "text")).toBe(true);
    expect(splitMarkdownTables("a | b is a sentence\n---").length).toBe(1);
    expect(splitMarkdownTables("Heading with x|y\n---").every((p) => p.kind === "text")).toBe(true);
  });

  test("a table ends at a blank line or a line without a pipe", () => {
    const parts = splitMarkdownTables("| a |\n|---|\n| 1 |\nafter");
    expect(parts.map((p) => p.kind)).toEqual(["table", "text"]);
    expect(parts[1]!.md).toBe("after");
  });
});

describe("renderings", () => {
  const t = { header: ["名前", "n"], rows: [["**Ann**", "5"], ["Bob", "10"]], align: [undefined, "right" as const] };

  test("aligned: CJK counts double, right-aligned numbers, cell Markdown reduced to text", () => {
    expect(visibleWidth("名前")).toBe(4);
    expect(tableToAligned(t)).toBe("名前   n\n────  ──\nAnn    5\nBob   10");
    expect(alignedWidth(t)).toBe(8);
  });

  test("list: one paragraph per row, empty cells skipped", () => {
    expect(tableToList({ ...t, rows: [["Ann", ""], ["Bob", "10"]] }, { bold: true })).toBe("**名前**: Ann\n\n**名前**: Bob\n**n**: 10");
  });

  test("csv quotes what needs it", () => {
    expect(tableToCsv({ header: ["a", "b"], rows: [["x, y", 'say "hi"']], align: [] })).toBe('a,b\r\n"x, y","say ""hi"""\r\n');
  });

  test("replaceTables keeps text, and leaves a table still being streamed alone", () => {
    expect(replaceTables("x\n| a |\n|---|\n| 1 |\ny", () => "T")).toBe("x\nT\ny");
    const live = "x\n| a |\n|---|\n| 1 ▍";
    expect(replaceTables(live, () => "T")).toBe(live);
  });
});
