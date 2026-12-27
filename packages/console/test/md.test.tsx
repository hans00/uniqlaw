/** @jsxImportSource preact */
// Markdown in the console. Bare addresses and tables as every end reads them (md-cases.json; the desktop window's Rust half reads the same
// file: packages/desktop/window/src/lib.rs `the_shared_cases`).
import { expect, test } from "bun:test";
import { render } from "preact-render-to-string";
import { Md, copyCode } from "../src/app/md.tsx";
import { parseInline, parseMd, type Block, type Inline } from "../src/app/md-parse.ts";
import cases from "./md-cases.json";

const links = (l: Inline[]): string[] => l.flatMap((n) => (n.t === "link" ? [n.href] : "children" in n ? links(n.children) : []));
const plain = (l: Inline[]): string => l.map((n) => (n.t === "text" || n.t === "code" ? n.text : n.t === "br" ? "\n" : plain(n.children))).join("");
const tables = (b: Block[]): Extract<Block, { t: "table" }>[] => b.flatMap((x) => (x.t === "table" ? [x] : x.t === "quote" ? tables(x.children) : x.t === "list" ? x.items.flatMap((i) => tables(i.children)) : []));

test("bare addresses: where one ends", () => {
  for (const c of cases.urls) expect({ text: c.text, urls: links(parseInline(c.text)).sort() }).toEqual({ text: c.text, urls: [...c.urls].sort() });
  // The words around an address stay words.
  expect(parseInline("網址：https://example.com/a，好")).toEqual([{ t: "text", text: "網址：" }, { t: "link", href: "https://example.com/a", children: [{ t: "text", text: "https://example.com/a" }] }, { t: "text", text: "，好" }]);
});

test("tables: where one is, its columns and cells", () => {
  for (const c of cases.tables) {
    const got = tables(parseMd(c.text)).map((t) => ({ align: t.align.map((a) => a ?? ""), head: t.head.map(source), rows: t.rows.map((r) => r.map(source)) }));
    expect<unknown>({ text: c.text, tables: got }).toEqual({ text: c.text, tables: c.tables });
  }
});

/** A cell as it was written, as far as the cases go (code in backticks, the rest as its words). */
const source = (l: Inline[]): string => l.map((n) => (n.t === "code" ? `\`${n.text}\`` : n.t === "text" ? n.text : plain("children" in n ? n.children : []))).join("");

test("inline code is copied by a click, and says so; a click that ended a selection copies nothing", async () => {
  const html = render(<Md text={"run `bun test` and see https://example.com/x，好\n\n| a | b |\n|:-:|--:|\n| `1` | 2 |"} />);
  expect(html).toContain('<code class="copyable" role="button" tabindex="0" title="Copy" data-copied="Copied">bun test</code>');
  expect(html).toContain('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">https://example.com/x</a>，好');
  expect(html).toContain('<th style="text-align:center">a</th><th style="text-align:right">b</th>');
  // A code block is not a button (it is selected and copied like any text).
  expect(render(<Md text={"```\nx\n```"} />)).not.toContain("copyable");

  const g = globalThis as unknown as { navigator?: unknown; getSelection?: unknown; document?: unknown };
  const before = { navigator: g.navigator, getSelection: g.getSelection, document: g.document };
  const classes = new Set<string>();
  const el = { textContent: "bun test", classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } };
  const written: string[] = [];
  let selected = "", ranges = 0;
  try {
    Object.defineProperty(g, "navigator", { value: { clipboard: { writeText: async (s: string) => { written.push(s); } } }, configurable: true });
    g.getSelection = () => ({ toString: () => selected, removeAllRanges: () => {}, addRange: () => { ranges++; } });
    g.document = { createRange: () => ({ selectNodeContents: () => {} }) };
    copyCode({ currentTarget: el as unknown as EventTarget });
    await Bun.sleep(1);
    expect([written, [...classes]]).toEqual([["bun test"], ["copied"]]);
    selected = "bun";
    copyCode({ currentTarget: el as unknown as EventTarget });
    await Bun.sleep(1);
    expect(written).toEqual(["bun test"]);
    // No clipboard (a page on plain http), or it refuses: the code is selected instead, and nothing says "Copied".
    selected = ""; classes.clear();
    Object.defineProperty(g, "navigator", { value: {}, configurable: true });
    copyCode({ currentTarget: el as unknown as EventTarget });
    Object.defineProperty(g, "navigator", { value: { clipboard: { writeText: async () => { throw new Error("denied"); } } }, configurable: true });
    copyCode({ currentTarget: el as unknown as EventTarget });
    await Bun.sleep(1);
    expect([ranges, [...classes]]).toEqual([2, []]);
  } finally {
    Object.defineProperty(g, "navigator", { value: before.navigator, configurable: true });
    g.getSelection = before.getSelection; g.document = before.document;
  }
});
