/** @jsxImportSource preact */
// Draws md-parse.ts's blocks as Preact elements, never HTML (docs §17 M8).
import type { ComponentChildren, JSX } from "preact";
import { parseInline, parseMd, type Block, type Inline } from "./md-parse.ts";

const spans = (l: Inline[]): ComponentChildren[] => l.map((n) => {
  switch (n.t) {
    case "text": return n.text;
    case "br": return <br />;
    case "code": return <code>{n.text}</code>;
    case "link": return <a href={n.href} target="_blank" rel="noopener noreferrer">{spans(n.children)}</a>;
    case "strong": return <strong>{spans(n.children)}</strong>;
    case "em": return <em>{spans(n.children)}</em>;
    case "s": return <s>{spans(n.children)}</s>;
  }
});
export const inline = (s: string): ComponentChildren[] => spans(parseInline(s));

function draw(b: Block): JSX.Element {
  switch (b.t) {
    case "p": return <p>{spans(b.children)}</p>;
    case "code": return <pre class="codeblock" data-lang={b.lang}><code>{b.text}</code></pre>;
    case "heading": { const H = `h${Math.min(b.level + 2, 6)}` as "h3"; return <H>{spans(b.children)}</H>; }
    case "hr": return <hr />;
    case "quote": return <blockquote>{b.children.map(draw)}</blockquote>;
    case "table": {
      const align = (k: number) => (b.align[k] ? `text-align:${b.align[k]}` : undefined);
      return <div class="table-wrap"><table>
        <thead><tr>{b.head.map((h, k) => <th style={align(k)}>{spans(h)}</th>)}</tr></thead>
        <tbody>{b.rows.map((r) => <tr>{r.map((c, k) => <td style={align(k)}>{spans(c)}</td>)}</tr>)}</tbody>
      </table></div>;
    }
    case "list": {
      const lis = b.items.map((it) => {
        // A tight item's first paragraph is shown inline (nested lists and later blocks stay blocks).
        const [first, ...rest] = it.children;
        const content = first?.t === "p" ? [spans(first.children), ...rest.map(draw)] : it.children.map(draw);
        return <li class={it.task !== undefined ? "task" : undefined}>{it.task !== undefined && <input type="checkbox" checked={it.task} disabled />}{content}</li>;
      });
      return b.ordered ? <ol start={b.start === 1 ? undefined : b.start}>{lis}</ol> : <ul>{lis}</ul>;
    }
  }
}

export function Md({ text, class: cls }: { text: string; class?: string }) {
  return <div class={`md ${cls ?? ""}`}>{parseMd(text).map(draw)}</div>;
}
