// Files the main agent sent into this computer's chat (send_file, docs §18.9): a click saves one to the Downloads
// folder (never over a file already there) and opens it; pictures are fetched ahead into a cache to be drawn in the
// chat. Where each file went is remembered by its id (desktop-received.json, next to desktop.json).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

const MAX = 500;
/** Pictures up to this size are fetched ahead and drawn in the chat. */
export const PICTURE_MAX_BYTES = 8 * 1024 * 1024;
const PICTURE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Opened in their folder, never by themselves: what a file manager might run. */
const RUNNABLE = new Set([".desktop", ".sh", ".bash", ".zsh", ".run", ".bin", ".appimage", ".exe", ".msi", ".bat", ".cmd", ".com", ".jar",
  ".py", ".pl", ".rb", ".js", ".mjs", ".deb", ".rpm", ".flatpakref", ".command", ".ps1", ".vbs", ".scr", ".lnk", ".url", ".elf", ".so", ""]);

export const isPicture = (name: string, size: number) => PICTURE.has(extname(name).toLowerCase()) && size <= PICTURE_MAX_BYTES;

/** A plain file name: no path, no leading dot, no control characters, at most 230 UTF-8 bytes (room for " (n)"
 *  under the file system's 255; a long name keeps its extension). */
export function plainName(raw: string): string {
  const n = basename(String(raw).replace(/\\/g, "/")).replace(/[\0-\x1f\x7f/\\]/g, "_").replace(/^\.+/, "_").trim();
  if (Buffer.byteLength(n) <= 230) return n || "file";
  const ext = /\.[^.\s]{1,16}$/.exec(n)?.[0] ?? "";
  let stem = "";
  for (const ch of n.slice(0, n.length - ext.length)) { if (Buffer.byteLength(stem + ch) > 230 - Buffer.byteLength(ext)) break; stem += ch; }
  return stem.trim() + ext || "file";
}

/** `name`, or `name (2)`, `name (3)`, … the first not taken in `dir`. */
export function freeName(dir: string, name: string): string {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; ; i++) {
    const n = i === 1 ? name : `${stem} (${i})${ext}`;
    if (!existsSync(join(dir, n))) return join(dir, n);
  }
}

/** The user's Downloads folder (`xdg-user-dir DOWNLOAD`: it has the desktop's language), else ~/Downloads. */
export function downloadsDir(): string {
  try {
    const d = execFileSync("xdg-user-dir", ["DOWNLOAD"], { encoding: "utf8", timeout: 2000 }).trim();
    if (d && d !== homedir()) return d;
  } catch { /* not installed */ }
  return join(homedir(), "Downloads");
}

/** Opens a downloaded file with its usual app; something that could run is shown in its folder instead. */
export function openDownloaded(path: string) {
  const runnable = RUNNABLE.has(extname(path).toLowerCase());
  const target = runnable ? dirname(path) : path;
  try { spawn("xdg-open", [target], { detached: true, stdio: "ignore" }).unref(); } catch { /* no opener */ }
}

export interface ReceivedDeps {
  /** Where they are remembered. */
  file: string;
  /** Where downloads go (downloadsDir), and the picture cache. */
  downloads: () => string;
  cache: string;
  open: (path: string) => void;
}

export class ReceivedFiles {
  private saved = new Map<string, string>();
  private pictures = new Map<string, string>();

  constructor(private readonly d: ReceivedDeps) {
    try {
      const j = JSON.parse(readFileSync(d.file, "utf8")) as { saved?: [string, string][] };
      for (const [id, p] of j.saved ?? []) if (typeof id === "string" && typeof p === "string") this.saved.set(id, p);
    } catch { /* none yet */ }
  }

  /** Where the file was saved, while it is still there. */
  savedPath(id: string): string | undefined {
    const p = this.saved.get(id);
    return p && existsSync(p) ? p : undefined;
  }

  /** The cached picture of this file, if fetched. */
  picture(id: string): string | undefined {
    const p = this.pictures.get(id) ?? join(this.d.cache, `${id.replace(/[^\w-]/g, "")}.img`);
    if (existsSync(p)) { this.pictures.set(id, p); return p; }
    return undefined;
  }

  keepPicture(id: string, body: Uint8Array): string {
    mkdirSync(this.d.cache, { recursive: true });
    const p = join(this.d.cache, `${id.replace(/[^\w-]/g, "")}.img`);
    writeFileSync(p, body, { mode: 0o600 });
    this.pictures.set(id, p);
    return p;
  }

  /** Saves it into the Downloads folder under a free name (no file there is replaced), not executable. */
  save(id: string, name: string, body: Uint8Array): string {
    const dir = this.d.downloads();
    mkdirSync(dir, { recursive: true });
    const p = freeName(dir, plainName(name));
    writeFileSync(p, body, { mode: 0o644, flag: "wx" });
    this.saved.set(id, p);
    while (this.saved.size > MAX) this.saved.delete(this.saved.keys().next().value!);
    try {
      mkdirSync(dirname(this.d.file), { recursive: true });
      writeFileSync(this.d.file, `${JSON.stringify({ saved: [...this.saved] })}\n`);
    } catch { /* forgotten after a restart: a click downloads it again */ }
    return p;
  }

  open(path: string) { this.d.open(path); }
}
