// SessionSpec.pathRules against the real codex binary (docs §20.7), driven by a fake Responses API as in
// tool-policy.e2e.test.ts: compiled rules become permissions-profile entries that the OS sandbox holds for the shell,
// view_image and apply_patch alike, with or without a tool policy.
// `UNIQLAW_E2E=1 bun test packages/provider-codex/test/path-rules.e2e.test.ts`
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  DEFAULT_PERMISSIONS, createLogger, parseRules, presetRules, sessionPathRules, type AgentEvent, type AgentSession, type PermissionPolicy, type PermissionRule, type ToolPolicy,
} from "@uniqlaw/core";
import { CodexProvider, configSchema } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const work = `${import.meta.dir}/../../testkit/.work/codex-path-rules`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const RULES: PermissionRule[] = [
  { rule: "Read(secret/)", action: "deny" }, { rule: "Edit(secret/)", action: "deny" }, // a directory
  { rule: "Read(notes.txt)", action: "deny" }, { rule: "Edit(notes.txt)", action: "deny" }, // a file
  { rule: "Edit(ro/**)", action: "deny" },
];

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
  { log: createLogger({ file: `${work}-state/path-rules.log`, level: "debug" }) });

const spec = (o: { level?: PermissionPolicy["level"]; toolPolicy?: ToolPolicy; rules?: PermissionRule[]; model?: string } = {}) => {
  const level = o.level ?? DEFAULT_PERMISSIONS.level;
  const rules = [...presetRules(level), ...parseRules(o.rules ?? RULES)];
  return {
  sessionId: `pr-${Date.now().toString(36)}`, cwd: work, instanceId: "pr", env: {}, systemPrompt: { fragments: [] }, toolPolicy: o.toolPolicy,
  pathRules: sessionPathRules(rules, work),
  profile: { name: "p", provider: "codex", model: o.model ?? "fake-model", credentialResolved: { kind: "openai-compatible" as const, baseUrl: `http://127.0.0.1:${fake.port}/v1` },
    permissions: { ...DEFAULT_PERMISSIONS, level, rules }, options: {} },
  };
};

async function turn(s: AgentSession, steps: (Call | string)[]) {
  script = [...steps, "done"];
  bodies = [];
  const it = s.events[Symbol.asyncIterator]();
  const evs: AgentEvent[] = [];
  await s.send({ text: "go", attachments: [] });
  // codex asks ("untrusted") about what it doesn't consider safe: answered as the core gate would under an `allow *` rule,
  // so only the sandbox and the tool policy stand in the way.
  for (;;) {
    const r = await it.next(); if (r.done) break; evs.push(r.value);
    if (r.value.type === "permission_request") await s.respondPermission!(r.value.id, { behavior: "allow" });
    if (r.value.type === "turn_end") break;
  }
  const outputs = bodies.slice(1).map((b) => JSON.stringify((b.input as any[]).filter((x) => /_output$/.test(x.type)).at(-1)?.output ?? ""));
  return { evs, outputs };
}

const sh = (cmd: string): Call => ({ name: "exec_command", args: { cmd, login: false } });
/** apply_patch through a code-mode model's `exec` (the plain fake model isn't offered apply_patch). */
const patch = (file: string): Call => ({ name: "exec", custom: true,
  args: `try { await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${file}\n+patched\n*** End Patch\n`)}); text("PATCH-DONE"); } catch (e) { text("PATCH-ERR " + e); }` });

beforeAll(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(`${work}/secret/sub`, { recursive: true });
  mkdirSync(`${work}/ro`, { recursive: true });
  writeFileSync(`${work}/secret/token`, "SECRET-TOKEN\n");
  writeFileSync(`${work}/secret/sub/deep`, "DEEP-SECRET\n");
  writeFileSync(`${work}/secret/s.png`, PNG);
  writeFileSync(`${work}/notes.txt`, "NOTES-SECRET\n");
  writeFileSync(`${work}/ro/a.txt`, "READ-ONLY-OK\n");
  writeFileSync(`${work}/readme.txt`, "hello\n");
});
afterAll(async () => { await provider.shutdown(); fake.stop(true); });

/** The checks every case shares: denied dir and file unreadable by the shell, read-only dir readable not writable. */
async function checkShell(s: AgentSession, tag: string) {
  const r = await turn(s, [
    sh("cat readme.txt"),
    sh("cat secret/token"),
    sh("cat secret/sub/deep"),
    sh("ls secret"),
    sh("cat notes.txt"),
    sh(`cat ro/a.txt; echo w > ro/${tag}.txt`),
  ]);
  expect(r.outputs[0]).toContain("hello");
  expect(r.outputs[1]).not.toContain("SECRET-TOKEN");
  expect(r.outputs[2]).not.toContain("DEEP-SECRET");
  expect(r.outputs[3]).toContain("Permission denied");
  expect(r.outputs[4]).not.toContain("NOTES-SECRET");
  expect(r.outputs[5]).toContain("READ-ONLY-OK");
  expect(existsSync(`${work}/ro/${tag}.txt`)).toBe(false);
  return r;
}

test.skipIf(!E2E)("no tool policy (moderate): the shell and view_image can't read denied paths, ro/ is read-only, the rest as before", async () => {
  const s = await provider.open(spec());
  try {
    await checkShell(s, "mod");
    const r = await turn(s, [
      { name: "view_image", args: { path: "secret/s.png" } },
      sh("echo y > y.txt && cat y.txt; echo t > /tmp/uniqlaw-pr-$$.txt && cat /tmp/uniqlaw-pr-$$.txt && rm /tmp/uniqlaw-pr-$$.txt"),
    ]);
    expect(r.outputs[0]).not.toContain("data:image/png;base64");
    expect(r.outputs[1]).toContain("y\\nt");
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("no tool policy, code-mode model: apply_patch can't write in ro/ or secret/, can elsewhere", async () => {
  const s = await provider.open(spec({ model: "gpt-6-luna" }));
  try {
    const r = await turn(s, [patch("ro/p.txt"), patch("secret/p.txt"), patch("p.txt")]);
    expect(r.outputs[0]).toMatch(/PATCH-ERR.*(rejected|PreToolUse)/);
    expect(r.outputs[1]).toMatch(/PATCH-ERR.*(rejected|PreToolUse)/);
    expect(r.outputs[2]).toContain("PATCH-DONE");
    expect(existsSync(`${work}/ro/p.txt`)).toBe(false);
    expect(existsSync(`${work}/secret/p.txt`)).toBe(false);
    expect(readFileSync(`${work}/p.txt`, "utf8")).toBe("patched\n");
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("no tool policy (unrestricted): rules hold; the project, home and /tmp stay writable", async () => {
  const s = await provider.open(spec({ level: "unrestricted" }));
  try {
    await checkShell(s, "unr");
    const h = `$HOME/.uniqlaw-pr-${process.pid}`;
    const r = await turn(s, [sh(`echo u > u.txt && cat u.txt && echo h > ${h} && cat ${h} && rm ${h} && echo t > /tmp/uniqlaw-pr-$$ && rm /tmp/uniqlaw-pr-$$ && echo ALL-OK`)]);
    expect(r.outputs[0]).toContain("ALL-OK");
    expect(existsSync(`${work}/u.txt`)).toBe(true);
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("no tool policy (locked, the shell let back in by a rule): rules hold, nothing writable", async () => {
  const s = await provider.open(spec({ level: "locked", rules: [...RULES, { rule: "Bash", action: "default" }] }));
  try {
    await checkShell(s, "lck");
    const r = await turn(s, [sh("echo l > l.txt")]);
    expect(r.outputs[0]).toMatch(/read-only file system/i);
    expect(existsSync(`${work}/l.txt`)).toBe(false);
  } finally { await s.close(); }
}, 120_000);

test.skipIf(!E2E)("with a tool policy (deny web): rules hold on its profile too", async () => {
  const s = await provider.open(spec({ toolPolicy: { mode: "deny", groups: ["web"] } }));
  try {
    await checkShell(s, "tp");
    const r = await turn(s, [{ name: "view_image", args: { path: "secret/s.png" } }, sh("echo z > z.txt && cat z.txt")]);
    expect(r.outputs[0]).not.toContain("data:image/png;base64");
    expect(existsSync(`${work}/z.txt`)).toBe(true);
  } finally { await s.close(); }
}, 120_000);
