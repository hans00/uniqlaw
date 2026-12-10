import { expect, test } from "bun:test";
import { markdownToPlain } from "../src/format.ts";

test("tables become a plain Header: value list per row", () => {
  expect(markdownToPlain("Top\n\n| Name | Site |\n|---|---|\n| **Ann** | [e](https://e.com) |\n| Bob | - |")).toBe("Top\n\nName: Ann\nSite: e (https://e.com)\n\nName: Bob\nSite: -");
});
