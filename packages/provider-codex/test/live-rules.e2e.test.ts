// Permission rules (docs §10.5) on the real codex binary through the PreToolUse hook in the thread config, driven by a
// fake Responses API as in tool-policy.e2e.test.ts: command rules (deny / default, also inside code-mode and subagents),
// a Read deny with an exception, MCP rules, and that the hook is trusted and active on every thread.
// `UNIQLAW_E2E=1 bun test packages/provider-codex/test/live-rules.e2e.test.ts`
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  DEFAULT_PERMISSIONS, createLogger, parseRules, presetRules, sessionPathRules, toolPolicyOf,
  type AgentEvent, type AgentSession, type PermissionRule,
} from "@uniqlaw/core";
import { CodexProvider, configSchema } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const work = `${import.meta.dir}/../../testkit/.work/codex-live-rules`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

type Call = { name: string; args: unknown; custom?: boolean; ns?: string };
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
      : { type: "function_call", id: `f${n}`, call_id: `call${n}`, name: step.name, ...(step.ns ? { namespace: step.ns } : {}), arguments: JSON.stringify(step.args), status: "completed" };
  const evs = [{ type: "response.created", response: { id: `r${n}` } }, { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  return new Response(evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
} });

const provider = new CodexProvider(configSchema.parse({ codexPath: process.env.CODEX_PATH ?? "codex", idleKillMs: 1000 }),
  { log: createLogger({ file: `${work}-state/live-rules.log`, level: "debug" }), stateDir: `${work}-state` });

/** A session as core builds it: preset + table, the tool policy and path rules derived from them. */
const spec = (table: Pick<PermissionRule, "rule" | "action">[], o: { model?: string } = {}) => {
  const rules = [...presetRules("moderate"), ...parseRules(table)];
  const tp = toolPolicyOf(rules), pr = sessionPathRules(rules, work);
  return {
    sessionId: `lr-${Date.now().toString(36)}`, cwd: work, instanceId: "lr", env: {}, systemPrompt: { fragments: [] },
    ...(tp ? { toolPolicy: tp } : {}), ...(pr ? { pathRules: pr } : {}),
    profile: { name: "p", provider: "codex", model: o.model ?? "fake-model",
      credentialResolved: { kind: "openai-compatible" as const, baseUrl: `http://127.0.0.1:${fake.port}/v1` },
      permissions: { ...DEFAULT_PERMISSIONS, rules },
      options: {} },
  };
};

/** One turn; permission requests (codex asking the core gate) are recorded and answered with `answer`, as the gate would
 *  (an `allow` rule → allow; else the judge or the operator). */
async function turn(s: AgentSession, steps: (Call | string)[], answer: "allow" | "deny" = "deny") {
  script = [...steps, "done"];
  bodies = [];
  const it = s.events[Symbol.asyncIterator]();
  const evs: AgentEvent[] = [];
  await s.send({ text: "go", attachments: [] });
  for (;;) {
    const r = await it.next();
    if (r.done) break;
    evs.push(r.value);
    if (r.value.type === "permission_request") await s.respondPermission!(r.value.id, answer === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "no" });
    if (r.value.type === "turn_end") break;
  }
  const outputs = bodies.slice(1).map((b) => JSON.stringify((b.input as any[]).filter((x) => /_output$/.test(x.type)).at(-1)?.output ?? ""));
  return { evs, outputs, asked: evs.filter((e) => e.type === "permission_request") as Extract<AgentEvent, { type: "permission_request" }>[] };
}

const ALLOW_ALL = { rule: "*", action: "allow" as const };
const sh = (cmd: string): Call => ({ name: "exec_command", args: { cmd, login: false } });

beforeAll(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(`${work}/secret`, { recursive: true });
  writeFileSync(`${work}/secret/token`, "SECRET-TOKEN\n");
  writeFileSync(`${work}/secret/ok.txt`, "PUBLIC-OK\n");
  writeFileSync(`${work}/secret/s.png`, PNG);
  writeFileSync(`${work}/readme.txt`, "hello\n");
});
afterAll(async () => { await provider.shutdown(); fake.stop(true); });

test.skipIf(!E2E)("deny Bash(rm *): refused by the hook (plain, compound, code-mode nested, after spawn_agent); the rest runs", async () => {
  writeFileSync(`${work}/victim.txt`, "keep\n");
  const t0 = Date.now();
  const s = await provider.open(spec([ALLOW_ALL, { rule: "Bash(rm *)", action: "deny" }], { model: "gpt-6-luna" }));
  const openMs = Date.now() - t0;
  try {
    const r = await turn(s, [
      { name: "exec", custom: true, args: 'const r = await tools.exec_command({cmd:"rm victim.txt"}); text(JSON.stringify(r));' },
      { name: "exec", custom: true, args: 'const r = await tools.exec_command({cmd:"echo A && rm -f victim.txt"}); text(JSON.stringify(r));' },
      { name: "exec", custom: true, args: 'const r = await tools.exec_command({cmd:"echo RAN-OK"}); text(JSON.stringify(r));' },
    ], "allow");
    expect(r.outputs[0]).toContain("blocked by PreToolUse hook");
    expect(r.outputs[0]).toContain("deny Bash(rm *)");
    expect(r.outputs[1]).toContain("blocked by PreToolUse hook");
    expect(r.outputs[2]).toContain("RAN-OK");
    expect(existsSync(`${work}/victim.txt`)).toBe(true);
    console.log(`open with the hook probe: ${openMs} ms`);
  } finally { await s.close(); }
  const s2 = await provider.open(spec([ALLOW_ALL, { rule: "Bash(rm *)", action: "deny" }]));
  try {
    // the fake serves parent and subagent alike, so either may make this call: both threads carry the hook
    const r = await turn(s2, [{ ns: "multi_agent_v1", name: "spawn_agent", args: { message: "hi" } }, sh("rm victim.txt"), "sub done"], "allow");
    expect(r.outputs.join("\n")).toContain("blocked by PreToolUse hook");
    expect(existsSync(`${work}/victim.txt`)).toBe(true);
  } finally { await s2.close(); }
}, 180_000);

test.skipIf(!E2E)("a Read deny with an exception: the sandbox holds it for the shell, the hook for view_image", async () => {
  const s = await provider.open(spec([ALLOW_ALL, { rule: "Read(secret/**)", action: "deny" }, { rule: "Read(secret/ok.txt)", action: "default" }]));
  try {
    const r = await turn(s, [sh("cat secret/token"), sh("cat secret/ok.txt"), { name: "view_image", args: { path: "secret/s.png" } }, sh("cat readme.txt")], "allow");
    expect(r.outputs[0]).not.toContain("SECRET-TOKEN");
    expect(r.outputs[1]).toContain("PUBLIC-OK");
    expect(r.outputs[2]).toContain("deny Read(secret/**)");
    expect(r.outputs[3]).toContain("hello");
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("default rules: what codex asks about reaches the core gate; under allow * the hook refuses them", async () => {
  const s = await provider.open(spec([{ rule: "Bash(touch *)", action: "default" }, { rule: "Bash(cat *)", action: "default" }]));
  try {
    const r = await turn(s, [sh("touch asked.txt"), sh("cat readme.txt")], "deny");
    // codex 0.174 asks about both (`zsh -c …` isn't on its known-safe list); declined → neither runs
    expect(r.asked.some((a) => String((a.input as { command?: string })?.command).includes("touch asked.txt"))).toBe(true);
    expect(existsSync(`${work}/asked.txt`)).toBe(false);
    expect(r.outputs.join("\n")).not.toContain("blocked by PreToolUse hook");
    const ok = await turn(s, [sh("touch asked.txt")], "allow");
    expect(ok.asked.length).toBe(1);
    expect(existsSync(`${work}/asked.txt`)).toBe(true);
  } finally { await s.close(); }
  // `allow *` → codex "never": nothing is asked (so nothing approved leaves the sandbox); a `default` rule under it
  // can't be asked about, so the hook refuses it with a note.
  const s2 = await provider.open(spec([ALLOW_ALL, { rule: "Bash(touch held*)", action: "default" }]));
  try {
    const r = await turn(s2, [sh("touch asked2.txt"), sh("touch held.txt")], "deny");
    expect(r.asked.length).toBe(0);
    expect(existsSync(`${work}/asked2.txt`)).toBe(true);
    expect(existsSync(`${work}/held.txt`)).toBe(false);
    expect(r.outputs[1]).toContain("can't be asked for here");
  } finally { await s2.close(); }
}, 180_000);

test.skipIf(!E2E)("moderate with nothing else to decide → on-request: the sandbox's commands run unasked, leaving it is asked of the gate", async () => {
  const outside = `${work}-outside`;
  rmSync(outside, { recursive: true, force: true });
  mkdirSync(outside, { recursive: true });
  const escalated = (cmd: string): Call => ({ name: "exec_command", args: { cmd, login: false, sandbox_permissions: "require_escalated", justification: "needs to write outside the workspace" } });
  const s = await provider.open(spec([]));
  try {
    // Inside the workspace: no request, it just runs. Outside it: the sandbox refuses, and nobody is asked.
    const a = await turn(s, [sh("touch in-ws.txt && echo WROTE-IN"), sh(`touch ${outside}/quiet.txt; echo TRIED`)], "allow");
    expect(a.asked).toEqual([]);
    expect(a.outputs[0]).toContain("WROTE-IN");
    expect(existsSync(`${work}/in-ws.txt`)).toBe(true);
    expect(existsSync(`${outside}/quiet.txt`)).toBe(false);
    // Asking to leave the sandbox reaches the gate: denied → not run; allowed → run.
    const d = await turn(s, [escalated(`touch ${outside}/denied.txt`)], "deny");
    expect(d.asked.length).toBe(1);
    expect(existsSync(`${outside}/denied.txt`)).toBe(false);
    const y = await turn(s, [escalated(`touch ${outside}/allowed.txt`)], "allow");
    expect(y.asked.length).toBe(1);
    expect(existsSync(`${outside}/allowed.txt`)).toBe(true);
  } finally { await s.close(); rmSync(outside, { recursive: true, force: true }); }
}, 180_000);
