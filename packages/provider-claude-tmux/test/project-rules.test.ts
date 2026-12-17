// Project rules (docs §8.6.1) for claude-tmux: the PostToolUse command hook of its --settings file, run as Claude Code
// runs it (a process per call, payload on stdin). Claude Code loads CLAUDE.md itself, and AGENTS.md only where no
// CLAUDE.md is; never GEMINI.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectRulesHookCommand, projectRulesHookConfig } from "@uniqlaw/claude-common";
import { projectRulesMatrix, type RuleFile } from "@uniqlaw/testkit";

export const claudeNative = (present: RuleFile[]): RuleFile[] =>
  present.includes("CLAUDE.md") ? ["CLAUDE.md"] : present.filter((f) => f === "AGENTS.md");

projectRulesMatrix({
  name: "claude-tmux",
  native: claudeNative,
  deliver: async ({ bounds, cwd, file, again, scratch }) => {
    mkdirSync(scratch, { recursive: true });
    const config = join(scratch, "project-rules.json");
    writeFileSync(config, JSON.stringify(projectRulesHookConfig({ bounds: [bounds], maxBytes: 8000 }, cwd, join(scratch, "claims"))));
    const out: string[] = [];
    for (const f of [file, again]) {
      const p = Bun.spawn(["sh", "-c", projectRulesHookCommand(config)], { stdin: "pipe", stdout: "pipe" });
      p.stdin.write(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd, tool_name: "Read", tool_input: { file_path: f } }));
      p.stdin.end();
      const r = JSON.parse(await new Response(p.stdout).text()) as { hookSpecificOutput?: { additionalContext?: string } };
      if (r.hookSpecificOutput?.additionalContext) out.push(r.hookSpecificOutput.additionalContext);
    }
    return out;
  },
});
