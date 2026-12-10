// Telegram rich messages (Bot API 10.1+, docs §19.3): sendRichMessage / editMessageText with rich_message.markdown.
// Rich Markdown is GFM (tables, headings, lists, quotes, code) plus Telegram extras and arbitrary HTML. Agents write
// GFM, so the text goes through as is, except for what Telegram would read differently: raw HTML, `$` math,
// `||spoiler||`, `==mark==`, links to local paths and images (which Telegram would fetch as media).

/** Rich messages hold up to 32,768 characters; leave room for the escapes added here. */
export const TG_RICH_LIMIT = 30_000;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const LINKABLE = /^(?:https?:\/\/|mailto:|tg:\/\/)/i;

function escapeInline(s: string, tableLine: boolean): string {
  let out = s
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/g, (_m, alt: string, url: string) => (LINKABLE.test(url) ? `[${alt || url}](${url})` : alt))
    .replace(/\[([^\]\n]+)\]\(<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"\n]*")?\)/g, (m, label: string, url: string) => (LINKABLE.test(url) ? m : label))
    .replace(/<(?!(?:https?|mailto|tg):[^\s<>]+>)/g, "\\<")
    .replace(/\$/g, "\\$")
    .replace(/==/g, "\\=\\=");
  if (!tableLine) out = out.replace(/\|\|/g, "\\|\\|");
  return out;
}

/** Agent Markdown → Telegram rich Markdown (code spans and fenced code untouched). */
export function toRichMarkdown(md: string): string {
  let fence: string | undefined;
  return md.split("\n").map((line) => {
    const f = FENCE.exec(line);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = undefined; return line; }
    if (f) { fence = f[1]; return line; }
    const tableLine = /^\s*\|.*\|\s*$/.test(line);
    return line.split(/(`+[^`]*?`+)/g).map((p, i) => (i % 2 ? p : escapeInline(p, tableLine))).join("");
  }).join("\n");
}

/** Split at blank lines outside fenced code, each piece ≤ max (a single longer paragraph is cut at line ends, a
 *  single longer line into pieces of max). */
export function chunkRichMarkdown(md: string, max = TG_RICH_LIMIT): string[] {
  if (md.length <= max) return md ? [md] : [];
  const paras: string[] = [];
  let cur: string[] = [];
  let fence: string | undefined;
  for (const line of md.split("\n")) {
    const f = FENCE.exec(line);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = undefined; }
    else if (f) fence = f[1];
    else if (!line.trim() && cur.length) { paras.push(cur.join("\n")); cur = []; continue; }
    cur.push(line);
  }
  if (cur.length) paras.push(cur.join("\n"));
  const out: string[] = [];
  let buf = "";
  const push = (p: string) => {
    if (buf && buf.length + 2 + p.length > max) { out.push(buf); buf = ""; }
    buf = buf ? `${buf}\n\n${p}` : p;
  };
  for (const p of paras) {
    if (p.length <= max) { push(p); continue; }
    for (const line of p.split("\n")) {
      if (buf && buf.length + 1 + line.length > max) { out.push(buf); buf = ""; }
      if (line.length <= max) { buf = buf ? `${buf}\n${line}` : line; continue; }
      // A single line over the limit: in pieces, none of it dropped.
      for (let i = 0; i < line.length; i += max) {
        const piece = line.slice(i, i + max);
        if (piece.length === max || i + max < line.length) out.push(piece); else buf = piece;
      }
    }
  }
  if (buf) out.push(buf);
  return out;
}

const SKIP_KEYS = new Set(["type", "url", "language", "align", "valign", "id", "custom_emoji_id", "format"]);

/** Best-effort plain text of a received RichMessage ({ blocks: RichBlock[] }): its text leaves, one block per line. */
export function richMessageText(rich: unknown): string {
  const words = (v: unknown, key = ""): string[] => {
    if (typeof v === "string") return SKIP_KEYS.has(key) ? [] : [v];
    if (Array.isArray(v)) return v.flatMap((x) => words(x, key));
    if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => words(x, k));
    return [];
  };
  const blocks = (rich as { blocks?: unknown[] } | undefined)?.blocks;
  return Array.isArray(blocks) ? blocks.map((b) => words(b).join("")).filter((s) => s.trim()).join("\n") : "";
}
