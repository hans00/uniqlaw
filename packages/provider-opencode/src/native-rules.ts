// opencode's own rule evaluation, for checking what it will do with the rules UniQlaw gives it (mapping.ts) — kept
// free of heavy imports: the rules plugin, which runs inside opencode, loads it.
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ParsedRule } from "@uniqlaw/core";

export interface PermissionRule { permission: string; pattern: string; action: "allow" | "ask" | "deny" }

/** What the rules plugin reads (UNIQLAW_RULES): the session's rules and what `:workspace` stands for. */
export interface PluginInput { cwd: string; dirScope?: string[]; rules: ParsedRule[] }

/** opencode's wildcard match (its Wildcard.match): `*` any text (across "/"), `?` one character, a trailing " *"
 *  also matches nothing after the command. */
export function wildcardMatch(str: string, pattern: string): boolean {
  let re = pattern.replace(/\\/g, "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (re.endsWith(" .*")) re = `${re.slice(0, -3)}( .*)?`;
  return new RegExp(`^${re}$`, "s").test(str.replace(/\\/g, "/"));
}

/** What opencode decides for one permission id and pattern under these rules (last match wins; none = ask). */
export function nativeAction(rules: PermissionRule[], permission: string, pattern: string): PermissionRule["action"] {
  return rules.findLast((r) => wildcardMatch(permission, r.permission) && wildcardMatch(pattern, r.pattern))?.action ?? "ask";
}

/** The git worktree root opencode matches path patterns against (the nearest .git above cwd), else "/". */
export function worktreeOf(cwd: string): string {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return "/";
  }
}

/** A path as opencode's file tools ask with it: relative to the worktree, "/" separated. */
export const worktreeRelative = (worktree: string, abs: string) => relative(worktree, abs).split(sep).join("/");

