// Files kept for later: a file sent to a session (send_file to an agent) or into a console chat (docs §18.9).
// Names come from agents and other computers, so only a plain file name is ever used, under a fresh prefix.
import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import { basename, join } from "node:path";

/** Bytes a kept file's name may take: a file system allows 255, keepFile's prefix takes up to 22. */
const NAME_BYTES = 220;

/** Cut to at most `max` UTF-8 bytes, never inside a character. */
function cutBytes(s: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch);
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

/** A file name safe to use in a directory of ours: no path, no leading dots, no control characters, at most
 *  NAME_BYTES bytes (a long name keeps its extension). */
export function safeFileName(raw: string): string {
  const b = basename(String(raw).replace(/\\/g, "/"));
  const n = b.replace(/[\0-\x1f\x7f/\\]/g, "_").replace(/^\.+/, "_").trim();
  if (Buffer.byteLength(n) <= NAME_BYTES) return n || "file";
  const ext = /\.[^.\s]{1,16}$/.exec(n)?.[0] ?? "";
  return cutBytes(n.slice(0, n.length - ext.length), NAME_BYTES - Buffer.byteLength(ext)).trim() + ext || "file";
}

/** A path segment for a session key or computer name (`worker:fix` → `worker_fix`). */
export function safeSegment(raw: string): string {
  return String(raw).replace(/[^\w.-]/g, "_").replace(/^\.+/, "_").slice(0, 120) || "_";
}

/** Where files sent to a session (send_file to an agent) are kept: `<attachments>/agent/<session>/`. */
export function agentInbox(attachmentsDir: string, session: string): string {
  return join(attachmentsDir, "agent", safeSegment(session));
}

/** Copies (or moves) `src` into `dir` as `<time>-<random>-<name>`, so files of the same name never meet. */
export function keepFile(dir: string, src: string, name: string, move = false): string {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}-${safeFileName(name)}`);
  if (move) { try { renameSync(src, dest); return dest; } catch { /* another file system: copy */ } }
  copyFileSync(src, dest);
  return dest;
}
