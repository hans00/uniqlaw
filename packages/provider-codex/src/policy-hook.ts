// codex PreToolUse hook (thread config `hooks`): `bun policy-hook.ts <policy.json>`, the hook payload on stdin.
// Applies the session's permission rules (docs §10.5) to every tool call. codex fails open on a crash, bad output or a
// timeout, so every error here exits 2 (deny); the OS sandbox holds the compiled path rules even without the hook.
import { readFileSync } from "node:fs";
import { codexHookDecision, type CodexHookPolicy } from "./mapping.ts";

try {
  const policy = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as CodexHookPolicy;
  const payload = JSON.parse(await Bun.stdin.text()) as { tool_name?: string; tool_input?: Record<string, unknown> };
  const reason = codexHookDecision(policy, String(payload.tool_name ?? ""), payload.tool_input ?? {});
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n");
} catch (e) {
  process.stderr.write(`UniQlaw's permission hook failed (${e instanceof Error ? e.message : String(e)}); refused.\n`);
  process.exit(2);
}
