// Files sent from this computer, remembered by name (desktop-files.json, next to desktop.json): the transcript
// keeps only a sent file's name, and a picture sent from here can still be drawn from where it was picked. The
// newest path wins for a name; the last 300 are kept.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";

const MAX = 300;
const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
/** How long a file's being there (or not) is trusted before it is looked at again. */
const RECHECK_MS = 30_000;

export const isImage = (path: string) => IMAGE.has(extname(path).toLowerCase());

export class SentFiles {
  private byName = new Map<string, string>();
  private seen = new Map<string, { at: number; there: boolean }>();

  constructor(private readonly file: string) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(j)) for (const e of j) if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string") this.byName.set(e[0], e[1]);
    } catch { /* none yet */ }
  }

  /** Paths just sent. */
  remember(paths: string[]) {
    if (!paths.length) return;
    for (const p of paths) { const n = basename(p); this.byName.delete(n); this.byName.set(n, p); }
    while (this.byName.size > MAX) this.byName.delete(this.byName.keys().next().value!);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, `${JSON.stringify([...this.byName])}\n`);
    } catch { /* only pictures in the chat are lost */ }
  }

  /** The picture sent under this name, if it is one and still there. */
  imageOf(name: string, now = Date.now()): string | undefined {
    const p = this.byName.get(name);
    if (!p || !isImage(p)) return undefined;
    let s = this.seen.get(p);
    if (!s || now - s.at > RECHECK_MS) { s = { at: now, there: existsSync(p) }; this.seen.set(p, s); }
    return s.there ? p : undefined;
  }
}
