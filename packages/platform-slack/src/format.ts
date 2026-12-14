// Markdown → Slack mrkdwn, and emoji → Slack reaction shortcodes.

const PUNCT = /[\p{P}\p{S}]/u;
const edge = (c: string | undefined) => c === undefined || /\s/u.test(c) || PUNCT.test(c);

/**
 * Slack's markdown block follows CommonMark: `**` opens or closes bold only when it is "flanking". A `**` that has
 * punctuation inside and a letter or CJK character outside does not (`**重點：**文字`, `**「A」**內容`, `價格**$5**元`),
 * and shows as literal asterisks. Punctuation at the edge of such a span moves outside it (`**重點**：文字`), which reads
 * the same and parses. Code is left alone.
 */
export function fixEmphasis(md: string): string {
  return md.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g).map((seg, i) => {
    if (i % 2 === 1) return seg;
    return seg.replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, (m, inner: string, at: number, whole: string) => {
      const lead = /^[\p{P}\p{S}]+/u.exec(inner)?.[0] ?? "";
      const core = inner.slice(lead.length);
      const trail = /[\p{P}\p{S}]+$/u.exec(core)?.[0] ?? "";
      const body = core.slice(0, core.length - trail.length);
      if (!body.trim() || (!lead && !trail)) return m;
      const before = [...whole.slice(0, at)].at(-1), after = [...whole.slice(at + m.length)][0];
      if (!((trail && !edge(after)) || (lead && !edge(before)))) return m;
      return `${lead}**${body}**${trail}`;
    });
  }).join("");
}

/** Minimal Markdown → mrkdwn: bold, strike, links, headings, bullet stars. Code spans/blocks untouched. */
export function markdownToMrkdwn(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts.map((p, i) => {
    if (i % 2 === 1) return p; // code
    return p
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
      .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
      .replace(/\*\*(.+?)\*\*/g, "*$1*")
      .replace(/__(.+?)__/g, "*$1*")
      .replace(/~~(.+?)~~/g, "~$1~")
      .replace(/^(\s*)[-*]\s+/gm, "$1• ");
  }).join("");
}

const EMOJI_NAMES: Record<string, string> = {
  "👍": "+1", "👎": "-1", "❤️": "heart", "❤": "heart", "🔥": "fire", "🎉": "tada", "👀": "eyes", "✅": "white_check_mark",
  "❌": "x", "😂": "joy", "🙏": "pray", "👏": "clap", "🤔": "thinking_face", "😊": "blush", "😄": "smile", "🌸": "cherry_blossom",
  "💯": "100", "🚀": "rocket", "⭐": "star", "😢": "cry", "😮": "open_mouth", "🙌": "raised_hands", "👌": "ok_hand", "💪": "muscle",
  "⚠️": "warning", "✨": "sparkles", "🤖": "robot_face", "📝": "memo", "🆗": "ok", "😅": "sweat_smile",
};

/** "👍" → "+1", ":fire:" → "fire", "fire" → "fire"; unknown unicode → undefined. */
export function slackReactionName(emoji: string): string | undefined {
  const e = emoji.trim();
  if (EMOJI_NAMES[e]) return EMOJI_NAMES[e];
  const m = /^:?([a-z0-9_+\-']+):?$/i.exec(e);
  return m ? m[1]!.toLowerCase() : undefined;
}
