// A stand-in for agent-desktop's MCP server: same envelopes (copied from 1.4.1), no desktop. Each call is appended to
// $FAKE_LOG as {pid, headed, tool, args}. Refs: ok, popover (physical click refused), gone (stale), slow (not ready
// within 500 ms), covered (window not mapped), die (the process exits in the middle), hang (never answers).
import { appendFileSync, existsSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

if (process.env.FAKE_FAIL && existsSync(process.env.FAKE_FAIL)) { console.error("no display"); process.exit(3); }
const headed = process.argv.includes("--headed");
type A = Record<string, unknown>;
const failed = (command: string, code: string, details: A, delivery = "not_delivered") => ({ command, ok: false, error: { code, details, disposition: { delivery, retry: "safe" }, message: code }, version: "2.7" });
const good = (command: string, data: A = {}) => ({ command, ok: true, data: { action: command, disposition: { delivery: "delivered_verified", retry: "unsafe" }, via: headed ? "pointer" : "semantic", ...data }, version: "2.7" });

function click(a: A): A {
  const ref = String(a.ref_id);
  if (ref.endsWith("gone")) return failed("click", "STALE_REF", { kind: "resolve_target_destroyed" });
  if (ref.endsWith("covered") && headed) return failed("click", "ACTION_FAILED", { cause: "window_not_mapped", physical_delivery_started: false });
  if (ref.endsWith("slow") && Number(a.timeout_ms ?? 5000) < 1000) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { phase: "preflight", report: { actionable: false } } });
  if (ref.endsWith("unsure") && headed) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { report: { kind: "hit_test_unproven", physical_delivery_started: true } } }, "delivery_unknown");
  if (ref.endsWith("row") && !headed) return failed("click", "POLICY_DENIED", {});
  if (ref.endsWith("oddrow")) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { report: { kind: "hit_test_unproven", physical_delivery_started: false } } });
  if (ref.endsWith("stuck")) return headed ? failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { report: { kind: "hit_test_unproven", physical_delivery_started: false } } }) : failed("click", "POLICY_DENIED", {});
  if (ref.endsWith("popover") && headed) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { phase: "preflight", report: { kind: "hit_test_unproven", physical_delivery_started: false, reason: "ancestry_unknown" } } });
  return good("click", { ref });
}
const TREE = { role: "window", name: "Form", children: [ { role: "textfield", ref_id: "@s1:pw", name: "PIN", states: ["secure", "focused"] },{ role: "button", ref_id: "@s1:ok", name: "Save" }, { role: "menuitem", ref_id: "@s1:popover", name: "Delete\n  all" }, { role: "textfield", ref_id: "@s1:text", name: "Mail" }] };

// The app "Order" (for desktop_task): a form that keeps what is entered, a Save button that then says so, a button that
// does nothing, and one that opens and closes a panel. FAKE_UNSEEN: the box "Urgent" doesn't tell whether it is on.
const order = { mail: "", saved: false, panel: false, urgent: false, frozen: false, n: 0 };
function orderTree(): A {
  const r = (x: string) => `@o${order.n}:${x}`;
  return { role: "window", name: "Order", children: [
    { role: "group", name: "Contact", children: [{ role: "textfield", ref_id: r("mail"), name: "Mail", value: order.mail }, { role: "passwordfield", ref_id: r("pw"), name: "PIN", value: "4711" }] },
    { role: "button", ref_id: r("save"), name: "Save" }, { role: "button", ref_id: r("noop"), name: "Idle" }, { role: "button", ref_id: r("panel"), name: "Panel" }, { role: "button", ref_id: r("vague"), name: "Vague" }, { role: "button", ref_id: r("broken"), name: "Broken" }, { role: "button", ref_id: r("freeze"), name: "Freeze" }, { role: "button", ref_id: r("hang"), name: "Hang" }, { role: "checkbox", ref_id: r("urgent"), name: "Urgent", states: process.env.FAKE_UNSEEN ? ["state_unknown"] : order.urgent ? ["checked"] : [] }, { role: "button", ref_id: r("off"), name: "Gone", states: ["disabled"] },
    ...(order.saved ? [{ role: "statictext", name: "Order saved" }] : []), ...(order.panel ? [{ role: "statictext", name: "Panel is open" }] : [])] };
}
// The app "Long": a list that has only the rows in view (six of thirty) and, in the same scrollable part, a button below it
// that is out of view until scrolled to. FAKE_NO_WHEEL: the wheel is refused, as in a dialog over the window.
// FAKE_SAME_ROWS: all rows but 13 read the same.
const long = { at: 0, shown: false, chosen: "", n: 0 };
function longRun(tool: string, a: A): A | undefined {
  if (tool === "desktop_list_windows" && a.app === "long") return { command: "list-windows", ok: true, data: [{ id: "w-long", app_name: "Long", title: "Long", is_focused: true }] };
  const r = (x: string) => `@l${long.n}:${x}`;
  if (tool === "desktop_snapshot" && a.window_id === "w-long") {
    long.n++;
    const rows = Array.from({ length: 6 }, (_, i) => ({ role: "option", ref_id: r(`row${long.at + i}`), children: [{ role: "statictext", name: process.env.FAKE_SAME_ROWS && long.at + i !== 13 ? "Row" : `Row ${long.at + i}` }] }));
    return { command: "snapshot", ok: true, data: { app: "Long", snapshot_id: `l${long.n}`, window: { id: "w-long", title: "Long" }, tree: { role: "window", name: "Long", children: [{ role: "statictext", name: `Chosen: ${long.chosen}` },
      { role: "scrollarea", ref_id: r("area"), children: [{ role: "listbox", ref_id: r("list"), children: rows }, { role: "button", ref_id: r("finish"), name: "Finish", states: long.shown ? [] : ["offscreen"] }, { role: "scrollbar", ref_id: r("bar"), value: long.at }] }] } } };
  }
  const ref = /^@l\d+:(.+)$/.exec(String(a.ref_id))?.[1];
  if (!ref) return undefined;
  if (tool === "desktop_scroll") { if (process.env.FAKE_NO_WHEEL) return failed("scroll", "ACTION_FAILED", { kind: "hit_test_unproven", physical_delivery_started: false }, "not_delivered"); long.at = Math.max(0, Math.min(24, long.at + (a.direction === "up" ? -3 : 3))); }
  else if (tool === "desktop_scroll_to") long.shown = true;
  else if (tool === "desktop_click") long.chosen = ref;
  return good(tool.slice("desktop_".length));
}
function orderRun(tool: string, a: A): A | undefined {
  if (tool === "desktop_list_windows") return { command: "list-windows", ok: true, data: !a.app || a.app === "order" ? [{ id: "w-order", app_name: "Order", title: "Order", is_focused: true }] : [] };
  if (tool === "desktop_list_surfaces") return { command: "list-surfaces", ok: true, data: { surfaces: [{ type: "window" }] } };
  if (tool === "desktop_snapshot" && a.window_id === "w-order") { if (order.frozen) return failed("snapshot", "APP_UNRESPONSIVE", {}); order.n++; return { command: "snapshot", ok: true, data: { app: "Order", snapshot_id: `o${order.n}`, tree: orderTree(), window: { id: "w-order", title: "Order" } } }; }
  const ref = /^@o\d+:(.+)$/.exec(String(a.ref_id))?.[1];
  if (!ref) return undefined;
  if (tool === "desktop_set_value") order.mail = String(a.value);
  else if (ref === "save") order.saved = true;
  else if (ref === "panel") order.panel = !order.panel;
  else if (ref === "vague") return failed("click", "TIMEOUT", {}, process.env.FAKE_DELIVERY ?? "unknown");
  else if (ref === "broken") return failed("click", "ACTION_FAILED", {});
  else if (ref === "freeze") order.frozen = true;
  else if (ref === "urgent") order.urgent = !order.urgent;
  return good(tool.slice("desktop_".length));
}

async function run(tool: string, a: A): Promise<A> {
  if (String(a.ref_id).endsWith("die")) process.exit(1);
  if (String(a.ref_id).endsWith("hang")) await new Promise(() => undefined);
  const o = longRun(tool, a) ?? orderRun(tool, a);
  if (o) return o;
  if (tool === "desktop_click") return click(a);
  if (tool === "desktop_get") return good("get", { value: { x: 10, y: 5, width: 100, height: 40 } });
  if (tool === "desktop_snapshot") return { command: "snapshot", ok: true, data: { app: a.app ?? "Forms", snapshot_id: "s1", tree: TREE, window: { id: "w", title: "Form" } } };
  if (tool === "desktop_batch") {
    const list = JSON.parse(String(a.commands_json)) as { command: string; args: A }[];
    const results: A[] = [];
    let stopped: A | undefined;
    for (const [index, e] of list.entries()) {
      const r = await run(`desktop_${e.command.replaceAll("-", "_")}`, e.args);
      results.push({ ...r, index });
      if (r.ok === false && a.stop_on_error) { stopped = { index, reason: "stop_on_error" }; break; }
    }
    return { command: "batch", ok: true, data: { results, completed_entries: results.length, total_entries: list.length, ...(stopped ? { stopped } : {}) } };
  }
  return good(tool.slice("desktop_".length));
}

const s = (props: Record<string, string>, required: string[] = []) => ({ type: "object" as const, additionalProperties: false, properties: Object.fromEntries(Object.entries(props).map(([k, type]) => [k, { type }])), required });
const TOOLS = {
  desktop_snapshot: s({ app: "string", interactive_only: "boolean", window_id: "string", max_depth: "integer", surface: "string" }), desktop_click: s({ ref_id: "string", timeout_ms: "integer" }, ["ref_id"]), desktop_scroll: s({ ref_id: "string", direction: "string", amount: "integer" }, ["ref_id"]), desktop_scroll_to: s({ ref_id: "string" }, ["ref_id"]), desktop_type: s({ ref_id: "string", text: "string" }, ["ref_id", "text"]),
  desktop_mouse_click: s({ xy: "string" }), desktop_screenshot: s({ app: "string", screen: "integer", output_path: "string" }), desktop_batch: s({ commands_json: "string", stop_on_error: "boolean", timeout_ms: "integer" }, ["commands_json"]),
  ...(process.env.FAKE_ORDER ? { desktop_list_windows: s({ app: "string" }), desktop_list_surfaces: s({ app: "string" }), desktop_set_value: s({ ref_id: "string", value: "string" }, ["ref_id"]), desktop_press: s({ combo: "string", app: "string" }, ["combo"]) } : {}),
  desktop_sandbox_exec: s({ name: "string" }),
};
const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Object.entries(TOOLS).map(([name, inputSchema]) => ({ name, description: name, inputSchema })) }));
server.setRequestHandler(CallToolRequestSchema, async (r) => {
  const { name, arguments: a = {} } = r.params;
  appendFileSync(process.env.FAKE_LOG!, JSON.stringify({ pid: process.pid, headed, tool: name, args: a }) + "\n");
  if (name === "desktop_screenshot") return { content: [{ type: "text", text: "{\"ok\":true}" }, { type: "image", data: "aGk=", mimeType: "image/png" }] };
  const out = await run(name, a);
  return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: out.ok === false };
});
await server.connect(new StdioServerTransport());
