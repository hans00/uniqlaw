// The live check of the permission rules on Claude Code (docs §10.5): a PreToolUse hook that runs for every tool call,
// before Claude's permission mode, and answers from the session's rules. claude-tmux runs it as a command hook
// (pretool-hook.ts, passed with `--settings`), claude-sdk as an SDK hook callback.
//
// The hook answers only `allow` / `deny`. Checked on claude 2.1.346 (TUI and `-p`) and the Agent SDK 0.3.316 (bundled
// claude 2.1.316): `deny` holds under every mode, bypassPermissions included. No decision (`default` or no match)
// leaves the call to Claude's `default` mode (permissions.ts): what it asks about (not read-only Bash like `echo`)
// raises its permission dialog (TUI) / calls canUseTool (SDK), then core's gate: the judge, then the operator.
import { resolve } from "node:path";
import { decide, requestDialect, ruleRequest, shellQuote, type ParsedRule, type PermissionPolicy, type ShellDialect } from "@uniqlaw/core";

/** What the hook needs of a session: its rules and what they are read against. */
export interface RulesHookPolicy {
  rules: ParsedRule[];
  /** The session's cwd: relative rule paths and `:workspace` are read against it. */
  cwd: string;
  dirScope?: string[];
  /** Shell dialect of each shell tool (lowercase name), as the provider declares it (claudeShellDialects). */
  shellDialects?: Readonly<Record<string, ShellDialect>>;
}

/** The hook's policy for a session; undefined when it has no rules (nothing to check: no hook). */
export function rulesHookPolicy(p: PermissionPolicy, cwd: string, shellDialects?: Readonly<Record<string, ShellDialect>>): RulesHookPolicy | undefined {
  if (!p.rules.length) return undefined;
  return { rules: p.rules, cwd: resolve(cwd), ...(p.dirScope?.length ? { dirScope: p.dirScope } : {}), ...(shellDialects ? { shellDialects } : {}) };
}

export interface PreToolDecision { decision?: "allow" | "deny"; reason?: string }

/** Built-in search tools without a `path` search the cwd: name it, so a path rule under the cwd (`deny Read(.env)`)
 *  doesn't make every such search uncertain (Claude Code leaves denied files out of the results itself). */
function withSearchRoot(tool: string, input: unknown, cwd: string): unknown {
  if (tool !== "Grep" && tool !== "Glob") return input;
  const o = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  return typeof o.path === "string" && o.path ? o : { ...o, path: cwd };
}

/** The rules' answer for one tool call: the last matching rule decides; `default` or no match → no decision (what
 *  Claude asks about goes to core's gate: the judge, then the operator). */
export function preToolDecision(h: RulesHookPolicy, tool: string, input: unknown): PreToolDecision {
  const req = ruleRequest(tool, withSearchRoot(tool, input, h.cwd));
  const d = decide(h.rules, req, { cwd: h.cwd, ...(h.dirScope ? { dirScope: h.dirScope } : {}), dialect: requestDialect(tool, input, h.shellDialects) });
  const src = d.rule?.source ?? "permission rules";
  switch (d.action) {
    case "deny": return { decision: "deny", reason: `Blocked by UniQlaw permission rule "${src}".` };
    case "allow": return { decision: "allow", reason: `Allowed by UniQlaw permission rule "${src}".` };
    default: return {};
  }
}

/** A decision as PreToolUse hook output (command stdout, SDK callback result). No decision → `{}`. */
export function preToolHookOutput(d: PreToolDecision): { hookSpecificOutput?: { hookEventName: "PreToolUse"; permissionDecision: "allow" | "deny"; permissionDecisionReason?: string } } {
  if (!d.decision) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: d.decision, ...(d.reason ? { permissionDecisionReason: d.reason } : {}) } };
}

/** The command hook: pretool-hook.ts run with the current bun, reading the policy from `policyFile` on every call
 *  (so a rewritten file applies to a running claude). */
export function rulesHookCommand(policyFile: string): string {
  return [process.execPath, resolve(import.meta.dir, "pretool-hook.ts"), policyFile].map(shellQuote).join(" ");
}

/** Claude Code settings with the PreToolUse command hook for every tool. */
export function rulesHookSettings(command: string) {
  return { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 30 }] }] } };
}
