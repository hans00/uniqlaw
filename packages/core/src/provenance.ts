// File lineage for the approval judge (docs §10.4): where the content of a file came from, recorded from the actions
// the harness observed. A copy, a move, an archive extracted or a download names its source, so a later request on
// the file shows the chain back to it (`cp .tmp/h/x.yaml .` ← `tar -xzf <attachment> -C .tmp/h` ← the attachment).
// A fact about the process, not a trust label: the judge weighs what is done with the content.
import { lstatSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { analyzeShell, type ShellDialect } from "./shell.ts";

export interface LineageSource { kind: "url" | "path"; id: string }
export interface Derivation {
  /** Absolute path whose content comes from `from` (a directory: what was extracted into it). */
  dest: string;
  from: LineageSource;
  /** The command that did it (agent-written text). */
  via: string;
  /** The destination is a directory something was unpacked into: only files changed since count. */
  unpackedInto?: boolean;
}
/** One step of a file's lineage, nearest first. `attachment`: a file a human sent with a message. */
export interface LineageHop { kind: "path" | "url" | "attachment"; id: string; via?: string }

const SHELL_TOOLS = new Set(["bash", "shell", "local_shell", "exec", "exec_command", "run_command", "powershell"]);
const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
const expandHome = (p: string) => (p === "~" ? process.env.HOME ?? p : p.startsWith("~/") ? `${process.env.HOME}/${p.slice(2)}` : p);
const abs = (p: string, cwd: string) => resolve(cwd, expandHome(p));
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const literal = (s: string) => !/[$`*?[\]{}]/.test(s);

/** Options that take a value, per program (so the value is not read as a path). */
const VALUE_OPTS: Record<string, Set<string>> = {
  cp: new Set(["-t", "--target-directory", "-S", "--suffix"]), mv: new Set(["-t", "--target-directory", "-S", "--suffix"]),
  install: new Set(["-t", "--target-directory", "-m", "--mode", "-o", "--owner", "-g", "--group", "-S", "--suffix"]),
  rsync: new Set(["-e", "--rsh", "--exclude", "--include", "--filter", "-f", "--chmod", "--chown", "--log-file", "--password-file"]),
};

/** What a request copies, moves, unpacks or downloads, and from where. Shell requests only (Write and Edit write the
 *  agent's own text). Unknown or dynamic words are skipped: no lineage is better than a wrong one. */
export function derivationsOf(tool: string, input: unknown, cwd: string, dialect: ShellDialect = "unknown"): Derivation[] {
  if (!SHELL_TOOLS.has(tool.toLowerCase())) return [];
  const o = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const cmd = typeof o?.command === "string" ? o.command : undefined;
  if (!cmd) return [];
  const a = analyzeShell(cmd, dialect);
  const out: Derivation[] = [];
  let here = cwd;
  const via = cmd.replace(/\s+/g, " ").trim().slice(0, 200);
  const real = a.commands.filter((w) => w[0] !== "cd");
  for (const words of a.commands) {
    const [name, ...args] = words;
    if (!name) continue;
    if (name === "cd") {
      const d = args.find((x) => !x.startsWith("-"));
      if (a.sequential && d && literal(d) && d !== "-") here = abs(d, here); else return out;
      continue;
    }
    if (name === "cp" || name === "mv" || name === "install" || name === "rsync") {
      const vo = VALUE_OPTS[name]!;
      let target: string | undefined;
      const pos: string[] = [];
      for (let k = 0; k < args.length; k++) {
        const x = args[k]!;
        if (x === "-t" || x === "--target-directory") { target = args[++k]; continue; }
        if (x.startsWith("--target-directory=")) { target = x.slice(19); continue; }
        if (vo.has(x)) { k++; continue; }
        if (x.startsWith("-")) continue;
        pos.push(x);
      }
      if (!target) target = pos.pop();
      // Remote copies (rsync host:path) are another machine's files: not followed here.
      if (!target || !pos.length || ![target, ...pos].every(literal) || [target, ...pos].some((p) => /^[^/\s]*[^\\/]:/.test(p))) continue;
      const t = abs(target, here);
      const into = pos.length > 1 || target.endsWith("/") || isDir(t);
      for (const s of pos) out.push({ dest: into ? join(t, basename(abs(s, here))) : t, from: { kind: "path", id: abs(s, here) }, via });
      continue;
    }
    if (name === "tar" || name === "bsdtar") {
      const first = args[0] ?? "";
      const extract = args.some((x) => x === "--extract" || x === "--get") || /^-?[A-Za-wyz]*x/.test(first) || args.some((x) => /^-[A-Za-z]*x[A-Za-z]*$/.test(x));
      if (!extract) continue;
      let file: string | undefined; let dir: string | undefined;
      for (let k = 0; k < args.length; k++) {
        const x = args[k]!;
        if (x === "-C" || x === "--directory") { dir = args[++k]; continue; }
        if (x.startsWith("--directory=")) { dir = x.slice(12); continue; }
        if (x.startsWith("--file=")) { file = x.slice(7); continue; }
        if (x === "--file") { file = args[++k]; continue; }
        // A cluster with f takes the next word as the archive (`-xzf a.tgz`, old style `xzf a.tgz`).
        if ((k === 0 || x.startsWith("-")) && !x.startsWith("--") && /^-?[A-Za-z]+$/.test(x) && x.includes("f")) { file = args[++k]; continue; }
      }
      if (!file || file === "-" || !literal(file) || (dir && !literal(dir))) continue;
      out.push({ dest: dir ? abs(dir, here) : here, from: { kind: "path", id: abs(file, here) }, via, unpackedInto: true });
      continue;
    }
    if (name === "unzip" || name === "7z" || name === "7za") {
      const pos = args.filter((x) => !x.startsWith("-"));
      const z = name === "unzip" ? pos[0] : pos[0] === "x" || pos[0] === "e" ? pos[1] : undefined;
      if (!z || !literal(z)) continue;
      const dIdx = args.indexOf("-d");
      const d = name === "unzip" ? (dIdx >= 0 ? args[dIdx + 1] : undefined) : args.find((x) => x.startsWith("-o"))?.slice(2) || undefined;
      if (d && !literal(d)) continue;
      out.push({ dest: d ? abs(d, here) : here, from: { kind: "path", id: abs(z, here) }, via, unpackedInto: true });
      continue;
    }
    if (name === "curl" || name === "wget") {
      const url = args.find(isUrl);
      if (!url) continue;
      let dest: string | undefined;
      for (let k = 0; k < args.length; k++) {
        const x = args[k]!;
        // Short options cluster (`-sSo out`): o takes the next word, O names the file after the URL.
        const cluster = /^-[A-Za-z]+$/.test(x) ? x : "";
        if (name === "curl" && (x === "--output" || cluster.endsWith("o"))) dest = args[k + 1];
        else if (name === "curl" && (x === "--remote-name" || cluster.includes("O"))) dest = basename(new URL(url).pathname) || undefined;
        else if (name === "wget" && (x === "-O" || x === "--output-document")) dest = args[k + 1];
        else if (name === "wget" && x.startsWith("--output-document=")) dest = x.slice(18);
      }
      if (name === "wget" && dest === undefined) {
        const p = args.indexOf("-P");
        dest = join(p >= 0 ? args[p + 1] ?? "." : ".", basename(new URL(url).pathname) || "index.html");
      }
      if (dest === undefined && real.length === 1) dest = a.redirects.find((r) => r.op !== "<")?.target;
      if (dest && dest !== "-" && literal(dest) && dest !== "/dev/null") out.push({ dest: abs(dest, here), from: { kind: "url", id: url }, via });
      continue;
    }
    // `cat a > b`: one command whose output goes to a file.
    if ((name === "cat" || name === "head" || name === "tail") && real.length === 1) {
      const src = args.filter((x) => !x.startsWith("-") && !/^\d+$/.test(x));
      const dest = a.redirects.find((r) => r.op !== "<")?.target;
      if (src.length === 1 && dest && literal(src[0]!) && literal(dest) && dest !== "/dev/null") out.push({ dest: abs(dest, here), from: { kind: "path", id: abs(src[0]!, here) }, via });
    }
  }
  return out;
}

/** Lineage records of one session (in memory). */
export class Lineage {
  private byDest = new Map<string, Derivation & { at: number; until?: number }>();
  private attachments = new Map<string, string>();

  /** A file a human sent with a message (absolute path → its name). */
  addAttachment(path: string, name?: string) { this.attachments.set(resolve(path), name ?? basename(path)); }
  isAttachment(path: string): boolean { return this.attachments.has(resolve(path)); }

  record(d: Derivation, at = Date.now()) {
    // A file copied from itself (cp x x) or a loop adds nothing.
    if (d.from.kind === "path" && resolve(d.from.id) === resolve(d.dest)) return;
    const key = resolve(d.dest);
    const old = this.byDest.get(key);
    // Seen again (the action's end): keep when it started, which the unpacked files' ctime is compared with.
    if (old && old.from.id === d.from.id && old.via === d.via) return;
    this.byDest.set(key, { ...d, at });
    if (this.byDest.size > 2000) this.byDest.delete(this.byDest.keys().next().value!);
  }
  /** The action ended: files changed in an unpacked directory after now are later edits, not from the archive. */
  finish(ds: Derivation[], at = Date.now()) {
    for (const d of ds) { const r = this.byDest.get(resolve(d.dest)); if (r?.unpackedInto && r.from.id === d.from.id && r.until === undefined) r.until = at; }
  }
  /** The agent wrote the whole file itself (Write): its content no longer comes from elsewhere. */
  forget(path: string) { this.byDest.delete(resolve(path)); }
  clear() { this.byDest.clear(); }

  /** Where `path`'s content came from, nearest first (at most 6 steps). A file inside a directory something was
   *  unpacked into counts only if it changed while the unpacking ran (ctime: extraction keeps the archive's mtime). */
  of(path: string): LineageHop[] {
    const hops: LineageHop[] = [];
    const seen = new Set<string>();
    let cur = resolve(path);
    while (hops.length < 6 && !seen.has(cur)) {
      seen.add(cur);
      if (hops.length && this.attachments.has(cur)) { hops[hops.length - 1]!.kind = "attachment"; break; }
      const d = this.find(cur);
      if (!d) break;
      hops.push({ kind: d.from.kind === "path" && this.attachments.has(resolve(d.from.id)) ? "attachment" : d.from.kind, id: d.from.id, via: d.via });
      if (d.from.kind !== "path") break;
      cur = resolve(d.from.id);
    }
    return hops;
  }

  private find(p: string): (Derivation & { at: number }) | undefined {
    const exact = this.byDest.get(p);
    if (exact) return exact;
    for (let dir = dirname(p); ; dir = dirname(dir)) {
      const d = this.byDest.get(dir);
      if (d?.unpackedInto) {
        try { const c = lstatSync(p).ctimeMs; if (c >= d.at - 2000 && (d.until === undefined || c <= d.until + 2000)) return d; } catch { return d; } // not on disk (yet): assume it came out of it
        return undefined;
      }
      // A copied directory (cp -r src dst): files under it come from the same place under src.
      if (d && d.from.kind === "path") return { ...d, from: { kind: "path", id: join(d.from.id, p.slice(dir.length + 1)) } };
      if (dirname(dir) === dir) return undefined;
    }
  }
}
