// Provider-independent text handling (ported from claudeclaw-v2: silent.ts,
// reactions.ts, tool-display.ts, compose.ts, channel.ts prompt formatting).
import type { Sender } from "./platform.ts";
import { toolLabel, toolTitle } from "./tool-names.ts";

// ── silent replies ─────────────────────────────────────────────────────────
export const SILENT_REPLY_TOKEN = "NO_REPLY";
const SILENT_SENTINELS = [SILENT_REPLY_TOKEN, "HEARTBEAT_OK"];
const WRAP_CHARS = "`\"'*_~";
const END_PUNCT = ".!?;:。！？；：,，";
const LEAD_RE = new RegExp(`^[${WRAP_CHARS}\\s]+`);
const TAIL_RE = new RegExp(`[${WRAP_CHARS}${END_PUNCT}\\s]+$`);
const TRAILING_RE = new RegExp(`\\s*[${WRAP_CHARS}]*NO_REPLY[${WRAP_CHARS}${END_PUNCT}\\s]*$`);

function normalizeSilent(text: string): string {
  let t = text.trim();
  if (t.startsWith("```")) t = t.replace(/^```[a-zA-Z0-9]*\s*/, "").replace(/\s*```$/, "").trim();
  return t.replace(LEAD_RE, "").replace(TAIL_RE, "");
}
export function isSilentReplyText(text: string): boolean {
  if (!text) return false;
  const norm = normalizeSilent(text);
  return SILENT_SENTINELS.some((s) => norm === s);
}
export function stripSilentToken(text: string): string {
  return text.replace(TRAILING_RE, "").replace(/\s+$/, "");
}

// ── reactions ──────────────────────────────────────────────────────────────
const REACT_TAG_RE = /\[react:([^\]]+)\]/g;
export function extractReactions(text: string): { cleanText: string; reactions: string[] } {
  if (!text || !text.includes("[react:")) return { cleanText: text ?? "", reactions: [] };
  const reactions: string[] = [];
  const stripped = text.replace(REACT_TAG_RE, (_m, emoji) => {
    const t = String(emoji).trim();
    if (t) reactions.push(t);
    return "";
  });
  const cleanText = stripped.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  return { cleanText, reactions };
}

// ── tool status line ───────────────────────────────────────────────────────
const DETAIL_KEYS = ["command", "path", "file_path", "url", "targetUrl", "target", "query", "pattern", "name", "id", "messageId", "to", "description"];
/** Input fields shown after the title, by title, where the general list doesn't fit. */
const TOOL_DETAIL: Record<string, string[]> = {
  Bash: ["command"], Shell: ["command"],
  Read: ["file_path", "path"], Write: ["file_path", "path"], Edit: ["file_path", "path"], MultiEdit: ["file_path", "path"],
  Glob: ["pattern", "path"], Grep: ["pattern", "path"], Ls: ["path"], WebFetch: ["url"], WebSearch: ["query"],
  Task: ["description", "subagent_type"], Agent: ["description", "subagent_type"],
  TodoWrite: [], AskUser: [], ScheduleWakeup: ["delaySeconds", "reason"], ToolSearch: ["query"],
};
/** Input fields where agents say why they make a call (Claude's Bash `description`, Codex `justification`, …). */
const REASON_KEYS = ["description", "reason", "justification", "explanation", "purpose"];

function toolDetail(title: string, input: unknown): { detail: string; key?: string } {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of TOOL_DETAIL[title] ?? DETAIL_KEYS) {
      const v = o[k];
      if (typeof v === "string" && v) return { detail: v, key: k };
      if (typeof v === "number" || typeof v === "boolean") return { detail: String(v), key: k };
    }
  } else if (typeof input === "string") return { detail: input };
  return { detail: "" };
}
const oneLine = (s: string, max: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? t.slice(0, max - 1) + "…" : t; };

/** The agent's own summary of why it makes this call, when its input carries one (not when that field is
 *  already the call's detail, like Task's description). */
export function toolReason(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const { key } = toolDetail(toolTitle(toolName), input);
  for (const k of REASON_KEYS) {
    const v = (input as Record<string, unknown>)[k];
    if (k !== key && typeof v === "string" && v.trim()) return oneLine(v, 200);
  }
  return undefined;
}

/** "🛠️ Bash · git status", or with the agent's reason "🛠️ Bash: Show working tree status · git status". `count`:
 *  calls in a row this line stands for ("🖥️ Desktop · screenshot ×12"); the input is the latest one's. */
export function formatToolStatus(toolName: string, input: unknown, count = 1): string {
  const { emoji, title } = toolLabel(toolName);
  const reason = toolReason(toolName, input);
  const detail = oneLine(toolDetail(title, input).detail, reason ? 100 : 180);
  const name = `${emoji} ${title}${count > 1 ? ` ×${count}` : ""}`;
  const head = reason ? `${name}: ${reason}` : name;
  return detail ? `${head} · ${detail}` : head;
}

// ── time ───────────────────────────────────────────────────────────────────
/** Accepts "UTC", "UTC+8", "+08:00", "-5", or an IANA zone ("Asia/Taipei"). */
export function formatTimestamp(d: Date, tz: string): string {
  const off = parseUtcOffset(tz);
  if (off === null) {
    try {
      const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(d);
      return `${parts} ${tz}`;
    } catch { return formatTimestamp(d, "UTC"); }
  }
  const s = new Date(d.getTime() + off * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const label = off === 0 ? "UTC" : `UTC${off > 0 ? "+" : "-"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? ":" + p(Math.abs(off) % 60) : ""}`;
  return `${s.getUTCFullYear()}-${p(s.getUTCMonth() + 1)}-${p(s.getUTCDate())} ${p(s.getUTCHours())}:${p(s.getUTCMinutes())}:${p(s.getUTCSeconds())} ${label}`;
}
export function parseUtcOffset(tz: string): number | null {
  const t = tz.trim().toUpperCase();
  if (t === "UTC" || t === "GMT" || t === "Z") return 0;
  const m = t.match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const v = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -v : v;
}

// ── reply context ──────────────────────────────────────────────────────────

/** Partial quotes (the user selected part of the replied message) are kept up to this many characters. */
export const REPLY_QUOTE_MAX = 300;
/** Otherwise the replied message's start, up to this many characters. */
export const REPLY_SNIPPET_MAX = 100;

const collapse = (s: string) => s.replace(/\s*[\r\n]+\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();

/**
 * The text shown for a replied message. A partial quote: the quote, capped at REPLY_QUOTE_MAX. Otherwise the message
 * from its start, capped at REPLY_SNIPPET_MAX and cut back to the last sentence or line end within the cap when there
 * is one (not so early that most of the cap is lost), with … when shortened. Newlines become spaces. Counts code
 * points, so CJK and emoji are never split.
 */
export function replySnippet(text: string, o: { quote?: boolean } = {}): string {
  const chars = [...text.trim()];
  const max = o.quote ? REPLY_QUOTE_MAX : REPLY_SNIPPET_MAX;
  if (chars.length <= max) return collapse(chars.join(""));
  let cut = max;
  if (!o.quote) {
    const head = chars.slice(0, max);
    const min = Math.floor(max / 3);
    for (let i = head.length - 1; i >= min; i--) {
      const c = head[i]!;
      if (c === "\n") { cut = i; break; }
      // CJK full stops end a sentence on their own; . ! ? need a following space (not "3.14", "e.g.x").
      if ("。！？…".includes(c) || (".!?".includes(c) && /\s/.test(chars[i + 1] ?? ""))) { cut = i + 1; break; }
    }
  }
  return `${collapse(chars.slice(0, cut).join(""))}…`;
}

/** `[Replying to <author> <HH:MM>: "<snippet>"]`; the author is "you" for the bot's own message. */
export function renderReplyLine(r: { author: string; fromBot: boolean; sentAt?: number; snippet: string }, tz: string): string {
  const who = r.fromBot ? "you" : r.author;
  const at = r.sentAt ? ` ${formatTimestamp(new Date(r.sentAt), tz).slice(11, 16)}` : "";
  return `[Replying to ${who}${at}: "${r.snippet}"]`;
}

// ── prompt composition ─────────────────────────────────────────────────────
export function renderSourceLine(platform: string, sender: Sender): string {
  const P = platform.charAt(0).toUpperCase() + platform.slice(1);
  const ident = [sender.username ? `@${sender.username}` : "", sender.id].filter(Boolean).join(" · ");
  return `[${P} from ${sender.name} (${ident})]`;
}

export interface PromptItem {
  text: string;
  receivedAt: number;
  /** "[Telegram from …]" style line, or "[label]" for non-human origins. */
  sourceLine: string;
  /** Text is already a complete prompt (no "Message:" prefix). */
  raw?: boolean;
  /** Lines between the source line and "Message:" (e.g. the reply context). */
  context?: string[];
  /** The message this one replies to (shown by the console; the agent gets it through `context`). */
  /** messageId: in a console chat, the key of the message it answers (an app jumps there). */
  reply?: { author: string; fromBot: boolean; snippet: string; messageId?: string };
}

const header = (it: PromptItem) => [it.sourceLine, ...(it.raw ? [] : it.context ?? [])].join("\n");

export function formatPromptBody(item: PromptItem, tz: string): string {
  const stamp = formatTimestamp(new Date(item.receivedAt), tz);
  return item.raw ? `[${stamp}]\n${item.sourceLine}\n${item.text}` : `[${stamp}]\n${header(item)}\nMessage: ${item.text}`;
}

export function mergeQueued(items: PromptItem[], tz: string, dropped: string[] = []): string {
  if (items.length === 1 && dropped.length === 0) return formatPromptBody(items[0]!, tz);
  const blocks = ["[Queued messages while agent was busy]"];
  if (dropped.length) {
    blocks.push([`[${dropped.length} earlier message${dropped.length === 1 ? "" : "s"} dropped due to queue cap]`, ...dropped.map((s) => `  - ${s}`)].join("\n"));
  }
  items.forEach((it, i) => {
    const stamp = formatTimestamp(new Date(it.receivedAt), tz);
    blocks.push(`---\nQueued #${i + 1}\n[${stamp}]\n${header(it)}\n${it.raw ? it.text : `Message: ${it.text}`}`);
  });
  return blocks.join("\n\n");
}

export function isPassthroughSlashCommand(text: string): boolean {
  const t = text.trim();
  if (!t || t.includes("\n")) return false;
  return /^\/[a-zA-Z][\w:-]*(\s+\S.*?)?$/.test(t);
}

export interface PendingNote { at: number; label: string; text: string }
export function formatPendingForPrompt(notes: PendingNote[], tz: string): string {
  if (!notes.length) return "";
  const lines = ["[Activity on this channel since your last turn — including messages sent on your behalf. Already-seen context.]"];
  for (const n of notes) {
    const time = formatTimestamp(new Date(n.at), tz).slice(11, 16);
    const t = n.text.length > 600 ? n.text.slice(0, 599) + "…" : n.text;
    lines.push(`- ${time} — ${n.label}: ${t}`);
  }
  lines.push("", "Treat this as already-seen context. Do NOT re-post or echo it. Reference it only if relevant.");
  return lines.join("\n");
}

// ── system prompt fragments ────────────────────────────────────────────────
export const BRAND_PROMPT = "You are running inside UniQlaw, a multi-channel agent daemon. Messages reach you from chat platforms (Telegram, Discord, …), scheduled jobs, and other agent sessions; each user message is prefixed with its timestamp and source.";

export function dirScopePrompt(projectDir: string, inbox?: string): string {
  return [
    `CRITICAL SECURITY CONSTRAINT: You are scoped to the project directory: ${projectDir}`,
    "You MUST NOT read, write, edit, or delete any file outside this directory.",
    "You MUST NOT run bash commands that modify anything outside this directory (no cd /, no /etc, no ~/, no ../.. escapes).",
    "If a request requires accessing files outside the project, refuse and explain why.",
    ...(inbox ? [`One exception: files other agents send you (send_file) are kept in ${inbox}; you may read them there (and copy them into the project).`] : []),
  ].join("\n");
}

/** For sessions that can call worker_start: where workers may run and with which profiles. */
export function workersPrompt(roots: string[], profiles: { name: string; provider: string; model?: string }[],
  computers: { name: string; online: boolean; access?: "connected" | "disconnected"; profiles: { name: string; provider: string; model?: string }[]; roots: string[] }[] = []): string {
  const prof = (ps: { name: string; provider: string; model?: string }[]) => ps.map((p) => `\`${p.name}\` (${p.provider}${p.model ? ` ${p.model}` : ""})`).join(", ") || "none offered";
  return [
    "## Workers",
    "`worker_start` runs another coding agent on this machine, in its own directory, and hands it a task. Delegating there is allowed even "
      + "when the directory is outside your own scope: the worker runs in that directory under its own profile and permissions, and UniQlaw enforces the allowed list below.",
    `Allowed worker directories (and their subdirectories): ${roots.map((r) => `\`${r}\``).join(", ")}.`,
    `Worker profiles: ${profiles.map((p) => `\`${p.name}\` (${p.provider}${p.model ? ` ${p.model}` : ""})`).join(", ")}.`,
    "Use one worker per task and directory, give it a self-contained task, and use agent_ask to `worker:<name>` for follow-ups. A human may take a worker over; then it refuses your messages until they detach.",
    ...(computers.length ? [
      "Other computers paired with you: `worker_start` with `computer` runs the worker there (its shell, files and logins are that computer's; directories are paths on it). It is then `worker:<name>@<computer>`. An offline computer keeps its running workers going but takes no new work until it is back.",
      ...computers.map((c) => `- \`${c.name}\` (${!c.online ? "offline" : c.access === "disconnected" ? "disconnected by its user: no new work, asks or stops until they connect it" : "online"}): profiles ${prof(c.profiles)}; directories ${c.roots.map((r) => `\`${r}\``).join(", ") || "unknown"}.`),
    ] : []),
  ].join("\n");
}

export const SILENT_REPLY_PROMPT = [
  "## Silent Replies", "",
  "You are in a multi-party channel. Not every message needs a reply from you — e.g. two other people are talking to each other, the message is not addressed to you, it is an off-topic aside, or you genuinely have nothing meaningful to add.", "",
  "In those cases, output exactly this and nothing else:", "", "NO_REPLY", "",
  "Strict rules:",
  "- Output must be those 8 characters alone. No backticks, no quotes, no bold, no code fence, no trailing period, no emoji, no leading or trailing text.",
  "- Never embed NO_REPLY inside a sentence or explanation. If you want to say anything at all, just reply normally and do NOT include the token.",
  "- When unsure whether to chime in, prefer silence.",
].join("\n");

export const REACTION_PROMPT = "To react to the user's message with an emoji, include `[react:<emoji>]` anywhere in your reply (it is removed from the text and applied as a native reaction). A reply consisting only of reaction tags sends just the reaction.";

/** For sessions with no chat of their own (heartbeat, cron jobs, "global"…). */
export function internalSessionPrompt(channelKey: string): string {
  return [
    "## Internal session",
    `You are the internal session \`${channelKey}\`. You have no chat of your own and no human is reading this session directly.`,
    "- To tell a human something, use `notify` with a chat target (e.g. \"telegram:<chatId>\"); `agents_list` shows each chat session's target.",
    "- To have a chat session talk to its own human (with its own context), use `agent_trigger`.",
    "- To get information from another session without a human seeing it, use `agent_ask`.",
    "- Your final reply is only delivered where the job/heartbeat config says (replyTo); if it says none, nothing you write is shown unless you send it with a tool.",
  ].join("\n");
}

/** Memory section for chat and internal sessions: how to use UniQlaw memory, plus MEMORY.md itself. */
export function memoryPrompt(memoryText: string, opts: { canWrite: boolean; promotable?: boolean }): string {
  return [
    "## Memory",
    "UniQlaw memory is your long-term memory. It is shared by every session of this assistant (all chats, heartbeat, cron) and survives restarts and provider changes. It is the only memory system to use here: don't keep memories in other places (no provider-native memory files).",
    "- `memory/MEMORY.md`: curated long-term memory, included below. A nightly consolidation pass (dreaming) maintains it from the daily notes; don't edit it directly.",
    "- `memory/YYYY-MM-DD.md`: daily notes. Not included in your context; find things with `memory_search`, read with `memory_get`.",
    "- An entry that starts with ⚠️未定 contradicts another entry and it is not known which holds (both are kept; the prefix says when and by whom the other was written). Don't rely on either: check the source or ask.",
    ...(opts.canWrite ? ["- When you learn something worth keeping (a preference, a decision, a fact about a person or project, a commitment, a lesson), save it with `memory_write`: one short self-contained entry per call, with enough context to be understood months later. Don't save secrets, and don't save what's already below."] : []),
    ...(opts.canWrite && opts.promotable === false ? ["- Notes written from this session (a group chat or a background job) stay searchable in the daily notes but are never promoted into MEMORY.md automatically."] : []),
    "- Before answering about earlier conversations, decisions, people or preferences that aren't in your context, call `memory_search` first.",
    "",
    memoryText ? `### MEMORY.md\n${memoryText}` : "### MEMORY.md\n(empty so far)",
  ].join("\n");
}

export function busToolsPrompt(toolNames: string[]): string {
  return [
    "## UniQlaw tools",
    `You have these UniQlaw MCP tools (server "uniqlaw"): ${toolNames.map((n) => `\`${n}\``).join(", ")}. Use them directly — do not search for them.`,
    ...(toolNames.includes("agents_list") ? ["- `agents_list`: discover other agent sessions you can reach."] : []),
    ...(toolNames.includes("agent_ask") ? ["- `agent_ask`: ask another session something; its answer comes back to YOU (no human sees it)."] : []),
    ...(toolNames.includes("agent_trigger") ? ["- `agent_trigger`: make another session answer ITS OWN human on its own chat."] : []),
    ...(toolNames.includes("a2a_discover") ? ["- `a2a_discover`: the A2A agents you can `agent_ask` as `a2a:<name>` (found on this machine and the LAN by themselves); `a2a_connect` remembers one at a URL."] : []),
    ...(toolNames.includes("notify") ? ["- `notify`: send text you wrote to a chat target (a human sees it verbatim)."] : []),
    ...(toolNames.includes("send_file") ? ["- `send_file`: post a local file (image, audio, voice note, video, document) to your chat or another chat target, where a human can see and download it (rather than naming a path on your machine they can't open). Use it instead of calling a chat platform's API. With an agent as target (`worker:<name>`, `worker:<name>@<computer>`, `main:<name>`, or `agent:<session>` for a chat's session) the file is copied to that agent's machine and it is told where; on a computer that is the only way it can read your file."] : []),
    ...(toolNames.includes("suggest_replies") ? ["- `suggest_replies`: offer the human a few next steps as buttons under your reply (where the chat supports it)."] : []),
    ...(toolNames.includes("ask_user") ? ["- `ask_user`: ask the human multiple-choice questions and wait for the answers (only if you have no built-in tool for that)."] : []),
    ...(toolNames.includes("chat_title") ? ["- `chat_title`: give this chat a short title once its topic is clear (where the chat shows one)."] : []),
    ...(toolNames.includes("worker_start") ? ["- `worker_start` / `worker_stop`: run another coding agent (a profile) in a directory on this machine and hand it work; follow up with `agent_ask` to `worker:<name>`."] : []),
    ...(toolNames.includes("cron_save") ? ["- `cron_list` / `cron_save` / `cron_delete`: manage your scheduled jobs (validated cron; prefer these over editing job files)."] : []),
    ...(toolNames.includes("daemon_restart") ? ["- `daemon_restart` (operator's own chat only; `uniqlaw restart` / `reload` from a shell does the same): restart or reload UniQlaw gracefully. It returns at once: finish your reply as usual — the restart waits for it, and you get a `[uniqlaw]` notice as a new turn when it is back."] : []),
    "When you receive a message from another agent session, answer once and stop; do not reply to replies unless asked a question.",
  ].join("\n");
}

/** Extra system prompt for worker sessions (started by another session via worker_start). */
/** `ownerOnMain`: on a computer, a worker a main daemon started: its owner is a session there, whose name the worker
 *  is not given (what it is shown, `uplink[:<id>]`, names the link), so it is told the name that always works. */
export function workerSessionPrompt(channelKey: string, cwd: string, owner?: string, o: { ownerOnMain?: boolean } = {}): string {
  const from = o.ownerOnMain ? "an agent session of the main daemon that started you (your owner)"
    : owner ? `the agent session \`${owner}\` (your owner)` : "another agent session";
  // Without an owner on record (or one that is no session) there is nobody the lines below could reach.
  const reach = o.ownerOnMain || owner;
  return [
    "## Worker session",
    `You are \`${channelKey}\`, a coding agent working in \`${cwd}\`. Follow that directory's own project instructions (CLAUDE.md, AGENTS.md, …).`,
    `Tasks come from ${from}; your final reply to each task is returned to it, not to a human. `
      + "End each task with a short report: what you changed (files), how you checked it, and anything left open.",
    ...(reach ? [
      "That reply ends the task for your owner, so a reply that only says work is in progress reads there as the result. "
        + "When you leave work running (a background command or subagent) and go on in a later turn of your own, the final reply of that turn is delivered to your owner as a new message by itself: "
        + "write it as the report, do not send it a second time, and end a turn that has nothing to tell with `NO_REPLY`.",
      "To reach your owner in the middle of a turn (a question you can't go on without, a result it should have now), use `agent_ask` with `to: \"owner\"`"
        + (o.ownerOnMain ? "; `agents_list` shows the main daemon's other sessions as `main:<name>`." : "."),
    ] : []),
    "A human may attach to this session and talk to you directly; then you are answering them, and their instructions win.",
  ].join("\n");
}

// ── tool input as YAML (permission prompts) ────────────────────────────────
/** Keys shown first: what the call runs or touches. */
const LEAD_KEYS = ["command", "file_path", "notebook_path", "path", "filePath", "url", "pattern"];
const PLAIN = /^[^\s\-?:,[\]{}#&*!|>'"%@`][^:#\n]*$/;
const RESERVED = /^(true|false|yes|no|on|off|null|~|[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?|0x[\da-f]+|\.inf|\.nan)$/i;

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  return s && PLAIN.test(s) && !/\s$/.test(s) && !RESERVED.test(s) ? s : JSON.stringify(s);
}

function yamlLines(v: unknown, ind: string): string[] {
  if (typeof v === "string" && v.includes("\n")) {
    // Block scalar: an indentation indicator when the first line starts with a space; `-` when there is no final newline.
    const body = v.replace(/\n$/, "");
    const head = `|${/^\n*[ \t]/.test(body) ? "2" : ""}${v.endsWith("\n") ? "" : "-"}`;
    return [head, ...body.split("\n").map((l) => (l ? `${ind}${l}` : ""))];
  }
  if (Array.isArray(v)) {
    if (!v.length) return ["[]"];
    const out: string[] = [""];
    for (const x of v) {
      const [first, ...rest] = yamlLines(x, `${ind}  `);
      const nested = x && typeof x === "object" && first === "";
      if (nested) { const [a, ...b] = rest; out.push(`${ind}- ${a!.trimStart()}`, ...b); }
      else out.push(`${ind}- ${first}`, ...rest);
    }
    return out;
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>);
    if (!entries.length) return ["{}"];
    entries.sort(([a], [b]) => (LEAD_KEYS.indexOf(a) + 1 || 99) - (LEAD_KEYS.indexOf(b) + 1 || 99));
    const out: string[] = [""];
    for (const [k, x] of entries) {
      const [first, ...rest] = yamlLines(x, `${ind}  `);
      out.push(first === "" ? `${ind}${yamlScalar(k)}:` : `${ind}${yamlScalar(k)}: ${first}`, ...rest);
    }
    return out;
  }
  return [yamlScalar(v)];
}

/** A tool call's input as readable YAML: multi-line strings (commands, file contents, edits) as block scalars, the
 *  command or path first. For people only (permission prompts): not meant to be parsed back. */
export function toolInputYaml(input: unknown): string {
  if (typeof input === "string") return input;
  const lines = yamlLines(input, "");
  return (lines[0] === "" ? lines.slice(1) : lines).join("\n");
}
