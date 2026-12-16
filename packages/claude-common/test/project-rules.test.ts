// Project rules hook for Claude Code workers (docs §8.6.1): the PostToolUse hook's output, its once-per-conversation
// claims (on disk, across hook processes), the reset after a compaction, and its place in the settings file.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRules } from "@uniqlaw/core";
import {
  claudeSettingsArgs, dirClaims, projectRulesHookCommand, projectRulesHookConfig, projectRulesHookOutput, projectRulesHookSettings, rulesHookSettings,
} from "../src/index.ts";

let root: string;
let base: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "uq-cpr-")));
  base = join(root, "Projects");
  mkdirSync(join(base, "repo", ".github"), { recursive: true });
  writeFileSync(join(base, "repo", "AGENTS.md"), "agents rules");
  writeFileSync(join(base, "repo", "CLAUDE.md"), "claude rules");
  writeFileSync(join(base, "repo", ".github", "pull_request_template.md"), "## Summary");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ctx = (o: object) => (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;

test("PostToolUse: rules once per conversation, again after a compaction; Claude's own files left out at its cwd", () => {
  const c = projectRulesHookConfig({ bounds: [base], maxBytes: 8000 }, base, join(root, "claims"));
  const claims = dirClaims(c.claimsDir!);
  const ev = (sid: string, file: string) => ({ hook_event_name: "PostToolUse", session_id: sid, cwd: base, tool_name: "Read", tool_input: { file_path: file } });
  const first = ctx(projectRulesHookOutput(c, ev("s1", join(base, "repo", "a.ts")), claims, root))!;
  expect(first).toContain("agents rules");
  expect(first).toContain("claude rules"); // started above the repo: Claude has not loaded it (a Bash cd loads nothing)
  expect(first).toContain(`- Pull request: ${join(base, "repo", ".github", "pull_request_template.md")}`);
  expect(projectRulesHookOutput(c, ev("s1", join(base, "repo", "b.ts")), claims, root)).toEqual({});
  // another conversation (a /clear gives a new session id): again
  expect(ctx(projectRulesHookOutput(c, ev("s2", join(base, "repo", "b.ts")), claims, root))).toBeDefined();
  // compaction: SessionStart(compact) starts s1 over
  expect(projectRulesHookOutput(c, { hook_event_name: "SessionStart", session_id: "s1" }, claims, root)).toEqual({});
  expect(ctx(projectRulesHookOutput(c, ev("s1", join(base, "repo", "b.ts")), claims, root))).toBeDefined();
  // a worker started in the repo: CLAUDE.md is Claude's own, AGENTS.md and the template are not
  const inRepo = projectRulesHookConfig({ bounds: [base], maxBytes: 8000 }, join(base, "repo"), join(root, "claims2"));
  const t = ctx(projectRulesHookOutput(inRepo, { hook_event_name: "PostToolUse", session_id: "s", cwd: join(base, "repo"), tool_name: "Bash", tool_input: { command: "git status" } }, dirClaims(inRepo.claimsDir!), root))!;
  expect(t).toContain("agents rules");
  expect(t).not.toContain("claude rules");
});

test("the payload's cwd (after a cd) counts as entered; Read rules hide a file", () => {
  const rules = { rules: parseRules([{ rule: "Read(**/AGENTS.md)", action: "deny" }]), cwd: base };
  const c = projectRulesHookConfig({ bounds: [base], maxBytes: 8000 }, base, undefined, rules);
  const t = ctx(projectRulesHookOutput(c, { hook_event_name: "PostToolUse", session_id: "s", cwd: join(base, "repo"), tool_name: "Bash", tool_input: { command: "ls" } }, undefined, root))!;
  expect(t).toContain("claude rules");
  expect(t).not.toContain("agents rules");
});

test("the command hook: a real process per call, claims shared on disk; a broken config fails open", async () => {
  const cfgFile = join(root, "project-rules.json");
  writeFileSync(cfgFile, JSON.stringify(projectRulesHookConfig({ bounds: [base], maxBytes: 8000 }, base, join(root, "claims"))));
  const run = async (file: string, payload: object) => {
    const argv = ["bash", "-c", projectRulesHookCommand(file)];
    const p = Bun.spawn(argv, { stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    return JSON.parse(out) as object;
  };
  const payload = { hook_event_name: "PostToolUse", session_id: "x", cwd: base, tool_name: "Read", tool_input: { file_path: join(base, "repo", "a") } };
  // two hooks at once (parallel tool calls): one gets the rules
  const both = await Promise.all([run(cfgFile, payload), run(cfgFile, payload)]);
  expect(both.filter((o) => ctx(o)).length).toBe(1);
  expect(await run(join(root, "missing.json"), payload)).toEqual({});
});

test("settings: the project rules hooks sit next to the rules hook, each event's hooks kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-cprs-"));
  try {
    const file = join(dir, "settings.json");
    expect(claudeSettingsArgs({ nativeMemory: true, file, projectRulesHook: { command: "p" } })).toEqual(["--settings", file]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(projectRulesHookSettings("p"));
    claudeSettingsArgs({ nativeMemory: true, file, rulesHook: { command: "r" }, projectRulesHook: { command: "p" } });
    const s = JSON.parse(readFileSync(file, "utf8"));
    expect(s.hooks.PreToolUse).toEqual(rulesHookSettings("r").hooks.PreToolUse);
    expect(s.hooks.PostToolUse).toEqual(projectRulesHookSettings("p").hooks.PostToolUse);
    expect(s.hooks.SessionStart[0].matcher).toBe("compact");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
