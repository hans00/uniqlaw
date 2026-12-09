// Markdown pipe tables (GFM): find them, and render them for platforms that have no table of their own (docs §19.2–19.3).
import { endsWithStreamCursor } from "./settle.ts";

export type TableAlign = "left" | "center" | "right" | undefined;

export interface MdTable {
  header: string[];
  /** Every row has header.length cells (short rows padded with "", extra cells dropped, as GFM does). */
  rows: string[][];
  /** From the separator row (`:--`, `:-:`, `--:`); undefined where it says nothing. */
  align: TableAlign[];
}

export type MdPart = { kind: "text"; md: string } | { kind: "table"; table: MdTable; md: string };

const SEP_CELL = /^\s*:?-+:?\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** Cells of one table line: split on unescaped `|`, outer pipes optional, `\|` unescaped. */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (c === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function separator(line: string, cols: number): TableAlign[] | undefined {
  if (!line.includes("-")) return undefined;
  const cells = splitTableRow(line);
  if (cells.length !== cols || !cells.every((c) => SEP_CELL.test(c))) return undefined;
  return cells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : undefined));
}

const isRowLine = (l: string) => l.includes("|") && l.trim() !== "";

/**
 * Split Markdown into text and tables. A table is a header line with `|`, a separator line with the same number of
 * cells, and the `|` lines that follow (unlike GFM, a line without a `|` ends the table: models often write a sentence
 * right after one). Tables inside fenced code are left alone. A header must be more than one cell
 * or use outer pipes, so a lone "a | b" sentence followed by "---" (a setext heading) is not a table.
 */
export function splitMarkdownTables(md: string): MdPart[] {
  const lines = md.split("\n");
  const parts: MdPart[] = [];
  let text: string[] = [];
  let fence: string | undefined;
  const flush = () => { if (text.length) { parts.push({ kind: "text", md: text.join("\n") }); text = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FENCE.exec(line);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = undefined; text.push(line); continue; }
    if (f) { fence = f[1]; text.push(line); continue; }
    const next = lines[i + 1];
    if (isRowLine(line) && next !== undefined) {
      const header = splitTableRow(line);
      const align = (header.length > 1 || line.trim().startsWith("|")) ? separator(next, header.length) : undefined;
      if (align) {
        const body: string[] = [line, next];
        const rows: string[][] = [];
        let j = i + 2;
        for (; j < lines.length && isRowLine(lines[j]!) && !FENCE.test(lines[j]!); j++) {
          body.push(lines[j]!);
          const cells = splitTableRow(lines[j]!);
          rows.push(header.map((_, k) => cells[k] ?? ""));
        }
        flush();
        parts.push({ kind: "table", table: { header, rows, align }, md: body.join("\n") });
        i = j - 1;
        continue;
      }
    }
    text.push(line);
  }
  flush();
  return parts;
}

/**
 * Replace every table in `md` with what `render` returns (text around it is kept as is). While a reply is streaming
 * (it ends with the stream cursor, appended to the last line) a table at the end may be unfinished and its last line
 * carries the cursor: it is left as Markdown until more text follows.
 */
export function replaceTables(md: string, render: (t: MdTable) => string): string {
  const parts = splitMarkdownTables(md);
  if (!parts.some((p) => p.kind === "table")) return md;
  const open = endsWithStreamCursor(md) ? parts.length - 1 : -1;
  return parts.map((p, i) => (p.kind === "table" && i !== open ? render(p.table) : p.md)).join("\n");
}

/** Display width in a monospace font: East Asian wide characters count 2. */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
  return w;
}

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0x303e) || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x2fffd) || (code >= 0x30000 && code <= 0x3fffd);
}

/** Inline Markdown a cell may hold, reduced to its text (for monospace and plain renderings). */
export function cellPlainText(cell: string): string {
  return cell
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/<br\s*\/?>/gi, " ");
}

/** Width of the aligned rendering (columns joined by two spaces). */
export function alignedWidth(t: MdTable): number {
  return columnWidths(t).reduce((a, w) => a + w, 0) + 2 * Math.max(0, t.header.length - 1);
}

function columnWidths(t: MdTable): number[] {
  return t.header.map((_, j) => Math.max(...[t.header, ...t.rows].map((r) => visibleWidth(cellPlainText(r[j] ?? "")))));
}

/** Columns padded to line up in a monospace font, a ─ rule under the header. Cell Markdown is reduced to text. */
export function tableToAligned(t: MdTable): string {
  const widths = columnWidths(t);
  const pad = (s: string, j: number) => {
    const gap = Math.max(0, widths[j]! - visibleWidth(s));
    const a = t.align[j];
    if (a === "right") return " ".repeat(gap) + s;
    if (a === "center") return " ".repeat(gap >> 1) + s + " ".repeat(gap - (gap >> 1));
    return s + " ".repeat(gap);
  };
  const line = (r: string[]) => r.map((c, j) => pad(cellPlainText(c), j)).join("  ").trimEnd();
  return [line(t.header), widths.map((w) => "─".repeat(w)).join("  "), ...t.rows.map(line)].join("\n");
}

/**
 * One paragraph per row, a "Header: value" line per non-empty cell; reads well on a phone, where a wide table would
 * scroll sideways. Values keep their inline Markdown (the platform's own conversion handles it); `bold` wraps the
 * header in `**` (Markdown platforms), off for plain text.
 */
export function tableToList(t: MdTable, o: { bold?: boolean } = {}): string {
  const label = (h: string, j: number) => {
    const name = cellPlainText(h) || `#${j + 1}`;
    return o.bold ? `**${name}**` : name;
  };
  return t.rows.map((r) => r.map((c, j) => (c ? `${label(t.header[j]!, j)}: ${c}` : "")).filter(Boolean).join("\n")).join("\n\n");
}

/** RFC 4180 CSV of the table (header first), with cell Markdown reduced to text. */
export function tableToCsv(t: MdTable): string {
  const q = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [t.header, ...t.rows].map((r) => r.map((c) => q(cellPlainText(c))).join(",")).join("\r\n") + "\r\n";
}
