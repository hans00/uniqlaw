// The checks of the rules plugin (path-rules-plugin.ts), apart so that the plugin module exports nothing but the
// plugin (opencode calls every function a legacy plugin module exports).
import { resolve } from "node:path";
import { decide, ruleRequest, type Decision, type RuleRequest } from "@uniqlaw/core";
import type { PluginInput } from "./native-rules.ts";

/** opencode's own tool ids with "_" (anything else with one is an MCP server's `<server>_<tool>`). */
const BUILTIN_IDS = new Set(["apply_patch", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
/** Tools that search a directory (`path`, default the session's directory). */
export const SEARCH_TOOLS = new Set(["grep", "glob", "list"]);

const obj = (v: unknown) => (v && typeof v === "object" ? v as Record<string, unknown> : {});

/** The files an apply_patch names (`*** Add File: p`, `Update`, `Delete`, `*** Move to: p`). */
export function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1]!.trim());
}

/** A tool call → the requests it may be in UniQlaw's terms (an MCP id splits into server and tool more than one way). */
export function requestsOf(tool: string, args: unknown): RuleRequest[] {
  const a = obj(args);
  if (tool === "apply_patch") return [{ tool: "Edit", paths: patchPaths(String(a.patchText ?? "")) }];
  if (SEARCH_TOOLS.has(tool)) return [ruleRequest(tool, { ...a, path: typeof a.path === "string" && a.path ? a.path : "." })];
  if (tool === "codesearch") return [{ tool: "WebSearch" }];
  if (tool.startsWith("uniqlaw_")) return [ruleRequest(`mcp__uniqlaw__${tool.slice("uniqlaw_".length)}`, args)];
  if (tool.includes("_") && !BUILTIN_IDS.has(tool)) {
    const out: RuleRequest[] = [];
    for (let i = tool.indexOf("_"); i > 0; i = tool.indexOf("_", i + 1)) out.push(ruleRequest(`mcp__${tool.slice(0, i)}__${tool.slice(i + 1)}`, args));
    return out;
  }
  return [ruleRequest(tool, args)];
}

const STRICTNESS = { allow: 0, default: 1, deny: 2 } as const;

/** The table's decision for a tool call (the strictest over the ways it can be read). */
export function decideCall(c: PluginInput, tool: string, args: unknown): Decision {
  const ctx = { cwd: c.cwd, ...(c.dirScope ? { dirScope: c.dirScope } : {}), dialect: "bash" as const };
  let out: Decision = { action: "allow" };
  let first = true;
  for (const req of requestsOf(tool, args)) {
    const d = decide(c.rules, req, ctx);
    if (first || STRICTNESS[d.action] > STRICTNESS[out.action]) out = d;
    first = false;
  }
  return out;
}

/** Paths Read keeps from searches (denied). */
export function hiddenBy(c: PluginInput): (p: string, root?: string) => boolean {
  const ctx = { cwd: c.cwd, ...(c.dirScope ? { dirScope: c.dirScope } : {}) };
  return (p, root) => {
    const a = decide(c.rules, { tool: "Read", paths: [resolve(root ?? c.cwd, p)] }, ctx).action;
    return a === "deny";
  };
}
/** grep output: "Found N matches", then per file "<path>:" and "  Line N: …" lines, blocks separated by a blank line. */
export function filterGrep(out: string, isHidden: (p: string) => boolean): string {
  const kept: string[] = [];
  let skip = false;
  for (const line of out.split("\n")) {
    const header = /^(\S.*):$/.exec(line);
    if (header && !line.startsWith("Found ")) skip = isHidden(header[1]!);
    else if (line === "" && skip) { skip = false; continue; } // the dropped block's separator goes with it
    if (!skip) kept.push(line);
  }
  const matches = kept.filter((l) => /^ {2}Line \d+/.test(l)).length;
  return kept.join("\n").replace(/^Found \d+ match(es)?/m, matches ? `Found ${matches} matches` : "No files found");
}

/** glob output: one path per line. */
export function filterGlob(out: string, isHidden: (p: string) => boolean): string {
  return out.split("\n").filter((l) => !l.trim() || !isHidden(l.trim())).join("\n");
}

