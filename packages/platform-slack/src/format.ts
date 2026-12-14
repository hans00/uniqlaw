// Markdown → Slack mrkdwn, and emoji → Slack reaction shortcodes.

const PUNCT = /[\p{P}\p{S}]/u;
const edge = (c: string | undefined) => c === undefined || /\s/u.test(c) || PUNCT.test(c);

/** Inline code spans of one line of text: a run of N backticks to the next run of exactly N (`` a ` b ``). Returns [start, end) pairs. */
function inlineCode(text: string): [number, number][] {
  const out: [number, number][] = [];
  const runs = [...text.matchAll(/`+/g)];
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!;
    const close = runs.slice(i + 1).find((r) => r[0].length === open[0].length);
    if (!close) continue;
    out.push([open.index!, close.index! + close[0].length]);
    i = runs.indexOf(close);
  }
  return out;
}

/** The message as [text, isCode] pieces: fenced blocks (``` or ~~~, any length, unclosed ones run to the end), indented
 *  code blocks (not inside a list) and inline code spans (multi-backtick included). Pieces join back to the input. */
function codeSplit(md: string): [string, boolean][] {
  const out: [string, boolean][] = [];
  const push = (t: string, code: boolean) => { if (!t) return; const l = out.at(-1); if (l && l[1] === code) l[0] += t; else out.push([t, code]); };
  let fence: { ch: string; n: number } | null = null;
  let prevBlank = true, inList = false, inIndented = false;
  for (const line of md.split(/(?<=\n)/)) {
    const body = line.replace(/\n$/, "");
    if (fence) {
      push(line, true);
      const c = new RegExp(`^\\s{0,3}${fence.ch === "`" ? "`" : "~"}{${fence.n},}\\s*$`).test(body);
      if (c) fence = null;
      continue;
    }
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(body);
    if (f) { fence = { ch: f[1]![0]!, n: f[1]!.length }; push(line, true); prevBlank = false; inIndented = false; continue; }
    const blank = !body.trim();
    const indented = /^( {4,}|\t)/.test(body);
    if (indented && !inList && (prevBlank || inIndented) && !blank) { push(line, true); inIndented = true; prevBlank = false; continue; }
    if (blank) { push(line, false); prevBlank = true; continue; } // an indented block can go on after blank lines
    if (!indented) { inList = /^\s{0,3}([-*+]|\d+[.)])\s/.test(body); inIndented = false; }
    prevBlank = false;
    let at = 0;
    for (const [s, e] of inlineCode(line)) { push(line.slice(at, s), false); push(line.slice(s, e), true); at = e; }
    push(line.slice(at), false);
  }
  return out;
}

/**
 * Slack's markdown block follows CommonMark: `**` opens or closes bold only when it is "flanking". A `**` that has
 * punctuation inside and a letter or CJK character outside does not (`**重點：**文字`, `**「A」**內容`, `價格**$5**元`),
 * and shows as literal asterisks. Punctuation at the edge of such a span moves outside it (`**重點**：文字`), which reads
 * the same and parses. Code is left alone, and so is a span holding a link, image or autolink (its brackets are syntax).
 */
export function fixEmphasis(md: string): string {
  return codeSplit(md).map(([seg, code]) => {
    if (code) return seg;
    return seg.replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, (m, inner: string, at: number, whole: string) => {
      if (/\]\(|\]\[|!\[|<[^>\s]+>/.test(inner)) return m;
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
