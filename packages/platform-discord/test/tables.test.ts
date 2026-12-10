import { expect, test } from "bun:test";
import { discordTables } from "../src/adapter.ts";

test("narrow tables become aligned code blocks, wide ones a list per row", () => {
  expect(discordTables("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("```\na  b\n─  ─\n1  2\n```");
  const wide = `| name | description |\n|---|---|\n| x | ${"long ".repeat(15).trim()} |`;
  expect(discordTables(wide)).toBe(`**name**: x\n**description**: ${"long ".repeat(15).trim()}`);
  // Narrow but longer than one Discord message: a list, so no code fence is split across messages.
  const tall = `| n |\n|---|\n${Array.from({ length: 600 }, (_, i) => `| ${i} |`).join("\n")}`;
  expect(discordTables(tall).startsWith("**n**: 0\n\n**n**: 1")).toBe(true);
});
