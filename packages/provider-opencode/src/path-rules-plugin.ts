// opencode plugin with the session's permission rules (docs §10.5), loaded through the config's `plugin` list (opencode
// sessions and the ACP opencode preset). The rules come in UNIQLAW_RULES ({ cwd, dirScope, rules }), set by
// serveEnv.
//   tool.execute.before: every tool call (built-in and MCP) is decided by the whole table before it runs: a deny
//     throws (the call fails with the rule). What no rule decides is left to opencode's own ask (the native rules,
//     mapping.ts permissionRules), which goes to core's gate.
//   tool.execute.after: grep / glob / list results under a path Read denies are dropped: opencode
//     matches grep's and glob's permission rules against the search pattern, not the files found.
// A throw fails the tool call (fail closed). Checked on opencode 1.19: `tool.execute.before` gets { tool } and the
// call's mutable { args } before the tool asks; `tool.execute.after` gets { tool, args } and a mutable { output }.
import { decideCall, filterGlob, filterGrep, hiddenBy } from "./rules-check.ts";
import type { PluginInput } from "./native-rules.ts";

const cfg = JSON.parse(process.env.UNIQLAW_RULES ?? "null") as PluginInput | null;
const hidden = cfg ? hiddenBy(cfg) : () => false;

export const UniqlawPathRules = async () => {
  return {
    "tool.execute.before": async (input: { tool: string }, output: { args: unknown }) => {
      if (!cfg) return;
      const d = decideCall(cfg, input.tool, output.args);
      if (d.action === "deny") throw new Error(`${input.tool} is blocked by permission rule${d.rule ? ` (${d.rule.source})` : "s"}`);
    },
    "tool.execute.after": async (input: { tool: string; args?: unknown }, output: { output: unknown }) => {
      if (!cfg || typeof output.output !== "string") return;
      if (input.tool === "grep") output.output = filterGrep(output.output, hidden);
      else if (input.tool === "glob") output.output = filterGlob(output.output, hidden);
    },
  };
};
