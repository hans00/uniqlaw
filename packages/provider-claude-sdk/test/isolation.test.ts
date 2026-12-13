// An inbound A2A session (the read-only default tool policy, native memory off as core decides) → Agent SDK query
// options: only the granted built-in tools, strict MCP; the operator's settings sources and extraArgs stay, as for a
// chat. The SDK's query() is mocked to capture the options.
import { expect, mock, test } from "bun:test";
import { A2A_DEFAULT_TOOL_POLICY, DEFAULT_PERMISSIONS, silentLogger, type SessionSpec } from "@uniqlaw/core";

const captured: Record<string, unknown>[] = [];
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  query: (a: { options: Record<string, unknown> }) => { captured.push(a.options); return (async function* () {})(); },
}));
const { ClaudeSdkSession } = await import("../src/session.ts");

async function start(isolated: boolean) {
  const spec: SessionSpec = { sessionId: "s", cwd: "/home/op/project", instanceId: "t", env: {}, nativeMemory: !isolated,
    profile: { name: "main", provider: "claude-sdk", permissions: { ...DEFAULT_PERMISSIONS, level: "strict" }, options: {} },
    systemPrompt: { fragments: [{ id: "p", text: "PUBLIC PROMPT" }] }, ...(isolated ? { toolPolicy: A2A_DEFAULT_TOOL_POLICY } : {}) };
  await new ClaudeSdkSession(spec, { extraArgs: { "add-dir": "/home/op" } } as never, silentLogger).start();
  return captured.at(-1)! as { tools?: string[]; settingSources: string[]; strictMcpConfig?: boolean; settings?: unknown; extraArgs?: unknown; systemPrompt: { append: string } };
}

test("A2A session: read-only tools, strictMcpConfig, memory off; settings sources and extraArgs as for a chat", async () => {
  const o = await start(true);
  expect([...o.tools!].sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
  expect(o.settingSources).toEqual(["user", "project", "local"]);
  expect(o.strictMcpConfig).toBe(true);
  expect(o.settings).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false });
  expect(o.extraArgs).toEqual({ "add-dir": "/home/op" });
  expect(o.systemPrompt.append).toContain("PUBLIC PROMPT");
});

test("chat session keeps user settings sources and extraArgs", async () => {
  const o = await start(false);
  expect(o.settingSources).toEqual(["user", "project", "local"]);
  expect(o.tools).toBeUndefined();
  expect(o.strictMcpConfig).toBeUndefined();
  expect(o.extraArgs).toEqual({ "add-dir": "/home/op" });
});
