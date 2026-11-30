import { expect, test } from "bun:test";
import { chunkHtml, htmlToPlain, markdownToTelegramHtml } from "../src/format.ts";

test("markdown subset → Telegram HTML", () => {
  expect(markdownToTelegramHtml("## Title\n**bold** <x> & `a<b`")).toBe("<b>Title</b>\n<b>bold</b> &lt;x&gt; &amp; <code>a&lt;b</code>");
  expect(markdownToTelegramHtml("```ts\nconst a = 1 < 2;\n```")).toBe("<pre>const a = 1 &lt; 2;</pre>");
});

test("tables render aligned inside <pre>, CJK counted double-width", () => {
  const html = markdownToTelegramHtml("| a | 名稱 |\n|---|---|\n| xx | y |\n");
  expect(html.startsWith("<pre>")).toBe(true);
  expect(html).toContain("a   名稱");
});

test("chunkHtml splits on paragraphs and never emits empty chunks", () => {
  const html = ["a".repeat(30), "b".repeat(30), "c".repeat(30)].join("\n\n");
  const chunks = chunkHtml(html, 40);
  expect(chunks).toEqual(["a".repeat(30), "b".repeat(30), "c".repeat(30)]);
  expect(chunkHtml("x".repeat(100), 40).every((c) => c.length > 0 && c.length <= 40)).toBe(true);
});

test("markdown links become <a href>; links Telegram can't open keep their label", () => {
  expect(markdownToTelegramHtml("see [the docs](https://example.com/a?x=1&y=2) now"))
    .toBe('see <a href="https://example.com/a?x=1&amp;y=2">the docs</a> now');
  expect(markdownToTelegramHtml("[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))"))
    .toBe('<a href="https://en.wikipedia.org/wiki/Rust_(programming_language)">Rust</a>');
  expect(markdownToTelegramHtml('[**PR** `#12`](https://github.com/o/r/pull/12 "title")'))
    .toBe('<a href="https://github.com/o/r/pull/12"><b>PR</b> <code>#12</code></a>');
  expect(markdownToTelegramHtml("<https://example.com/x>")).toBe('<a href="https://example.com/x">https://example.com/x</a>');
  // Codex file links: a local path is not a link on Telegram.
  expect(markdownToTelegramHtml("edited [src/app.ts:12](/home/u/repo/src/app.ts:12)")).toBe("edited src/app.ts:12");
  expect(markdownToTelegramHtml('[x](javascript:alert("1"))')).toBe("x");
  // Inside code, nothing is a link.
  expect(markdownToTelegramHtml("`[a](https://b.c)`")).toBe("<code>[a](https://b.c)</code>");
  expect(markdownToTelegramHtml("a [b] (c) <d>")).toBe("a [b] (c) &lt;d&gt;");
});

test("plain fallback keeps a link's target", () => {
  expect(htmlToPlain(markdownToTelegramHtml("[docs](https://e.com/?a=1&b=2) and <https://e.com>"))).toBe("docs (https://e.com/?a=1&b=2) and https://e.com");
});
