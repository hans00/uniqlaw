// Claude Code PostToolUse / SessionStart command hook (claude-tmux): `bun project-rules-hook.ts <config.json>`, the
// payload on stdin. Gives a worker the rules of a project it enters (project-rules.ts). Fails open: on any error it
// prints `{}` (no context; the tool call is never blocked by this hook).
import { readFileSync } from "node:fs";
import { projectRulesHookOutput, type ProjectRulesHookConfig } from "./project-rules.ts";

let out: object = {};
try {
  const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as ProjectRulesHookConfig;
  out = projectRulesHookOutput(config, JSON.parse(await Bun.stdin.text()));
} catch (e) {
  process.stderr.write(`UniQlaw project rules hook: ${e instanceof Error ? e.message : String(e)}\n`);
}
process.stdout.write(JSON.stringify(out) + "\n");
