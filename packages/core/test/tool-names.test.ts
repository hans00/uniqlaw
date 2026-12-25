// Tool names for people: every spelling of a tool reads the same, and only other people's MCP tools get 🧩.
import { expect, test } from "bun:test";
import { GATEWAY_TOOL_NAMES, TOOL_GROUPS, formatToolStatus, toolForApproval, toolLabel } from "../src/index.ts";

const label = (n: string) => { const l = toolLabel(n); return `${l.emoji} ${l.title}`; };

test("one name for a tool, however the provider or the guard spells it", () => {
  for (const n of ["mcp__uniqlaw__container-desktop__desktop_press", "mcp__container-desktop__desktop_press", "container-desktop__desktop_press", "uniqlaw_container-desktop__desktop_press"])
    expect([n, label(n)]).toEqual([n, "🖥️ Desktop · press"]);
  for (const n of ["mcp__uniqlaw__agent_ask", "agent_ask", "uniqlaw_agent_ask"]) expect([n, label(n)]).toEqual([n, "💬 Agents · ask"]);
  expect(label("mcp__container-desktop__desktop_mouse_click")).toBe("🖥️ Desktop · mouse click");
  expect(label("mcp__uniqlaw__agent-desktop__desktop_screenshot")).toBe("💻 Computer · screenshot"); // the user's own screen
  expect(label("mcp__uniqlaw__cua-driver__type_text")).toBe("💻 Computer · type text");
});

test("every built-in tool has an emoji of its own, never 🧩 or a fallback", () => {
  const names = new Set([...GATEWAY_TOOL_NAMES, ...Object.values(TOOL_GROUPS).flatMap((g) => g.mcp)]);
  for (const n of names) for (const spelled of [n, `mcp__uniqlaw__${n}`]) expect([n, ["🧩", "🔧", "⚙️"].includes(toolLabel(spelled).emoji)]).toEqual([n, false]);
  for (const g of Object.values(TOOL_GROUPS)) for (const n of g.claude) expect([n, ["🧩", "🔧"].includes(toolLabel(n).emoji)]).toEqual([n, false]);
  expect(label("mcp__uniqlaw__weather_today")).toBe("⚙️ UniQlaw · weather today"); // a plugin's
});

test("other MCP tools: server · action with 🧩; unknown native tools 🔧", () => {
  expect(label("mcp__github__create_issue")).toBe("🧩 Github · create issue");
  expect(label("mcp__plugin_slack_slack__slack_send_message")).toBe("🧩 Slack · send message");
  expect(label("mcp__claude_ai_Google_Drive__search_files")).toBe("🧩 Google Drive · search files");
  expect(label("mcp__uniqlaw__other-driver__read")).toBe("🧩 Other driver · read"); // not shown as the Read tool
  expect(label("spawn_thing")).toBe("🔧 Spawn thing");
  expect(label("mcp__")).toBe("🧩 Mcp");
});

test("the count goes after the title; approval questions keep the exact name", () => {
  expect(formatToolStatus("Bash", { command: "ls", description: "List" }, 3)).toBe("🛠️ Bash ×3: List · ls");
  expect(toolForApproval("Bash")).toBe("**Bash**");
  expect(toolForApproval("mcp__uniqlaw__container-desktop__desktop_press")).toBe("**Desktop · press** (`container-desktop/desktop_press`)");
});
