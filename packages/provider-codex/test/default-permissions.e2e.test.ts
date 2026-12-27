// The permissions profile and `default_permissions` against the real codex binary (fake Responses API, no model, no
// API key), in a CODEX_HOME of its own: an empty config, so nothing but UniQlaw's thread config names a default.
// `UNIQLAW_E2E=1 bun test packages/provider-codex/test/default-permissions.e2e.test.ts`
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { DEFAULT_PERMISSIONS, createLogger, parseRules, type AgentEvent, type AgentSession, type ToolPolicy } from "@uniqlaw/core";
import { CodexProvider, configSchema } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const work = `${import.meta.dir}/../../testkit/.work/codex-default-permissions`;
const home = `${work}-home`;
const outside = `${work}-outside`;
const READ_ONLY = ["-c", 'default_permissions=":read-only"'];

let script: { name: string; args: unknown }[] = [];
let bodies: any[] = [];
const fake = Bun.serve({ port: 0, async fetch(req) {
  if (req.method !== "POST") return Response.json({ data: [], models: [] });
  bodies.push(await req.json());
  const step = script.shift();
  const n = bodies.length;
  const item = step
    ? { type: "function_call", id: `f${n}`, call_id: `call${n}`, name: step.name, arguments: JSON.stringify(step.args), status: "completed" }
    : { type: "message", role: "assistant", id: `m${n}`, status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
  const evs = [{ type: "response.created", response: { id: `r${n}` } }, { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  return new Response(evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
} });

const logger = createLogger({ file: `${work}-state/default-permissions.log`, level: "debug" });
const provider = (extraArgs: string[] = []) => new CodexProvider(configSchema.parse({ codexPath: process.env.CODEX_PATH ?? "codex", idleKillMs: 1000, extraArgs }), { log: logger });
const providers: CodexProvider[] = [];

const spec = (toolPolicy?: ToolPolicy) => ({
  sessionId: `dp-${Date.now().toString(36)}`, cwd: work, instanceId: "dp", env: { CODEX_HOME: home }, systemPrompt: { fragments: [] }, toolPolicy,
  profile: { name: "p", provider: "codex", model: "fake-model", credentialResolved: { kind: "openai-compatible" as const, baseUrl: `http://127.0.0.1:${fake.port}/v1` },
    // moderate (workspace-write), `allow *` (codex "never"): nothing is asked, so the sandbox alone decides.
    permissions: { ...DEFAULT_PERMISSIONS, rules: [...DEFAULT_PERMISSIONS.rules, ...parseRules([{ rule: "*", action: "allow" }])] }, options: {} },
});

/** One turn that runs `cmd` in the shell; what the command returned. */
async function run(s: AgentSession, cmd: string): Promise<string> {
  script = [{ name: "exec_command", args: { cmd, login: false } }];
  bodies = [];
  const it = s.events[Symbol.asyncIterator]();
  await s.send({ text: "go", attachments: [] });
  for (;;) { const r = await it.next(); if (r.done || (r.value as AgentEvent).type === "turn_end") break; }
  return JSON.stringify((bodies[1]?.input as any[] | undefined)?.filter((x) => /_output$/.test(x.type)).at(-1)?.output ?? "");
}

async function writes(extraArgs: string[], toolPolicy: ToolPolicy | undefined, file: string): Promise<boolean> {
  const p = provider(extraArgs);
  providers.push(p);
  const s = await p.open(spec(toolPolicy));
  // The sandbox is workspace-write, not full access: the same command can't write next to the project.
  try { await run(s, `echo x > ${file}; echo x > ${outside}/${file}`); } finally { await s.close(); }
  expect(existsSync(`${outside}/${file}`)).toBe(false);
  return existsSync(`${work}/${file}`);
}

beforeAll(() => {
  for (const d of [work, home, outside]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
});
afterAll(async () => { for (const p of providers) await p.shutdown(); fake.stop(true); });

const POLICY: ToolPolicy = { mode: "deny", groups: ["web"] };

test.skipIf(!E2E)("a tool-policy session opens with no default_permissions in the user's config, and moderate writes the project", async () => {
  expect(await writes([], POLICY, "a.txt")).toBe(true);
}, 120_000);

test.skipIf(!E2E)("no tool policy (legacy sandbox): moderate writes the project", async () => {
  expect(await writes([], undefined, "b.txt")).toBe(true);
}, 120_000);

test.skipIf(!E2E)("extraArgs default_permissions=:read-only does not take the level's sandbox from a profile session", async () => {
  expect(await writes(READ_ONLY, POLICY, "c.txt")).toBe(true);
}, 120_000);

test.skipIf(!E2E)("extraArgs default_permissions=:read-only and no tool policy (legacy sandbox)", async () => {
  expect(await writes(READ_ONLY, undefined, "d.txt")).toBe(true);
}, 120_000);
