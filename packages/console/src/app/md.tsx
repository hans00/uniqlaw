/** @jsxImportSource preact */
// Draws md-parse.ts's blocks as Preact elements, never HTML (docs §17 M8).
import type { ComponentChildren, JSX } from "preact";
import { t } from "./i18n.ts";
import { parseInline, parseMd, type Block, type Inline } from "./md-parse.ts";

/** A click on inline code copies it and says "Copied" over it for a moment (styles.css `.copyable`), as a tap does
 *  on the phone and a click in the desktop app. Not when the click ended a selection inside it; without a clipboard
 *  (plain http) the code is selected instead, ready for the keyboard's copy. */
export function copyCode(e: { currentTarget: EventTarget | null }) {
  const el = e.currentTarget as HTMLElement | null;
  if (!el || (typeof getSelection === "function" && getSelection()?.toString())) return;
  const said = () => { el.classList.add("copied"); setTimeout(() => el.classList.remove("copied"), 1400); };
  const select = () => { const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(r); };
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!clip?.writeText) { select(); return; }
  void clip.writeText(el.textContent ?? "").then(said, select);
}
const copyCodeKey = (e: KeyboardEvent & { currentTarget: EventTarget | null }) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); copyCode(e); } };

const spans = (l: Inline[]): ComponentChildren[] => l.map((n) => {
  switch (n.t) {
    case "text": return n.text;
    case "br": return <br />;
    case "code": return <code class="copyable" role="button" tabIndex={0} title={t("Copy")} data-copied={t("Copied")} onClick={copyCode} onKeyDown={copyCodeKey}>{n.text}</code>;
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
