// Project rules (docs §8.6.1) for claude-sdk: the in-process PostToolUse callback (claims in memory), with what
// Claude Code loads by itself left out (CLAUDE.md; AGENTS.md only where no CLAUDE.md is; never GEMINI.md).
import { memoryClaims, projectRulesHookConfig, projectRulesHookOutput } from "@uniqlaw/claude-common";
import { projectRulesMatrix, type RuleFile } from "@uniqlaw/testkit";

projectRulesMatrix({
  name: "claude-sdk",
  native: (present: RuleFile[]): RuleFile[] => present.includes("CLAUDE.md") ? ["CLAUDE.md"] : present.filter((f) => f === "AGENTS.md"),
  deliver: async ({ bounds, cwd, file, again }) => {
    const config = projectRulesHookConfig({ bounds: [bounds], maxBytes: 8000 }, cwd, undefined);
    const claims = memoryClaims();
    return [file, again].map((f) => projectRulesHookOutput(config, { hook_event_name: "PostToolUse", session_id: "s1", cwd, tool_name: "Read", tool_input: { file_path: f } }, claims))
      .map((r) => ("hookSpecificOutput" in r ? r.hookSpecificOutput?.additionalContext : undefined)).filter((t): t is string => !!t);
  },
});
