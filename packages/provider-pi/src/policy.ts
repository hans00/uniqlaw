// Permission rules (docs §10.5) → pi tool exclusion + the tool_call gate's decisions.
import { resolve } from "node:path";
import {
  decide as decideRules, nativeToolAllowed, pathArgs, pathRulesBlock, ruleRequest,
  type ParsedRule, type PermissionPolicy, type RuleContext, type SessionPathRules, type ToolPolicy,
} from "@uniqlaw/core";

/** pi built-in tools that never modify anything (bash_output only reads a background job's log and status): pi
 *  doesn't ask about them, so `default` / no match never makes them ask either (as Claude Code doesn't ask about
 *  reads). */
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "bash_output"]);
/** Tools that act only on what this session itself started: bash_output / bash_kill reach only the session's own
 *  background jobs (each started by a bash call the gate already let through), so they need no decision of their
 *  own beyond the tool policy (a whole `deny Bash` removes them). */
export const OWN_JOB_TOOLS = new Set(["bash_output", "bash_kill"]);
/** pi's search tools: no `path` = the session's cwd. */
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);

export type GateDecision = { action: "allow" } | { action: "deny"; reason: string } | { action: "ask"; reason?: string };

const ctxOf = (p: PermissionPolicy, cwd: string): RuleContext => ({ cwd, ...(p.dirScope ? { dirScope: p.dirScope } : {}), dialect: "bash" });

/**
 * The gate's decision for one tool call (docs §10.5): the last matching rule of the whole table decides (deny →
 * refused, allow → runs without asking); `default` or no match → what pi would ask about (not its read-only tools)
 * goes to core (the judge when one is set, then the operator). `tool` in UniQlaw's naming for MCP tools
 * (`mcp__<server>__<tool>`); `bus`: one of UniQlaw's own tools (the gateway holds its deny rules; `default` never
 * makes it ask).
 */
export function decide(p: PermissionPolicy, tool: string, input: unknown, cwd: string, bus = false): GateDecision {
  const t = tool.toLowerCase();
  if (OWN_JOB_TOOLS.has(t) && !bus) return { action: "allow" };
  const name = bus && !tool.startsWith("mcp__") ? `mcp__uniqlaw__${tool}` : tool;
  // A search without a path searches the cwd: decided as that, not as a request it can't read.
  const args = SEARCH_TOOLS.has(t) && input && typeof input === "object" && !(input as Record<string, unknown>).path
    ? { ...(input as Record<string, unknown>), path: "." } : input;
  const d = decideRules(p.rules, ruleRequest(name, args), ctxOf(p, cwd));
  const by = d.rule ? ` (${d.rule.source})` : "";
  if (d.action === "deny") return { action: "deny", reason: `${tool} is blocked by permission rule${by || "s"}` };
  if (d.action === "allow") return { action: "allow" };
  if (bus || READ_ONLY_TOOLS.has(t)) return { action: "allow" };
  return { action: "ask" };
}

/** One-line summary of a tool call for the approval prompt. */
export function summarize(tool: string, input: unknown): string {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (tool === "bash" && o.run_in_background === true && typeof o.command === "string") return `bash (background): ${o.command.slice(0, 300)}`;
    for (const k of ["command", "job_id", "path", "file_path", "url", "pattern", "query"]) {
      if (typeof o[k] === "string" && o[k]) return `${tool}: ${String(o[k]).slice(0, 300)}`;
    }
  }
  return tool;
}

/** pi built-in tools (and UniQlaw's bash job tools), as named to the model. */
export const PI_BUILTIN_TOOLS = ["read", "grep", "find", "ls", "bash", "bash_output", "bash_kill", "edit", "write"];

/** Built-in tools the session's tool policy (whole tools the rules turn off) removes up front; the gate also
 *  refuses them, and anything else it doesn't grant. */
export function policyExcludedTools(policy: ToolPolicy | undefined): string[] {
  return PI_BUILTIN_TOOLS.filter((t) => !nativeToolAllowed(policy, t));
}

/** Why the tool policy refuses this call, else undefined: a tool it doesn't grant. With `policy.mcp`, the user's own
 *  MCP servers stay on (their rules are decided per call). */
export function policyBlock(policy: ToolPolicy | undefined, tool: string): string | undefined {
  if (!policy) return undefined;
  const mcp = /^mcp__(.+?)__/.exec(tool);
  if (mcp && mcp[1] !== "uniqlaw" && policy.mcp) return undefined;
  if (!nativeToolAllowed(policy, tool)) return `${tool} is not allowed in this conversation`;
  return undefined;
}

/** pi built-ins that change the file they name. */
const WRITE_TOOLS = new Set(["edit", "write"]);

/** Why the session's path rules close a path this call names (docs §10.5: a path Read denies is closed to every
 *  tool, writes included), else undefined. */
export function pathBlock(r: SessionPathRules | undefined, tool: string, input: unknown, cwd: string): string | undefined {
  return pathRulesBlock(r, pathArgs(input), cwd, WRITE_TOOLS.has(tool));
}

/** Does any rule hide search results (a Read rule with a path that denies, or a `*` rule that does)? */
export function searchFiltered(rules: ParsedRule[]): boolean {
  return rules.some((r) => (r.tool === "Read" || r.tool === "*") && r.action === "deny" && (r.tool === "*" || !!r.spec));
}

/** A recursive grep / find / ls would list or quote what Read rules close (deny): drop those result lines. Returns
 *  the filtered text, or undefined when nothing was removed. */
export function pathFilterResult(p: PermissionPolicy, tool: string, input: unknown, text: string, cwd: string): string | undefined {
  if (!SEARCH_TOOLS.has(tool)) return undefined;
  const root = input && typeof input === "object" && typeof (input as Record<string, unknown>).path === "string" ? (input as Record<string, string>).path : ".";
  const base = resolve(cwd, root.replace(/^@/, ""));
  const ctx = ctxOf(p, cwd);
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    // grep: `path:12: text` (match) or `path-12- text` (context); find / ls: the path alone.
    const m = tool === "grep" ? /^(.*?)(?::\d+: |-\d+- )/.exec(line)?.[1] : line.trim();
    if (!m) return true;
    const a = decideRules(p.rules, { tool: "Read", paths: [resolve(base, m)] }, ctx).action;
    return a !== "deny";
  });
  return kept.length === lines.length ? undefined : kept.join("\n");
}
