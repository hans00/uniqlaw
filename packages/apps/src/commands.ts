// Programs an app runs on this machine (docs/design/apps.md §4.5, §4.6): a `command` action, run once for a press,
// and a `command` source, kept running while a screen shows the app. Started as written, without a shell, in the
// app's folder, with a small environment of their own: the daemon's own variables (provider keys among them) are
// not handed on.
import { spawn, type ChildProcess } from "node:child_process";

/** What a child gets of the daemon's environment. */
const PASSED = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR"];
export function commandEnv(app: string, extra: Record<string, string | undefined>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASSED) if (from[k] !== undefined) env[k] = from[k]!;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  env.UNIQLAW_APP = app;
  return env;
}

export class CommandError extends Error {}

const tail = (s: string): string => s.trim().replace(/\s+/g, " ").slice(-300);
const startError = (argv: string[], e: unknown): string => {
  const code = (e as { code?: string } | null)?.code;
  if (code === "ENOENT") return `"${argv[0]}" was not found on this machine (or the app's folder is gone)`;
  if (code === "EACCES") return `"${argv[0]}" may not be run (is it executable?)`;
  return `"${argv[0]}" did not start: ${e instanceof Error ? e.message : String(e)}`;
};
/** Stop a child and what it started: it leads its own process group, which may outlive it (something it started
 *  and left running), so the group is signalled whether or not the child itself is still there. `gone`: every
 *  pipe is closed, nothing of the group holds one, and its number may be another's by now. */
function end(child: ChildProcess, signal: NodeJS.Signals, gone = false): void {
  if (child.pid === undefined || gone) return;
  try { process.kill(-child.pid, signal); } catch { if (child.exitCode === null && child.signalCode === null) try { child.kill(signal); } catch { /* gone */ } }
}
/** How long what a program left running may still hold its output open after the program itself ended. */
const LEFT_BEHIND_MS = 250;

export interface RunOptions { argv: string[]; cwd: string; env: Record<string, string>; stdin: string; timeoutMs: number; maxBytes: number }

/** Run a program to its end: what it printed. Throws a CommandError that says what went wrong, in words. */
export function runCommand(o: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try { child = spawn(o.argv[0]!, o.argv.slice(1), { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true }); }
    catch (e) { reject(new CommandError(startError(o.argv, e))); return; }
    const out: Buffer[] = [];
    let size = 0, err = "", failed: string | undefined, done = false, closed = false, left: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(left);
      if (error !== undefined) reject(new CommandError(error)); else resolve(Buffer.concat(out).toString("utf8"));
    };
    const timer = setTimeout(() => { failed = `did not finish within ${Math.round(o.timeoutMs / 100) / 10} s`; end(child, "SIGKILL", closed); }, o.timeoutMs);
    child.on("error", (e) => finish(startError(o.argv, e)));
    // The program ended; what it started may still hold its output. That is stopped too, so the action ends.
    child.on("exit", () => { left = setTimeout(() => end(child, "SIGKILL", closed), LEFT_BEHIND_MS); });
    child.stdout!.on("data", (b: Buffer) => {
      size += b.byteLength;
      if (size > o.maxBytes) { failed ??= `printed more than ${o.maxBytes} bytes`; end(child, "SIGKILL", closed); return; }
      out.push(b);
    });
    child.stderr!.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-2000); });
    child.on("close", (code, signal) => {
      closed = true;
      if (failed) finish(failed);
      else if (code === 0) finish();
      else finish(`${signal ? `was stopped (${signal})` : `ended with code ${code}`}${tail(err) ? `: ${tail(err)}` : ""}`);
    });
    child.stdin!.on("error", () => { /* it did not read its input: its own business */ });
    child.stdin!.end(o.stdin);
  });
}

export interface StreamOptions { argv: string[]; cwd: string; env: Record<string, string>; maxLine: number;
  onLine(line: string): void;
  /** It ended by itself (not by `stop`): why, in words. */
  onEnd(why: string): void }

/** Start a program that keeps printing lines. `stop` ends it (and what it started), and nothing is told after. */
export function startStream(o: StreamOptions): { stop(): void } {
  let child: ChildProcess | undefined, stopped = false, told = false, closed = false, buf = "", err = "";
  const ended = (why: string): void => { if (stopped || told) return; told = true; o.onEnd(why); };
  try { child = spawn(o.argv[0]!, o.argv.slice(1), { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], detached: true }); }
  catch (e) { queueMicrotask(() => ended(startError(o.argv, e))); return { stop() { stopped = true; } }; }
  const c = child;
  c.on("error", (e) => ended(startError(o.argv, e)));
  c.stdout!.setEncoding("utf8");
  c.stdout!.on("data", (text: string) => {
    if (stopped || told) return;
    buf += text;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) { try { o.onLine(line); } catch { /* the reader's own trouble */ } }
      if (stopped) return;
    }
    if (buf.length > o.maxLine) { ended(`printed a line longer than ${o.maxLine} characters`); end(c, "SIGKILL", closed); }
  });
  c.stderr!.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-2000); });
  // It ended by itself: what it left running goes with it, and the end is told even if that held the output open.
  c.on("exit", () => { const t = setTimeout(() => end(c, "SIGKILL", closed), LEFT_BEHIND_MS); (t as { unref?: () => void }).unref?.(); });
  c.on("close", (code, signal) => { closed = true; ended(`${signal ? `was stopped (${signal})` : `ended with code ${code}`}${tail(err) ? `: ${tail(err)}` : ""}`); });
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      end(c, "SIGTERM", closed);
      const t = setTimeout(() => end(c, "SIGKILL", closed), 2000);
      (t as { unref?: () => void }).unref?.();
      c.on("close", () => clearTimeout(t));
    },
  };
}
