// Inbound A2A sessions are channels (docs §20): the project directory, the permissions.json rules that apply to them
// (by default: read the web and the working directory, nothing else, strict), fail closed on providers that can't
// enforce a strict rule, and the instance's A2A prompt only.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelManager, DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, StateStore, TOOL_GROUPS, decide, mcpToolAllowed, nativeToolAllowed,
  nativeToolGroups, parsePermissionsFile, parseSettings, resolvePermissions, ruleRequest, silentLogger, toolPolicyOf, type SessionContext,
} from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Spec = { sessionId: string; cwd: string; nativeMemory?: boolean; toolPolicy?: unknown; profile: { name: string; permissions: { level: string } } };

const answer: Script = (input, s) => s.emit({ type: "text", segmentId: "a", final: `ok: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
/** The default file, unrestricted with `allow *` first for everyone (so what the A2A rules hold is theirs alone), plus
 *  `rules`. */
const file = (rules: unknown[] = [], base: Record<string, unknown> = DEFAULT_PERMISSIONS_FILE) =>
  ({ ...base, level: "unrestricted", rules: [{ rule: "*", action: "allow" }, ...((base.rules as unknown[]) ?? []), ...rules] });

function setup(toolPolicy: boolean, permissions: Record<string, unknown> = file(), script: Script = answer) {
  const dir = mkdtempSync(join(tmpdir(), "uq-a2a-pol-"));
  const store = new StateStore(join(dir, "state.db"));
  // memory.nativeMemory on: chats keep the provider's own memory, so an A2A session's `false` is the rules' doing.
  const settings = parseSettings({ profiles: { main: { provider: "fake" }, other: { provider: "fake" } },
    queue: { debounceMs: 0 }, memory: { nativeMemory: true } });
  const provider = new FakeProvider(script, { ...CAPS, toolPolicy });
  const prompts: (SessionContext | undefined)[] = [];
  const envOpts: ({ isolated?: boolean } | undefined)[] = [];
  const profile = (name: string) => ({ name, provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} });
  const mgr = new ChannelManager({ log: silentLogger, settings, store, projectDir: dir, instanceId: "t", permissions: parsePermissionsFile(permissions),
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", new FakePlatform()]]),
    profiles: new Map([["main", profile("main")], ["other", profile("other")]]),
    gatewayFor: () => undefined, systemPrompt: async (_p, _m, _t, session) => { prompts.push(session); return { fragments: [] }; },
    providerEnv: async (_p, o) => { envOpts.push(o); return {}; } });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close(), () => mgr.stop());
  return { mgr, provider, prompts, envOpts, dir, specs: () => provider.specs as unknown as Spec[] };
}
const req = (o: Record<string, unknown> = {}) => ({ caller: "alice", remote: "alice", contextId: "c1", taskId: crypto.randomUUID(), text: "hi", hop: 1, ...o });
const a2aPolicy = (f: Record<string, unknown>, channelKey: string) =>
  toolPolicyOf(resolvePermissions(parsePermissionsFile(f), { channelKey, kind: "a2a", profile: "main" }).rules);

test("fail closed: a provider that can't enforce the strict default never opens an inbound A2A session", async () => {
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

test("rules that aren't strict don't refuse it (a warning only); with no A2A rules at all any provider answers", async () => {
  const loose = setup(false, { level: "unrestricted", rules: [{ rule: "*", action: "deny", scope: { kinds: ["a2a"] } }] });
  expect(await loose.mgr.runInbound(req())).toEqual({ ok: true, text: "ok: hi" });
  const open = setup(false, { level: "unrestricted" });
  expect(await open.mgr.runInbound(req())).toEqual({ ok: true, text: "ok: hi" });
  expect((open.specs()[0] as { toolPolicy?: unknown }).toolPolicy).toBeUndefined();
});

test("like a chat: project directory, the file's level; the read-only rules, no memory, the A2A prompt only", async () => {
  const { mgr, specs, prompts, envOpts, dir } = setup(true);
  await mgr.runInbound(req({ prompt: "You are the public research agent." }));
  const [a] = specs();
  expect(a!.cwd).toBe(dir);
  expect(a!.profile.permissions).toMatchObject({ level: "unrestricted" });
  expect(a!.toolPolicy).toEqual({ mode: "allow", groups: ["web", "files.read"], mcp: false });
  expect(a!.nativeMemory).toBe(false);
  expect((a as { remote?: boolean }).remote).toBe(true);
  expect(prompts[0]).toMatchObject({ channelKey: "a2a:alice:c1", a2a: { prompt: "You are the public research agent." } });
  // Chats: the same directory, their native memory setting, no A2A rules and no a2a context.
  await mgr.runtime("tg:1").ensureOpen();
  expect(specs().at(-1)!.cwd).toBe(dir);
  expect(specs().at(-1)!.nativeMemory).toBe(true);
  expect(specs().at(-1)!.toolPolicy).toBeUndefined();
  expect(prompts.at(-1)!.a2a).toBeUndefined();
  // The operator's settings `env` (it may hold secrets) is asked for without `isolated` only by the chat.
  expect(envOpts).toEqual([{ isolated: true }, undefined]);
});

test("rules scoped per caller (anonymous included) widen or narrow the default", () => {
  const f = file([
    ...["Edit", "Bash"].map((rule) => ({ rule, action: "default", scope: { channels: ["a2a:key.abc"] } })),
    { rule: "Read", action: "deny", scope: { channels: ["a2a:anonymous"] } },
    { rule: "WebFetch", action: "deny", scope: { channels: ["a2a:bob"] } },
    { rule: "WebSearch", action: "deny", scope: { channels: ["a2a:bob"] } },
  ]);
  const { mgr } = setup(true, f);
  expect(mgr.toolPolicy("a2a:alice:c")).toEqual({ mode: "allow", groups: ["web", "files.read"], mcp: false });
  expect(mgr.toolPolicy("a2a:key.abc:c")).toEqual({ mode: "allow", groups: ["web", "files.read", "files.write", "bash"], mcp: false });
  expect(mgr.toolPolicy("a2a:anonymous:c")).toEqual({ mode: "allow", groups: ["web"], mcp: false });
  expect(mgr.toolPolicy("a2a:bob:c")).toEqual({ mode: "allow", groups: ["files.read"], mcp: false });
  // A file without A2A rules: unrestricted, the operator's choice.
  expect(a2aPolicy({ level: "unrestricted" }, "a2a:x:y")).toBeUndefined();
  expect(a2aPolicy({ level: "unrestricted", rules: [{ rule: "Bash", action: "deny", scope: { kinds: ["a2a"] } }] }, "a2a:x:y")).toEqual({ mode: "deny", groups: ["bash"], mcp: true });
});

test("memory: native memory follows the memory group", async () => {
  const { mgr, specs } = setup(true, file([{ rule: "UniQlaw(memory)", action: "default", scope: { kinds: ["a2a"] } }]));
  await mgr.runInbound(req());
  expect(specs()[0]!.nativeMemory).toBe(true);
});

test("native tool names of every provider map to groups; unknown and foreign MCP tools are off under the default", () => {
  for (const t of ["Read", "read", "find", "ls", "list", "read_file", "view_file"]) expect(nativeToolGroups(t)).toContain("files.read");
  for (const t of ["bash", "Bash", "execute", "bash_output", "command", "run_command"]) expect(nativeToolGroups(t)).toContain("bash");
  for (const t of ["write", "edit", "Edit", "write_file", "delete", "write_to_file"]) expect(nativeToolGroups(t)).toContain("files.write");
  const p = a2aPolicy(DEFAULT_PERMISSIONS_FILE, "a2a:alice:c");
  expect(nativeToolAllowed(p, "read")).toBe(true);
  expect(nativeToolAllowed(p, "webfetch")).toBe(true);
  expect(nativeToolAllowed(p, "bash")).toBe(false);
  expect(nativeToolAllowed(p, "write")).toBe(false);
  expect(nativeToolAllowed(p, "some_extension_tool")).toBe(false);
  expect(nativeToolAllowed({ mode: "deny", groups: ["bash"] }, "some_extension_tool")).toBe(true);
  expect(nativeToolAllowed(p, "mcp__uniqlaw__memory_search")).toBe(false);
  expect(nativeToolAllowed(undefined, "mcp__gmail__send")).toBe(true);
  // The core's gate on permission requests (any provider): the rules by UniQlaw's tool names.
  const rules = resolvePermissions(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" }).rules;
  const act = (tool: string, input: unknown = {}) => decide(rules, ruleRequest(tool, input), { cwd: "/p" }).action;
  expect(act("execute", { command: "ls" })).toBe("deny");
  expect(act("Edit", { file_path: "a" })).toBe("deny");
  expect(act("WebFetch", { url: "https://example.com" })).toBe("default");
  expect(act("mcp__gmail__send")).toBe("deny");
  expect(act("SomethingNew")).toBe("deny");
});

test("a permission request for a tool the rules deny is refused, one they allow runs, whatever the provider calls it", async () => {
  const { mgr, provider } = setup(true, file([{ rule: "WebFetch", action: "allow", scope: { kinds: ["a2a"] } }]), async (_input, s) => {
    s.emit({ type: "permission_request", id: "p1", tool: "execute", input: { command: "rm -rf /" }, title: "run" });
    s.emit({ type: "permission_request", id: "p2", tool: "WebFetch", input: { url: "https://example.com" }, title: "fetch" });
    await Bun.sleep(30);
    s.emit({ type: "text", segmentId: "a", final: "done" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  await mgr.runInbound(req());
  const perms = provider.sessions.get("a2a:alice:c1")!.permissions.map((p) => `${p.id}:${p.d.behavior}`).sort();
  expect(perms).toEqual(["p1:deny", "p2:allow"]);
});

test("a strict path rule refuses a provider without the capability; the core gate refuses closed paths", async () => {
  const f = file([{ rule: "Read", action: "allow", scope: { kinds: ["a2a"] } }, { rule: "Read(.uniqlaw/**)", action: "deny", scope: { kinds: ["a2a"] }, strict: true }]);
  const refused = setup(true, f);
  expect(await refused.mgr.runInbound(req())).toEqual({ ok: false, text: "the agent is not available" });
  expect(refused.specs()).toHaveLength(0);
  const { mgr, provider, specs, dir } = setup(true, f, async (_input, s) => {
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
  // Out of scope (a chat): no path rules at all.
  await mgr.runtime("tg:1").ensureOpen();
  expect((specs().at(-1) as unknown as { pathRules?: unknown }).pathRules).toBeUndefined();
});

test("daemon_restart sits in the config tool group, which the A2A default never grants", () => {
  expect(TOOL_GROUPS.config.mcp).toContain("daemon_restart");
  const p = a2aPolicy(DEFAULT_PERMISSIONS_FILE, "a2a:alice:c");
  for (const t of ["daemon_restart", "a2a_discover", "a2a_connect", "a2a_disconnect", "memory_search", "cron_save", "agent_ask"]) {
    expect(mcpToolAllowed(p, t)).toBe(false);
  }
  expect(mcpToolAllowed({ mode: "allow", groups: ["config"] }, "daemon_restart")).toBe(true);
});

test("trusted callers (a2a-trusted) can talk to other agents by default; strangers stay read-only; trust is just a scope", () => {
  const trusted = (f: Record<string, unknown>) => resolvePermissions(parsePermissionsFile(f), { channelKey: "a2a:alice:c", kind: "a2a-trusted", profile: "main" });
  const p = toolPolicyOf(trusted(DEFAULT_PERMISSIONS_FILE).rules)!;
  for (const t of ["agents_list", "agent_ask", "task_status", "a2a_discover"]) expect(mcpToolAllowed(p, t)).toBe(true);
  for (const t of ["memory_search", "cron_save", "daemon_restart"]) expect(mcpToolAllowed(p, t)).toBe(false);
  expect(decide(trusted(DEFAULT_PERMISSIONS_FILE).rules, ruleRequest("mcp__uniqlaw__agent_ask", {}), { cwd: "/p" }).action).toBe("allow");
  expect(decide(trusted(DEFAULT_PERMISSIONS_FILE).rules, ruleRequest("mcp__uniqlaw__a2a_connect", {}), { cwd: "/p" }).action).not.toBe("allow");
  // a strange caller keeps the old default
  expect(mcpToolAllowed(a2aPolicy(DEFAULT_PERMISSIONS_FILE, "a2a:bob:c")!, "agent_ask")).toBe(false);
  // the operator's own rules for `a2a` still apply to trusted callers, and later rules win
  const mine = trusted(file([{ rule: "UniQlaw(xsession)", action: "deny", scope: { kinds: ["a2a"] } }]));
  expect(mcpToolAllowed(toolPolicyOf(mine.rules)!, "agent_ask")).toBe(false);
});

test("a caller whose trust changes gets its next message in a session opened under the new scope", async () => {
  const { mgr, specs } = setup(true, DEFAULT_PERMISSIONS_FILE);
  const policy = (i: number) => specs()[i]!.toolPolicy as { groups: string[] };
  await mgr.runInbound(req({ trusted: false }));
  expect(policy(0).groups).not.toContain("xsession");
  await mgr.runInbound(req({ trusted: true }));
  expect(specs().length).toBe(2);
  expect(policy(1).groups).toContain("xsession");
  await mgr.runInbound(req({ trusted: false })); // withdrawn: reopened without
  expect(specs().length).toBe(3);
  expect(policy(2).groups).not.toContain("xsession");
});
