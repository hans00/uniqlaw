// Background bash jobs for provider-pi. pi 1.8's bash tool can only wait or kill: a command that outlives its
// timeout loses its process tree (and there is no default timeout at all). UniQlaw runs every bash call as a
// job of a per-session registry instead, through pi's own `operations` hook (so pi still builds the env, cwd
// and output handling). A call still running at its timeout moves to the background instead of being killed;
// `run_in_background` starts one there; `bash_output` / `bash_kill` poll and stop them; a hard maximum per job
// kills it in the end. Each job runs in its own process group; the registry kills them when the session closes.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, createBashToolDefinition, defineTool, formatSize, getShellConfig, truncateTail,
  type BashOperations, type BashSpawnHook,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface JobLimits {
  /** Seconds a call waits before it moves to the background (the model's own `timeout` overrides it). 0 = no default. */
  backgroundAfterSec: number;
  /** Longest any one call blocks in the foreground, whatever `timeout` the model asks for; then it moves to the
   *  background as usual. 0 = no cap. */
  foregroundMaxSec: number;
  /** Seconds a job may run in total before it is killed. 0 = no limit. */
  hardMaxSec: number;
  /** Background jobs running at once. */
  maxJobs: number;
  /** Bytes of output kept in a job's log file; the rest is read and dropped. */
  maxOutputBytes: number;
}

export type JobState = "running" | "exited" | "killed";
export type KillReason = "bash_kill" | "hard-max" | "job-limit" | "interrupt" | "session-closed";

const KILL_GRACE_MS = 2000;
/** Ended background jobs (already reported) kept for bash_output before the oldest are dropped. */
const KEEP_FINISHED = 8;
/** After the shell exits, keep reading until its pipes go quiet for this long (a detached grandchild may hold them). */
const DRAIN_IDLE_MS = 150;

export class Job {
  readonly startedAt = Date.now();
  state: JobState = "running";
  exitCode: number | null = null;
  killReason?: KillReason;
  endedAt?: number;
  /** Moved to (or started in) the background: from then on it is the model's to poll. */
  background = false;
  /** The model has seen how it ended (bash_output / bash_kill / a note). */
  reported = false;
  /** Bytes of the log the model has already been shown. */
  readOffset = 0;
  written = 0;
  dropped = 0;
  readonly exited: Promise<void>;
  /** Resolves once the shell exited and its output ended or went quiet: where a foreground call returns (as pi's
   *  own bash does). Processes the shell started may still hold the output open and write to it later. */
  readonly drained: Promise<void>;
  /** Resolves once the job ended for good: the shell exited and its output pipes really closed (nothing holds them
   *  any more). The log stays open until then, so late output is still captured. */
  readonly closed: Promise<void>;
  private fd: number;
  private listener?: (b: Buffer) => void;
  private hardTimer?: ReturnType<typeof setTimeout>;
  /** stdout/stderr still open: after the shell exits, something it started may still hold them (and run). */
  private pipesOpen = true;

  constructor(readonly id: string, readonly command: string, readonly logPath: string, private child: ChildProcess, readonly lim: JobLimits) {
    this.fd = openSync(logPath, "w");
    let markExit!: () => void;
    this.exited = new Promise((r) => { markExit = r; });
    let ended = 0;
    let markDrained!: () => void;
    this.drained = new Promise((r) => { markDrained = r; });
    this.closed = new Promise((r) => { this.markClosed = r; });
    let idle: ReturnType<typeof setTimeout> | undefined;
    let exitSeen = false;
    const armIdle = () => { if (!exitSeen) return; clearTimeout(idle); idle = setTimeout(markDrained, DRAIN_IDLE_MS); };
    const onData = (b: Buffer) => {
      // Never pause the stream (that would block the job): past the cap, read and drop.
      const room = this.lim.maxOutputBytes - this.written;
      let kept = 0;
      if (room > 0 && this.fd >= 0) {
        const part = b.length > room ? b.subarray(0, room) : b;
        try { kept = writeSync(this.fd, part); } catch {}
        this.written += kept;
      }
      this.dropped += b.length - kept;
      this.listener?.(b);
      armIdle();
    };
    // Drained = the shell exited AND its pipes ended (or went quiet: a grandchild may hold them open).
    const onEnd = () => {
      if (++ended < 2) return;
      this.pipesOpen = false;
      this.settle();
      if (exitSeen) { clearTimeout(idle); markDrained(); }
    };
    child.stdout!.on("data", onData); child.stderr!.on("data", onData);
    child.stdout!.on("end", onEnd); child.stderr!.on("end", onEnd);
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.state !== "running") return;
      this.exitCode = code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 1);
      this.state = this.killReason ? "killed" : "exited";
      exitSeen = true;
      this.settle();
      if (ended === 2) markDrained(); else armIdle();
      markExit();
    };
    child.once("exit", finish);
    child.once("error", (e) => { onData(Buffer.from(`${e.message}\n`)); this.pipesOpen = false; finish(127, null); clearTimeout(idle); markDrained(); });
    if (lim.hardMaxSec > 0) { this.hardTimer = setTimeout(() => this.kill("hard-max"), lim.hardMaxSec * 1000); this.hardTimer.unref?.(); }
    void this.closed.then(() => { try { closeSync(this.fd); } catch {} this.fd = -1; });
  }

  /** Ended for good: the shell exited and nothing it started holds its output any more. */
  private settle() {
    if (this.state === "running" || this.pipesOpen || this.endedAt) return;
    this.endedAt = Date.now();
    clearTimeout(this.hardTimer);
    if (this.markerPath) try { rmSync(this.markerPath, { force: true }); } catch {}
    this.markClosed?.();
    this.onSettled?.();
  }
  private markClosed?: () => void;

  /** Called once, when the job ended for good. */
  onSettled?: () => void;

  /** Group marker for the orphan reaper (written while the job's group is in use). */
  markerPath?: string;

  get pid() { return this.child.pid; }
  /** The shell runs, or something it started still holds its output: the job's process group is still in use. */
  get running() { return this.state === "running" || this.pipesOpen; }
  get elapsedSec() { return Math.round(((this.endedAt ?? Date.now()) - this.startedAt) / 100) / 10; }

  attach(fn: (b: Buffer) => void) { this.listener = fn; }
  detach() { this.listener = undefined; }

  /** Signal the job's process group while it is in use (the shell runs or its output is still held open by a
   *  process it started, which keeps the group id from being reused); never after the job ended for good. */
  kill(reason: KillReason) {
    if (!this.running || !this.child.pid) return;
    this.killReason ??= reason;
    const pid = this.child.pid;
    const sig = (s: NodeJS.Signals) => { if (this.running) try { process.kill(-pid, s); } catch { try { this.child.kill(s); } catch {} } };
    sig("SIGTERM");
    const t = setTimeout(() => sig("SIGKILL"), KILL_GRACE_MS); t.unref?.();
  }

  /** New log bytes since the model last saw it (as text, tail-truncated to pi's tool output limits). */
  takeOutput(): { text: string; truncated: boolean; bytes: number } {
    const end = this.written;
    const len = end - this.readOffset;
    if (len <= 0) return { text: "", truncated: false, bytes: 0 };
    const buf = Buffer.alloc(len);
    let fd = -1;
    try { fd = openSync(this.logPath, "r"); readSync(fd, buf, 0, len, this.readOffset); } catch {} finally { if (fd >= 0) closeSync(fd); }
    this.readOffset = end;
    const t = truncateTail(buf.toString("utf8"), { maxBytes: Math.floor(DEFAULT_MAX_BYTES / 2), maxLines: Math.floor(DEFAULT_MAX_LINES / 2) });
    return { text: t.content, truncated: t.truncated, bytes: len };
  }

  status(): string {
    const cmd = this.command.length > 80 ? `${this.command.slice(0, 77)}…` : this.command;
    const head = `job ${this.id} (\`${cmd}\`)`;
    if (this.state === "running") return `${head} is running (${this.elapsedSec}s so far)`;
    if (this.running) return `${head}: the shell exited with code ${this.exitCode}, but processes it started still hold its output open (${this.elapsedSec}s so far)`;
    if (this.killReason) return `${head} was killed (${KILL_TEXT[this.killReason!]}) after ${this.elapsedSec}s`;
    return `${head} exited with code ${this.exitCode} after ${this.elapsedSec}s`;
  }

  closeLog() { if (this.fd >= 0) { try { closeSync(this.fd); } catch {} this.fd = -1; } }
}

const KILL_TEXT: Record<KillReason, string> = {
  "bash_kill": "bash_kill", "hard-max": "it reached the hard maximum run time", "job-limit": "too many background jobs",
  "interrupt": "the turn was interrupted", "session-closed": "the session closed",
};

function signalNumber(s: NodeJS.Signals): number | undefined {
  return ({ SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[s];
}

/** Thrown out of pi's bash execute when a job moves to the background; the wrapper turns it into the tool result. */
class Backgrounded extends Error {
  constructor(readonly job: Job, readonly started: boolean) { super(`backgrounded:${job.id}`); }
}

/** Exit hooks: SIGKILL every running job's group if the daemon process ends without closing its sessions. */
const LIVE = new Set<JobRegistry>();
let exitHook = false;

export class JobRegistry {
  private jobs = new Map<string, Job>();
  private n = 0;
  private dir: string;
  private closed = false;
  /** A background job the model has not been told about ended (the provider wakes the session or steers the turn). */
  onJobEnd?: () => void;

  constructor(dir: string, readonly lim: JobLimits) {
    this.dir = dir;
    LIVE.add(this);
    if (!exitHook) {
      exitHook = true;
      process.once("exit", () => { for (const r of LIVE) for (const j of r.jobs.values()) if (j.running && j.pid) try { process.kill(-j.pid, "SIGKILL"); } catch {} });
    }
  }

  get(id: string) { return this.jobs.get(id); }
  list() { return [...this.jobs.values()]; }
  runningBackground() { return this.list().filter((j) => j.running && j.background).length; }

  spawn(command: string, cwd: string, env: NodeJS.ProcessEnv | undefined): Job {
    mkdirSync(this.dir, { recursive: true });
    this.prune();
    const id = `bg-${++this.n}`;
    const sh = getShellConfig();
    const transport = sh.commandTransport ?? "argv";
    // detached: its own process group, so a kill reaches everything it started.
    const child = spawn(sh.shell, transport === "argv" ? [...sh.args, command] : sh.args, {
      cwd, env: transport === "env" ? { ...env, PI_BASH_COMMAND: command } : env, detached: true,
      stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (transport === "stdin") { child.stdin?.on("error", () => {}); child.stdin?.end(command); }
    const job = new Job(id, command, join(this.dir, `${id}.log`), child, this.lim);
    job.onSettled = () => { if (job.background && !job.reported && !this.closed) this.onJobEnd?.(); };
    if (child.pid) {
      // Lets a later daemon reap this group if this one dies without closing the session (see reapOrphanJobs).
      const marker: GroupMarker = { pgid: child.pid, start: procStart(child.pid), boot: bootId(), owner: process.pid, ownerStart: procStart(process.pid) };
      job.markerPath = join(this.dir, `${id}${MARKER_EXT}`);
      try { writeFileSync(job.markerPath, JSON.stringify(marker)); } catch { job.markerPath = undefined; }
    }
    this.jobs.set(id, job);
    return job;
  }

  /** pi BashOperations for one call: run it as a job; at the call's deadline move it to the background. */
  operations(call: { background: boolean; onJob?: (j: Job) => void; leftover?: { job: Job; kept: boolean } }): BashOperations {
    return {
      exec: async (command, cwd, { onData, signal, timeout, env }) => {
        if (signal?.aborted) throw new Error("aborted");
        if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) throw new Error("Invalid timeout: must be a positive number of seconds");
        const job = this.spawn(command, cwd, env);
        call.onJob?.(job);
        if (call.background) { job.background = true; throw new Backgrounded(job, true); }
        job.attach(onData);
        const asked = timeout ?? this.lim.backgroundAfterSec;
        const fgMax = this.lim.foregroundMaxSec;
        // No call blocks the turn longer than foregroundMaxSec, whatever it asked for.
        const waitSec = fgMax > 0 && (!asked || asked > fgMax) ? fgMax : asked;
        // At or past the hard max there is nothing to move to the background: the hard max kills it.
        const deadline = waitSec > 0 && !(this.lim.hardMaxSec > 0 && waitSec >= this.lim.hardMaxSec);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const outcome = await new Promise<"done" | "deadline" | "aborted">((resolve) => {
          void job.drained.then(() => resolve("done"));
          if (deadline) timer = setTimeout(() => resolve("deadline"), waitSec * 1000);
          if (signal) { onAbort = () => resolve("aborted"); signal.addEventListener("abort", onAbort, { once: true }); }
        });
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        if (outcome === "aborted") {
          job.detach(); job.kill("interrupt"); this.forget(job);
          throw new Error("aborted");
        }
        if (outcome === "deadline") {
          // Still running, or the shell exited but something it started still holds the pipes: background it.
          if (job.running && this.runningBackground() >= this.lim.maxJobs) {
            job.kill("job-limit"); await job.closed; job.detach(); this.forget(job);
            throw new Error(`timeout:${waitSec}`);
          }
          job.detach(); job.background = true;
          throw new Backgrounded(job, false);
        }
        job.detach();
        if (job.killReason === "hard-max") { this.forget(job); throw new Error(`timeout:${this.lim.hardMaxSec}`); }
        if (job.running) {
          // The shell exited, but processes it started still hold its output (`cmd &`, a daemon). The call returns
          // now, like pi's own bash; what is left keeps running as a background job: its later output is captured,
          // and bash_output / bash_kill / close / the hard max reach it.
          if (this.runningBackground() >= this.lim.maxJobs) { job.kill("job-limit"); this.forget(job); call.leftover = { job, kept: false }; }
          else { job.background = true; job.readOffset = job.written; call.leftover = { job, kept: true }; }
          return { exitCode: job.exitCode };
        }
        this.forget(job); // a foreground call that finished is not a job the model has to track; pi has its output
        return { exitCode: job.exitCode };
      },
    };
  }

  /** Keep at most KEEP_FINISHED ended background jobs the model has already seen (and their logs). */
  private prune() {
    const done = this.list().filter((j) => j.background && !j.running && j.reported);
    for (const j of done.slice(0, Math.max(0, done.length - KEEP_FINISHED))) this.forget(j);
  }

  /** Drop a job that never became the model's to track, and its log (once the job has let go of it). */
  private forget(job: Job) {
    this.jobs.delete(job.id);
    void job.closed.then(() => { job.closeLog(); try { rmSync(job.logPath, { force: true }); } catch {} });
  }

  /** Notes for background jobs that ended and the model has not been told about yet. */
  takeNotes(): string[] {
    const out: string[] = [];
    for (const j of this.jobs.values()) {
      if (!j.background || j.running || j.reported) continue;
      j.reported = true;
      out.push(`${j.status()}; bash_output {"job_id":"${j.id}"} shows its remaining output`);
    }
    return out;
  }

  /** Background jobs that ended and the model has not been told about yet. */
  hasNotes() { return this.list().some((j) => j.background && !j.running && !j.reported); }

  closeAll(opts: { removeLogs?: boolean } = {}) {
    this.closed = true;
    for (const j of this.jobs.values()) { j.kill("session-closed"); j.closeLog(); }
    LIVE.delete(this);
    if (opts.removeLogs) { try { rmSync(this.dir, { recursive: true, force: true }); } catch {} }
  }
}

type BashInput = { command: string; timeout?: number; run_in_background?: boolean };
type ToolResult = { content: { type: "text"; text: string }[]; details: unknown; isError?: boolean };

const fmtBytes = (n: number) => formatSize(n);

/** A foreground call whose shell exited while processes it started still hold its output. */
function withLeftoverNote(r: ToolResult, job: Job, kept: boolean, lim: JobLimits): ToolResult {
  const note = kept
    ? `[The shell exited, but processes it started still hold its output: they keep running as background job ${job.id}, and their later output goes to its log. `
      + `Poll it with bash_output {"job_id":"${job.id}"}; stop it with bash_kill {"job_id":"${job.id}"}.${lim.hardMaxSec ? ` It is killed after ${lim.hardMaxSec}s in total.` : ""}]`
    : `[The shell exited, but processes it started still held its output; ${lim.maxJobs} background jobs were already running, so they were killed.]`;
  const content = [...(r.content ?? [])];
  const last = content.findLastIndex((c) => c.type === "text");
  if (last >= 0) content[last] = { ...content[last]!, text: `${content[last]!.text.trimEnd()}\n\n${note}` };
  else content.push({ type: "text", text: note });
  return { ...r, content };
}

function outputBlock(job: Job, out: { text: string; truncated: boolean; bytes: number }) {
  const note = out.truncated ? `[showing the end of ${fmtBytes(out.bytes)} of new output; full log: ${job.logPath}]\n` : "";
  const dropped = job.dropped ? `[the log stopped at ${fmtBytes(job.lim.maxOutputBytes)}; ${fmtBytes(job.dropped)} more output was dropped]\n` : "";
  return `${note}${out.text}${out.text && !out.text.endsWith("\n") ? "\n" : ""}${dropped}`;
}

/**
 * The bash tool (pi's own, run through the registry) plus bash_output and bash_kill.
 * `spawnHook` is the session's env hook (pi builds the env; the registry only spawns).
 */
export function createJobTools(cwd: string, reg: JobRegistry, spawnHook: BashSpawnHook) {
  const lim = reg.lim;
  const base = createBashToolDefinition(cwd, { spawnHook });
  const bgRule = lim.backgroundAfterSec
    ? `A command still running after ${lim.backgroundAfterSec}s (or after your "timeout") moves to the background instead of being killed`
    : `A command still running after your "timeout" moves to the background instead of being killed`;
  const hardRule = lim.hardMaxSec ? `; every job is killed after ${lim.hardMaxSec}s in total` : "";
  const rules = `${bgRule}${hardRule}. Set "run_in_background" to start one there at once. Poll background jobs with bash_output and stop them with bash_kill.`;
  const params = base.parameters as unknown as { properties: Record<string, unknown>; required?: string[] };
  const parameters = {
    ...params,
    properties: {
      ...params.properties,
      timeout: Type.Optional(Type.Number({ description: `Seconds to wait before the command moves to the background (default ${lim.backgroundAfterSec || "none"}`
        + `${lim.foregroundMaxSec ? `; at most ${lim.foregroundMaxSec}: a larger value still moves it to the background after ${lim.foregroundMaxSec}s` : ""}). It is not killed then.` })),
      run_in_background: Type.Optional(Type.Boolean({ description: "Start the command in the background and return its job id at once." })),
    },
  };

  const bash = {
    ...base,
    description: `${base.description.replace(/ Optionally provide a timeout in seconds\.?$/, "")} ${rules}`,
    parameters,
    execute: async (id: string, input: BashInput, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => {
      if (input.run_in_background && reg.runningBackground() >= lim.maxJobs) {
        throw new Error(`${reg.runningBackground()} background jobs are already running (limit ${lim.maxJobs}); wait for one or stop it with bash_kill`);
      }
      const call: Parameters<JobRegistry["operations"]>[0] = { background: !!input.run_in_background };
      const def = createBashToolDefinition(cwd, { spawnHook, operations: reg.operations(call) });
      try {
        const r = await (def.execute as (...a: unknown[]) => Promise<ToolResult>)(id, { command: input.command, timeout: input.timeout }, signal, onUpdate, ctx);
        return call.leftover ? withLeftoverNote(r, call.leftover.job, call.leftover.kept, lim) : r;
      } catch (e) {
        if (e instanceof Backgrounded) return backgroundResult(e.job, e.started, lim);
        if (e instanceof Error && /Command timed out after/.test(e.message)) {
          const why = /after (\d+) seconds/.exec(e.message)?.[1] === String(lim.hardMaxSec)
            ? `it reached the ${lim.hardMaxSec}s hard maximum per job; the process group was killed. Split the work, or make it faster`
            : `it was still running at its timeout and ${lim.maxJobs} background jobs were already running, so it was killed instead of backgrounded`;
          throw new Error(`${e.message}\n[UniQlaw: ${why}.]`);
        }
        throw e;
      }
    },
  };

  const jobParam = Type.String({ description: "Job id, e.g. bg-1" });
  const bashOutput = defineTool({
    name: "bash_output", label: "bash_output",
    description: "Show new output and the status of a background bash job (started with run_in_background, or moved there at its timeout). Without job_id, list the session's jobs. Read-only.",
    parameters: Type.Object({
      job_id: Type.Optional(jobParam),
      wait_seconds: Type.Optional(Type.Number({ description: "Wait up to this many seconds (max 300) for the job to end before answering" })),
    }),
    async execute(_id: string, p: { job_id?: string; wait_seconds?: number }, signal?: AbortSignal): Promise<ToolResult> {
      if (!p.job_id) {
        const jobs = reg.list().filter((j) => j.background);
        return text(jobs.length ? jobs.map((j) => `- ${j.status()}`).join("\n") : "No background jobs in this session.");
      }
      const job = reg.get(p.job_id);
      if (!job || !job.background) throw new Error(`no background job "${p.job_id}" in this session${jobsHint(reg)}`);
      const wait = Math.min(Math.max(p.wait_seconds ?? 0, 0), 300);
      if (wait > 0 && job.running) await waitFor(job.closed, wait * 1000, signal);
      else if (!job.running) await waitFor(job.closed, 1000, signal);
      const out = job.takeOutput();
      if (!job.running) job.reported = true;
      return text(`${outputBlock(job, out)}[${job.status()}${job.running ? `; log: ${job.logPath}` : ""}]`);
    },
  } as never);

  const bashKill = defineTool({
    name: "bash_kill", label: "bash_kill",
    description: "Stop a background bash job this session started (SIGTERM to its process group, SIGKILL after 2s) and show its last output.",
    parameters: Type.Object({ job_id: jobParam }),
    async execute(_id: string, p: { job_id: string }, signal?: AbortSignal): Promise<ToolResult> {
      const job = reg.get(p.job_id);
      if (!job || !job.background) throw new Error(`no background job "${p.job_id}" in this session${jobsHint(reg)}`);
      const was = job.running;
      job.kill("bash_kill");
      await waitFor(job.closed, KILL_GRACE_MS + 2000, signal);
      const out = job.takeOutput();
      job.reported = true;
      return text(`${outputBlock(job, out)}[${was ? "" : "already ended: "}${job.status()}]`);
    },
  } as never);

  return { bash, bashOutput, bashKill };
}

function backgroundResult(job: Job, started: boolean, lim: JobLimits): ToolResult {
  const out = started ? { text: "", truncated: false, bytes: 0 } : (() => { job.readOffset = 0; return job.takeOutput(); })();
  const how = `Poll it with bash_output {"job_id":"${job.id}"} (add "wait_seconds" to wait for it to end); stop it with bash_kill {"job_id":"${job.id}"}.`
    + (lim.hardMaxSec ? ` It is killed after ${lim.hardMaxSec}s in total.` : "") + ` Full log: ${job.logPath}`;
  const head = started
    ? `[Started in the background as job ${job.id}.`
    : `[Still running after ${job.elapsedSec}s: moved to the background as job ${job.id}, not killed.`;
  return text(`${outputBlock(job, out)}${head} ${how}]`);
}

function text(t: string): ToolResult { return { content: [{ type: "text", text: t }], details: undefined }; }

function jobsHint(reg: JobRegistry) {
  const ids = reg.list().filter((j) => j.background).map((j) => j.id);
  return ids.length ? ` (jobs: ${ids.join(", ")})` : "";
}

function waitFor(p: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
    void p.then(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

// ── orphan reaping ──────────────────────────────────────────────────────────
// pi runs inside the daemon, so its jobs die with the session only when the session is closed. A daemon that
// crashes (or is killed) leaves their process groups running. Each job writes a marker while its group is in use;
// a provider starting later kills the groups whose daemon is gone, after checking (via /proc start times) that the
// pid is still the same process, so a reused pid is never signalled.

const MARKER_EXT = ".group.json";

interface GroupMarker {
  /** Process group id = the job shell's pid. */
  pgid: number;
  /** Start time of that process (/proc/<pid>/stat field 22, clock ticks since boot); "" where /proc is unavailable. */
  start: string;
  /** Kernel boot id: start times only compare within one boot. */
  boot: string;
  /** The daemon process that owns the job, and its start time. */
  owner: number;
  ownerStart: string;
}

/** Start time of a live process (field 22 of /proc/<pid>/stat), or "" if it is gone or /proc is missing. */
export function procStart(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces and parentheses: the fields after it start past the last ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch { return ""; }
}

let BOOT: string | undefined;
function bootId(): string {
  if (BOOT === undefined) { try { BOOT = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { BOOT = ""; } }
  return BOOT;
}

/** Same process as recorded: alive, same start time, same boot. Unknown (no /proc) counts as not the same. */
function sameProcess(pid: number, start: string, boot: string): boolean {
  return !!start && boot === bootId() && procStart(pid) === start;
}

/**
 * Kill job groups a previous daemon left behind under `root` (<stateDir>/pi-jobs) and remove their markers and logs.
 * A marker is stale when its owner daemon is gone; its group is killed only if the group leader still is the
 * recorded process (start time and boot match), so a reused pid is never signalled. Markers of a live owner (this
 * process, or another daemon still running) are left alone.
 */
export function reapOrphanJobs(root: string): { killed: number[]; removed: number } {
  const out = { killed: [] as number[], removed: 0 };
  if (!existsSync(root)) return out;
  for (const dir of readdirSync(root)) {
    const sdir = join(root, dir);
    let files: string[];
    try { files = readdirSync(sdir); } catch { continue; }
    for (const f of files.filter((n) => n.endsWith(MARKER_EXT))) {
      const path = join(sdir, f);
      let m: GroupMarker;
      try { m = JSON.parse(readFileSync(path, "utf8")) as GroupMarker; } catch { try { rmSync(path, { force: true }); out.removed++; } catch {} continue; }
      if (sameProcess(m.owner, m.ownerStart, m.boot)) continue; // its daemon still runs
      if (Number.isInteger(m.pgid) && m.pgid > 1 && sameProcess(m.pgid, m.start, m.boot)) {
        try { process.kill(-m.pgid, "SIGKILL"); out.killed.push(m.pgid); } catch {}
      }
      try { rmSync(path, { force: true }); rmSync(join(sdir, f.slice(0, -MARKER_EXT.length) + ".log"), { force: true }); out.removed++; } catch {}
    }
    try { if (!readdirSync(sdir).length) rmSync(sdir, { recursive: true, force: true }); } catch {}
  }
  return out;
}
