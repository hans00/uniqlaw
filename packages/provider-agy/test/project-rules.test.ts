// Project rules (docs §8.6.1) for agy: its PreToolUse hook (policy-hook.ts, a process per call as agy runs it) answers
// the first call that enters a project `deny` with the rules as the reason; the call run again passes. agy loads
// AGENTS.md and GEMINI.md itself, never CLAUDE.md.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRule } from "@uniqlaw/core";
import { projectRulesMatrix } from "@uniqlaw/testkit";
import { policyHookCommand } from "../src/provider.ts";
import type { AgyHookDecision, AgyHookPolicy } from "../src/mapping.ts";

async function hook(policyFile: string, name: string, args: Record<string, unknown>): Promise<AgyHookDecision> {
  const p = Bun.spawn([...policyHookCommand(), policyFile], { stdin: "pipe", stdout: "pipe" });
  p.stdin.write(JSON.stringify({ toolCall: { name, args } }));
  p.stdin.end();
  return JSON.parse(await new Response(p.stdout).text()) as AgyHookDecision;
}

const policy = (scratch: string, bounds: string, cwd: string, rules: AgyHookPolicy["rules"] = []) => {
  mkdirSync(scratch, { recursive: true });
  const file = join(scratch, "policy.json");
  const p: AgyHookPolicy = { rules, cwd, projectRules: { bounds: [bounds], maxBytes: 8000, claimsDir: join(scratch, "claims") } };
  writeFileSync(file, JSON.stringify(p));
  return file;
};

projectRulesMatrix({
  name: "agy",
  native: (present) => present.filter((f) => f === "AGENTS.md" || f === "GEMINI.md"),
  deliver: async ({ bounds, cwd, file, again, scratch }) => {
    const pf = policy(scratch, bounds, cwd);
    const out: string[] = [];
    for (const f of [file, again]) {
      const d = await hook(pf, "view_file", { AbsolutePath: f });
      if (d.decision === "deny") {
        out.push(d.reason!);
        // run again: passes
        expect((await hook(pf, "view_file", { AbsolutePath: f })).decision).not.toBe("deny");
      }
    }
    return out;
  },
});

test("agy: a call the permission rules deny stays denied for its own reason, and claims nothing", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-agy-pr-")));
  try {
    const repo = join(dir, "projects", "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "CLAUDE.md"), "Claude rules.");
    const pf = policy(join(dir, "s"), join(dir, "projects"), join(dir, "projects"), [parseRule({ rule: "Read", action: "deny" })]);
    const d = await hook(pf, "view_file", { AbsolutePath: join(repo, "x.ts") });
    expect(d.decision).toBe("deny");
    expect(d.reason).not.toContain("Claude rules.");
    // a command that cds into the project: its rules, through `CommandLine` / `Cwd`
    const pf2 = policy(join(dir, "s2"), join(dir, "projects"), join(dir, "projects"), [parseRule({ rule: "Bash", action: "allow" }), parseRule({ rule: "Read", action: "allow" })]);
    const c = await hook(pf2, "run_command", { CommandLine: "git status", Cwd: repo });
    expect(c.decision).toBe("deny");
    expect(c.reason).toContain("Claude rules.");
    expect((await hook(pf2, "run_command", { CommandLine: "git status", Cwd: repo })).decision).toBe("auto_approve");
    // turn plumbing is never held back
    const pf3 = policy(join(dir, "s3"), join(dir, "projects"), repo);
    expect((await hook(pf3, "finish", {})).decision).toBe("allow");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
