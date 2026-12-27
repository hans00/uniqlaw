// The daemon is shipped as one binary (`bun build --compile`); an app's logic runs in a thread whose program has to
// be in that binary too, as an entry point of its own, and be found there. This builds a small program the way
// scripts/package-*.sh build the daemon and runs a script in it.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const WORKER = "packages/apps/src/script-worker.ts";

test("a compiled binary runs an app's script", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uniqlaw-compiled-"));
  try {
    const out = join(dir, "probe");
    const build = Bun.spawn([process.execPath, "build", "--compile", "--minify", "packages/daemon/test/fixtures/script-probe.ts", WORKER, "--outfile", out], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_BE_BUN: "1" } });
    expect([await build.exited, await new Response(build.stderr).text()]).toEqual([0, expect.any(String)]);
    const run = Bun.spawn([out], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const text = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    expect(JSON.parse(text)).toMatchObject({ ok: true, value: { data: 2 } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);

test("every script that builds the daemon names the thread's program", () => {
  for (const script of ["scripts/package-appimage.sh", "scripts/package-deb.sh", "packages/desktop/scripts/build.sh"]) {
    const build = readFileSync(join(root, script), "utf8").split("\n").filter((l) => l.includes("bun build --compile"));
    expect(build.length).toBeGreaterThan(0);
    for (const line of build) expect(`${script}: ${line}`).toContain(WORKER);
  }
});
