// Dreaming e2e: the sweep, scheduled every minute here (it has no manual trigger), with a real Claude model deciding
// how a recurring daily-note entry goes into MEMORY.md (it should replace the stale entry it contradicts),
// plus the dream diary. Gated: UNIQLAW_E2E=1 bun test test/dreaming-e2e.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRuntime, startDaemon, type Daemon } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const PROVIDER = process.env.UNIQLAW_E2E_PROVIDER ?? "claude-sdk";
const ID = `e2ed${process.pid}`;
let dir: string;
let daemon: Daemon | undefined;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  if (!E2E) return;
  process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "uq-e2ed-xdg-"));
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-e2ed-")));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  mkdirSync(join(dir, "memory"), { recursive: true });
  // The stale entry has a known day (a month ago) and the same trust as the hand-written candidate (unknown): the program
  // accepts "superseded" only then; an undated entry would be kept and marked as a conflict instead.
  writeFileSync(join(dir, "memory", "MEMORY.md"), `# Memory\n\n- Hans prefers TypeScript for tooling.\n- Hans's cat is called Tama. <!-- src:m:0000000001 memory/${day(-30)}.md; by:unknown -->\n- Deploys happen on Fridays.\n- The NAS is at nas.local.\n`);
  const line = "- Hans's cat is now Mochi (Tama was rehomed in October).\n";
  writeFileSync(join(dir, "memory", `${day(-1)}.md`), `# ${day(-1)}\n\n${line}- Had ramen for lunch.\n`);
  writeFileSync(join(dir, "memory", `${day(0)}.md`), `# ${day(0)}\n\n${line}`);
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    instance: { id: ID },
    profiles: {
      main: { provider: PROVIDER, model: "haiku" },
      dreamer: { provider: PROVIDER, model: "haiku", permissions: { level: "locked", approval: { mode: "auto-deny" } } },
    },
    plugins: { dreaming: { profile: "dreamer", schedule: "* * * * *" } },
  }));
  daemon = await startDaemon(dir);
});

afterAll(async () => {
  if (!E2E) return;
  await daemon?.stop();
  Bun.spawnSync(["tmux", "-L", `uniqlaw-${ID}`, "kill-server"]);
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(!E2E)("a real model consolidates: the recurring entry replaces the stale one; the diary gets an entry", async () => {
  const port = readRuntime(dir)!.webPort;
  // What the sweep will look at: the recurring entry is the one candidate.
  const before = await (await fetch(`http://127.0.0.1:${port}/api/dreams`)).json() as { stats: { ready: number } };
  expect(before.stats.ready).toBe(1);
  const diary = join(dir, "memory", "DREAMS.md");
  for (let i = 0; i < 300 && !existsSync(diary); i++) await Bun.sleep(1000);
  type Status = { status: { last?: { deep: Record<string, unknown> } } };
  let st = await (await fetch(`http://127.0.0.1:${port}/api/dreams`)).json() as Status;
  for (let i = 0; i < 30 && !st.status.last; i++) { await Bun.sleep(1000); st = await (await fetch(`http://127.0.0.1:${port}/api/dreams`)).json() as Status; }
  if (process.env.UNIQLAW_E2E_VERBOSE) console.log(JSON.stringify(st, null, 1), readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"));
  expect(st.status.last?.deep.mode).toBe("consolidated"); // the model's JSON was valid and passed validation
  const m = readFileSync(join(dir, "memory", "MEMORY.md"), "utf8");
  expect(m).toContain("Hans's cat is now Mochi");
  expect(m).not.toContain("Hans's cat is called Tama."); // superseded/merged, not appended next to it
  expect(m).toContain("Deploys happen on Fridays."); // unrelated entries untouched
  expect(readFileSync(diary, "utf8").length).toBeGreaterThan(40);
}, 400_000);
