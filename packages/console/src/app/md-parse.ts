// Markdown for agent and chat text (docs §17 M8) as plain data: headings, lists, quotes, code, tables, links, emphasis.
// The web console (md.tsx) and the phone app draw it, each with its own elements, so whatever an agent writes stays
// text. Single newlines are kept as line breaks, as chat apps show them.
export type Inline =
  | { t: "text"; text: string }
  | { t: "br" }
  | { t: "code"; text: string }
  | { t: "link"; href: string; children: Inline[] }
  | { t: "strong" | "em" | "s"; children: Inline[] };
export type Block =
  | { t: "p"; children: Inline[] }
  | { t: "code"; lang?: string; text: string }
  | { t: "heading"; level: number; children: Inline[] }
  | { t: "hr" }
  | { t: "quote"; children: Block[] }
  | { t: "table"; align: ("center" | "right" | undefined)[]; head: Inline[][]; rows: Inline[][][] }
  /** `task`: a checkbox item, ticked or not. */
  | { t: "list"; ordered: boolean; start: number; items: { task?: boolean; children: Block[] }[] };

const SAFE_URL = /^(https?:|mailto:)/i;

// ── inline ──
// Order matters: code first (its content is literal), then links, then emphasis.
// A bare address ends before a space, `<>()` or the punctuation of Chinese and Japanese (the ranges below: CJK
// punctuation, full-width forms, curly quotes), which follows an address without a space; the sentence's own punctuation after it
// is not part of it. The desktop window has the same rule in Rust (`url_end`, packages/desktop/window/src/lib.rs),
// and test/md-cases.json holds the two together.
const INLINE = /`([^`\n]+)`|!?\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()\u3000-\u303f\uff00-\uff65\u2018-\u201f]+[^\s<>().,;:!?'"\]*\u3000-\u303f\uff00-\uff65\u2018-\u201f])|\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*|__([^_\n](?:[^\n]*?[^_\n])?)__|~~([^~\n]+)~~|(?<![\w*])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?![\w*])|(?<![\w_])_([^_\s](?:[^_\n]*?[^_\s])?)_(?![\w_])/g;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    const i = m.index!;
    if (i > last) out.push(...breaks(s.slice(last, i)));
    if (m[1] !== undefined) out.push({ t: "code", text: m[1] });
    else if (m[2] !== undefined) out.push(SAFE_URL.test(m[3]!) ? { t: "link", href: m[3]!, children: parseInline(m[2]) } : { t: "text", text: m[0] });
    else if (m[4] !== undefined) out.push({ t: "link", href: m[4], children: [{ t: "text", text: m[4] }] });
    else if (m[5] !== undefined || m[6] !== undefined) out.push({ t: "strong", children: parseInline((m[5] ?? m[6])!) });
    else if (m[7] !== undefined) out.push({ t: "s", children: parseInline(m[7]) });
    else out.push({ t: "em", children: parseInline((m[8] ?? m[9])!) });
    last = i + m[0].length;
  }
  if (last < s.length) out.push(...breaks(s.slice(last)));
  return out;
}
const breaks = (s: string): Inline[] => s.split("\n").flatMap((p, i): Inline[] => [...(i ? [{ t: "br" } as const] : []), ...(p ? [{ t: "text", text: p } as const] : [])]);

// ── blocks ──
const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
// One dash is enough for a column (`:-:`), as agents write them.
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

export function parseMd(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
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
      out.push({ t: "code", ...(m[2] ? { lang: m[2] } : {}), text: body.join("\n") });
      continue;
    }
    if ((m = line.match(HEADING))) { out.push({ t: "heading", level: m[1]!.length, children: parseInline(m[2]!) }); i++; continue; }
    if (HR.test(line)) { out.push({ t: "hr" }); i++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && (QUOTE.test(lines[i]!) || !special(lines[i]!))) body.push(lines[i++]!.replace(QUOTE, ""));
      out.push({ t: "quote", children: parseMd(body.join("\n")) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : undefined));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      out.push({ t: "table", align: head.map((_, k) => align[k]), head: head.map(parseInline), rows: rows.map((r) => head.map((_, k) => parseInline(r[k] ?? ""))) });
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
      out.push({ t: "list", ordered, start, items: items.map((it) => {
        const task = it[0]!.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) it[0] = task[2]!;
        return { ...(task ? { task: task[1] !== " " } : {}), children: parseMd(it.join("\n")) };
      }) });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !special(lines[i]!, lines[i + 1])) para.push(lines[i++]!);
    if (!para.length) para.push(lines[i++]!);
    out.push({ t: "p", children: parseInline(para.join("\n")) });
  }
  return out;
}
