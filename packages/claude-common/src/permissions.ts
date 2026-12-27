// PermissionPolicy → claude CLI flags (docs §10.5). ALWAYS pin --permission-mode (the level picks it, not the user's
// own settings), and ALWAYS disallow the native cross-session tools. The rules themselves are checked live by the PreToolUse hook
// (rules-hook.ts); the flags here are their native form (tools the rules turn off, compiled path denies).
import { chmodSync, writeFileSync } from "node:fs";
import { claudeToolLists, dialectOfShell, nativeAutonomy, type PermissionPolicy, type SessionPathRules, type ShellDialect, type ToolPolicy } from "@uniqlaw/core";
import { rulesHookSettings } from "./rules-hook.ts";
import { projectRulesHookSettings } from "./project-rules.ts";

export const NATIVE_CROSS_SESSION_TOOLS = ["ListAgents", "SendMessage"];

export type ClaudePermissionMode = "acceptEdits" | "auto" | "bypassPermissions" | "manual" | "dontAsk" | "plan" | "default";

/** The session's Claude permission mode (docs §10.5 "Levels and native modes"), from the level: `auto` where the
 *  session's autonomy is "auto" (moderate / unrestricted with no `default` table rule and no remote caller; a judge
 *  changes nothing here),
 *  else `default`. Never `acceptEdits`, `plan`, `dontAsk` or `bypassPermissions` by itself. Under both, the rules
 *  answer through the PreToolUse hook (allow / deny); what Claude still asks about goes to core's gate (the judge,
 *  then the operator). `override` (profile.options.permissionMode) is taken as is, except for a remote caller's session
 *  (inbound A2A): there the profile's mode is not used, so a profile written for the operator's own chats
 *  (`permissionMode: "auto"`) can't hand Claude's own judgement to a caller from elsewhere. */
export function permissionModeFor(p: PermissionPolicy, override?: string, o: { remote?: boolean } = {}): ClaudePermissionMode {
  if (override && !o.remote) return override as ClaudePermissionMode;
  return nativeAutonomy(p, o) === "auto" ? "auto" : "default";
}

export interface PermissionArgsOptions {
  /** Extra tools always allowed (e.g. the UniQlaw MCP server). */
  extraAllowed?: string[];
  /** profile.options.permissionMode override (not used with `remote`). */
  modeOverride?: string;
  /** A remote caller drives the session (SessionSpec.remote): never Claude's `auto` mode by the level. */
  remote?: boolean;
  /** The tools the rules turn off entirely (SessionSpec.toolPolicy). */
  toolPolicy?: ToolPolicy;
  /** The session's path rules (SessionSpec.pathRules), compiled. */
  pathRules?: SessionPathRules;
}

/** Compiled path rules → Claude Code deny rules (`//` = absolute path; a directory also by `/**`). Read rules also
 *  cover Grep / Glob, and Claude Code leaves denied paths out of Grep results (checked on 2.1.322); Edit rules cover
 *  every built-in that edits files. Paths with whitespace can't be written in a space-separated rule list: those are
 *  left to the PreToolUse hook (rules-hook.ts), which checks the rules themselves. */
export function pathRuleDenies(r: SessionPathRules | undefined): string[] {
  const out: string[] = [];
  for (const c of r?.compiled ?? []) {
    if (/\s/.test(c.path)) continue;
    const abs = `/${c.path.replace(/\\/g, "/")}`;
    const targets = c.dir ? [abs, `${abs}/**`] : [abs];
    const kinds = c.access === "none" ? ["Read", "Grep", "Glob", "Edit", "Write", "NotebookEdit"] : ["Edit", "Write", "NotebookEdit"];
    for (const k of kinds) for (const t of targets) out.push(`${k}(${t})`);
  }
  return out;
}

/** Built-in tools to keep (undefined = Claude Code's default set) and to deny, from the tools the rules turn off
 *  (SessionSpec.toolPolicy) and the compiled path rules. Unless the policy keeps them (`policy.mcp`), every MCP server
 *  but UniQlaw's is cut (strictMcp): the user's own servers (browser automation, mail, …) belong to no tool group. */
export function claudeToolSets(policy?: ToolPolicy, pathRules?: SessionPathRules): { tools?: string[]; deny: string[]; strictMcp: boolean } {
  const deny = new Set<string>([...NATIVE_CROSS_SESSION_TOOLS, ...pathRuleDenies(pathRules)]);
  let tools: string[] | undefined;
  if (policy) {
    const l = claudeToolLists(policy);
    for (const t of l.disallowed) deny.add(t);
    if (l.tools) tools = l.tools;
  }
  return { ...(tools ? { tools } : {}), deny: [...deny], strictMcp: !!policy && !policy.mcp };
}

export function buildPermissionArgs(p: PermissionPolicy, o: PermissionArgsOptions = {}): string[] {
  const args: string[] = ["--permission-mode", permissionModeFor(p, o.modeOverride, { remote: o.remote })];
  const sets = claudeToolSets(o.toolPolicy, o.pathRules);
  const allow = new Set<string>(o.extraAllowed ?? []);
  if (sets.tools) args.push("--tools", sets.tools.join(","));
  if (sets.strictMcp) args.push("--strict-mcp-config");
  if (allow.size) args.push("--allowedTools", [...allow].join(" "));
  args.push("--disallowedTools", sets.deny.join(" "));
  return args;
}

export function dirScopePrompt(dirs: string[]): string {
  return [
    `CRITICAL SECURITY CONSTRAINT: You are scoped to: ${dirs.join(", ")}`,
    "You MUST NOT read, write, edit, or delete any file outside these directories.",
    "You MUST NOT run bash commands that modify anything outside them (no cd /, no /etc, no ~/, no ../.. escapes).",
    "If a request requires accessing files outside, refuse and explain why.",
  ].join("\n");
}

/** Claude Code settings that turn off its own memory when UniQlaw memory is in use
 *  (SessionSpec.nativeMemory === false): auto-memory files and background auto-dream. */
export const NO_NATIVE_MEMORY_SETTINGS = { autoMemoryEnabled: false, autoDreamEnabled: false } as const;

/** CLI flags for SessionSpec.nativeMemory (claude-tmux). */
export function nativeMemoryArgs(nativeMemory: boolean | undefined): string[] {
  return nativeMemory === false ? ["--settings", JSON.stringify(NO_NATIVE_MEMORY_SETTINGS)] : [];
}

/** Claude Code `PermissionRequest` HTTP hook to the approval judge (docs §10.4). Checked on claude 2.1.322: fires in
 *  `default` mode only when a dialog would be shown, gets `tool_name` / `tool_input` / `cwd` / `permission_mode`;
 *  `{}`, an error or an unreachable URL fall through to the dialog; an allow is not remembered. Hooks from
 *  `--settings` also apply under `--setting-sources ""`, but `disableAllHooks: true` in any settings layer turns
 *  it off (requests then reach the operator through the dialog as before). */
export function permissionHookSettings(url: string, timeoutSec: number) {
  return { hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http", url, timeout: timeoutSec }] }] } };
}

/** The one `--settings` flag of a claude-tmux launch (claude takes a single `--settings`). Without a hook it is
 *  exactly nativeMemoryArgs (inline JSON). With a hook the merged settings go to `file` (mode 0600) and the flag names
 *  the file: the judge's hook URL carries a token and must not sit in argv (`ps`, /proc/<pid>/cmdline). Hooks from
 *  `--settings` also apply under `--setting-sources ""` (remote / A2A sessions). */
export function claudeSettingsArgs(o: { nativeMemory: boolean | undefined; file: string;
  permissionHook?: { url: string; timeoutSec: number }; rulesHook?: { command: string }; projectRulesHook?: { command: string } }): string[] {
  if (!o.permissionHook && !o.rulesHook && !o.projectRulesHook) return nativeMemoryArgs(o.nativeMemory);
  // Merged per event: two hooks on one event (e.g. a PreToolUse rules hook and another) both stay.
  const hooks: Record<string, unknown[]> = {};
  for (const h of [
    o.rulesHook ? rulesHookSettings(o.rulesHook.command).hooks : {},
    o.permissionHook ? permissionHookSettings(o.permissionHook.url, o.permissionHook.timeoutSec).hooks : {},
    o.projectRulesHook ? projectRulesHookSettings(o.projectRulesHook.command).hooks : {},
  ] as Record<string, unknown[]>[]) for (const [ev, list] of Object.entries(h)) (hooks[ev] ??= []).push(...list);
  const settings = { ...(o.nativeMemory === false ? NO_NATIVE_MEMORY_SETTINGS : {}), hooks };
  writeFileSync(o.file, JSON.stringify(settings), { mode: 0o600 });
  chmodSync(o.file, 0o600);
  return ["--settings", o.file];
}
/** SDK `settings` option for SessionSpec.nativeMemory (claude-sdk). */
export function nativeMemorySettings(nativeMemory: boolean | undefined): { settings?: { autoMemoryEnabled: false; autoDreamEnabled: false } } {
  return nativeMemory === false ? { settings: { ...NO_NATIVE_MEMORY_SETTINGS } } : {};
}

/** The shell Claude Code's Bash tool runs commands in (code.claude.com/docs/en/env-vars, CLAUDE_CODE_SHELL): only bash
 *  or zsh. CLAUDE_CODE_SHELL when it names bash or zsh, else $SHELL when it is bash or zsh, else the first working
 *  zsh, then bash. The PowerShell tool is pwsh. */
export function claudeShellDialects(env: Record<string, string | undefined> = process.env, which: (b: string) => string | null = (b) => Bun.which(b)): Record<string, ShellDialect> {
  const pick = (v: string | undefined) => { const d = dialectOfShell(v); return d === "bash" || d === "zsh" ? d : undefined; };
  const bash = pick(env.CLAUDE_CODE_SHELL) ?? pick(env.SHELL) ?? (which("zsh") ? "zsh" : "bash");
  return { bash, powershell: "powershell" };
}
