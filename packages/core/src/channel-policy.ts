// Per-channel capabilities (settings.channels): which tool groups a chat's session gets. The one mapping
// table from tool group → concrete tools lives here; the MCP gateway filters its tools with it and providers
// that declare `toolPolicy` translate SessionSpec.toolPolicy into their own flags (claude-common for Claude Code).
import type { ChannelPolicyConfig, Settings } from "./config.ts";
import { TOOL_GROUP_NAMES } from "./config.ts";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export type ToolGroup = (typeof TOOL_GROUP_NAMES)[number];

export interface ToolGroupDef {
  /** UniQlaw MCP gateway tools (core + plugin tools). */
  mcp: string[];
  /** Claude Code built-in tool names. */
  claude: string[];
}

// Claude Code names checked against claude 2.1.322 (stream-json init event, `--tools` probe). `--tools` ignores
// unknown names, so names from other versions/platforms (PowerShell, BashOutput, …) are listed too: in deny mode
// they must be caught whatever the installed version calls them.
export const TOOL_GROUPS: Record<ToolGroup, ToolGroupDef> = {
  chat: { mcp: ["send_file", "suggest_replies", "chat_title", "ask_user"], claude: ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TodoWrite", "ToolSearch",
    "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ReportFindings"] },
  memory: { mcp: ["memory_write", "memory_search", "memory_get"], claude: [] },
  web: { mcp: [], claude: ["WebSearch", "WebFetch"] },
  "files.read": { mcp: [], claude: ["Read", "Grep", "Glob", "LSP", "NotebookRead"] },
  "files.write": { mcp: [], claude: ["Write", "Edit", "MultiEdit", "NotebookEdit", "EnterWorktree", "ExitWorktree"] },
  // Anything that runs code or shell commands.
  bash: { mcp: [], claude: ["Bash", "Monitor", "PowerShell", "TaskStop", "TaskOutput", "BashOutput", "KillShell", "KillBash"] },
  // Sub-agents and skills (they run with the same tool set as the session).
  agents: { mcp: [], claude: ["Task", "Agent", "Workflow", "Skill"] },
  // Scheduling: UniQlaw cron and the heartbeat agenda, plus Claude Code's own schedulers / remote agents.
  cron: { mcp: ["cron_list", "cron_save", "cron_delete", "agenda_add", "agenda_update", "agenda_done", "agenda_list", "heartbeat_next"], claude: ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"] },
  worker: { mcp: ["worker_start", "worker_stop"], claude: [] },
  // Talking to other sessions (ListAgents / SendMessage are always disallowed by claude-common).
  xsession: { mcp: ["agents_list", "agent_ask", "agent_trigger", "task_status", "a2a_discover", "a2a_connect", "a2a_disconnect"], claude: ["SendToProject", "SendToProjectContext", "ListAgents", "SendMessage"] },
  // Reaching people outside this chat: other chats, push notifications, published pages.
  notify: { mcp: ["notify"], claude: ["PushNotification", "Artifact", "ArtifactData", "ArtifactComments", "DesignSync", "SendFeedback"] },
  // Tools that change or restart UniQlaw itself (daemon_restart: also limited to the operator's own chat).
  config: { mcp: ["daemon_restart"], claude: [] },
};

/** Groups that let a restricted chat reach an unrestricted session or UniQlaw's own config (a cron job in its own
 *  session, a worker, another chat's session, or files such as .uniqlaw/jobs, .uniqlaw/settings.json and
 *  .claude/settings.json hooks): granting one is effectively granting full access. */
export const ADMIN_TOOL_GROUPS: readonly ToolGroup[] = ["bash", "files.write", "cron", "worker", "xsession"];

/** Files a restricted chat may not read even with files.read (UniQlaw state: transcripts, state.db, gateway
 *  tokens in claude-tmux mcp.json files, settings). Paths are relative to the session's cwd (the project dir).
 *  Grep rules match its `path` only, but Claude Code also drops denied paths from Grep results, so
 *  `path: "."` + `glob: ".uniqlaw/**"` finds nothing there (checked on 2.1.322; see tool-policy.e2e.test.ts). */
export const PROTECTED_READ_RULES = ["Read(./.uniqlaw/**)", "Grep(./.uniqlaw/**)", "Glob(./.uniqlaw/**)"];

/** Groups whose tools are the provider's own (enforced by the provider, not the gateway). */
const NATIVE_GROUPS = (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter((g) => TOOL_GROUPS[g].claude.length > 0 && g !== "chat" && g !== "xsession");

/**
 * A session's tool policy, handed to the provider in SessionSpec.toolPolicy.
 *  - allow: only the tools of `groups` exist (every other native tool and MCP server is off);
 *  - deny: everything except the tools of `groups`.
 */
export interface ToolPolicy { mode: "allow" | "deny"; groups: ToolGroup[] }

/** Settings entry for a channel: exact key, then shorter prefixes (Slack thread → channel), then "defaults". */
/** The entry for a channel key: the exact key first, then ever shorter `:` prefixes (`slack:dm:U1` → `slack:dm` →
 *  `slack`, `a2a:<caller>:<contextId>` → `a2a:<caller>` → `a2a`). Shared by settings.channels and bindings.channels. */
export function byKeyPrefix<T>(entries: Record<string, T>, channelKey: string): T | undefined {
  const parts = channelKey.split(":");
  for (let n = parts.length; n >= 1; n--) {
    const k = parts.slice(0, n).join(":");
    if (Object.hasOwn(entries, k)) return entries[k];
  }
  return undefined;
}

function entryFor(channels: Settings["channels"], channelKey: string): ChannelPolicyConfig | undefined {
  // "defaults" never matches: every channel key has a ":" after its platform.
  return byKeyPrefix(channels as Record<string, ChannelPolicyConfig | undefined>, channelKey);
}

/** Tool-status mode for a chat: its settings.channels entry (exact key, prefixes, "defaults"), else output.toolStatus. */
export function resolveToolStatus(settings: Pick<Settings, "channels" | "output">, channelKey: string): "on" | "off" | "auto" {
  const set = entryFor(settings.channels, channelKey)?.toolStatus ?? settings.channels.defaults?.toolStatus;
  if (set) return set;
  const g = settings.output.toolStatus;
  return g === true ? "auto" : g === false ? "off" : g;
}

/**
 * Effective policy for a chat channel. undefined = unrestricted (no entry and no "defaults": installs from before
 * settings.channels keep every tool). Missing fields of an entry fall back to "defaults", then to "*".
 */
export function resolveToolPolicy(channels: Settings["channels"], channelKey: string): ToolPolicy | undefined {
  return policyOf(entryFor(channels, channelKey), channels.defaults);
}

/** Tool groups an inbound A2A session gets when no settings.channels entry names it: reading only (the web, and the
 *  files of its working directory but UniQlaw's own state). Re-exported by a2a-policy.ts. */
export const A2A_DEFAULT_GROUPS: readonly ToolGroup[] = ["web", "files.read"];

/** policyOf with explicit defaults (inbound A2A: its own default instead of channels.defaults). */
export function resolveToolPolicyWith(entry: ChannelPolicyConfig | undefined, defaults: ChannelPolicyConfig | undefined): ToolPolicy | undefined {
  return policyOf(entry, defaults);
}

/** A channel's judge bar (settings.channels.<key>.approval, exact key then prefixes, then "defaults" for chats only:
 *  `useDefaults` false for inbound A2A sessions, cron jobs, heartbeat and workers, which "defaults" never applies to):
 *  it can only make auto-allow harder than the profile's judge config (a higher allowAbove, a lower inducedAbove). */
export function channelJudgeBar(channels: Settings["channels"], channelKey: string, base: { allowAbove: number; inducedAbove: number },
  useDefaults = true): { allowAbove: number; inducedAbove: number } {
  const a = entryFor(channels, channelKey)?.approval ?? (useDefaults ? channels.defaults?.approval : undefined);
  return {
    allowAbove: Math.max(base.allowAbove, a?.allowAbove ?? 0),
    inducedAbove: Math.min(base.inducedAbove, a?.inducedAbove ?? 1),
  };
}

function policyOf(entry: ChannelPolicyConfig | undefined, defaults: ChannelPolicyConfig | undefined): ToolPolicy | undefined {
  if (!entry && !defaults) return undefined;
  const tools = entry?.tools ?? defaults?.tools ?? "*";
  const deny = new Set(entry?.deny ?? defaults?.deny ?? []);
  if (tools === "*") return deny.size ? { mode: "deny", groups: [...deny] } : undefined;
  return { mode: "allow", groups: tools.filter((g) => !deny.has(g)) };
}

/** May a session with this policy call this UniQlaw MCP tool? Unrestricted: yes. Allow mode: only tools a granted
 *  group names (plugin tools no group names are off). Deny mode: anything a denied group does not name. */
export function mcpToolAllowed(policy: ToolPolicy | undefined, tool: string): boolean {
  if (!policy) return true;
  const inGroups = policy.groups.some((g) => TOOL_GROUPS[g].mcp.includes(tool));
  return policy.mode === "allow" ? inGroups : !inGroups;
}

/** Built-in tool names of the other providers (pi, opencode, codex, agy, ACP tool kinds), lower-cased, by group:
 *  providers that enforce SessionSpec.toolPolicy themselves look their tools up here (nativeToolGroups), and the
 *  core's hard policy gate does the same for every permission request, whichever provider sent it. */
const OTHER_NATIVE_TOOLS: Partial<Record<ToolGroup, string[]>> = {
  web: ["websearch", "webfetch", "web_search", "fetch", "url", "web_fetch", "google_web_search"],
  "files.read": ["read", "grep", "glob", "find", "ls", "list", "search", "read_file", "list_directory", "read_many_files", "codebase_search", "view_file", "lsp"],
  "files.write": ["write", "edit", "multiedit", "patch", "apply_patch", "delete", "move", "write_file", "replace", "edit_file", "filechange"],
  bash: ["bash", "shell", "execute", "command", "run_shell_command", "bash_output", "bash_kill", "commandexecution", "exec"],
  agents: ["task", "agent", "skill", "subagent"],
  chat: ["todowrite", "todoread", "question", "request_user_input"],
};

/** Groups a native (provider built-in) tool belongs to, by name, case-insensitive: Claude Code names from
 *  TOOL_GROUPS plus OTHER_NATIVE_TOOLS. Empty = unknown tool (an extension's or a user MCP server's). */
export function nativeToolGroups(tool: string): ToolGroup[] {
  const t = tool.toLowerCase();
  return (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter((g) =>
    TOOL_GROUPS[g].claude.some((n) => n.toLowerCase() === t) || (OTHER_NATIVE_TOOLS[g] ?? []).includes(t));
}

/** May a session with this policy call this tool of its provider? Unrestricted: yes. UniQlaw's MCP tools
 *  (`mcp__uniqlaw__<name>`): as the gateway decides. Another MCP server's (`mcp__<server>__…`, the user's own
 *  servers): never under a policy, as --strict-mcp-config does for Claude Code. A built-in tool of a known group: as
 *  its group says. An unknown tool (an extension's): only in deny mode (allow mode turns off everything no granted
 *  group names, as it does for plugin MCP tools). */
export function nativeToolAllowed(policy: ToolPolicy | undefined, tool: string): boolean {
  if (!policy) return true;
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool);
  if (mcp) return mcp[1] === "uniqlaw" && mcpToolAllowed(policy, mcp[2]!);
  const groups = nativeToolGroups(tool);
  if (!groups.length) return policy.mode === "deny";
  return policy.mode === "allow" ? groups.some((g) => policy.groups.includes(g)) : !groups.some((g) => policy.groups.includes(g));
}

/** The real path of `p`, through symlinks, for a path that may not exist yet (its nearest existing ancestor is
 *  resolved and the rest appended). */
function realPathish(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) return p;
    tail.unshift(basename(head));
    head = up;
  }
  try { return join(realpathSync(head), ...tail); } catch { return p; }
}

/** macOS and Windows file systems are case-insensitive by default: `.UNIQLAW` is the same directory there. */
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

/** Is a path (as a tool was given it, relative to cwd or absolute) inside UniQlaw's protected state (<cwd>/.uniqlaw)?
 *  Providers that enforce toolPolicy refuse reads of it, as PROTECTED_READ_RULES does for Claude Code. The path is
 *  read the way agents' tools read it: a leading `@` (pi's file mention) dropped, `~` expanded, symlinks followed,
 *  and compared case-insensitively where the file system is. */
export function isProtectedPath(path: string, cwd: string): boolean {
  let p = path.trim().replace(/^@/, "");
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = join(homedir(), p.slice(1));
  const fold = (x: string) => CASE_INSENSITIVE_FS ? x.toLowerCase() : x;
  const root = fold(realPathish(resolve(cwd)));
  const target = fold(realPathish(resolve(cwd, p)));
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  const name = fold(".uniqlaw");
  return rel === name || rel.startsWith(`${name}/`) || rel.startsWith(`${name}\\`);
}

export function groupAllowed(policy: ToolPolicy | undefined, group: ToolGroup): boolean {
  if (!policy) return true;
  return policy.mode === "allow" ? policy.groups.includes(group) : !policy.groups.includes(group);
}

/** Does the policy need the provider to restrict its own (native) tools? */
export function restrictsNativeTools(policy: ToolPolicy | undefined): boolean {
  if (!policy) return false;
  return policy.mode === "allow" || policy.groups.some((g) => NATIVE_GROUPS.includes(g));
}

/** Claude Code flags for a policy: the built-in tools to keep (allow mode → `--tools`) and to disallow. Any
 *  restricted chat also loses read access to UniQlaw's state directory. */
export function claudeToolLists(policy: ToolPolicy): { tools?: string[]; disallowed: string[] } {
  const names = new Set(policy.groups.flatMap((g) => TOOL_GROUPS[g].claude));
  // ToolSearch loads deferred MCP tools, and it can only load what the gateway lists (already filtered by the policy).
  // Deny mode: never take it away. Plugin tools no group names stay callable there, and with --strict-mcp-config
  // the UniQlaw gateway is the only MCP server left, so even denying every MCP group may leave tools to load.
  // Allow mode: unnamed plugin tools are off, so keep it only while a group with UniQlaw MCP tools is granted.
  if (policy.mode === "deny") names.delete("ToolSearch");
  else if (policy.groups.some((g) => TOOL_GROUPS[g].mcp.length > 0)) names.add("ToolSearch");
  return policy.mode === "allow" ? { tools: [...names], disallowed: [...PROTECTED_READ_RULES] } : { disallowed: [...names, ...PROTECTED_READ_RULES] };
}

/** Config-load warnings: restricted chats that are granted admin-level groups, and bare ids in the global
 *  groups.allowFrom (they match no one there: an id means different people on different platforms). */
export function channelPolicyWarnings(settings: Pick<Settings, "channels" | "groups">): string[] {
  const out: string[] = [];
  for (const [key, entry] of Object.entries(settings.channels)) {
    // Inbound A2A entries fill in from the A2A default (a2a-policy.ts), not from a chat's "defaults".
    const a2a = key === "a2a" || key.startsWith("a2a:");
    const policy = key === "defaults" ? policyOf(undefined, entry) : policyOf(entry, a2a ? { tools: [...A2A_DEFAULT_GROUPS] } : settings.channels.defaults);
    if (!policy) continue;
    const admin = ADMIN_TOOL_GROUPS.filter((g) => groupAllowed(policy, g));
    if (admin.length) {
      out.push(`channels.${key} restricts tools but grants ${admin.join(", ")}: these reach unrestricted sessions or UniQlaw's config, so this chat effectively has full access`);
    }
  }
  const bare = settings.groups.allowFrom.filter((a) => !a.includes(":"));
  if (bare.length) out.push(`groups.allowFrom: bare ids (${bare.join(", ")}) match no one in the global list; write them as "<platform>:<id>"`);
  return out;
}
