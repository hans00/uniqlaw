// Claude Code PreToolUse command hook (claude-tmux): `bun pretool-hook.ts <policy.json>`, the hook payload on stdin.
// Answers from the session's permission rules (rules-hook.ts). Fails closed: a policy it can't read or a payload it
// can't parse is a deny (Claude Code would let a crashed hook's call through).
import { readFileSync } from "node:fs";
import { preToolDecision, preToolHookOutput, type RulesHookPolicy } from "./rules-hook.ts";

let out: ReturnType<typeof preToolHookOutput>;
try {
  const policy = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as RulesHookPolicy;
  const payload = JSON.parse(await Bun.stdin.text()) as { tool_name?: string; tool_input?: unknown };
  out = preToolHookOutput(preToolDecision(policy, String(payload.tool_name ?? ""), payload.tool_input ?? {}));
} catch (e) {
  out = preToolHookOutput({ decision: "deny", reason: `UniQlaw could not check its permission rules: ${e instanceof Error ? e.message : String(e)}` });
}
process.stdout.write(JSON.stringify(out) + "\n");
