// Caller isolation and authorization: session identity, task ownership, startup checks of the profiles callers land on.
import { afterEach, expect, test } from "bun:test";
import { silentLogger, type TransportApi } from "@uniqlaw/core";
import { A2ATransport, a2aConfigSchema } from "../src/index.ts";

const stops: (() => void)[] = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });

process.env.A2A_ALICE = "alice-token";
process.env.A2A_BOB = "bob-token";
const ALICE = { authorization: "Bearer alice-token" };
const BOB = { authorization: "Bearer bob-token" };

type Inbound = Parameters<TransportApi["runInbound"]>[0];
async function server(cfg: Record<string, unknown>) {
  const calls: Inbound[] = [];
  const api: TransportApi = { runInbound: async (o) => { calls.push(o); return { ok: true, text: `answer: ${o.text}` }; },
    profiles: () => [{ name: "main", provider: "fake", toolPolicy: true }, { name: "other", provider: "fake", toolPolicy: true }], inboundProfile: () => "main", maxHops: 4 };
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true, ...cfg }), silentLogger);
  await t.start(api);
  stops.push(() => t.stop());
  return { t, calls, base: t.baseUrl };
}
const twoTokens = () => ({ auth: { bearerTokens: [
  { name: "alice", token: { env: "A2A_ALICE" } }, { name: "bob", token: { env: "A2A_BOB" } }] } });

const rpc = (base: string, method: string, params: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/`, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
const msg = (text: string, extra: Record<string, unknown> = {}) => ({ message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text }], ...extra } });
type Rpc = { result?: { task?: { id: string; contextId: string }; id?: string }; error?: { code: number; message: string } };

test("runInbound gets the authenticated caller; a claimed uniqlaw.from never becomes the identity", async () => {
  const { base, calls } = await server(twoTokens());
  await rpc(base, "SendMessage", msg("hi", { metadata: { "uniqlaw.from": "bob" } }), ALICE);
  expect(calls[0]).toMatchObject({ caller: "alice", remote: "alice" });

  const open = await server({});
  await rpc(open.base, "SendMessage", msg("hi", { metadata: { "uniqlaw.from": "alice" } }));
  expect(open.calls[0]).toMatchObject({ caller: "anonymous", remote: "anonymous(alice)" });
});

test("another caller's task is not found: GetTask, CancelTask, SubscribeToTask, and continuing it by id", async () => {
  const { base, calls } = await server(twoTokens());
  const sent = await (await rpc(base, "SendMessage", msg("alice's question"), ALICE)).json() as Rpc;
  const task = sent.result!.task!;
  expect((await (await rpc(base, "GetTask", { id: task.id }, ALICE)).json() as Rpc).result!.id).toBe(task.id);

  for (const method of ["GetTask", "CancelTask"]) {
    const r = await (await rpc(base, method, { id: task.id }, BOB)).json() as Rpc;
    expect(r.error?.code).toBe(-32001); // TaskNotFoundError
  }
  const sub = await (await rpc(base, "SubscribeToTask", { id: task.id }, BOB)).text();
  expect(sub).toContain("-32001");
  const cont = await (await rpc(base, "SendMessage", msg("continue it", { taskId: task.id, contextId: task.contextId }), BOB)).json() as Rpc;
  expect(cont.error?.code).toBe(-32001);
  expect(calls.map((c) => c.caller)).toEqual(["alice"]);

  // REST binding: the same store, so the same answer (404).
  const rest = await server({ ...twoTokens(), transports: ["HTTP+JSON"] });
  const created = await (await fetch(`${rest.base}/rest/message:send`, { method: "POST",
    headers: { "content-type": "application/json", "A2A-Version": "1.0", ...ALICE }, body: JSON.stringify(msg("q")) })).json() as { task: { id: string } };
  expect((await fetch(`${rest.base}/rest/tasks/${created.task.id}`, { headers: { "A2A-Version": "1.0", ...ALICE } })).status).toBe(200);
  expect((await fetch(`${rest.base}/rest/tasks/${created.task.id}`, { headers: { "A2A-Version": "1.0", ...BOB } })).status).toBe(404);
  expect((await fetch(`${rest.base}/rest/tasks/${created.task.id}:cancel`, { method: "POST", headers: { "A2A-Version": "1.0", ...BOB } })).status).toBe(404);
});

function capturingLogger() {
  const warns: string[] = [];
  const log = { debug() {}, info() {}, error() {}, warn(msg: string) { warns.push(msg); }, child() { return log; } };
  return { log: log as unknown as typeof silentLogger, warns };
}
const api = (profiles: { name: string; provider: string; toolPolicy?: boolean }[], calls: Inbound[] = [], inbound: (caller: string) => string = () => "main"): TransportApi =>
  ({ runInbound: async (o) => { calls.push(o); return { ok: true, text: "ok" }; }, profiles: () => profiles, inboundProfile: inbound, maxHops: 4 });

test("fail closed: callers bound to a profile whose provider can't isolate them is a startup error (per token too)", async () => {
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true }), silentLogger);
  await expect(t.start(api([{ name: "main", provider: "codex", toolPolicy: false }]))).rejects.toThrow(/provider "codex" cannot enforce their tool policy/);
  t.stop();
  // Only one token's binding is unsafe: still refused, naming that caller.
  const t2 = new A2ATransport(a2aConfigSchema.parse({ serve: true, ...twoTokens() }), silentLogger);
  await expect(t2.start(api([{ name: "main", provider: "fake", toolPolicy: true }, { name: "loose", provider: "codex", toolPolicy: false }], [],
    (c) => c === "bob" ? "loose" : "main"))).rejects.toThrow(/from "bob" are bound to profile "loose"/);
  t2.stop();
  const t3 = new A2ATransport(a2aConfigSchema.parse({ serve: true }), silentLogger);
  await expect(t3.start(api([{ name: "main", provider: "fake", toolPolicy: true }], [], () => "ghost"))).rejects.toThrow(/unknown profile "ghost"/);
  t3.stop();
});

test("callers whose channel has no tool policy at all (settings.channels a2a: tools \"*\") may use any provider, as the core accepts", async () => {
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true }), silentLogger);
  await t.start({ ...api([{ name: "main", provider: "acp", toolPolicy: false }]), inboundHasPolicy: () => false });
  stops.push(() => t.stop());
  const t2 = new A2ATransport(a2aConfigSchema.parse({ serve: true }), silentLogger);
  await expect(t2.start({ ...api([{ name: "main", provider: "acp", toolPolicy: false }]), inboundHasPolicy: () => true })).rejects.toThrow(/cannot enforce/);
  t2.stop();
});

test("a2a.unsafeProviders: started with a loud warning, and the opt-in reaches runInbound", async () => {
  const { log, warns } = capturingLogger();
  const calls: Inbound[] = [];
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true, unsafeProviders: ["main"] }), log);
  await t.start(api([{ name: "main", provider: "codex", toolPolicy: false }], calls));
  stops.push(() => t.stop());
  expect(warns.some((w) => w.startsWith("UNSAFE"))).toBe(true);
  await rpc(t.baseUrl, "SendMessage", msg("hi"));
  expect(calls[0]!.unsafeProviders).toEqual(["main"]);
});

test("the instance's A2A prompt (prompt + promptFiles) is what reaches runInbound", async () => {
  const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "uq-a2a-pf-"));
  (await import("node:fs")).writeFileSync(`${dir}/public.md`, "Answer in one line.\n");
  const calls: Inbound[] = [];
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true, prompt: "You are the public helper.", promptFiles: ["public.md"] }), silentLogger, dir);
  await t.start(api([{ name: "main", provider: "fake", toolPolicy: true }], calls));
  stops.push(() => { t.stop(); (require("node:fs") as typeof import("node:fs")).rmSync(dir, { recursive: true, force: true }); });
  await rpc(t.baseUrl, "SendMessage", msg("hi"));
  expect(calls[0]!.prompt).toBe("You are the public helper.\n\nAnswer in one line.");
  expect(calls[0]!.unsafeProviders).toEqual([]);
});

test("token names must be unique and must not look like a generated token#N", () => {
  const issues = (bearerTokens: unknown[]) => (a2aConfigSchema.safeParse({ auth: { bearerTokens } }).error?.issues ?? []).map((i) => i.message);
  expect(issues([{ name: "alice", token: { env: "A" } }, { name: "alice", token: { env: "B" } }])).toEqual(['duplicate token name "alice"']);
  expect(issues([{ env: "A" }, { name: "token#0", token: { env: "B" } }])).toEqual(['"token#0" is reserved for unnamed tokens']);
  expect(issues([{ env: "A" }, { env: "B" }, { name: "alice", token: { env: "C" } }])).toEqual([]);
});

test("anonymous mode (no tokens) logs a startup warning; with tokens it doesn't", async () => {
  const anon = capturingLogger();
  const t = new A2ATransport(a2aConfigSchema.parse({ serve: true }), anon.log);
  await t.start(api([{ name: "main", provider: "fake", toolPolicy: true }]));
  stops.push(() => t.stop());
  expect(anon.warns.some((w) => w.includes("every local process") && w.includes("same caller"))).toBe(true);
  const authed = capturingLogger();
  const t2 = new A2ATransport(a2aConfigSchema.parse({ serve: true, ...twoTokens() }), authed.log);
  await t2.start(api([{ name: "main", provider: "fake", toolPolicy: true }]));
  stops.push(() => t2.stop());
  expect(authed.warns).toEqual([]);
});
