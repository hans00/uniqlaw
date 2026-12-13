// PermissionPolicy → pi tool exclusion + per-call gate decisions (docs §10).
import { isProtectedPath, nativeToolAllowed, type PermissionPolicy, type ToolPolicy } from "@uniqlaw/core";

/** pi built-in tools that never modify anything (bash_output only reads a background job's log and status). */
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "bash_output"]);
/** Tools that act only on what this session itself started: bash_kill can only signal the session's own background
 *  jobs (each started by a bash call the gate already let through), so it needs no approval of its own. */
export const OWN_JOB_TOOLS = new Set(["bash_kill"]);

/** Built-in tools removed from the session entirely, per security level. */
export function excludedTools(p: PermissionPolicy): string[] {
  const out = new Set<string>();
  if (p.level === "locked") for (const t of ["bash", "edit", "write"]) out.add(t);
  if (p.level === "strict") out.add("bash");
  // Exact (non-glob) deny entries can be removed up front; globs are enforced by the gate.
  for (const d of p.denyTools) if (!d.includes("*")) out.add(d.toLowerCase());
  return [...out];
}

function matches(pattern: string, tool: string): boolean {
  const p = pattern.toLowerCase(), t = tool.toLowerCase();
  if (!p.includes("*")) return p === t;
  const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(t);
}

export type GateDecision = { action: "allow" } | { action: "deny"; reason: string } | { action: "ask" };

/** Decide without asking where the policy already answers. */
export function decide(p: PermissionPolicy, tool: string, isBusTool: boolean): GateDecision {
  if (isBusTool) return { action: "allow" };
  if (p.denyTools.some((d) => matches(d, tool))) return { action: "deny", reason: `${tool} is denied by policy` };
  if (p.level === "locked" && !READ_ONLY_TOOLS.has(tool.toLowerCase())) return { action: "deny", reason: `${tool} is not allowed at security level "locked"` };
  if (p.allowTools.some((a) => matches(a, tool))) return { action: "allow" };
  if (READ_ONLY_TOOLS.has(tool.toLowerCase())) return { action: "allow" };
  if (OWN_JOB_TOOLS.has(tool.toLowerCase())) return { action: "allow" };
  if (p.approval.mode === "auto-allow") return { action: "allow" };
  if (p.approval.mode === "auto-deny") return { action: "deny", reason: `${tool} needs approval and the policy auto-denies` };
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

/** Built-in tools a channel's tool policy removes up front (the gate also refuses them, and anything else it doesn't grant). */
export function policyExcludedTools(policy: ToolPolicy | undefined): string[] {
  return PI_BUILTIN_TOOLS.filter((t) => !nativeToolAllowed(policy, t));
}

/** Why the channel's tool policy refuses this call, else undefined: a tool it doesn't grant, or any path argument
 *  inside UniQlaw's state directory (<cwd>/.uniqlaw: transcripts, tokens, settings) under any policy. */
export function policyBlock(policy: ToolPolicy | undefined, tool: string, input: unknown, cwd: string): string | undefined {
  if (!policy) return undefined;
  if (!nativeToolAllowed(policy, tool)) return `${tool} is not allowed in this conversation`;
  if (input && typeof input === "object") {
    for (const k of ["path", "file_path", "cwd", "dir", "directory"]) {
      const v = (input as Record<string, unknown>)[k];
      if (typeof v === "string" && v && isProtectedPath(v, cwd)) return `${v} is UniQlaw's own state and can't be read or changed here`;
    }
  }
  return undefined;
}
