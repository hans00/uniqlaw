// Markdown → Slack Block Kit messages (docs §19.2): prose in `markdown` blocks (Slack renders standard Markdown),
// pipe tables in `table` blocks, plus a plain `text` fallback for notifications, search and other bots.
import { cellPlainText, endsWithStreamCursor, replaceTables, splitMarkdownTables, tableToAligned, type MdTable } from "@uniqlaw/core";
import { chunkText } from "./download.ts";
import { fixEmphasis, markdownToMrkdwn } from "./format.ts";

/** Slack's limits (docs.slack.dev table-block, markdown-block, chat.postMessage). */
export const SLACK_LIMITS = {
  /** Per message, counted after Slack expands markdown blocks (see markdownBlockCount). */
  blocks: 50,
  /** Cumulative over all markdown blocks of one message. */
  markdownChars: 12_000,
  tableRows: 100,
  tableCols: 20,
  /** Cumulative over all table cells of one message (and per table). */
  tableChars: 10_000,
  /** data_table block: paginated and sortable; rows include the header; cells must be raw_text (S0). */
  dataTableRows: 200,
  dataTableChars: 20_000,
  dataTablePage: 20,
  /** `text` is truncated by Slack past 40,000 characters. */
  text: 38_000,
} as const;

export interface SlackMessage {
  text: string;
  blocks: Record<string, unknown>[];
  /** The Markdown each block came from (same order), for splitting the message again. Not sent. */
  parts: string[];
}

/** A table that did not fit in a table block: the block shows its first rows, the whole table goes out as a file. */
export interface OversizeTable { table: MdTable; shownRows: number }

const WRAP_AT = 40;

/** Inline Markdown of a table cell → rich_text_section elements (bold, italic, strike, code, links). */
export function inlineToRichText(md: string, base: Record<string, boolean> = {}): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const re = /`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|<(https?:\/\/[^>\s]+)>|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s][^*]*?)\*|(?<!\w)_([^_\s][^_]*?)_(?!\w)/g;
  const style = (extra: Record<string, boolean>) => {
    const s = { ...base, ...extra };
    return Object.keys(s).length ? { style: s } : {};
  };
  let last = 0;
  for (const m of md.matchAll(re)) {
    if (m.index! > last) out.push({ type: "text", text: md.slice(last, m.index), ...style({}) });
    if (m[1] !== undefined) out.push({ type: "text", text: m[1], ...style({ code: true }) });
    else if (m[2] !== undefined) out.push({ type: "link", url: m[3], text: m[2], ...style({}) });
    else if (m[4] !== undefined) out.push({ type: "link", url: m[4], ...style({}) });
    else if (m[5] !== undefined || m[6] !== undefined) out.push(...inlineToRichText(m[5] ?? m[6]!, { ...base, bold: true }));
    else if (m[7] !== undefined) out.push(...inlineToRichText(m[7], { ...base, strike: true }));
    else out.push(...inlineToRichText(m[8] ?? m[9]!, { ...base, italic: true }));
    last = m.index! + m[0].length;
  }
  if (last < md.length) out.push({ type: "text", text: md.slice(last), ...style({}) });
  return out;
}

const HAS_INLINE = /`|\*\*|__|~~|\[[^\]]+\]\(|<https?:|(^|\W)\*\S|(?<!\w)_[^_\s][^_]*_(?!\w)/;

function cell(text: string, header: boolean): Record<string, unknown> {
  const t = text.replace(/<br\s*\/?>/gi, "\n");
  // Slack may refuse an empty text; a space keeps the cell blank.
  if (!header && !HAS_INLINE.test(t)) return { type: "raw_text", text: t || " " };
  const elements = t ? inlineToRichText(t, header ? { bold: true } : {}) : [{ type: "text", text: " " }];
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
}

const NUMERIC = /^[-+]?[$€£¥]?\s?[\d,]*\.?\d+\s?(%|[kKmMbB])?$/;

/** The table block for `t` (rows and columns already within limits). */
export function tableBlock(t: MdTable): Record<string, unknown> {
  const cols = t.header.length;
  const settings = t.header.map((_, j) => {
    const body = t.rows.map((r) => r[j] ?? "").filter((c) => c.trim());
    const align = t.align[j] ?? (body.length && body.every((c) => NUMERIC.test(c.trim())) ? "right" : undefined);
    const wrap = [t.header[j]!, ...body].some((c) => c.length > WRAP_AT);
    // {} = defaults (the docs also allow null, but @slack/types does not).
    return { ...(align ? { align } : {}), ...(wrap ? { is_wrapped: true } : {}) };
  });
  const last = settings.findLastIndex((s) => Object.keys(s).length > 0);
  return {
    type: "table",
    rows: [t.header, ...t.rows].map((r, i) => r.slice(0, cols).map((c) => cell(c, i === 0))),
    ...(last >= 0 ? { column_settings: settings.slice(0, last + 1) } : {}),
  };
}

/** A data_table block (S0: a bot can post one; `raw_number` cells are refused, so every cell is raw_text). */
export function dataTableBlock(t: MdTable, caption: string): Record<string, unknown> {
  const cols = t.header.length;
  return {
    type: "data_table",
    caption,
    page_size: SLACK_LIMITS.dataTablePage,
    rows: [t.header, ...t.rows].map((r) => Array.from({ length: cols }, (_, j) => ({ type: "raw_text", text: cellPlainText(r[j] ?? "").trim() || " " }))),
  };
}

/** The last heading of the text before a table, as its caption. */
function captionFrom(prev: string | undefined): string {
  const h = prev?.match(/^#{1,6}[ \t]+.+$/gm)?.at(-1);
  return (h ? cellPlainText(h.replace(/^#+[ \t]+|[ \t]+#+[ \t]*$/g, "")).trim() : "Table").slice(0, 200) || "Table";
}

/**
 * How many blocks Slack stores for a markdown block (checked against real Slack, §19 S0): each
 * heading, thematic break and pipe table becomes a block of its own; everything between them (paragraphs, lists, code,
 * quotes) is one rich_text. A message holds 50 blocks after this expansion, so a reply with many short sections is
 * refused (invalid_blocks / msg_blocks_too_long) long before the 12,000-character limit.
 */
export function markdownBlockCount(md: string): number {
  let n = 0;
  let run = false;
  let fence: string | null = null;
  let table = false;
  for (const line of md.split("\n")) {
    const f = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (fence) { if (f && line.trim().startsWith(fence)) fence = null; continue; }
    if (f) { fence = f[1]!.slice(0, 3); if (!run) { n++; run = true; } table = false; continue; }
    const t = line.trim();
    if (!t) { table = false; continue; }
    if (/^#{1,6}\s/.test(t) || /^([-*_])(\s*\1){2,}$/.test(t)) { n++; run = false; table = false; continue; }
    if (t.startsWith("|")) { if (!table) { n++; table = true; run = false; } continue; }
    table = false;
    if (!run) { n++; run = true; }
  }
  return n;
}

/** Markdown text cut into pieces that each start at a heading or thematic break (outside code), so a message can end
 *  between sections; a piece over `maxChars` is cut further. */
function sections(md: string, maxChars: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of md.split("\n")) {
    const f = /^\s{0,3}(```+|~~~+)/.exec(line);
    if (fence) { if (f && line.trim().startsWith(fence)) fence = null; }
    else if (f) fence = f[1]!.slice(0, 3);
    else if (cur.some((l) => l.trim()) && (/^\s{0,3}#{1,6}\s/.test(line) || /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line))) { out.push(cur.join("\n")); cur = []; }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join("\n"));
  return out.map((s) => s.trimEnd()).filter((s) => s.trim()).flatMap((s) => (s.length > maxChars ? chunkText(s, maxChars) : [s]));
}

function messageOf(blocks: Record<string, unknown>[], parts: string[]): SlackMessage {
  return { text: fallbackText(parts.map((x) => x.trim()).join("\n\n")), blocks, parts };
}

/**
 * The message cut in two, for when Slack refuses it as too big (msg_blocks_too_long): S0 found that limit depends on
 * the content Slack expands (a 9×6 table plus ~45 blocks of prose was refused, either alone was fine), so it can't be
 * predicted exactly. Splits between blocks, else a markdown block between sections; undefined if it can't be cut.
 */
export function splitSlackMessage(m: SlackMessage): [SlackMessage, SlackMessage] | undefined {
  if (m.blocks.length >= 2) {
    const at = Math.ceil(m.blocks.length / 2);
    return [messageOf(m.blocks.slice(0, at), m.parts.slice(0, at)), messageOf(m.blocks.slice(at), m.parts.slice(at))];
  }
  const b = m.blocks[0];
  if (b?.type !== "markdown") return undefined;
  const secs = sections(String(b.text), SLACK_LIMITS.markdownChars);
  const pieces = secs.length >= 2 ? secs : chunkText(String(b.text), Math.ceil(String(b.text).length / 2) + 1);
  if (pieces.length < 2) return undefined;
  const at = Math.ceil(pieces.length / 2);
  const [x, y] = [pieces.slice(0, at).join("\n\n"), pieces.slice(at).join("\n\n")];
  return [messageOf([{ type: "markdown", text: x }], [x]), messageOf([{ type: "markdown", text: y }], [y])];
}

const cellChars = (t: MdTable) => [t.header, ...t.rows].reduce((a, r) => a + r.reduce((b, c) => b + c.length, 0), 0);

/** Cut a table to Slack's table-block limits: at most 20 columns, 100 rows (incl. header), 10,000 cell characters. */
function fitTable(t: MdTable, charBudget: number): { table: MdTable; cut: boolean } {
  const cols = Math.min(t.header.length, SLACK_LIMITS.tableCols);
  const narrow = (r: string[]) => r.slice(0, cols);
  const header = narrow(t.header);
  let chars = header.reduce((a, c) => a + c.length, 0);
  const rows: string[][] = [];
  for (const r of t.rows) {
    const n = narrow(r);
    const c = n.reduce((a, x) => a + x.length, 0);
    if (rows.length + 1 >= SLACK_LIMITS.tableRows || chars + c > charBudget) break;
    rows.push(n);
    chars += c;
  }
  const cut = cols < t.header.length || rows.length < t.rows.length;
  return { table: { header, rows, align: t.align.slice(0, cols) }, cut };
}

/** The plain fallback: today's mrkdwn conversion, tables as aligned code blocks. */
function fallbackText(md: string): string {
  const t = markdownToMrkdwn(replaceTables(md, (tb) => "```\n" + tableToAligned(tb) + "\n```"));
  return t.length > SLACK_LIMITS.text ? t.slice(0, SLACK_LIMITS.text - 1) + "…" : t;
}

/**
 * Markdown → one or more Slack messages, each within Slack's per-message limits. While a reply is still streaming
 * (its text ends with the stream cursor) a table at the very end may be incomplete: it stays in the markdown block
 * (which renders pipe tables itself) until the next line arrives, so rows don't flicker in and out of a table block.
 */
export function markdownToSlackMessages(source: string): { messages: SlackMessage[]; oversize: OversizeTable[] } {
  const md = fixEmphasis(source);
  const live = endsWithStreamCursor(md);
  let parts = splitMarkdownTables(md);
  // The runtime appends the cursor to the last line ("| a | b | ▍"), so an unfinished table is the last part.
  const end = parts.at(-1);
  if (live && end?.kind === "table") parts = [...parts.slice(0, -1), { kind: "text", md: end.md }];

  const messages: SlackMessage[] = [];
  const oversize: OversizeTable[] = [];
  let blocks: Record<string, unknown>[] = [];
  let srcs: string[] = [];
  let mdChars = 0;
  let tableChars = 0;
  let stored = 0; // blocks after Slack expands the markdown blocks
  let open = -1; // index of the markdown block the current text part is filling, in this message
  const close = () => {
    open = -1;
    if (!blocks.length) return;
    messages.push(messageOf(blocks, srcs));
    blocks = []; srcs = []; mdChars = 0; tableChars = 0; stored = 0;
  };
  const room = (mdLen: number, tblLen: number, nStored = 1) =>
    blocks.length + 1 <= SLACK_LIMITS.blocks && stored + nStored <= SLACK_LIMITS.blocks &&
    mdChars + mdLen <= SLACK_LIMITS.markdownChars && tableChars + tblLen <= SLACK_LIMITS.tableChars;

  for (const [i, p] of parts.entries()) {
    if (p.kind === "text") {
      if (!p.md.trim()) continue;
      for (const piece of sections(p.md, SLACK_LIMITS.markdownChars)) {
        const n = markdownBlockCount(piece);
        if (!room(piece.length + 2, 0, n)) close();
        // Sections of one text part share a markdown block while they fit in the message.
        if (open >= 0) {
          blocks[open]!.text = `${blocks[open]!.text}\n\n${piece}`;
          srcs[srcs.length - 1] = `${srcs.at(-1)}\n\n${piece}`;
        } else {
          open = blocks.push({ type: "markdown", text: piece }) - 1;
          srcs.push(piece);
        }
        mdChars += piece.length + 2;
        stored += n;
      }
      open = -1;
      continue;
    }
    const whole = cellChars(p.table);
    const fits = p.table.header.length <= SLACK_LIMITS.tableCols && p.table.rows.length < SLACK_LIMITS.tableRows && whole <= SLACK_LIMITS.tableChars;
    if (fits) {
      if (!room(0, whole)) close();
      stored++;
      blocks.push(tableBlock(p.table));
      srcs.push(p.md);
      tableChars += whole;
      continue;
    }
    // Too big for a table block but within data_table's limits: a paginated, sortable data_table in a message of its own.
    if (p.table.header.length <= SLACK_LIMITS.tableCols && p.table.rows.length < SLACK_LIMITS.dataTableRows && whole <= SLACK_LIMITS.dataTableChars) {
      close();
      const prev = parts[i - 1];
      blocks.push(dataTableBlock(p.table, captionFrom(prev?.kind === "text" ? prev.md : undefined)));
      srcs.push(p.md);
      close();
      continue;
    }
    // Too big for a table block: a message of its own with the first rows and a note; the caller attaches the rest.
    close();
    const { table } = fitTable(p.table, SLACK_LIMITS.tableChars);
    const note = `_Showing ${table.rows.length} of ${p.table.rows.length} rows${table.header.length < p.table.header.length ? ` and ${table.header.length} of ${p.table.header.length} columns` : ""}; the full table is attached as table.csv._`;
    blocks.push(tableBlock(table), { type: "markdown", text: note });
    srcs.push(p.md, note);
    close();
    oversize.push({ table: p.table, shownRows: table.rows.length });
  }
  close();
  return { messages, oversize };
}
