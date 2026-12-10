import { replaceTables, tableToList } from "@uniqlaw/core";

// LINE renders plain text only (and a proportional font, so aligned columns don't line up): flatten Markdown, and
// turn tables into a "Header: value" list per row (docs §19.3).
export function markdownToPlain(md: string): string {
  return replaceTables(md, (t) => tableToList(t))
    .replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .trim();
}
