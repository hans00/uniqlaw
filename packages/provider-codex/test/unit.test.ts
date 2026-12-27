import { expect, test } from "bun:test";
import { DEFAULT_PERMISSIONS, parseRules, presetRules, silentLogger, type AgentEvent, type PermissionRule } from "@uniqlaw/core";
import {
  CodexProvider, CodexSession, CODEX_CAPABILITIES, codexHookDecision, codexHooks, credentialSetup, errorCode, extraDefaultPermissions, patchPaths, policyFor, processArgs, threadConfig, toolFromItem, withPathRules,
} from "../src/index.ts";
import type { AppServer } from "../src/rpc.ts";

const table = (rules: Pick<PermissionRule, "rule" | "action">[]) => [...presetRules("moderate"), ...parseRules(rules)];

test("policy mapping by level: the sandbox and the approval policy (docs §10.5 \"Levels and native modes\")", () => {
  expect(policyFor(DEFAULT_PERMISSIONS, "/w")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/w"], networkAccess: true } });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "locked" }, "/w")).toMatchObject({ sandbox: "read-only" });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "strict" }, "/w").sandboxPolicy).toMatchObject({ networkAccess: false });
  // `allow *` → "never": codex asks nothing, so nothing approved leaves the sandbox (an approved command would).
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "unrestricted", rules: table([{ rule: "*", action: "allow" }]) }, "/w"))
    .toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "locked", rules: table([{ rule: "*", action: "allow" }, { rule: "Bash(git push *)", action: "default" }]) }, "/w"))
    .toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, rules: table([{ rule: "*", action: "allow" }, { rule: "*", action: "default" }]) }, "/w").approvalPolicy).toBe("untrusted");
  expect(policyFor({ ...DEFAULT_PERMISSIONS, rules: table([{ rule: "Bash", action: "allow" }]) }, "/w").approvalPolicy).toBe("on-request");
  // moderate / unrestricted: codex's own "on-request" (what the sandbox allows runs unasked); strict / locked ask.
  const at = (level: "locked" | "strict" | "moderate" | "unrestricted", extra: object = {}, o: Parameters<typeof policyFor>[4] = {}) =>
    policyFor({ ...DEFAULT_PERMISSIONS, level, rules: presetRules(level), ...extra }, "/w", undefined, undefined, o).approvalPolicy;
  expect((["locked", "strict", "moderate", "unrestricted"] as const).map((l) => at(l))).toEqual(["untrusted", "untrusted", "on-request", "on-request"]);
  // A judge (shadow too) leaves the level's policy and sandbox: it reviews what codex still asks about.
  const judge = { provider: "x", mode: "enforce" as const, allowAbove: 0.9, timeoutMs: 1000, audit: false };
  expect((["locked", "strict", "moderate", "unrestricted"] as const).map((l) => at(l, { judge }))).toEqual(["untrusted", "untrusted", "on-request", "on-request"]);
  expect(at("moderate", { judge: { ...judge, mode: "shadow" as const } })).toBe("on-request");
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "moderate", rules: presetRules("moderate"), judge }, "/w").sandbox).toBe("workspace-write");
  // Somebody else is to decide: a `default` rule of the table, a remote caller (with a judge too).
  expect(at("moderate", { judge }, { remote: true })).toBe("untrusted");
  expect(at("unrestricted", { rules: [...presetRules("unrestricted"), ...table([{ rule: "Bash(git push *)", action: "default" }])] })).toBe("untrusted");
  expect(at("moderate", {}, { remote: true })).toBe("untrusted");
  // The profile's own setting is taken as is, at any level.
  expect(at("locked", {}, { approvalPolicy: "on-request" })).toBe("on-request");
  expect(at("moderate", {}, { approvalPolicy: "untrusted" })).toBe("untrusted");
  expect(at("moderate", { rules: table([{ rule: "*", action: "allow" }]) }, { approvalPolicy: "untrusted" })).toBe("untrusted");
  // ... but not for a remote caller's session: the profile's setting is left out, the rules and the level decide.
  expect(at("moderate", {}, { approvalPolicy: "on-request", remote: true })).toBe("untrusted");
  expect(at("unrestricted", {}, { approvalPolicy: "never", remote: true })).toBe("untrusted");
  expect(at("moderate", { rules: table([{ rule: "*", action: "allow" }]) }, { approvalPolicy: "on-request", remote: true })).toBe("never");
});

test("thread config disables cross-session features and wires the gateway", () => {
  const c = threadConfig({ url: "http://x/mcp/t" }, DEFAULT_PERMISSIONS) as any;
  expect(c.features).toMatchObject({ memories: false, agent_message_board: false, wake_on_agent_messages: false });
  expect(c.mcp_servers.uniqlaw).toEqual({ url: "http://x/mcp/t", default_tools_approval_mode: "approve" });
  expect((threadConfig(undefined, { rules: presetRules("strict") }) as any).web_search).toBe("disabled");
  expect((threadConfig(undefined, DEFAULT_PERMISSIONS) as any).web_search).toBeUndefined();
  expect(processArgs()).toContain("memories");
});

const A2A = { mode: "allow" as const, groups: ["web" as const, "files.read" as const] };

test("tool policy: the A2A default (web + files.read) gets no shell, sub-agents, plugins/apps or user MCP, and a read-only profile", () => {
  expect(CODEX_CAPABILITIES.toolPolicy).toBe(true);
  const policy = policyFor({ ...DEFAULT_PERMISSIONS, rules: table([{ rule: "*", action: "allow" }]) }, "/w", A2A);
  expect(policy.profile).toEqual({ id: "uniqlaw", config: {
    filesystem: { ":minimal": "read", ":project_roots": { ".": "read" } }, network: { enabled: true } } });
  const c = threadConfig({ url: "http://x/mcp/t" }, DEFAULT_PERMISSIONS, { toolPolicy: A2A, policy, userMcpServers: ["rea", "node_repl", "uniqlaw"] }) as any;
  expect(c.features).toMatchObject({ memories: false, shell_tool: false, multi_agent: false, multi_agent_v2: { disable_native_tools: true },
    plugins: false, apps: false, tool_suggest: false, computer_use: false, browser_use: false, image_generation: false, goals: false });
  expect(c.features.view_image).toBeUndefined();
  expect(c.mcp_servers).toEqual({ rea: { enabled: false }, node_repl: { enabled: false }, uniqlaw: { url: "http://x/mcp/t", default_tools_approval_mode: "approve" } });
  expect(c.web_search).toBeUndefined();
  expect(c.permissions).toEqual({ uniqlaw: policy.profile!.config });
  expect(c.default_permissions).toBe("uniqlaw");
});

test("tool policy: deny mode turns off only the denied groups' tools (and every MCP server but UniQlaw's)", () => {
  const tp = { mode: "deny" as const, groups: ["web" as const, "files.read" as const] };
  const policy = policyFor({ ...DEFAULT_PERMISSIONS, dirScope: ["/data"] }, "/w", tp);
  const c = threadConfig(undefined, DEFAULT_PERMISSIONS, { toolPolicy: tp, policy, userMcpServers: ["rea"] }) as any;
  expect(c.features.shell_tool).toBeUndefined();
  expect(c.features.multi_agent).toBeUndefined();
  expect(c.features.image_generation).toBeUndefined();
  expect(c.features).toMatchObject({ view_image: false, plugins: false, apps: false });
  expect(c.mcp_servers).toEqual({ rea: { enabled: false } });
  expect(c.web_search).toBe("disabled");
  // bash + files.write: the whole disk readable, the project, dirScope and tmp writable.
  expect(policy.profile!.config.filesystem).toEqual({ ":root": "read", ":project_roots": { ".": "write" }, "/data": "write", ":tmpdir": "write", ":slash_tmp": "write" });
});

test("tool policy: bash without files.write is a read-only shell; level still decides network and locked never writes", () => {
  const tp = { mode: "allow" as const, groups: ["bash" as const, "files.read" as const] };
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "strict" }, "/w", tp).profile!.config).toEqual({
    filesystem: { ":root": "read", ":project_roots": { ".": "read" } }, network: { enabled: false } });
  const c = threadConfig(undefined, DEFAULT_PERMISSIONS, { toolPolicy: tp }) as any;
  expect(c.features.shell_tool).toBeUndefined();
  expect(c.web_search).toBe("disabled");
  const all = { mode: "allow" as const, groups: ["bash" as const, "files.write" as const] };
  expect((policyFor({ ...DEFAULT_PERMISSIONS, level: "locked" }, "/w", all).profile!.config.filesystem as any)[":project_roots"]).toEqual({ ".": "read" });
  expect((policyFor({ ...DEFAULT_PERMISSIONS, level: "unrestricted" }, "/w", all).profile!.config.filesystem as any)[":root"]).toBe("write");
  // No policy: the legacy sandbox, no profile, no extra features.
  expect(policyFor(DEFAULT_PERMISSIONS, "/w").profile).toBeUndefined();
  expect(Object.keys((threadConfig(undefined, DEFAULT_PERMISSIONS) as any).features)).toEqual(["memories", "agent_message_board", "wake_on_agent_messages", "send_message_to_user_async"]);
});

test("tool policy with mcp: the user's own MCP servers, plugins and apps stay on", () => {
  const tp = { mode: "deny" as const, groups: ["bash" as const], mcp: true };
  const c = threadConfig(undefined, DEFAULT_PERMISSIONS, { toolPolicy: tp, userMcpServers: ["rea"] }) as any;
  expect(c.mcp_servers).toBeUndefined();
  expect(c.features.plugins).toBeUndefined();
  expect(c.features.apps).toBeUndefined();
  expect(c.features).toMatchObject({ shell_tool: false, computer_use: false });
});

test("web_search (model side, no hook): off only when a rule denies it", () => {
  expect((threadConfig(undefined, { rules: table([{ rule: "WebSearch", action: "default" }]) }) as any).web_search).toBeUndefined();
  expect((threadConfig(undefined, { rules: table([{ rule: "WebSearch", action: "deny" }]) }) as any).web_search).toBe("disabled");
  expect((threadConfig(undefined, { rules: table([{ rule: "WebSearch", action: "allow" }]) }) as any).web_search).toBeUndefined();
  expect((threadConfig(undefined, DEFAULT_PERMISSIONS, { hooks: codexHooks("x") }) as any).hooks).toEqual(codexHooks("x"));
});

test("PreToolUse hook: deny rules refuse, the rest (allow, default, no match) is left to codex's approvals and the core gate", () => {
  expect(CODEX_CAPABILITIES.liveRules).toBe(true);
  const rules = table([
    { rule: "Bash(rm *)", action: "deny" },
    { rule: "Bash(git push *)", action: "default" },
    { rule: "Bash(cat *)", action: "allow" },
    { rule: "Read(secret/**)", action: "deny" },
    { rule: "Read(secret/ok.png)", action: "default" },
    { rule: "Mcp(github)", action: "deny" },
    { rule: "Agent", action: "default" },
  ]);
  const h = { rules, cwd: "/w" };
  const d = (tool: string, input: Record<string, unknown>) => codexHookDecision(h, tool, input);
  expect(d("Bash", { command: "rm -rf x" })).toContain("deny Bash(rm *)");
  expect(d("Bash", { command: "ls && rm a" })).toContain("deny Bash(rm *)");
  expect(d("Bash", { command: "cat a && rm a" })).toContain("deny Bash(rm *)"); // an allowed part doesn't lift a denied one
  expect(d("Bash", { command: "echo hi" })).toBeUndefined();
  expect(d("Bash", { command: "git push origin" })).toBeUndefined();          // default: codex asks → the core gate (judge, operator)
  expect(d("Bash", { command: "cat a.txt" })).toBeUndefined();
  expect(d("view_image", { path: "secret/a.png" })).toContain("deny Read(secret/**)");
  expect(d("view_image", { path: "secret/ok.png" })).toBeUndefined();
  expect(d("apply_patch", { command: "*** Begin Patch\n*** Add File: /elsewhere/x\n+x\n*** End Patch\n" })).toContain("deny Edit(**)");
  expect(d("apply_patch", { command: "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch\n" })).toBeUndefined();
  expect(d("mcp__github__create_issue", {})).toContain("deny Mcp(github)");
  expect(d("mcp__linear__x", {})).toBeUndefined();
  expect(d("list_mcp_resources", { server: "github" })).toContain("deny Mcp(github)");
  expect(d("spawn_agent", { message: "hi" })).toBeUndefined();
  expect(d("wait_agent", {})).toBeUndefined();
  expect(d("exec", { code: "rm -rf x" })).toBeUndefined();                    // code-mode runner: its tools.* calls reach the hook one by one
  expect(d("write_stdin", { session_id: 1, chars: "" })).toBeUndefined();     // reading output
  // Typing into a running command: what it runs can't be read, so only whole-tool Bash rules apply.
  expect(codexHookDecision({ ...h, rules: table([{ rule: "Bash", action: "deny" }]) }, "write_stdin", { session_id: 1, chars: "rm x\n" })).toContain("deny Bash");
  expect(codexHookDecision({ ...h, rules: table([{ rule: "Bash(rm *)", action: "deny" }]) }, "write_stdin", { session_id: 1, chars: "rm x\n" })).toBeUndefined();
  expect(patchPaths("*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** Delete File: c\n*** End Patch")).toEqual(["a", "b", "c"]);
  // Under "never" (`allow *`) nobody is asked: what a `default` rule leaves to approval is refused with a note.
  const never = { rules: table([{ rule: "*", action: "allow" }, { rule: "Bash(git push *)", action: "default" }]), cwd: "/w", approvalPolicy: "never" as const };
  expect(codexHookDecision(never, "Bash", { command: "git push origin" })).toContain("can't be asked for here");
  expect(codexHookDecision(never, "Bash", { command: "git status" })).toBeUndefined();
});

const RULES = [
  { path: "/w/secret", dir: true, access: "none" as const },
  { path: "/w/notes.txt", dir: false, access: "none" as const },
  { path: "/w/ro", dir: true, access: "read" as const },
];

test("path rules without a tool policy: the level's legacy sandbox as a profile, plus deny / read entries", () => {
  expect(CODEX_CAPABILITIES.pathRules).toBe("sandbox");
  const entries = { "/w/secret": "deny", "/w/notes.txt": "deny", "/w/ro": "read" };
  const mod = policyFor({ ...DEFAULT_PERMISSIONS, dirScope: ["/data"] }, "/w", undefined, RULES);
  expect(mod.profile).toEqual({ id: "uniqlaw", config: {
    filesystem: { ":root": "read", ":project_roots": { ".": "write" }, "/data": "write", ":tmpdir": "write", ":slash_tmp": "write", ...entries },
    network: { enabled: true } } });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "strict" }, "/w", undefined, RULES).profile!.config.network).toEqual({ enabled: false });
  expect(policyFor({ ...DEFAULT_PERMISSIONS, level: "locked" }, "/w", undefined, RULES).profile!.config)
    .toEqual({ filesystem: { ":root": "read", ...entries }, network: { enabled: false } });
  // The profile goes into the thread config; no tool-policy features or MCP changes.
  const c = threadConfig(undefined, DEFAULT_PERMISSIONS, { policy: mod }) as any;
  expect(c.permissions).toEqual({ uniqlaw: mod.profile!.config });
  expect(c.default_permissions).toBe("uniqlaw");
  expect(Object.keys(c.features)).toEqual(["memories", "agent_message_board", "wake_on_agent_messages", "send_message_to_user_async"]);
  expect(c.mcp_servers).toBeUndefined();
  // No compiled entries (none or only `write` rules): the legacy sandbox as before.
  expect(policyFor(DEFAULT_PERMISSIONS, "/w", undefined, []).profile).toBeUndefined();
});

test("path rules: unrestricted's writable :root becomes read + the usual writable places (codex can't mask under a writable /)", () => {
  const p = policyFor({ ...DEFAULT_PERMISSIONS, level: "unrestricted", dirScope: ["/data"] }, "/w", undefined, RULES);
  const fs = p.profile!.config.filesystem as Record<string, unknown>;
  expect(fs).toMatchObject({ ":root": "read", ":project_roots": { ".": "write" }, "/data": "write", ":tmpdir": "write", ":slash_tmp": "write", "/w/secret": "deny" });
  expect(Object.values(fs).filter((v) => v === "write").length).toBeGreaterThanOrEqual(3); // + home when writable
  expect(p.profile!.config.network).toEqual({ enabled: true });
  expect(withPathRules({ filesystem: { ":root": "write" } }, RULES, ["/w"], "/nonexistent-home").filesystem).not.toHaveProperty("/nonexistent-home");
  // Without rules unrestricted keeps its root write (tool policy) or the legacy full access.
  const all = { mode: "allow" as const, groups: ["bash" as const, "files.write" as const] };
  expect((policyFor({ ...DEFAULT_PERMISSIONS, level: "unrestricted" }, "/w", all, []).profile!.config.filesystem as any)[":root"]).toBe("write");
});

test("path rules only narrow: a read entry never opens what a :minimal profile keeps closed", () => {
  const rules = [...RULES, { path: "/etc/x", dir: false, access: "read" as const }, { path: "/etc/y", dir: false, access: "none" as const }];
  const p = policyFor(DEFAULT_PERMISSIONS, "/w", A2A, rules);
  expect(p.profile!.config.filesystem).toEqual({ ":minimal": "read", ":project_roots": { ".": "read" },
    "/w/secret": "deny", "/w/notes.txt": "deny", "/w/ro": "read", "/etc/y": "deny" });
  // With a :root profile a read entry is safe anywhere (it can only take write away).
  const tp = { mode: "deny" as const, groups: ["web" as const] };
  expect((policyFor(DEFAULT_PERMISSIONS, "/w", tp, rules).profile!.config.filesystem as any)["/etc/x"]).toBe("read");
});

test("a session with a profile selects it each turn instead of a sandbox policy", async () => {
  const sent: any[] = [];
  const server = { exited: false, async request(method: string, params: any) { sent.push(params); return { turn: { id: "t" } }; } } as unknown as AppServer;
  const s = new CodexSession({ server, log: silentLogger, cwd: "/w", policy: policyFor(DEFAULT_PERMISSIONS, "/w", A2A), onClose: () => {} });
  s.threadId = "th";
  await s.send({ text: "hi", attachments: [] });
  expect(sent[0].permissions).toBe("uniqlaw");
  expect(sent[0].sandboxPolicy).toBeUndefined();
});

test("credential setup", async () => {
  process.env.UQ_TEST_KEY = "sk-test";
  const a = await credentialSetup({ kind: "openai-api-key", key: { env: "UQ_TEST_KEY" } });
  expect(a.env).toEqual({ UNIQLAW_OPENAI_API_KEY: "sk-test" });
  expect(a.modelProvider).toBe("uniqlaw");
  expect(a.configArgs[1]).toContain('env_key="UNIQLAW_OPENAI_API_KEY"');
  const z = await credentialSetup({ kind: "azure", endpoint: "https://r.openai.azure.com/", auth: { type: "api-key", key: { env: "UQ_TEST_KEY" } } });
  expect(z.configArgs[1]).toContain('base_url="https://r.openai.azure.com/openai"');
  expect(z.configArgs[1]).toContain('"api-version"=');
  expect((await credentialSetup({ kind: "provider-login", provider: "codex", home: "/h/codex" })).env).toEqual({ CODEX_HOME: "/h/codex" });
  await expect(credentialSetup({ kind: "aws", region: "us-east-1" })).rejects.toThrow(/not supported/);
  await expect(credentialSetup({ kind: "azure", endpoint: "e", auth: { type: "entra" } })).rejects.toThrow(/Entra/);
});

test("items and errors", () => {
  expect(toolFromItem({ type: "commandExecution", id: "i", command: "ls", cwd: "/w" })).toEqual({ name: "Bash", input: { command: "ls", cwd: "/w" } });
  expect(toolFromItem({ type: "mcpToolCall", server: "uniqlaw", tool: "notify", arguments: { a: 1 } })!.name).toBe("mcp__uniqlaw__notify");
  expect(toolFromItem({ type: "agentMessage" })).toBeUndefined();
  expect(errorCode({ message: "x", codexErrorInfo: "rateLimitExceeded", additionalDetails: null, misalignment: null })).toBe("rate_limit");
  expect(errorCode({ message: "x", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null })).toBe("usage_limit");
  expect(errorCode({ message: "boom", codexErrorInfo: null, additionalDetails: null, misalignment: null })).toBe("boom");
});

function fakeSession() {
  const sent: { method: string; params: any }[] = [];
  const responses: { id: unknown; result: unknown }[] = [];
  let failSteer = false;
  const server = {
    exited: false,
    async request(method: string, params: any) {
      sent.push({ method, params });
      if (method === "turn/steer" && failSteer) { const { RpcError } = await import("../src/rpc.ts"); throw new RpcError(method, -32600, "no active turn to steer"); }
      if (method === "turn/start") return { turn: { id: `turn-${sent.length}` } };
      return {};
    },
    respond(id: unknown, result: unknown) { responses.push({ id, result }); },
    respondError() {},
  } as unknown as AppServer;
  const s = new CodexSession({ server, log: silentLogger, cwd: "/w", model: "m1", effort: "low", policy: policyFor(DEFAULT_PERMISSIONS, "/w"), onClose: () => {} });
  s.threadId = "th";
  const events: AgentEvent[] = [];
  void (async () => { for await (const e of s.events) events.push(e); })();
  return { s, sent, responses, events, setFailSteer: (v: boolean) => (failSteer = v) };
}

test("session maps notifications to AgentEvents and sends full settings each turn", async () => {
  const { s, sent, events } = fakeSession();
  await s.send({ text: "hi", attachments: [{ kind: "image", path: "/a.png" }] });
  expect(sent[0]!.params).toMatchObject({ threadId: "th", model: "m1", effort: "low", approvalPolicy: "on-request", input: [{ type: "text", text: "hi" }, { type: "localImage", path: "/a.png" }] });
  s.onNotification("turn/started", { threadId: "th", turn: { id: "t1" } });
  s.onNotification("item/agentMessage/delta", { threadId: "th", itemId: "m", delta: "PO" });
  s.onNotification("item/started", { threadId: "th", item: { type: "commandExecution", id: "c", command: "ls" } });
  s.onNotification("item/completed", { threadId: "th", item: { type: "commandExecution", id: "c", status: "completed", exitCode: 0 } });
  s.onNotification("item/completed", { threadId: "th", item: { type: "agentMessage", id: "m", text: "PONG" } });
  s.onNotification("thread/tokenUsage/updated", { threadId: "th", tokenUsage: { last: { inputTokens: 5, outputTokens: 2 } } });
  s.onNotification("turn/completed", { threadId: "th", turn: { id: "t1", status: "completed", error: null } });
  await Bun.sleep(5);
  expect(events.map((e) => e.type)).toEqual(["turn_start", "text", "tool_start", "tool_end", "text", "turn_end"]);
  expect(events.at(-1)).toMatchObject({ reason: "done", usage: { inputTokens: 5, outputTokens: 2 } });
  await s.setModel("m2");
  await s.send({ text: "again", attachments: [] });
  expect(sent.at(-1)!.params.model).toBe("m2");
});

test("a command's tool_end carries its output excerpt (the approval judge's trace), else the status", async () => {
  const { s, events } = fakeSession();
  s.onNotification("turn/started", { threadId: "th", turn: { id: "t1" } });
  s.onNotification("item/started", { threadId: "th", item: { type: "commandExecution", id: "c", command: "df -h" } });
  s.onNotification("item/completed", { threadId: "th", item: { type: "commandExecution", id: "c", status: "completed", exitCode: 0, aggregatedOutput: "/dev/sda1 30G 30G 0 100% /" } });
  s.onNotification("item/started", { threadId: "th", item: { type: "commandExecution", id: "d", command: "true" } });
  s.onNotification("item/completed", { threadId: "th", item: { type: "commandExecution", id: "d", status: "completed", exitCode: 0, aggregatedOutput: "" } });
  await Bun.sleep(5);
  const ends = events.filter((e) => e.type === "tool_end") as Extract<AgentEvent, { type: "tool_end" }>[];
  expect(ends.map((e) => e.summary)).toEqual(["/dev/sda1 30G 30G 0 100% /", "completed"]);
});

test("a file-change approval carries the item's changes (paths, kind, diff), the legacy one its fileChanges", async () => {
  const { s, events } = fakeSession();
  s.onNotification("turn/started", { threadId: "th", turn: { id: "t1" } });
  s.onNotification("item/started", { threadId: "th", item: { type: "fileChange", id: "fc", status: "inProgress", changes: [
    { path: "/w/reports/plan.md", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-v1.0\n+v1.1" }, { path: "/w/new.md", kind: { type: "add" }, diff: "hi" }] } });
  s.onServerRequest("item/fileChange/requestApproval", { threadId: "th", turnId: "t1", itemId: "fc", startedAtMs: 0 }, 7);
  s.onServerRequest("applyPatchApproval", { conversationId: "th", callId: "c", fileChanges: { "/w/x": { type: "delete", content: "old" } }, reason: null, grantRoot: null }, 8);
  await Bun.sleep(1);
  const prs = events.filter((e) => e.type === "permission_request") as Extract<AgentEvent, { type: "permission_request" }>[];
  expect(prs[0]!.input).toEqual({ changes: [{ path: "/w/reports/plan.md", kind: "update", diff: "@@ -1 +1 @@\n-v1.0\n+v1.1" }, { path: "/w/new.md", kind: "add", diff: "hi" }], reason: undefined, grantRoot: undefined });
  expect(prs[1]!.input).toMatchObject({ changes: [{ path: "/w/x", kind: "delete", diff: "old" }] });
  const { describeTargets, SessionLedger } = await import("@uniqlaw/core");
  const t = await describeTargets("Edit", prs[0]!.input, { cwd: "/w", ledger: new SessionLedger(Date.now()) });
  expect(t.targets.map((x) => [x.id, x.effect])).toEqual([["/w/reports/plan.md", "modify"], ["/w/new.md", "create"]]);
});

test("unsolicited turn, approvals, steer fallback", async () => {
  const { s, sent, responses, events, setFailSteer } = fakeSession();
  s.onNotification("turn/started", { threadId: "th", turn: { id: "bg" } });
  await Bun.sleep(1);
  expect(events.slice(0, 2).map((e) => e.type)).toEqual(["unsolicited_turn", "turn_start"]);
  s.onServerRequest("item/commandExecution/requestApproval", { threadId: "th", command: "touch x" }, 42);
  await Bun.sleep(1);
  const pr = events.find((e) => e.type === "permission_request") as Extract<AgentEvent, { type: "permission_request" }>;
  expect(pr).toMatchObject({ tool: "Bash", title: "Run: touch x" });
  await s.respondPermission(pr.id, { behavior: "deny" });
  expect(responses[0]).toEqual({ id: 42, result: { decision: "decline" } });
  // active turn "bg" → steer; failure -32600 → falls back to turn/start
  setFailSteer(true);
  await s.steer({ text: "more", attachments: [] });
  expect(sent.map((x) => x.method)).toEqual(["turn/steer", "turn/start"]);
  s.onNotification("turn/completed", { threadId: "th", turn: { id: "bg", status: "failed", error: { message: "x", codexErrorInfo: "rateLimitExceeded" } } });
  await Bun.sleep(1);
  expect(events.find((e) => e.type === "turn_end")).toMatchObject({ reason: "error", error: "rate_limit" });
});

test("request_user_input with options: a question request, answered by question id; secret or open questions stay typed input", async () => {
  const { s, responses, events } = fakeSession();
  s.onServerRequest("item/tool/requestUserInput", { threadId: "th", turnId: "t", itemId: "i", isBlocking: true, autoResolutionMs: null, questions: [
    { id: "lang", header: "Language", question: "Which language?", isOther: true, isSecret: false, options: [{ label: "Rust", description: "fast" }, { label: "Go", description: "" }] },
  ] }, 9);
  await Bun.sleep(5);
  const ev = events.find((e) => e.type === "permission_request") as Extract<AgentEvent, { type: "permission_request" }>;
  expect(ev).toMatchObject({ kind: "question", questions: [{ question: "Which language?", header: "Language", options: [{ label: "Rust", description: "fast" }, { label: "Go" }] }] });
  await s.answerQuestions(ev.id, { "Which language?": "Zig" });
  expect(responses.at(-1)).toEqual({ id: 9, result: { answers: { lang: { answers: ["Zig"] } } } });

  s.onServerRequest("item/tool/requestUserInput", { threadId: "th", questions: [{ id: "q2", header: "Q", question: "Pick", isOther: false, isSecret: false, options: [{ label: "A", description: "" }] }] }, 10);
  await Bun.sleep(5);
  const ev2 = events.filter((e) => e.type === "permission_request").at(-1)!;
  await s.respondPermission(ev2.id as string, { behavior: "deny", message: "talk instead" });
  expect(responses.at(-1)).toEqual({ id: 10, result: { answers: { q2: { answers: ["talk instead"] } } } });

  s.onServerRequest("item/tool/requestUserInput", { threadId: "th", questions: [{ id: "pw", header: "Key", question: "API key?", isOther: true, isSecret: true, options: null }] }, 11);
  await Bun.sleep(5);
  expect(events.at(-1)).toMatchObject({ type: "input_request", kind: "elicitation" });
});

test("a permissions profile is the thread config's default_permissions, at every level; no profile, no default", () => {
  // codex loads the thread's config again without thread/start's `permissions` (mcpServerStatus/list): profiles with
  // no `default_permissions` are an error there (0.179 / 0.180, default-permissions.e2e.test.ts).
  const tp = { mode: "deny" as const, groups: ["web" as const] };
  for (const level of ["locked", "strict", "moderate", "unrestricted"] as const) {
    const p = { ...DEFAULT_PERMISSIONS, level };
    const policy = policyFor(p, "/w", tp);
    const c = threadConfig(undefined, p, { toolPolicy: tp, policy }) as any;
    expect(Object.keys(c.permissions)).toEqual([c.default_permissions]);
    expect(c.default_permissions).toBe(policy.profile!.id);
  }
  // moderate stays workspace-write on the project, never read-only.
  const mod = policyFor(DEFAULT_PERMISSIONS, "/w", tp).profile!.config as any;
  expect(mod.filesystem[":project_roots"]).toEqual({ ".": "write" });
  expect(mod.network).toEqual({ enabled: true });
  // The legacy sandbox (no tool policy, no path rules): no profile, so nothing to name.
  const legacy = threadConfig(undefined, DEFAULT_PERMISSIONS, { policy: policyFor(DEFAULT_PERMISSIONS, "/w") }) as any;
  expect(legacy.permissions).toBeUndefined();
  expect("default_permissions" in legacy).toBe(false);
});

test("extraArgs: a default_permissions override is found in every way `-c` is written", () => {
  expect(extraDefaultPermissions([])).toBeUndefined();
  expect(extraDefaultPermissions(["-c", "model=\"x\"", "--enable", "foo"])).toBeUndefined();
  expect(extraDefaultPermissions(["-c", 'default_permissions=":read-only"'])).toBe(":read-only");
  expect(extraDefaultPermissions(["--config", "default_permissions = ':workspace'"])).toBe(":workspace");
  expect(extraDefaultPermissions(["--config=default_permissions=mine"])).toBe("mine");
  expect(extraDefaultPermissions(["-cdefault_permissions=\"a\""])).toBe("a");
  // The last one is the one codex takes; other keys are not it.
  expect(extraDefaultPermissions(["-c", "default_permissions=a", "-c", "default_permissions=b"])).toBe("b");
  expect(extraDefaultPermissions(["-c", "permissions.x.network.enabled=true", "-c", "default_permissions_x=1"])).toBeUndefined();
});

test("startup: a default_permissions override in extraArgs is a warning, once; none without it", () => {
  const warned = (extraArgs: string[]) => {
    const out: string[] = [];
    const log = { ...silentLogger, warn: (m: string) => { out.push(m); } };
    new CodexProvider({ codexPath: "codex", extraArgs, idleKillMs: 1000 }, { log: log as typeof silentLogger });
    return out;
  };
  expect(warned([])).toEqual([]);
  expect(warned(["-c", "model=\"x\""])).toEqual([]);
  const w = warned(["-c", 'default_permissions=":read-only"']);
  expect(w).toHaveLength(1);
  expect(w[0]).toContain('default_permissions = ":read-only"');
  expect(w[0]).toContain("plugins.codex.extraArgs");
});
