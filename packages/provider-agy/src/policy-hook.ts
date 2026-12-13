// agy PreToolUse hook (workspace .agents/hooks.json): `bun policy-hook.ts <policy.json>`, payload on stdin.
// Enforces the tool policy and settings.pathRules. agy fails open on hook errors; the --settings deny rules still hold then.
import { readFileSync } from "node:fs";
import { hookDecision, type AgyHookPolicy } from "./mapping.ts";

const policy = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as AgyHookPolicy;
const payload = JSON.parse(await Bun.stdin.text()) as { toolCall?: { name?: string; args?: Record<string, unknown> } };
process.stdout.write(JSON.stringify(hookDecision(policy, payload.toolCall ?? {})) + "\n");
