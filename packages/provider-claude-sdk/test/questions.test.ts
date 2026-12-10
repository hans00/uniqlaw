// AskUserQuestion through canUseTool: core gets the questions, and the answers go back as the tool's `answers`.
import { expect, test } from "bun:test";
import { DEFAULT_PERMISSIONS, silentLogger, type AgentEvent, type SessionSpec } from "@uniqlaw/core";
import { ClaudeSdkSession, agentQuestions } from "../src/session.ts";

test("AskUserQuestion becomes a question request; answerQuestions allows it with the answers", async () => {
  const spec = { sessionId: "s", cwd: "/tmp", instanceId: "t", env: {}, systemPrompt: { fragments: [] },
    profile: { name: "p", provider: "claude-sdk", permissions: DEFAULT_PERMISSIONS, options: {} } } as SessionSpec;
  const s = new ClaudeSdkSession(spec, {} as never, silentLogger);
  const input = { questions: [{ question: "Which DB?", header: "DB", multiSelect: false,
    options: [{ label: "Postgres", description: "server" }, { label: "SQLite", description: "" }] }] };
  const p = (s as unknown as { onCanUseTool: (t: string, i: unknown, o: unknown) => Promise<{ behavior: string; updatedInput?: unknown }> })
    .onCanUseTool("AskUserQuestion", input, { toolUseID: "tu1", suggestions: [] });
  const ev = (await s.events[Symbol.asyncIterator]().next()).value as AgentEvent;
  expect(ev).toMatchObject({ type: "permission_request", id: "tu1", kind: "question", title: "Which DB?",
    questions: [{ question: "Which DB?", header: "DB", options: [{ label: "Postgres", description: "server" }, { label: "SQLite" }] }] });
  await s.answerQuestions("tu1", { "Which DB?": "SQLite" });
  expect(await p).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which DB?": "SQLite" } } });
});

test("agentQuestions: undefined for input that isn't AskUserQuestion's shape", () => {
  expect(agentQuestions({})).toBeUndefined();
  expect(agentQuestions({ questions: [{ question: 1 }] })).toBeUndefined();
});
