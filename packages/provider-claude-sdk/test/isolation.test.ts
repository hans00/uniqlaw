// An inbound A2A session (the read-only default tool policy, native memory off as core decides) → Agent SDK query
// options: only the granted built-in tools, strict MCP, no settings sources and no extraArgs. The SDK's query() is mocked to capture the options.
import { expect, mock, test } from "bun:test";
import {
  DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, parsePermissionsFile, parseRules, resolvePermissions, silentLogger, toolPolicyOf,
  type PermissionPolicy, type SessionSpec,
} from "@uniqlaw/core";

const captured: Record<string, unknown>[] = [];
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  query: (a: { options: Record<string, unknown> }) => { captured.push(a.options); return (async function* () {})(); },
}));
const { ClaudeSdkSession } = await import("../src/session.ts");

const a2aPerms = () => resolvePermissions(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" });

type Hook = (input: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string } }>;
async function start(isolated: boolean, permissions?: PermissionPolicy) {
  const perms = permissions ?? (isolated ? a2aPerms() : { ...DEFAULT_PERMISSIONS, level: "strict" as const });
  const spec: SessionSpec = { sessionId: "s", cwd: "/home/op/project", instanceId: "t", env: {}, nativeMemory: !isolated,
    profile: { name: "main", provider: "claude-sdk", permissions: perms, options: {} },
    systemPrompt: { fragments: [{ id: "p", text: "PUBLIC PROMPT" }] }, ...(isolated ? { toolPolicy: toolPolicyOf(perms.rules)!, remote: true } : {}) };
  await new ClaudeSdkSession(spec, { extraArgs: { "add-dir": "/home/op" } } as never, silentLogger).start();
  return captured.at(-1)! as { tools?: string[]; settingSources: string[]; strictMcpConfig?: boolean; settings?: unknown; extraArgs?: unknown; systemPrompt: { append: string };
    permissionMode: string; allowDangerouslySkipPermissions?: boolean; hooks?: { PreToolUse?: { hooks: Hook[] }[] } };
}

test("A2A session: read-only tools, strictMcpConfig, memory off; no settings sources, no extraArgs", async () => {
  const o = await start(true);
  expect([...o.tools!].sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
  expect(o.settingSources).toEqual([]);
  expect(o.strictMcpConfig).toBe(true);
  expect(o.settings).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false });
  expect(o.extraArgs).toBeUndefined();
  expect(o.systemPrompt.append).toContain("PUBLIC PROMPT");
});

test("chat session keeps user settings sources and extraArgs", async () => {
  const o = await start(false);
  expect(o.settingSources).toEqual(["user", "project", "local"]);
  expect(o.tools).toBeUndefined();
  expect(o.strictMcpConfig).toBeUndefined();
  expect(o.extraArgs).toEqual({ "add-dir": "/home/op" });
});

test("permission mode comes from the level (docs §10.5): auto at moderate / unrestricted, default at strict / locked; never bypass", async () => {
  const mode = async (p: PermissionPolicy) => (await start(false, p)).permissionMode;
  expect(await mode(DEFAULT_PERMISSIONS)).toBe("auto");
  expect(await mode({ ...DEFAULT_PERMISSIONS, level: "strict" })).toBe("default");
  expect(await mode({ ...DEFAULT_PERMISSIONS, level: "locked" })).toBe("default");
  for (const action of ["allow", "deny"] as const) {
    const o = await start(false, { ...DEFAULT_PERMISSIONS, level: "unrestricted", rules: parseRules([{ rule: "*", action }]) });
    expect(o.permissionMode).toBe("auto");
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
  }
});

test("rules: a PreToolUse hook callback answers every tool call from them; no rules, no hook", async () => {
  const rules = parseRules([{ rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(git push *)", action: "default" }, { rule: "Mcp(github)", action: "allow" }]);
  const o = await start(false, { ...DEFAULT_PERMISSIONS, level: "unrestricted", rules });
  const hook = o.hooks!.PreToolUse![0]!.hooks[0]!;
  const call = (tool_name: string, tool_input: unknown) =>
    hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/op/project" }, "t", { signal: new AbortController().signal });
  expect((await call("Bash", { command: "rm -rf build" })).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("deny Bash(rm *)") });
  expect(await call("Bash", { command: "git status && git push origin main" })).toEqual({}); // default: Claude asks → canUseTool
  expect((await call("Bash", { command: "git push origin main && rm -rf build" })).hookSpecificOutput?.permissionDecision).toBe("deny");
  expect(await call("Bash", { command: "ls -la" })).toEqual({});
  expect((await call("mcp__github__create_issue", {})).hookSpecificOutput?.permissionDecision).toBe("allow");
  expect((await start(false, { ...DEFAULT_PERMISSIONS, level: "unrestricted", rules: [] })).hooks).toBeUndefined();
});
