import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { JobRegistry, createJobTools, type JobLimits } from "../src/jobs.ts";

const ROOT = join(import.meta.dir, "..", ".work", "jobs");
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
const regs: JobRegistry[] = [];
afterEach(() => { for (const r of regs.splice(0)) r.closeAll({ removeLogs: true }); });

function setup(lim: Partial<JobLimits> = {}) {
  const reg = new JobRegistry(join(ROOT, `s${Math.random().toString(36).slice(2, 8)}`), {
    backgroundAfterSec: 120, hardMaxSec: 1800, maxJobs: 4, maxOutputBytes: 1_000_000, ...lim,
  });
  regs.push(reg);
  const t = createJobTools(ROOT, reg, (c) => c);
  const run = async (input: { command: string; timeout?: number; run_in_background?: boolean }, signal?: AbortSignal) => {
    const r = await (t.bash.execute as (...a: unknown[]) => Promise<{ content: { text: string }[] }>)("c", input, signal, undefined, undefined);
    return r.content.map((c) => c.text).join("");
  };
  const call = async (tool: unknown, p: unknown) => {
    const r = await (tool as { execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }).execute("c", p, undefined);
    return r.content.map((c) => c.text).join("");
  };
  return { reg, run, output: (p: unknown) => call(t.bashOutput, p), kill: (p: unknown) => call(t.bashKill, p) };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number, ms = 4000) {
  const end = Date.now() + ms;
  while (alive(pid)) { if (Date.now() > end) return false; await Bun.sleep(50); }
  return true;
}

describe("background bash jobs", () => {
  test("a command still running at its timeout moves to the background, with its output so far and how to poll / kill", async () => {
    const { reg, run } = setup();
    const t0 = Date.now();
    const text = await run({ command: "echo first-line; sleep 5; echo never", timeout: 0.5 });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(text).toContain("first-line");
    expect(text).toContain("moved to the background as job bg-1, not killed");
    expect(text).toContain('bash_output {"job_id":"bg-1"}');
    expect(text).toContain('bash_kill {"job_id":"bg-1"}');
    expect(text).toContain("killed after 1800s in total");
    expect(reg.get("bg-1")!.running).toBe(true);
  });

  test("a command that finishes in time is a plain result and leaves no job", async () => {
    const { reg, run } = setup();
    expect(await run({ command: "echo quick" })).toContain("quick");
    expect(reg.list()).toHaveLength(0);
  });

  test("bash_output: new output since the last look, waiting for the end; a seen end is not noted again", async () => {
    const { reg, run, output } = setup();
    await run({ command: "echo one; sleep 0.6; echo two", timeout: 0.2 });
    const first = await output({ job_id: "bg-1", wait_seconds: 5 });
    expect(first).toContain("two");
    expect(first.split("[job")[0]).not.toContain("one"); // already shown when it moved to the background
    expect(first).toMatch(/exited with code 0/);
    expect((await output({ job_id: "bg-1" })).split("[job")[0]).toBe("");
    expect(reg.takeNotes()).toEqual([]);
    expect(await output({})).toContain("job bg-1");
    await expect(output({ job_id: "bg-9" })).rejects.toThrow(/no background job "bg-9".*bg-1/);
  });

  test("bash_kill stops the job's whole process group", async () => {
    const { reg, run, kill } = setup();
    const text = await run({ command: "sleep 30 & echo child=$!; wait", run_in_background: true });
    expect(text).toContain("Started in the background as job bg-1");
    const job = reg.get("bg-1")!;
    let child = 0;
    for (let i = 0; i < 40 && !child; i++) { await Bun.sleep(25); child = Number(/child=(\d+)/.exec(await Bun.file(job.logPath).text())?.[1] ?? 0); }
    expect(child).toBeGreaterThan(0);
    const out = await kill({ job_id: "bg-1" });
    expect(out).toMatch(/was killed \(bash_kill\)/);
    expect(await gone(job.pid!)).toBe(true);
    expect(await gone(child)).toBe(true);
    expect(await kill({ job_id: "bg-1" })).toContain("already ended");
  });

  test("hard maximum: a background job is killed and noted on the next input; a foreground one fails with the reason", async () => {
    const { reg, run } = setup({ hardMaxSec: 1 });
    await run({ command: "sleep 30", run_in_background: true });
    const job = reg.get("bg-1")!;
    await job.exited;
    expect(job.killReason).toBe("hard-max");
    expect(await gone(job.pid!)).toBe(true);
    const notes = reg.takeNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/bg-1.*killed \(it reached the hard maximum run time\) after 1/);
    expect(reg.takeNotes()).toEqual([]);

    const t0 = Date.now();
    await expect(run({ command: "echo partial; sleep 30" })).rejects.toThrow(/partial[\s\S]*Command timed out after 1 seconds[\s\S]*1s hard maximum/);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("job limit: run_in_background is refused and a timed-out command is killed instead", async () => {
    const { reg, run } = setup({ maxJobs: 1 });
    await run({ command: "sleep 30", run_in_background: true });
    await expect(run({ command: "sleep 30", run_in_background: true })).rejects.toThrow(/1 background jobs are already running \(limit 1\)/);
    await expect(run({ command: "sleep 30", timeout: 0.3 })).rejects.toThrow(/Command timed out after 0.3 seconds[\s\S]*killed instead of backgrounded/);
    expect(reg.list().map((j) => j.id)).toEqual(["bg-1"]);
  });

  test("closing the session kills every job and removes the logs", async () => {
    const { reg, run } = setup();
    await run({ command: "sleep 30", run_in_background: true });
    await run({ command: "sleep 30", timeout: 0.2 });
    const pids = reg.list().map((j) => j.pid!);
    expect(pids).toHaveLength(2);
    const dir = join(reg.get("bg-1")!.logPath, "..");
    expect(existsSync(dir)).toBe(true);
    reg.closeAll({ removeLogs: true });
    for (const p of pids) expect(await gone(p)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test("output past the log cap is dropped, not blocking the job", async () => {
    const { reg, run, output } = setup({ maxOutputBytes: 1000 });
    await run({ command: "head -c 200000 /dev/zero | tr '\\0' x; echo; echo end", run_in_background: true });
    await reg.get("bg-1")!.exited;
    const out = await output({ job_id: "bg-1" });
    expect(out).toMatch(/exited with code 0/);
    expect(out).toMatch(/more output was dropped/);
  });

  const childPid = async (reg: JobRegistry, id: string) => {
    for (let i = 0; i < 80; i++) {
      const m = /child=(\d+)/.exec(existsSync(reg.get(id)!.logPath) ? readFileSync(reg.get(id)!.logPath, "utf8") : "");
      if (m) return Number(m[1]);
      await Bun.sleep(25);
    }
    return 0;
  };
  const HOLDER = "sh -c 'while :; do echo t; sleep 0.05; done' & echo child=$!";

  test("the shell exited but a process it started still holds the output: still a job, and bash_kill reaches it", async () => {
    const { reg, run, kill } = setup();
    const text = await run({ command: HOLDER, timeout: 0.5 });
    expect(text).toContain("moved to the background as job bg-1");
    const child = await childPid(reg, "bg-1");
    expect(child).toBeGreaterThan(0);
    const job = reg.get("bg-1")!;
    expect(job.running).toBe(true);
    expect(job.status()).toContain("the shell exited with code 0, but processes it started still hold its output open");
    expect(reg.takeNotes()).toEqual([]);
    expect(await kill({ job_id: "bg-1" })).toMatch(/was killed \(bash_kill\)/);
    expect(await gone(child)).toBe(true);
  });

  test("closing the session also kills a job whose shell already exited", async () => {
    const { reg, run } = setup();
    await run({ command: HOLDER, run_in_background: true });
    const child = await childPid(reg, "bg-1");
    expect(child).toBeGreaterThan(0);
    await Bun.sleep(200);
    reg.closeAll({ removeLogs: true });
    expect(await gone(child)).toBe(true);
  });

  test("a non-positive timeout is refused, not taken as 'wait until the hard max'", async () => {
    const { run } = setup();
    await expect(run({ command: "echo hi", timeout: 0 })).rejects.toThrow(/Invalid timeout/);
    await expect(run({ command: "echo hi", timeout: -5 })).rejects.toThrow(/Invalid timeout/);
  });

  test("interrupt kills the foreground command only; background jobs keep running", async () => {
    const { reg, run } = setup();
    await run({ command: "sleep 30", run_in_background: true });
    const bgPid = reg.get("bg-1")!.pid!;
    const pidFile = join(ROOT, `fg-${Math.random().toString(36).slice(2, 8)}.pid`);
    const ac = new AbortController();
    const p = run({ command: `echo $$ > ${pidFile}; exec sleep 30` }, ac.signal);
    let fgPid = 0;
    for (let i = 0; i < 80 && !fgPid; i++) { await Bun.sleep(25); if (existsSync(pidFile)) fgPid = Number(readFileSync(pidFile, "utf8").trim()); }
    expect(fgPid).toBeGreaterThan(0);
    ac.abort();
    await expect(p).rejects.toThrow(/Command aborted/);
    expect(await gone(fgPid)).toBe(true);
    expect(alive(bgPid)).toBe(true);
    expect(reg.get("bg-1")!.running).toBe(true);
  });

  test("ended, already-seen background jobs are pruned past a few", async () => {
    const { reg, run, output } = setup({ maxJobs: 20 });
    for (let i = 0; i < 10; i++) {
      await run({ command: "true", run_in_background: true });
      const id = `bg-${i + 1}`;
      await reg.get(id)!.drained;
      await output({ job_id: id });
    }
    await run({ command: "true", run_in_background: true });
    const ids = reg.list().map((j) => j.id);
    expect(ids).not.toContain("bg-1");
    expect(ids).toContain("bg-11");
    expect(ids.length).toBeLessThanOrEqual(9);
  });
});
