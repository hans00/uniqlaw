// agy PreToolUse hook (workspace .agents/hooks.json): `bun policy-hook.ts <policy.json>`, payload on stdin.
// Applies the session's permission rules (docs §10.5) to every tool call. agy fails open on hook errors, so any
// error here answers `deny`; the --settings deny rules hold even if the hook can't run at all.
import { readFileSync } from "node:fs";
import { hookDecision, type AgyHookDecision, type AgyHookPolicy } from "./mapping.ts";

let out: AgyHookDecision;
try {
  const policy = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as AgyHookPolicy;
  const payload = JSON.parse(await Bun.stdin.text()) as { toolCall?: { name?: string; args?: Record<string, unknown> } };
  out = hookDecision(policy, payload.toolCall ?? {});
} catch (e) {
  out = { decision: "deny", reason: `UniQlaw's permission hook failed (${e instanceof Error ? e.message : String(e)}); refused.` };
}
process.stdout.write(JSON.stringify(out) + "\n");
