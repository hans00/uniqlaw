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
  if (ref.endsWith("covered")) return failed("click", "ACTION_FAILED", { cause: "window_not_mapped", physical_delivery_started: false });
  if (ref.endsWith("slow") && Number(a.timeout_ms ?? 5000) < 1000) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { phase: "preflight", report: { actionable: false } } });
  if (ref.endsWith("unsure") && headed) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { report: { kind: "hit_test_unproven", physical_delivery_started: true } } }, "delivery_unknown");
  if (ref.endsWith("stuck")) return headed ? failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { report: { kind: "hit_test_unproven", physical_delivery_started: false } } }) : failed("click", "POLICY_DENIED", {});
  if (ref.endsWith("popover") && headed) return failed("click", "TIMEOUT", { kind: "actionability_timeout", last_report: { phase: "preflight", report: { kind: "hit_test_unproven", physical_delivery_started: false, reason: "ancestry_unknown" } } });
  return good("click", { ref });
}
const TREE = { role: "window", name: "Form", children: [{ role: "button", ref_id: "@s1:ok", name: "Save" }, { role: "menuitem", ref_id: "@s1:popover", name: "Delete\n  all" }, { role: "textfield", ref_id: "@s1:text", name: "Mail" }] };

async function run(tool: string, a: A): Promise<A> {
  if (String(a.ref_id).endsWith("die")) process.exit(1);
  if (String(a.ref_id).endsWith("hang")) await new Promise(() => undefined);
  if (tool === "desktop_click") return click(a);
  if (tool === "desktop_snapshot") return { command: "snapshot", ok: true, data: { app: a.app, snapshot_id: "s1", tree: TREE, window: { id: "w", title: "Form" } } };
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
  desktop_snapshot: s({ app: "string", interactive_only: "boolean" }), desktop_click: s({ ref_id: "string", timeout_ms: "integer" }, ["ref_id"]), desktop_type: s({ ref_id: "string", text: "string" }, ["ref_id", "text"]),
  desktop_mouse_click: s({ xy: "string" }), desktop_screenshot: s({ app: "string", output_path: "string" }), desktop_batch: s({ commands_json: "string", stop_on_error: "boolean", timeout_ms: "integer" }, ["commands_json"]),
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
