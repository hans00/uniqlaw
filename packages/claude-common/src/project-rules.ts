// Project rules for Claude Code workers (docs §8.6.1): a PostToolUse hook gives the agent the rules of a project the
// first time a tool call enters it (core project-rules.ts finds and renders them), as `additionalContext`.
// claude-tmux runs it as a command hook (project-rules-hook.ts, in the `--settings` file), claude-sdk as an SDK hook
// callback. Fails open: an error gives no context and never blocks the tool call (the rules hook is separate).
//
// From the Claude Code hooks docs, and one `claude -p` run on claude 2.1.348 (the agent quoted the injected rule):
// PostToolUse `hookSpecificOutput.additionalContext` is added to the context next to the tool result; over 10,000
// characters it is moved to a file (path and a 2,000 character preview), hence `maxChars`. Per the docs (not run
// here): the payload's `cwd` is the directory after a Bash `cd`, and a SessionStart hook with source `compact` runs
// after a compaction, which starts the conversation's claims over (the summary no longer holds the rules).
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileClaims, projectRulesForToolCall, type RulesClaims, shellQuote, type NativeProjectRules, type ProjectRulesOptions, type ProjectRulesSpec } from "@uniqlaw/core";
import { preToolDecision, type RulesHookPolicy } from "./rules-hook.ts";

/** What Claude Code loads by itself (code.claude.com/docs memory, skills): CLAUDE.md, .claude/CLAUDE.md and
 *  CLAUDE.local.md of its cwd and the cwd's ancestors; AGENTS.md / .claude/AGENTS.md there too, but only when none of
 *  those CLAUDE files is (since 2.1.277, the default `claude-md-or-agents-md` mode); `.claude/skills`. Never GEMINI.md. */
export const CLAUDE_NATIVE_PROJECT_RULES: NativeProjectRules = {
  files: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
  fallback: { files: ["AGENTS.md", ".claude/AGENTS.md"], unless: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"] },
  skills: [".claude/skills"],
};
/** Claude Code keeps 10,000 characters of a hook's additionalContext; leave room. */
export const CLAUDE_HOOK_MAX_CHARS = 9_500;

/** What the hook needs (the command hook reads it from a file). */
export interface ProjectRulesHookConfig extends ProjectRulesSpec {
  /** The session's start directory. */
  cwd: string;
  /** Where the per-conversation claims live (one directory per Claude session id); absent = in memory
   *  (memoryClaims, for an in-process hook). */
  claimsDir?: string;
  /** The session's permission rules: a file its Read rules deny is not put in the context. */
  rules?: RulesHookPolicy;
}

export function projectRulesHookConfig(spec: ProjectRulesSpec, cwd: string, claimsDir: string | undefined, rules?: RulesHookPolicy): ProjectRulesHookConfig {
  return { bounds: spec.bounds, maxBytes: spec.maxBytes, cwd: resolve(cwd), ...(claimsDir ? { claimsDir } : {}), ...(rules ? { rules } : {}) };
}

/** Claims per Claude session id: which projects that conversation was given. */
export interface ConversationClaims { for(sessionId: string): RulesClaims; reset(sessionId: string): void }

/** Claims as files under `dir` (command hook: one process per call, several at once). */
export function dirClaims(dir: string): ConversationClaims {
  const at = (sid: string) => join(dir, (sid || "unknown").replace(/[^\w.-]/g, "_"));
  return { for: (sid) => fileClaims(at(sid)), reset: (sid) => rmSync(at(sid), { recursive: true, force: true }) };
}

/** Claims in memory (in-process hook). */
export function memoryClaims(): ConversationClaims {
  const m = new Map<string, Set<string>>();
  return {
    for: (sid) => ({ has: (root) => !!m.get(sid)?.has(root), claim: (root) => { const s = m.get(sid) ?? new Set<string>(); m.set(sid, s); if (s.has(root)) return false; s.add(root); return true; } }),
    reset: (sid) => { m.delete(sid); },
  };
}

/** The hook's answer to one payload: PostToolUse → additionalContext for projects entered for the first time;
 *  SessionStart (compact) → the claims of that conversation go. `{}` when there is nothing to add. */
export function projectRulesHookOutput(c: ProjectRulesHookConfig, payload: { hook_event_name?: string; session_id?: string; cwd?: string; tool_name?: string; tool_input?: unknown },
  claims: ConversationClaims = c.claimsDir ? dirClaims(c.claimsDir) : memoryClaims(), home?: string) {
  const sid = String(payload.session_id ?? "");
  if (payload.hook_event_name === "SessionStart") { claims.reset(sid); return {}; }
  if (payload.hook_event_name && payload.hook_event_name !== "PostToolUse") return {};
  const o: ProjectRulesOptions = {
    bounds: c.bounds, maxBytes: c.maxBytes, cwd: c.cwd, native: CLAUDE_NATIVE_PROJECT_RULES, maxChars: CLAUDE_HOOK_MAX_CHARS,
    ...(c.rules ? { canRead: (p: string) => preToolDecision(c.rules!, "Read", { file_path: p }).decision !== "deny" } : {}),
    ...(home ? { home } : {}),
  };
  const tool = String(payload.tool_name ?? "");
  // The payload's cwd is where the agent is now (after a `cd`): it counts as entered too.
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const here = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : c.cwd;
  const text = projectRulesForToolCall(tool, input, here, o, claims.for(sid));
  return text ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: text } } : {};
}

/** The command hook: project-rules-hook.ts run with the current bun, reading its config from `configFile`. */
export function projectRulesHookCommand(configFile: string): string {
  return [process.execPath, resolve(import.meta.dir, "project-rules-hook.ts"), configFile].map(shellQuote).join(" ");
}

/** Claude Code settings hooks for the project rules: PostToolUse on every tool, SessionStart after a compaction. */
export function projectRulesHookSettings(command: string) {
  const h = [{ type: "command", command, timeout: 15 }];
  return { hooks: { PostToolUse: [{ matcher: "*", hooks: h }], SessionStart: [{ matcher: "compact", hooks: h }] } };
}
