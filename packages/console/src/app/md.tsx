/** @jsxImportSource preact */
// Markdown for agent and chat text (docs §17 M8): headings, lists, quotes, code, tables, links, emphasis. It builds
// Preact elements and never HTML, so whatever an agent writes stays text. Single newlines are kept as line breaks,
// as chat apps show them.
import type { ComponentChildren, JSX } from "preact";

const SAFE_URL = /^(https?:|mailto:)/i;

// ── inline ──
// Order matters: code first (its content is literal), then links, then emphasis.
const INLINE = /`([^`\n]+)`|!?\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]])|\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*|__([^_\n](?:[^\n]*?[^_\n])?)__|~~([^~\n]+)~~|(?<![\w*])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?![\w*])|(?<![\w_])_([^_\s](?:[^_\n]*?[^_\s])?)_(?![\w_])/g;

export function inline(s: string): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    const i = m.index!;
    if (i > last) out.push(...breaks(s.slice(last, i)));
    if (m[1] !== undefined) out.push(<code>{m[1]}</code>);
    else if (m[2] !== undefined) out.push(SAFE_URL.test(m[3]!) ? <a href={m[3]} target="_blank" rel="noopener noreferrer">{inline(m[2])}</a> : m[0]);
    else if (m[4] !== undefined) out.push(<a href={m[4]} target="_blank" rel="noopener noreferrer">{m[4]}</a>);
    else if (m[5] !== undefined || m[6] !== undefined) out.push(<strong>{inline((m[5] ?? m[6])!)}</strong>);
    else if (m[7] !== undefined) out.push(<s>{inline(m[7])}</s>);
    else out.push(<em>{inline((m[8] ?? m[9])!)}</em>);
    last = i + m[0].length;
  }
  if (last < s.length) out.push(...breaks(s.slice(last)));
  return out;
}
function breaks(s: string): ComponentChildren[] {
  const parts = s.split("\n");
  return parts.flatMap((p, i) => (i ? [<br />, p] : [p]));
}

// ── blocks ──
const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

function blocks(src: string): JSX.Element[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: JSX.Element[] = [];
  let i = 0;
  const special = (l: string, next?: string) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || (l.includes("|") && next !== undefined && TABLE_SEP.test(next));
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    let m: RegExpMatchArray | null;
    if ((m = line.match(FENCE))) {
      const close = new RegExp(`^\\s{0,3}${m[1]![0] === "`" ? "`" : "~"}{${m[1]!.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.push(<pre class="codeblock" data-lang={m[2] || undefined}><code>{body.join("\n")}</code></pre>);
      continue;
    }
    if ((m = line.match(HEADING))) { const H = `h${Math.min(m[1]!.length + 2, 6)}` as "h3"; out.push(<H>{inline(m[2]!)}</H>); i++; continue; }
    if (HR.test(line)) { out.push(<hr />); i++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && (QUOTE.test(lines[i]!) || !special(lines[i]!))) body.push(lines[i++]!.replace(QUOTE, ""));
      out.push(<blockquote>{blocks(body.join("\n"))}</blockquote>);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : undefined));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      out.push(<div class="table-wrap"><table>
        <thead><tr>{head.map((h, k) => <th style={align[k] ? `text-align:${align[k]}` : undefined}>{inline(h)}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr>{head.map((_, k) => <td style={align[k] ? `text-align:${align[k]}` : undefined}>{inline(r[k] ?? "")}</td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }
    if ((m = line.match(ITEM))) {
      const indent = m[1]!.length;
      const ordered = /\d/.test(m[2]!);
      const start = ordered ? parseInt(m[2]!, 10) : 1;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const im = l.match(ITEM);
        if (im && im[1]!.length <= indent + 1 && /\d/.test(im[2]!) === ordered) { items.push([im[3]!]); i++; continue; }
        if (!l.trim()) {
          // A blank line ends the list unless the next line is still inside it.
          const n = lines[i + 1];
          if (n !== undefined && (n.match(ITEM)?.[1]!.length ?? -1) >= indent && n.match(ITEM) && /\d/.test(n.match(ITEM)![2]!) === ordered) { i++; continue; }
          if (n !== undefined && /^\s+/.test(n) && n.search(/\S/) > indent) { items.at(-1)!.push(""); i++; continue; }
          break;
        }
        if (/^\s/.test(l) && l.search(/\S/) > indent) { items.at(-1)!.push(l.slice(Math.min(l.search(/\S/), indent + 4))); i++; continue; }
        if (!special(l)) { items.at(-1)!.push(l.trim()); i++; continue; }
        break;
      }
      const lis = items.map((it) => {
        const task = it[0]!.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) it[0] = task[2]!;
        const body = blocks(it.join("\n"));
        // A tight item's first paragraph is shown inline (nested lists and later blocks stay blocks).
        const content = body[0]?.type === "p" ? [(body[0].props as { children: ComponentChildren }).children, ...body.slice(1)] : body;
        return <li class={task ? "task" : undefined}>{task && <input type="checkbox" checked={task[1] !== " "} disabled />}{content}</li>;
      });
      out.push(ordered ? <ol start={start === 1 ? undefined : start}>{lis}</ol> : <ul>{lis}</ul>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !special(lines[i]!, lines[i + 1])) para.push(lines[i++]!);
    if (!para.length) para.push(lines[i++]!);
    out.push(<p>{inline(para.join("\n"))}</p>);
  }
  return out;
}

export function Md({ text, class: cls }: { text: string; class?: string }) {
  return <div class={`md ${cls ?? ""}`}>{blocks(text)}</div>;
}
