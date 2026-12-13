// Inbound A2A sessions are channels (docs §20): the project directory, the profile's own permissions, a read-only
// default tool policy the operator can widen per caller (settings.channels), fail closed on providers that can't
// enforce a tool policy, the instance's A2A prompt only, and a judge bar a channel can raise.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  A2A_DEFAULT_TOOL_POLICY, ChannelManager, StateStore, TOOL_GROUPS, a2aToolPolicy, channelJudgeBar, mcpToolAllowed,
  nativeToolAllowed, nativeToolGroups, parseSettings, silentLogger, toolPolicyDenies, type SessionContext,
} from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Spec = { sessionId: string; cwd: string; nativeMemory?: boolean; toolPolicy?: unknown; profile: { name: string; permissions: { level: string; approval: { mode: string } } } };

const answer: Script = (input, s) => s.emit({ type: "text", segmentId: "a", final: `ok: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });

function setup(toolPolicy: boolean, extra: Record<string, unknown> = {}, script: Script = answer) {
  const dir = mkdtempSync(join(tmpdir(), "uq-a2a-pol-"));
  const store = new StateStore(join(dir, "state.db"));
  // memory.nativeMemory on: chats keep the provider's own memory, so an A2A session's `false` is the policy's doing.
  const settings = parseSettings({ profiles: { main: { provider: "fake", permissions: { level: "unrestricted", approval: { mode: "auto-allow" } } }, other: { provider: "fake" } },
    queue: { debounceMs: 0 }, memory: { nativeMemory: true }, ...extra });
  const provider = new FakeProvider(script, { ...CAPS, toolPolicy });
  const prompts: (SessionContext | undefined)[] = [];
  const envOpts: ({ isolated?: boolean } | undefined)[] = [];
  const profile = (name: string) => ({ name, provider: "fake", permissions: settings.profiles[name]!.permissions, options: {} });
  const mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", new FakePlatform()]]),
    profiles: new Map([["main", profile("main")], ["other", profile("other")]]),
    gatewayFor: () => undefined, systemPrompt: async (_p, _m, _t, session) => { prompts.push(session); return { fragments: [] }; },
    providerEnv: async (_p, o) => { envOpts.push(o); return {}; } });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  return { mgr, provider, prompts, envOpts, dir, specs: () => provider.specs as unknown as Spec[] };
}
const req = (o: Record<string, unknown> = {}) => ({ caller: "alice", remote: "alice", contextId: "c1", taskId: crypto.randomUUID(), text: "hi", hop: 1, ...o });

test("fail closed: a provider that can't enforce a tool policy never opens an inbound A2A session", async () => {
  const { mgr, specs } = setup(false);
  const r = await mgr.runInbound(req());
  expect(r).toEqual({ ok: false, text: "the agent is not available" }); // names no profile or provider
  expect(mgr.runtimes.has("a2a:alice:c1")).toBe(false); // refused before any session or task was created
  expect(specs()).toHaveLength(0);
  // The runtime refuses too (e.g. a session restored after a restart, opened without runInbound).
  const rt = mgr.runtime("a2a:alice:c2");
  await rt.ensureOpen();
  expect(rt.state).toBe("closed");
  expect(specs()).toHaveLength(0);
});

test("a2a.unsafeProviders (operator opt-in) opens it anyway", async () => {
  const { mgr } = setup(false);
  expect(await mgr.runInbound(req({ unsafeProviders: ["main"] }))).toEqual({ ok: true, text: "ok: hi" });
});

test("only a channel with no policy at all needs no enforcing provider; a deny-mode one naming no native group still does", async () => {
  const open = setup(false, { channels: { a2a: { tools: "*" } } });
  expect(await open.mgr.runInbound(req())).toEqual({ ok: true, text: "ok: hi" });
  // deny: ["memory"] names no native tool, but the policy still turns other MCP servers off.
  const denyMode = setup(false, { channels: { a2a: { tools: "*", deny: ["memory"] } } });
  expect(await denyMode.mgr.runInbound(req())).toEqual({ ok: false, text: "the agent is not available" });
  const rt = denyMode.mgr.runtime("a2a:alice:c2");
  await rt.ensureOpen();
  expect(rt.state).toBe("closed");
  expect(denyMode.specs()).toHaveLength(0);
});

test("like a chat: project directory, the profile's own permissions; but the read-only policy, no memory, the A2A prompt only", async () => {
  const { mgr, specs, prompts, envOpts, dir } = setup(true);
  await mgr.runInbound(req({ prompt: "You are the public research agent." }));
  const [a] = specs();
  expect(a!.cwd).toBe(dir);
  expect(a!.profile.permissions.level).toBe("unrestricted");
  expect(a!.profile.permissions.approval.mode).toBe("auto-allow");
  expect(a!.toolPolicy).toEqual(A2A_DEFAULT_TOOL_POLICY);
  expect(a!.nativeMemory).toBe(false);
  expect((a as { remote?: boolean }).remote).toBe(true);
  expect(prompts[0]).toMatchObject({ channelKey: "a2a:alice:c1", a2a: { prompt: "You are the public research agent." } });
  // Chats: the same directory, their native memory setting and no a2a context.
  await mgr.runtime("tg:1").ensureOpen();
  expect(specs().at(-1)!.cwd).toBe(dir);
  expect(specs().at(-1)!.nativeMemory).toBe(true);
  expect(prompts.at(-1)!.a2a).toBeUndefined();
  // The operator's settings `env` (it may hold secrets) is asked for without `isolated` only by the chat.
  expect(envOpts).toEqual([{ isolated: true }, undefined]);
});

test("tool policy: the read-only default; settings.channels widens or narrows it per caller, anonymous included", () => {
  const { mgr } = setup(true, { channels: {
    defaults: { tools: "*" }, // a chat's default never applies to A2A
    "a2a:key.abc": { tools: ["web", "files.read", "files.write", "bash"] },
    "a2a:anonymous": { tools: ["web"] },
    "a2a:bob": { deny: ["web"] }, // fields left out come from the A2A default
  } });
  expect(mgr.toolPolicy("a2a:alice:c")).toEqual({ mode: "allow", groups: ["web", "files.read"] });
  expect(mgr.toolPolicy("a2a:key.abc:c")).toEqual({ mode: "allow", groups: ["web", "files.read", "files.write", "bash"] });
  expect(mgr.toolPolicy("a2a:anonymous:c")).toEqual({ mode: "allow", groups: ["web"] });
  expect(mgr.toolPolicy("a2a:bob:c")).toEqual({ mode: "allow", groups: ["files.read"] });
  expect(a2aToolPolicy({ a2a: { tools: "*" } } as never, "a2a:x:y")).toBeUndefined(); // the operator's choice: unrestricted
  expect(a2aToolPolicy({ a2a: { deny: ["bash"], tools: "*" } } as never, "a2a:x:y")).toEqual({ mode: "deny", groups: ["bash"] });
});

test("memory: native memory follows the memory group", async () => {
  const { mgr, specs } = setup(true, { channels: { a2a: { tools: ["web", "memory"] } } });
  await mgr.runInbound(req());
  expect(specs()[0]!.nativeMemory).toBe(true);
});

test("judge bar: a channel can only raise allowAbove and lower inducedAbove", () => {
  const base = { allowAbove: 0.8, inducedAbove: 0.5 };
  const ch = { a2a: { approval: { allowAbove: 0.95, inducedAbove: 0.3 } }, "a2a:key.lax": { approval: { allowAbove: 0.1, inducedAbove: 0.9 } } } as never;
  expect(channelJudgeBar(ch, "a2a:alice:c", base)).toEqual({ allowAbove: 0.95, inducedAbove: 0.3 });
  expect(channelJudgeBar(ch, "a2a:key.lax:c", base)).toEqual(base); // never looser than the profile
  expect(channelJudgeBar(ch, "tg:1", base)).toEqual(base);
  // channels.defaults: chats only (the runtime passes useDefaults false for A2A, cron jobs, heartbeat, workers).
  const d = { defaults: { approval: { allowAbove: 0.99 } } } as never;
  expect(channelJudgeBar(d, "tg:1", base).allowAbove).toBe(0.99);
  expect(channelJudgeBar(d, "a2a:alice:c", base, false)).toEqual(base);
});

test("native tool names of every provider map to groups; unknown and foreign MCP tools are off under a policy", () => {
  for (const t of ["Read", "read", "find", "ls", "list", "read_file"]) expect(nativeToolGroups(t)).toContain("files.read");
  for (const t of ["bash", "Bash", "execute", "bash_output", "command"]) expect(nativeToolGroups(t)).toContain("bash");
  for (const t of ["write", "edit", "Edit", "write_file", "delete"]) expect(nativeToolGroups(t)).toContain("files.write");
  const p = A2A_DEFAULT_TOOL_POLICY;
  expect(nativeToolAllowed(p, "read")).toBe(true);
  expect(nativeToolAllowed(p, "webfetch")).toBe(true);
  expect(nativeToolAllowed(p, "bash")).toBe(false);
  expect(nativeToolAllowed(p, "write")).toBe(false);
  expect(nativeToolAllowed(p, "some_extension_tool")).toBe(false);
  expect(nativeToolAllowed({ mode: "deny", groups: ["bash"] }, "some_extension_tool")).toBe(true);
  expect(nativeToolAllowed({ mode: "deny", groups: ["bash"] }, "mcp__gmail__send")).toBe(false); // the user's own servers
  expect(nativeToolAllowed(p, "mcp__uniqlaw__memory_search")).toBe(false);
  expect(nativeToolAllowed(undefined, "mcp__gmail__send")).toBe(true);
  // The core's gate on permission requests (any provider): by name, foreign MCP refused, unknown names left to the judge.
  expect(toolPolicyDenies(p, "execute")).toBe(true);
  expect(toolPolicyDenies(p, "Edit")).toBe(true);
  expect(toolPolicyDenies(p, "WebFetch")).toBe(false);
  expect(toolPolicyDenies(p, "mcp__gmail__send")).toBe(true);
  expect(toolPolicyDenies(p, "SomethingNew")).toBe(false);
});

test("a permission request for a tool the channel doesn't grant is refused before auto-allow, whatever the provider calls it", async () => {
  const { mgr, provider } = setup(true, {}, async (_input, s) => {
    s.emit({ type: "permission_request", id: "p1", tool: "execute", input: { command: "rm -rf /" }, title: "run" });
    s.emit({ type: "permission_request", id: "p2", tool: "WebFetch", input: { url: "https://example.com" }, title: "fetch" });
    await Bun.sleep(30);
    s.emit({ type: "text", segmentId: "a", final: "done" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  await mgr.runInbound(req());
  const perms = provider.sessions.get("a2a:alice:c1")!.permissions.map((p) => `${p.id}:${p.d.behavior}`).sort();
  expect(perms).toEqual(["p1:deny", "p2:allow"]);
});

test("settings.pathRules: a strict rule refuses a provider without the capability; the core gate refuses closed paths", async () => {
  const rules = { pathRules: [{ path: ".uniqlaw/**", access: "none", scope: { kinds: ["a2a"] }, strict: true }] };
  const refused = setup(true, rules);
  expect(await refused.mgr.runInbound(req())).toEqual({ ok: false, text: "the agent is not available" });
  expect(refused.specs()).toHaveLength(0);
  const { mgr, provider, specs, dir } = setup(true, rules, async (_input, s) => {
    s.emit({ type: "permission_request", id: "p1", tool: "Read", input: { file_path: ".uniqlaw/gateway.json" }, title: "read" });
    s.emit({ type: "permission_request", id: "p2", tool: "Read", input: { file_path: "notes.txt" }, title: "read" });
    await Bun.sleep(30);
    s.emit({ type: "text", segmentId: "a", final: "done" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  provider.caps = { ...provider.caps, pathRules: "tools" };
  await mgr.runInbound(req());
  const spec = specs()[0] as unknown as { pathRules?: { strict: boolean; compiled: { path: string }[] } };
  expect(spec.pathRules!.strict).toBe(true);
  expect(spec.pathRules!.compiled.map((c) => c.path)).toEqual([join(realpathSync(dir), ".uniqlaw")]);
  const perms = provider.sessions.get("a2a:alice:c1")!.permissions.map((p) => `${p.id}:${p.d.behavior}`).sort();
  expect(perms).toEqual(["p1:deny", "p2:allow"]);
  // Out of scope (a chat): no rules at all.
  await mgr.runtime("tg:1").ensureOpen();
  expect((specs().at(-1) as unknown as { pathRules?: unknown }).pathRules).toBeUndefined();
});

test("daemon_restart sits in the config tool group, which the A2A default never grants", () => {
  expect(TOOL_GROUPS.config.mcp).toContain("daemon_restart");
  for (const t of ["daemon_restart", "a2a_discover", "a2a_connect", "a2a_disconnect", "memory_search", "cron_save", "agent_ask"]) {
    expect(mcpToolAllowed(A2A_DEFAULT_TOOL_POLICY, t)).toBe(false);
  }
  expect(mcpToolAllowed({ mode: "allow", groups: ["config"] }, "daemon_restart")).toBe(true);
});
