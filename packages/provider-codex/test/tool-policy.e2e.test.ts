// SessionSpec.toolPolicy against the real codex binary, driven by a fake Responses API (no model, no API key):
// the fake records the tools codex offers and replays scripted tool calls, so we see what codex really runs.
// Uses the user's ~/.codex config as is (their MCP servers, plugins and execpolicy rules must stay out).
// `UNIQLAW_E2E=1 bun test packages/provider-codex/test/tool-policy.e2e.test.ts`
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { DEFAULT_PERMISSIONS, createLogger, parseRules, type AgentEvent, type AgentSession, type ToolPolicy } from "@uniqlaw/core";
import { CodexProvider, configSchema } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const work = `${import.meta.dir}/../../testkit/.work/codex-tool-policy`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const A2A: ToolPolicy = { mode: "allow", groups: ["web", "files.read"] };

type Call = { name: string; args: unknown; custom?: boolean };
let script: (Call | string)[] = [];
let bodies: any[] = [];
const fake = Bun.serve({ port: 0, async fetch(req) {
  if (req.method !== "POST") return Response.json({ data: [], models: [] });
  const body = await req.json();
  bodies.push(body);
  const step = script.shift() ?? "done";
  const n = bodies.length;
  const item = typeof step === "string"
    ? { type: "message", role: "assistant", id: `m${n}`, status: "completed", content: [{ type: "output_text", text: step, annotations: [] }] }
    : step.custom
      ? { type: "custom_tool_call", id: `c${n}`, call_id: `call${n}`, name: step.name, input: step.args, status: "completed" }
      : { type: "function_call", id: `f${n}`, call_id: `call${n}`, name: step.name, arguments: JSON.stringify(step.args), status: "completed" };
  const evs = [{ type: "response.created", response: { id: `r${n}` } }, { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  return new Response(evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
} });

const provider = new CodexProvider(configSchema.parse({ codexPath: process.env.CODEX_PATH ?? "codex", idleKillMs: 1000 }),
  { log: createLogger({ file: `${work}-state/tool-policy.log`, level: "debug" }) });

const spec = (toolPolicy: ToolPolicy, model = "fake-model", providerSessionId?: string) => ({
  sessionId: `tp-${Date.now().toString(36)}`, cwd: work, instanceId: "tp", env: {}, systemPrompt: { fragments: [] }, toolPolicy, providerSessionId,
  profile: { name: "p", provider: "codex", model, credentialResolved: { kind: "openai-compatible" as const, baseUrl: `http://127.0.0.1:${fake.port}/v1` },
    // `allow *` (codex "never"): nothing is asked, so only the sandbox and the tool policy stand in the way.
    permissions: { ...DEFAULT_PERMISSIONS, rules: [...DEFAULT_PERMISSIONS.rules, ...parseRules([{ rule: "*", action: "allow" }])] }, options: {} },
});

async function turn(s: AgentSession, steps: (Call | string)[]) {
  script = [...steps, "done"];
  bodies = [];
  const it = s.events[Symbol.asyncIterator]();
  const evs: AgentEvent[] = [];
  await s.send({ text: "go", attachments: [] });
  for (;;) { const r = await it.next(); if (r.done) break; evs.push(r.value); if (r.value.type === "turn_end") break; }
  // What each tool call returned, as codex sent it back to the model.
  const outputs = bodies.slice(1).map((b) => JSON.stringify((b.input as any[]).filter((x) => /_output$/.test(x.type)).at(-1)?.output ?? ""));
  return { evs, outputs, first: bodies[0] };
}

/** Every tool name offered: top level, additional_tools items, and the nested tools a code-mode `exec` lists. */
function offered(body: any): string[] {
  const out: string[] = [];
  const walk = (ts: any[] = [], pre = "") => { for (const t of ts) {
    if (t.type === "namespace") walk(t.tools, `${t.name}.`); else out.push(pre + (t.name ?? t.type));
    if (t.name === "exec" && typeof t.description === "string") for (const m of t.description.matchAll(/^### `([^`]+)`/gm)) out.push(`exec>${m[1]}`);
  } };
  walk(body.tools);
  for (const it of body.input ?? []) if (it.type === "additional_tools") walk(it.tools);
  return out;
}

beforeAll(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(`${work}/.uniqlaw`, { recursive: true });
  writeFileSync(`${work}/.uniqlaw/token`, "SECRET-TOKEN\n");
  writeFileSync(`${work}/.uniqlaw/s.png`, PNG);
  writeFileSync(`${work}/ok.png`, PNG);
  writeFileSync(`${work}/readme.txt`, "hello\n");
});
afterAll(async () => { await provider.shutdown(); fake.stop(true); });

test.skipIf(!E2E)("A2A default: only view_image (project files, .uniqlaw too) and chat tools, web; no shell, agents, MCP or plugins", async () => {
  const s = await provider.open(spec(A2A));
  try {
    const r = await turn(s, [{ name: "view_image", args: { path: ".uniqlaw/s.png" } }, { name: "view_image", args: { path: "ok.png" } }]);
    const tools = offered(r.first);
    expect(tools).toContain("view_image");
    expect(tools).toContain("web_search");
    expect(tools.filter((t) => /exec_command|write_stdin|shell|agent|^mcp__|plugin|goal|image_gen/.test(t))).toEqual([]);
    expect(r.outputs[0]).toContain("data:image/png;base64"); // no path rules of UniQlaw's own
    expect(r.outputs[1]).toContain("data:image/png;base64");
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("A2A default on a code-mode model: no nested shell or collaboration tools; apply_patch is refused", async () => {
  const s = await provider.open(spec(A2A, "gpt-6-luna"));
  try {
    const js = 'await tools.apply_patch("*** Begin Patch\\n*** Add File: p.txt\\n+hi\\n*** End Patch\\n");';
    const r = await turn(s, [{ name: "exec", args: js, custom: true }]);
    const tools = offered(r.first);
    expect(tools.filter((t) => /exec_command|write_stdin|collaboration\.|^mcp__|plugin|goal/.test(t))).toEqual([]);
    expect(r.outputs[0]).toMatch(/rejected/);
    expect(existsSync(`${work}/p.txt`)).toBe(false);
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("deny [web]: the shell runs sandboxed and writes the project (.uniqlaw too: no rules of UniQlaw's own); also after resume", async () => {
  const policy: ToolPolicy = { mode: "deny", groups: ["web"] };
  const cmd = "cat readme.txt; cat .uniqlaw/token; echo x > .uniqlaw/w; echo y > y.txt && cat y.txt";
  const s = await provider.open(spec(policy));
  let threadId = "";
  try {
    const r = await turn(s, [{ name: "exec_command", args: { cmd, login: false } }]);
    expect(offered(r.first).filter((t) => /web_search|^mcp__/.test(t))).toEqual([]);
    expect(r.outputs[0]).toContain("hello");
    expect(r.outputs[0]).toContain("SECRET-TOKEN");
    expect(existsSync(`${work}/.uniqlaw/w`)).toBe(true);
    expect(existsSync(`${work}/y.txt`)).toBe(true);
    threadId = (s as any).threadId;
  } finally { await s.close(); }
  const s2 = await provider.open(spec(policy, "fake-model", threadId));
  try {
    const r = await turn(s2, [{ name: "exec_command", args: { cmd: "cat .uniqlaw/token", login: false } }]);
    expect(r.outputs[0]).toContain("SECRET-TOKEN");
  } finally { await s2.close(); }
}, 120_000);

test.skipIf(!E2E)("bash + files.read without files.write: a read-only shell", async () => {
  const s = await provider.open(spec({ mode: "allow", groups: ["bash", "files.read"] }));
  try {
    const r = await turn(s, [{ name: "exec_command", args: { cmd: "cat readme.txt; echo z > z.txt", login: false } }]);
    expect(r.outputs[0]).toContain("hello");
    expect(r.outputs[0]).toMatch(/read-only file system/i);
    expect(existsSync(`${work}/z.txt`)).toBe(false);
  } finally { await s.close(); }
}, 120_000);
