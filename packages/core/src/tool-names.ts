// Tool names for people: one emoji and one title per tool, however its provider spells it. Chats, transcripts and
// approval questions all use this; rules, policies and the judge keep the raw names.
import { nativeToolGroups, splitDriverTool, type ToolGroup } from "./channel-policy.ts";


export interface ToolLabel { emoji: string; title: string }

/** Coding tools the agent CLIs share, by name in lower case without punctuation. */
const NATIVE: Record<string, [emoji: string, title: string]> = {
  bash: ["🛠️", "Bash"], shell: ["🛠️", "Shell"], commandexecution: ["🛠️", "Shell"],
  read: ["📖", "Read"], write: ["✍️", "Write"], edit: ["📝", "Edit"], multiedit: ["📝", "MultiEdit"], filechange: ["📝", "Edit"],
  glob: ["🔎", "Glob"], grep: ["🔎", "Grep"], ls: ["📂", "Ls"],
  webfetch: ["🌐", "WebFetch"], websearch: ["🌐", "WebSearch"],
  task: ["🤖", "Task"], agent: ["🤖", "Agent"],
  todowrite: ["✅", "TodoWrite"], schedulewakeup: ["⏰", "ScheduleWakeup"], toolsearch: ["🔌", "ToolSearch"], askuserquestion: ["❓", "AskUser"],
};
/** Other built-in tools of a provider: the emoji of what they do. */
const GROUP_EMOJI: Partial<Record<ToolGroup, string>> = {
  web: "🌐", "files.read": "📖", "files.write": "📝", bash: "🛠️", agents: "🤖", cron: "⏰", xsession: "💬", notify: "📨", chat: "✅",
};

/** UniQlaw's own tools (the gateway's, and those of the plugins that ship with it). */
const OWN: Record<string, [emoji: string, title: string]> = {
  agents_list: ["💬", "Agents · list"], agent_ask: ["💬", "Agents · ask"], agent_trigger: ["💬", "Agents · trigger"], task_status: ["💬", "Agents · task status"],
  a2a_discover: ["🔗", "A2A · discover"], a2a_connect: ["🔗", "A2A · connect"], a2a_disconnect: ["🔗", "A2A · disconnect"],
  notify: ["📨", "Notify"], send_file: ["📨", "Send file"],
  suggest_replies: ["💡", "Suggest replies"], ask_user: ["❓", "Ask user"], chat_title: ["🏷️", "Chat title"],
  worker_start: ["👷", "Worker · start"], worker_stop: ["👷", "Worker · stop"],
  memory_write: ["🧠", "Memory · write"], memory_search: ["🧠", "Memory · search"], memory_get: ["🧠", "Memory · get"],
  cron_list: ["⏰", "Cron · list"], cron_save: ["⏰", "Cron · save"], cron_delete: ["⏰", "Cron · delete"],
  app_list: ["🎛️", "Apps · list"], app_get: ["🎛️", "Apps · get"], app_save: ["🎛️", "Apps · save"], app_patch: ["🎛️", "Apps · patch"],
  app_data: ["🎛️", "Apps · data"], app_history: ["🎛️", "Apps · history"], app_rollback: ["🎛️", "Apps · rollback"], app_delete: ["🎛️", "Apps · delete"],
  agenda_add: ["📅", "Agenda · add"], agenda_update: ["📅", "Agenda · update"], agenda_done: ["📅", "Agenda · done"], agenda_list: ["📅", "Agenda · list"],
  heartbeat_next: ["💓", "Heartbeat · next"],
  daemon_restart: ["🔄", "Daemon · restart"],
};
/** Computer use (docs §18.6): the agent's own desktop, and the drivers for the desktop of the computer itself. */
const DRIVERS: Record<string, [emoji: string, title: string]> = {
  "container-desktop": ["🖥️", "Desktop"], "agent-desktop": ["💻", "Computer"], "cua-driver": ["💻", "Computer"],
};

const words = (s: string) => s.replace(/[_\-.\s]+/g, " ").trim();
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The MCP server and tool a name stands for; a driver's tool behind UniQlaw's gateway is the driver's. Undefined: not
 *  an MCP tool. `uniqlaw_…` is how opencode writes the gateway's tools. */
function mcpParts(name: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m && m[1] !== "uniqlaw") return { server: m[1]!, tool: m[2]! };
  const own = m ? m[2]! : name.replace(/^uniqlaw_/, "");
  const d = splitDriverTool(own);
  if (d && d.driver !== "mcp") return { server: d.driver, tool: d.tool };
  return m || own !== name || Object.hasOwn(OWN, own) ? { server: "uniqlaw", tool: own } : undefined;
}

export function toolLabel(name: string): ToolLabel {
  const mcp = mcpParts(name);
  if (mcp?.server === "uniqlaw") {
    const own = Object.hasOwn(OWN, mcp.tool) ? OWN[mcp.tool]! : ["⚙️", `UniQlaw · ${words(mcp.tool)}`] as const;
    return { emoji: own[0], title: own[1] };
  }
  if (mcp) {
    const driver = Object.hasOwn(DRIVERS, mcp.server) ? DRIVERS[mcp.server]! : undefined;
    // Claude Code's prefixes for connectors and plugins' servers say nothing to a reader.
    const server = mcp.server.replace(/^(claude_ai|plugin_[^_]+)_(?=.)/, "");
    // "slack" + "slack_send_message": the server is named already.
    const prefix = `${driver ? "desktop" : words(server).replace(/ /g, "_").toLowerCase()}_`;
    const tool = mcp.tool.toLowerCase().startsWith(prefix) && mcp.tool.length > prefix.length ? mcp.tool.slice(prefix.length) : mcp.tool;
    return { emoji: driver?.[0] ?? "🧩", title: `${driver?.[1] ?? capital(words(server))} · ${words(tool)}` };
  }
  const known = NATIVE[name.toLowerCase().replace(/[^a-z0-9]/g, "")];
  if (known) return { emoji: known[0], title: known[1] };
  const group = nativeToolGroups(name)[0];
  return { emoji: (group && GROUP_EMOJI[group]) ?? (name.startsWith("mcp__") ? "🧩" : "🔧"), title: capital(words(name)) || name };
}

/** "Desktop · press": the tool without its emoji. */
export const toolTitle = (name: string) => toolLabel(name).title;

/** What a permission question names (Markdown): the title and, for an MCP tool, the exact `server/tool` a rule names,
 *  as two servers can read alike. */
export function toolForApproval(name: string): string {
  const mcp = mcpParts(name);
  return mcp ? `**${toolTitle(name)}** (\`${mcp.server}/${mcp.tool}\`)` : `**${name}**`;
}
