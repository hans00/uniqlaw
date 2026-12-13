import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Api, type FauxResponseFactory, type Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, parseRules, presetRules, sessionPathRules, silentLogger, toolPolicyOf,
  type AgentEvent, type AgentSession, type Credential, type PermissionPolicy, type RuleAction, type SessionSpec,
} from "@uniqlaw/core";
import { startTestGateway } from "@uniqlaw/testkit";
import { PiProvider, classifyError, decide } from "../src/index.ts";
import { pathFilterResult, policyBlock, policyExcludedTools } from "../src/policy.ts";
import { ImageBudgeter, withImageLimit } from "../src/limits.ts";

const ROOT = join(import.meta.dir, "..", ".work", "unit");
const CWD = join(ROOT, "cwd");
const opened: AgentSession[] = [];
// Default = inherit the user's pi agent dir (PI_CODING_AGENT_DIR or ~/.pi/agent): point it at a
// throwaway dir so tests never touch the real ~/.pi/agent.
const USER_AGENT_DIR = join(ROOT, "user-pi-agent");
process.env.PI_CODING_AGENT_DIR = USER_AGENT_DIR;
afterEach(async () => { for (const s of opened.splice(0)) await s.close(); process.env.PI_CODING_AGENT_DIR = USER_AGENT_DIR; });
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(CWD, { recursive: true });

type Rules = { rule: string; action: RuleAction }[];
type PolicyInput = Partial<Omit<PermissionPolicy, "rules">> & { rules?: Rules };
/** A session's permissions as core resolves them: the level's preset, then the table rules. */
const policy = (p: PolicyInput = {}): PermissionPolicy => {
  const level = p.level ?? DEFAULT_PERMISSIONS.level;
  return { ...DEFAULT_PERMISSIONS, ...p, level, rules: [...presetRules(level), ...parseRules(p.rules ?? [])] };
};
/** The inbound A2A default (permissions.json as `uniqlaw init` writes it), as core derives its tool policy. */
const A2A_DEFAULT_TOOL_POLICY = toolPolicyOf(parseRules(DEFAULT_PERMISSIONS_FILE.rules))!;

function harness(steps: FauxResponseFactory | FauxResponseFactory[]) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-a" }, { id: "faux-b" }], tokensPerSecond: 2000 });
  const list = Array.isArray(steps) ? steps : [steps];
  faux.setResponses(list);
  const runtimes: ModelRuntime[] = [];
  const provider = new PiProvider({ allowModelNetwork: false }, {
    log: silentLogger, stateDir: join(ROOT, "state"),
    configureRuntime: (rt) => { rt.registerNativeProvider(faux.provider); runtimes.push(rt); },
  });
  const open = async (extra: Partial<SessionSpec> & { permissions?: PolicyInput; options?: Record<string, unknown>; credential?: Credential; model?: string } = {}) => {
    const { permissions, options, credential, model, ...rest } = extra;
    const perms = policy(permissions);
    // As core does: the tool policy is what the rules turn off entirely (unless a test gives its own).
    const toolPolicy = rest.toolPolicy ?? toolPolicyOf(perms.rules);
    const s = await provider.open({
      sessionId: `s-${Math.random().toString(36).slice(2, 8)}`, cwd: CWD, instanceId: "unit", env: {}, systemPrompt: { fragments: [{ id: "f", text: "FRAGMENT_7731" }] },
      profile: { name: "p", provider: "pi", model: model ?? "faux/faux-a", permissions: perms, options: options ?? {}, credentialResolved: credential },
      ...rest, ...(toolPolicy ? { toolPolicy } : {}),
    });
    opened.push(s);
    const events: AgentEvent[] = [];
    void (async () => { for await (const e of s.events) events.push(e); })();
    const until = async (pred: (e: AgentEvent) => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      for (;;) { const hit = events.find(pred); if (hit) return hit; if (Date.now() > end) throw new Error(`timeout; got ${events.map((e) => e.type)}`); await Bun.sleep(10); }
    };
    return { s, events, until };
  };
  return { faux, provider, open, runtimes };
}

const userText = (ctx: Parameters<FauxResponseFactory>[0]) => JSON.stringify(ctx.messages);
const lastToolResult = (ctx: Parameters<FauxResponseFactory>[0]) => [...(ctx.messages as unknown as { role: string; isError?: boolean; content: { text?: string }[] }[])].reverse().find((m) => m.role === "toolResult");

describe("policy", () => {
  test("decide: the last matching rule; default / no match asks for what pi would ask about", () => {
    const d = (p: PolicyInput, tool: string, input: unknown = {}, bus = false) => decide(policy(p), tool, input, CWD, bus);
    expect(d({}, "bash", { command: "ls" })).toEqual({ action: "ask" });
    expect(d({}, "read", { path: "a.txt" })).toEqual({ action: "allow" });
    expect(d({ rules: [{ rule: "Bash", action: "allow" }] }, "bash", { command: "ls" })).toEqual({ action: "allow" });
    // Command rules: the last match wins, compound commands are split.
    const rm = { rules: [{ rule: "*", action: "allow" as const }, { rule: "Bash(rm *)", action: "deny" as const }] };
    expect(d(rm, "bash", { command: "echo hi" })).toEqual({ action: "allow" });
    expect(d(rm, "bash", { command: "echo hi && rm -rf x" })).toMatchObject({ action: "deny", reason: expect.stringContaining("deny Bash(rm *)") });
    // A default rule after an allow / deny hands the request back to the gate (the operator through core).
    expect(d({ rules: [{ rule: "*", action: "allow" }, { rule: "Bash(git push *)", action: "default" }] }, "bash", { command: "git push origin" }).action).toBe("ask");
    expect(d({ rules: [{ rule: "*", action: "deny" }, { rule: "Bash", action: "deny" }, { rule: "Bash(git status *)", action: "default" }] }, "bash", { command: "git status" }).action).toBe("ask");
    expect(d({ rules: [{ rule: "*", action: "deny" }, { rule: "Bash(git status *)", action: "default" }] }, "bash", { command: "git push" }).action).toBe("deny");
    // Reads: a Read deny with an exception; read-only tools never ask on their own.
    const vault = { rules: [{ rule: "Read(.uniqlaw/**)", action: "deny" as const }, { rule: "Read(.uniqlaw/settings.json)", action: "default" as const }] };
    expect(d(vault, "read", { path: ".uniqlaw/gateway.json" }).action).toBe("deny");
    expect(d(vault, "read", { path: ".uniqlaw/settings.json" }).action).toBe("allow");
    expect(d(vault, "grep", { pattern: "x" }).action).toBe("allow"); // no path = the cwd: results are filtered
    expect(d(vault, "grep", { pattern: "x", path: ".uniqlaw" }).action).toBe("deny");
    expect(d({ rules: [{ rule: "*", action: "deny" }] }, "read", { path: "a.txt" }).action).toBe("deny");
    // The moderate preset: writes outside the workspace are refused, inside them no rule decides (the gate asks).
    expect(d({}, "write", { path: "/etc/x", content: "" }).action).toBe("deny");
    expect(d({}, "write", { path: "in.txt", content: "" }).action).toBe("ask");
    expect(d({ rules: [{ rule: "Edit", action: "allow" }] }, "write", { path: "in.txt", content: "" }).action).toBe("allow");
    expect(d({ level: "locked" }, "write", { path: "in.txt" }).action).toBe("deny");
    expect(d({ rules: [{ rule: "*", action: "deny" }] }, "bash", { command: "ls" }).action).toBe("deny");
    expect(d({ rules: [{ rule: "*", action: "allow" }] }, "bash", { command: "ls" })).toEqual({ action: "allow" });
    // MCP rules by server / tool; UniQlaw's own tools never ask unless a rule says so (a deny rule refuses them).
    expect(d({ rules: [{ rule: "*", action: "allow" }, { rule: "Mcp(evil)", action: "deny" }] }, "mcp__evil__x").action).toBe("deny");
    expect(d({ rules: [{ rule: "Bash", action: "deny" }] }, "mcp__uniqlaw__notify", {}, true)).toEqual({ action: "allow" });
    expect(d({ rules: [{ rule: "UniQlaw(cron)", action: "deny" }] }, "cron_save", {}, true).action).toBe("deny");
    // Background jobs act only on what this session's gated bash calls started.
    expect(d({}, "bash_output", { job_id: "1" })).toEqual({ action: "allow" });
    expect(d({ rules: [{ rule: "*", action: "deny" }, { rule: "Bash(rm *)", action: "deny" }] }, "bash_kill", { job_id: "1" })).toEqual({ action: "allow" });
  });
  test("whole tools the rules turn off are excluded (the level's preset too)", () => {
    expect(policyExcludedTools(toolPolicyOf(presetRules("locked"))).sort()).toEqual(["bash", "bash_kill", "bash_output", "edit", "write"]);
    expect(policyExcludedTools(toolPolicyOf(presetRules("strict"))).sort()).toEqual(["bash", "bash_kill", "bash_output"]);
    expect(policyExcludedTools(toolPolicyOf(presetRules("moderate")))).toEqual([]);
  });
  test("search results: lines under a Read deny dropped, exceptions and default rules kept", () => {
    const p = policy({ rules: [{ rule: "Read(vault/**)", action: "deny" }, { rule: "Read(vault/ok.txt)", action: "default" }, { rule: "Read(dflt.txt)", action: "default" }] });
    const out = pathFilterResult(p, "grep", { pattern: "T" }, "vault/a.txt:1: T\nvault/ok.txt:2: T\ndflt.txt:3: T\nb.txt:4: T", CWD);
    expect(out).toBe("vault/ok.txt:2: T\ndflt.txt:3: T\nb.txt:4: T");
    expect(pathFilterResult(p, "find", { pattern: "*", path: "vault" }, "a.txt\nok.txt", CWD)).toBe("ok.txt");
    expect(pathFilterResult(p, "read", { path: "b.txt" }, "x", CWD)).toBeUndefined();
  });
  test("classifyError", () => {
    expect(classifyError("429 Too Many Requests")).toBe("rate_limit");
    expect(classifyError("Resource exhausted: quota")).toBe("rate_limit");
    expect(classifyError("401 Unauthorized: invalid api key")).toBe("auth");
    expect(classifyError("boom")).toBe("boom");
  });
});

describe("tool policy (SessionSpec.toolPolicy)", () => {
  test("A2A default: read tools stay, bash/edit/write go; unknown and foreign MCP tools refused; no path rules of its own", () => {
    expect(policyExcludedTools(A2A_DEFAULT_TOOL_POLICY).sort()).toEqual(["bash", "bash_kill", "bash_output", "edit", "write"]);
    expect(policyExcludedTools(undefined)).toEqual([]);
    expect(policyBlock(A2A_DEFAULT_TOOL_POLICY, "read")).toBeUndefined(); // any path, .uniqlaw included
    expect(policyBlock(A2A_DEFAULT_TOOL_POLICY, "write")).toContain("not allowed");
    expect(policyBlock(A2A_DEFAULT_TOOL_POLICY, "some_extension_tool")).toContain("not allowed");
    expect(policyBlock({ mode: "deny", groups: ["bash"] }, "some_extension_tool")).toBeUndefined();
    expect(policyBlock({ mode: "deny", groups: ["bash"] }, "mcp__gmail__send")).toContain("not allowed");
    expect(policyBlock({ mode: "deny", groups: ["bash"], mcp: true }, "mcp__gmail__send")).toBeUndefined(); // the user's MCP servers kept
    expect(policyBlock(undefined, "write")).toBeUndefined(); // no policy: as before
  });
});

describe("PiProvider (faux model, real harness)", () => {
  test("system prompt fragments, token streaming, usage, inherits the user's agent dir", async () => {
    let sys = "";
    const { open } = harness((ctx) => { sys = userText(ctx); return fauxAssistantMessage("hello there"); });
    const { s, events, until } = await open();
    await s.send({ text: "hi", attachments: [] });
    const end = await until((e) => e.type === "turn_end");
    expect(end).toMatchObject({ reason: "done" });
    expect(sys).toContain("FRAGMENT_7731");
    expect(events.filter((e) => e.type === "text" && e.delta).length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === "text" && e.final === "hello there")).toBe(true);
    // pi's usage.input excludes cached prompt tokens (like Anthropic's input_tokens); since pi 1.8 the faux
    // provider counts the whole prompt as a cache write, so input is 0 and output carries the signal.
    const usage = (end as Extract<AgentEvent, { type: "turn_end" }>).usage;
    expect(usage?.inputTokens).toBeNumber();
    expect(usage?.outputTokens).toBeGreaterThan(0);
    expect(process.env.PI_CODING_AGENT_DIR).toBe(USER_AGENT_DIR);
  });

  test("isolate:true uses a UniQlaw-private agent dir; mixing dirs in one daemon is refused", async () => {
    const { open } = harness(() => fauxAssistantMessage("ok"));
    await open({ options: { isolate: true } });
    expect(process.env.PI_CODING_AGENT_DIR).toBe(join(ROOT, "state", "pi-agent", "unit"));
    await expect(open()).rejects.toThrow(/share one agent dir/);
  });

  test("permission: ask → allow runs the tool; deny blocks it with the operator's reason", async () => {
    const f1 = join(CWD, "allowed.txt"), f2 = join(CWD, "denied.txt");
    const script = (file: string): FauxResponseFactory[] => [
      () => fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${file}` })], { stopReason: "toolUse" }),
      (ctx) => fauxAssistantMessage(lastToolResult(ctx)?.isError ? `BLOCKED ${lastToolResult(ctx)!.content.map((c) => c.text).join("")}` : "DONE"),
    ];
    const { open, faux } = harness(script(f1));
    const a = await open();
    await a.s.send({ text: "go", attachments: [] });
    const p = await a.until((e) => e.type === "permission_request");
    expect(p).toMatchObject({ tool: "bash", title: `bash: touch ${f1}` });
    await a.s.respondPermission!((p as { id: string }).id, { behavior: "allow" });
    await a.until((e) => e.type === "turn_end");
    expect(existsSync(f1)).toBe(true);

    faux.setResponses(script(f2));
    const b = await open();
    await b.s.send({ text: "go", attachments: [] });
    const p2 = await b.until((e) => e.type === "permission_request");
    await b.s.respondPermission!((p2 as { id: string }).id, { behavior: "deny", message: "nope from operator" });
    await b.until((e) => e.type === "turn_end");
    expect(existsSync(f2)).toBe(false);
    expect(b.events.some((e) => e.type === "text" && e.final?.includes("BLOCKED") && e.final.includes("nope from operator"))).toBe(true);
  });

  test("tool policy: a tool the channel doesn't grant is blocked without asking, even under auto-allow; reads are not", async () => {
    mkdirSync(join(CWD, ".uniqlaw"), { recursive: true });
    writeFileSync(join(CWD, ".uniqlaw", "notes.txt"), "STATE-99");
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("read", { path: ".uniqlaw/notes.txt" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("some_extension_tool", {})], { stopReason: "toolUse" }),
      (ctx) => fauxAssistantMessage(`DONE ${lastToolResult(ctx)?.isError ? "ERR" : "OK"}`),
    ];
    const results: string[] = [];
    const { open } = harness(steps.map((f): FauxResponseFactory => (ctx, ...rest) => { const r = lastToolResult(ctx); if (r) results.push(`${r.isError ? "ERR" : "OK"}:${r.content.map((c) => c.text).join("")}`); return f(ctx, ...rest); }));
    const a = await open({ toolPolicy: A2A_DEFAULT_TOOL_POLICY, permissions: { timeoutSec: 5, rules: [{ rule: "*", action: "allow" }] } });
    await a.s.send({ text: "go", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    expect(a.events.some((e) => e.type === "permission_request")).toBe(false);
    expect(results[0]).toContain("STATE-99"); // UniQlaw adds no path rules of its own
    expect(results[1]).toMatch(/^ERR:/);
  });

  // "vault", not .uniqlaw: this repo's .gitignore hides .uniqlaw from ripgrep anyway.
  test("path rules: closed paths refused (writes need write), grep / find results inside them dropped; exceptions stay", async () => {
    mkdirSync(join(CWD, "vault", "logs"), { recursive: true });
    writeFileSync(join(CWD, "vault", "gateway.json"), "TOKEN-77");
    writeFileSync(join(CWD, "vault", "settings.json"), "TOKEN-settings");
    writeFileSync(join(CWD, "vault", "logs", "x.txt"), "TOKEN-log");
    const table: Rules = [
      { rule: "Read(vault/**)", action: "deny" }, { rule: "Edit(vault/**)", action: "deny" },
      { rule: "Read(vault/settings.json)", action: "default" }, { rule: "Edit(vault/settings.json)", action: "default" },
      { rule: "Read(vault/logs/**)", action: "default" },
    ];
    const rules = sessionPathRules(parseRules(table), CWD)!;
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("read", { path: "vault/gateway.json" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("read", { path: "vault/settings.json" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("write", { path: "vault/logs/x.txt", content: "y" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("grep", { pattern: "TOKEN", path: "." })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("find", { pattern: "*.json" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("DONE"),
    ];
    const results: string[] = [];
    const { open } = harness(steps.map((f): FauxResponseFactory => (ctx, ...rest) => { const r = lastToolResult(ctx); if (r) results.push(`${r.isError ? "ERR" : "OK"}:${r.content.map((c) => c.text).join("")}`); return f(ctx, ...rest); }));
    // No bash, so pi turns grep / find / ls on.
    const a = await open({ pathRules: rules, toolPolicy: { mode: "deny", groups: ["bash"] }, permissions: { level: "unrestricted", timeoutSec: 5, rules: [{ rule: "*", action: "allow" }, ...table] } });
    await a.s.send({ text: "go", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    expect(results[0]).toMatch(/^ERR:.*not accessible/);
    expect(results[1]).toContain("TOKEN-settings");
    expect(results[2]).toMatch(/^ERR:.*read-only/);
    expect(results[3]).toContain("TOKEN-settings");
    expect(results[3]).toContain("TOKEN-log");
    expect(results[3]).not.toContain("TOKEN-77");
    expect(results[4]).toContain("settings.json");
    expect(results[4]).not.toContain("gateway.json");
  });

  test("rule table live (allow *): deny Bash(rm *) blocks, other bash runs unasked, default Bash(git push *) asks", async () => {
    const victim = join(CWD, "victim.txt");
    writeFileSync(victim, "x");
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo RAN-OK" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("bash", { command: `echo a && rm -f ${victim}` })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "git push origin main" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("DONE"),
    ];
    const results: string[] = [];
    const { open } = harness(steps.map((f): FauxResponseFactory => (ctx, ...rest) => { const r = lastToolResult(ctx); if (r) results.push(`${r.isError ? "ERR" : "OK"}:${r.content.map((c) => c.text).join("")}`); return f(ctx, ...rest); }));
    const a = await open({ options: { bashBackground: false }, permissions: { rules: [{ rule: "*", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(git push *)", action: "default" }] } });
    await a.s.send({ text: "go", attachments: [] });
    const p = await a.until((e) => e.type === "permission_request");
    expect(p).toMatchObject({ tool: "bash", input: { command: "git push origin main" } });
    await a.s.respondPermission!((p as { id: string }).id, { behavior: "deny", message: "no push" });
    await a.until((e) => e.type === "turn_end");
    expect(a.events.filter((e) => e.type === "permission_request")).toHaveLength(1);
    expect(results[0]).toContain("RAN-OK");
    expect(results[1]).toMatch(/^ERR:.*deny Bash\(rm \*\)/);
    expect(existsSync(victim)).toBe(true);
    expect(results[2]).toMatch(/^ERR:.*no push/);
  });

  test("tool policy without bash: grep / find / ls are there in its place", async () => {
    writeFileSync(join(CWD, "visible.txt"), "FINDME-pub");
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("grep", { pattern: "FINDME", path: "." })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("find", { pattern: "*.txt" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("DONE"),
    ];
    const results: string[] = [];
    const { open } = harness(steps.map((f): FauxResponseFactory => (ctx, ...rest) => { const r = lastToolResult(ctx); if (r) results.push(r.content.map((c) => c.text).join("")); return f(ctx, ...rest); }));
    const a = await open({ toolPolicy: A2A_DEFAULT_TOOL_POLICY, permissions: { timeoutSec: 5, rules: [{ rule: "*", action: "allow" }] } });
    await a.s.send({ text: "go", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    expect(results).toHaveLength(3);
    for (const r of results) expect(r).toContain("visible.txt");
  });

  test("timeoutSec 0: the permission waits for the operator indefinitely", async () => {
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo x" })], { stopReason: "toolUse" }),
      (ctx) => fauxAssistantMessage(lastToolResult(ctx)?.isError ? "BLOCKED" : "RAN"),
    ];
    const { open } = harness(steps);
    const a = await open({ permissions: { timeoutSec: 0 } });
    await a.s.send({ text: "go", attachments: [] });
    const p = await a.until((e) => e.type === "permission_request");
    await Bun.sleep(150);
    expect(a.events.some((e) => e.type === "turn_end" || (e.type === "text" && e.final === "BLOCKED"))).toBe(false);
    await a.s.respondPermission!((p as { id: string }).id, { behavior: "allow" });
    await a.until((e) => e.type === "turn_end");
    expect(a.events.some((e) => e.type === "text" && e.final === "RAN")).toBe(true);
  });

  test("permission times out to deny; deny * never asks; bus tools are not gated", async () => {
    const steps: FauxResponseFactory[] = [
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo x" })], { stopReason: "toolUse" }),
      (ctx) => fauxAssistantMessage(lastToolResult(ctx)?.isError ? "BLOCKED" : "RAN"),
    ];
    const { open, faux } = harness(steps);
    const a = await open({ permissions: { timeoutSec: 0.2 } });
    await a.s.send({ text: "go", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    expect(a.events.some((e) => e.type === "text" && e.final === "BLOCKED")).toBe(true);

    faux.setResponses(steps);
    const b = await open({ permissions: { timeoutSec: 5, rules: [{ rule: "*", action: "deny" }] } });
    await b.s.send({ text: "go", attachments: [] });
    await b.until((e) => e.type === "turn_end");
    expect(b.events.some((e) => e.type === "permission_request")).toBe(false);
    expect(b.events.some((e) => e.type === "text" && e.final === "BLOCKED")).toBe(true);

    let called = 0;
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("agents_list", {})], { stopReason: "toolUse" }),
      (ctx) => fauxAssistantMessage(lastToolResult(ctx)!.content.map((c) => c.text).join("")),
    ]);
    const c = await open({ permissions: { timeoutSec: 5 },
      nativeTools: [{ name: "agents_list", description: "list", inputSchema: { type: "object", properties: {} }, handler: async () => { called++; return { text: "[global]" }; } }] });
    await c.s.send({ text: "list", attachments: [] });
    await c.until((e) => e.type === "turn_end");
    expect(called).toBe(1);
    expect(c.events.some((e) => e.type === "permission_request")).toBe(false);
    expect(c.events.some((e) => e.type === "text" && e.final === "[global]")).toBe(true);
  });

  test("skills: user-level skills load by default and can be turned off", async () => {
    let sys = "";
    const { open, faux } = harness((ctx) => { sys = userText(ctx); return fauxAssistantMessage("ok"); });
    const skillDir = join(ROOT, "skills", "uq-marker-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: uq-marker-skill\ndescription: marker skill for tests\n---\nbody\n");
    const a = await open({ options: { skillPaths: [join(ROOT, "skills")] } });
    await a.s.send({ text: "x", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    expect(sys).toContain("uq-marker-skill");
    faux.setResponses([(ctx) => { sys = userText(ctx); return fauxAssistantMessage("ok"); }]);
    const b = await open({ options: { skills: false, skillPaths: [join(ROOT, "skills")] } });
    await b.s.send({ text: "x", attachments: [] });
    await b.until((e) => e.type === "turn_end");
    expect(sys).not.toContain("<available_skills>");
  });

  test("locked level removes write tools from the session", async () => {
    let tools = "";
    const { open } = harness((ctx) => { tools = userText(ctx); return fauxAssistantMessage("ok"); });
    const { s, until } = await open({ permissions: { level: "locked" } });
    await s.send({ text: "x", attachments: [] });
    await until((e) => e.type === "turn_end");
    expect(tools).toContain("- read:");
    expect(tools).not.toContain("- bash:");
    expect(tools).not.toContain("- write:");
  });

  test("project trust: the agent project's .pi/ resources load by default; trustProject:false skips them", async () => {
    mkdirSync(join(CWD, ".pi"), { recursive: true });
    writeFileSync(join(CWD, ".pi", "APPEND_SYSTEM.md"), "TRUST_MARKER_4242\n");
    try {
      let sys = "";
      const { open, faux } = harness((ctx) => { sys = userText(ctx); return fauxAssistantMessage("ok"); });
      const a = await open({ options: { trustProject: false } });
      await a.s.send({ text: "x", attachments: [] });
      await a.until((e) => e.type === "turn_end");
      expect(sys).not.toContain("TRUST_MARKER_4242");
      faux.setResponses([(ctx) => { sys = userText(ctx); return fauxAssistantMessage("ok"); }]);
      const b = await open();
      await b.s.send({ text: "x", attachments: [] });
      await b.until((e) => e.type === "turn_end");
      expect(sys).toContain("TRUST_MARKER_4242");
    } finally { rmSync(join(CWD, ".pi"), { recursive: true, force: true }); }
  });

  test("resume by providerSessionId; unknown id starts fresh with a non-fatal error", async () => {
    const { open, faux } = harness([() => fauxAssistantMessage("NOTED")]);
    const a = await open();
    const sid = (await a.until((e) => e.type === "session")) as { providerSessionId: string };
    await a.s.send({ text: "remember PAPAYA-9", attachments: [] });
    await a.until((e) => e.type === "turn_end");
    await a.s.close();
    faux.setResponses([(ctx) => fauxAssistantMessage(userText(ctx).includes("PAPAYA-9") ? "PAPAYA-9" : "LOST")]);
    const b = await open({ providerSessionId: sid.providerSessionId });
    expect(((await b.until((e) => e.type === "session")) as { providerSessionId: string }).providerSessionId).toBe(sid.providerSessionId);
    await b.s.send({ text: "what?", attachments: [] });
    await b.until((e) => e.type === "turn_end");
    expect(b.events.some((e) => e.type === "text" && e.final === "PAPAYA-9")).toBe(true);

    faux.setResponses([() => fauxAssistantMessage("x")]);
    const c = await open({ providerSessionId: "does-not-exist" });
    const err = await c.until((e) => e.type === "error");
    expect(err).toMatchObject({ fatal: false });
  });

  test("interrupt, steer mid-turn, live setModel", async () => {
    const { open, faux } = harness([() => fauxAssistantMessage("word ".repeat(5000)), () => fauxAssistantMessage("AFTER")]);
    const a = await open();
    await a.s.send({ text: "long", attachments: [] });
    await a.until((e) => e.type === "text" && !!e.delta);
    await a.s.interrupt!();
    expect(await a.until((e) => e.type === "turn_end")).toMatchObject({ reason: "interrupted" });

    let sawSteer = false;
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3" })], { stopReason: "toolUse" }),
      (ctx) => { sawSteer = userText(ctx).includes("STEER-NOTE"); return fauxAssistantMessage("FIN"); },
    ]);
    const b = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] } });
    await b.s.send({ text: "work", attachments: [] });
    await b.until((e) => e.type === "tool_start");
    await b.s.steer!({ text: "STEER-NOTE", attachments: [] });
    await b.until((e) => e.type === "turn_end");
    expect(sawSteer).toBe(true);
    expect(b.events.filter((e) => e.type === "turn_end")).toHaveLength(1);

    faux.setResponses([(_c, _o, _s, m) => fauxAssistantMessage(`model=${m.id}`)]);
    await b.s.setModel!("faux/faux-b");
    expect(b.events.some((e) => e.type === "model" && e.model === "faux/faux-b")).toBe(true);
    const n = b.events.length;
    await b.s.send({ text: "which?", attachments: [] });
    await b.until((e) => e.type === "text" && e.final === "model=faux-b");
    expect(b.events.length).toBeGreaterThan(n);
  });

  test("provider errors map to typed turn_end.error", async () => {
    const { open } = harness(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized: invalid api key" }));
    const { s, until } = await open();
    await s.send({ text: "x", attachments: [] });
    expect(await until((e) => e.type === "turn_end", 30_000)).toMatchObject({ reason: "error", error: "auth" });
  });

  test("MCP gateway per session (token identity) and attachments", async () => {
    const gw = startTestGateway();
    try {
      let seen = "";
      const { open } = harness([
        () => fauxAssistantMessage([fauxToolCall("mcp__uniqlaw__uniqlaw_ping", { note: "n" })], { stopReason: "toolUse" }),
        (ctx) => { seen = userText(ctx); return fauxAssistantMessage(lastToolResult(ctx)!.content.map((c) => c.text).join("")); },
      ]);
      const img = join(CWD, "dot.png");
      writeFileSync(img, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
      const { s, until, events } = await open({ mcp: { url: gw.url("tok-unit"), token: "tok-unit", toolNames: ["uniqlaw_ping"] } });
      await s.send({ text: "ping", attachments: [{ kind: "image", path: img }, { kind: "voice", path: "/tmp/v.ogg", durationSec: 3 }] });
      await until((e) => e.type === "turn_end", 15_000);
      expect(gw.calls.map((c) => c.token)).toEqual(["tok-unit"]);
      expect(events.some((e) => e.type === "text" && e.final?.includes("caller=tok-unit"))).toBe(true);
      expect(seen).toContain("[Attached voice · 3s: /tmp/v.ogg]");
      expect(seen).toContain("\"type\":\"image\"");
    } finally { gw.stop(); }
  });
});

describe("credentials → pi runtime", () => {
  test("aws credential is scoped into the runtime's store (not process.env)", async () => {
    const h = harness(() => fauxAssistantMessage("x"));
    await h.open({ model: "amazon.nova-lite-v1:0", credential: { kind: "aws", region: "eu-central-1", profile: "uq-test" } });
    const auth = await h.runtimes.at(-1)!.getAuth("amazon-bedrock");
    // pi-ai takes only AWS_PROFILE from the stored credential; region/keys go in the per-session
    // request env (see test/conformance.test.ts for the SigV4 request on the wire).
    expect(auth?.env).toMatchObject({ AWS_PROFILE: "uq-test" });
    expect(process.env.AWS_PROFILE).not.toBe("uq-test");
    expect(process.env.AWS_REGION).not.toBe("eu-central-1");
  });

  test("gcp credential → google-vertex with project/location", async () => {
    const h = harness(() => fauxAssistantMessage("x"));
    const sa = join(ROOT, "sa.json");
    writeFileSync(sa, JSON.stringify({ type: "service_account", project_id: "proj-x" }));
    await h.open({ model: "gemini-3.5-flash", credential: { kind: "gcp", project: "proj-x", location: "us-central1", serviceAccountFile: sa } });
    const auth = await h.runtimes.at(-1)!.getAuth("google-vertex");
    expect(auth?.env).toMatchObject({ GOOGLE_CLOUD_PROJECT: "proj-x", GOOGLE_CLOUD_LOCATION: "us-central1", GOOGLE_APPLICATION_CREDENTIALS: sa });
  });

  test("api keys stay per session; openai-compatible registers a custom provider", async () => {
    const env = { UQ_TEST_OPENAI: "sk-unit-a" };
    Object.assign(process.env, env);
    try {
      const h = harness(() => fauxAssistantMessage("x"));
      await h.open({ model: "gpt-4.1", credential: { kind: "openai-api-key", key: { env: "UQ_TEST_OPENAI" } } });
      expect((await h.runtimes.at(-1)!.getAuth("openai"))?.auth.apiKey).toBe("sk-unit-a");
      await h.open({ model: "llama3", credential: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" } });
      expect(h.runtimes.at(-1)!.getModel("uniqlaw-compat", "llama3")).toBeDefined();
      await expect(h.open({ model: "nope-model", credential: { kind: "anthropic-api-key", key: { env: "UQ_TEST_OPENAI" } } })).rejects.toThrow(/unknown model "anthropic\/nope-model"/);
      await expect(h.open({ model: "gpt-4.1" })).rejects.toThrow(/provider prefix/);
    } finally { delete process.env.UQ_TEST_OPENAI; }
  });
});

/** A noise PNG (incompressible), w×h RGB: big enough to need real resizing. */
function noisePng(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let i = 0; i < raw.length; i++) raw[i] = i % (w * 3 + 1) === 0 ? 0 : (Math.random() * 256) | 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

type Block = { type: string; data?: string; text?: string };
const imagesIn = (ctx: Parameters<FauxResponseFactory>[0]) =>
  (ctx.messages as unknown as { content?: unknown }[]).flatMap((m) => Array.isArray(m.content) ? (m.content as Block[]) : []).filter((b) => b.type === "image");
const textsIn = (ctx: Parameters<FauxResponseFactory>[0]) =>
  (ctx.messages as unknown as { content?: unknown }[]).flatMap((m) => Array.isArray(m.content) ? (m.content as Block[]) : []).filter((b) => b.type === "text").map((b) => b.text ?? "");

describe("system limits (HarnessTax gaps)", () => {
  test("bashBackground:false: a command with no timeout is killed at the default and the model is told why", async () => {
    let result: { isError?: boolean; content: { text?: string }[] } | undefined;
    const { open } = harness([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo started; sleep 8" })], { stopReason: "toolUse" }),
      (ctx) => { result = lastToolResult(ctx); return fauxAssistantMessage("done"); },
    ]);
    const { s, until } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] }, options: { bashBackground: false, bashTimeoutSec: 1, bashMaxTimeoutSec: 2 } });
    const t0 = Date.now();
    await s.send({ text: "run", attachments: [] });
    await until((e) => e.type === "turn_end", 6000);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(result?.isError).toBe(true);
    const text = result!.content.map((c) => c.text).join("");
    expect(text).toContain("started");
    expect(text).toContain("Command timed out after 1 seconds");
    expect(text).toMatch(/default bash timeout of 1s/);
  }, 15_000);

  test("bashBackground:false: an explicit timeout above the max is capped, and the tool says so", async () => {
    let result: { content: { text?: string }[] } | undefined;
    let desc = "";
    const { open } = harness([
      (ctx) => { desc = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 8", timeout: 600 })], { stopReason: "toolUse" }); },
      (ctx) => { result = lastToolResult(ctx); return fauxAssistantMessage("done"); },
    ]);
    const { s, until } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] }, options: { bashBackground: false, bashTimeoutSec: 1, bashMaxTimeoutSec: 1 } });
    await s.send({ text: "run", attachments: [] });
    await until((e) => e.type === "turn_end", 6000);
    const text = result!.content.map((c) => c.text).join("");
    expect(text).toContain("Command timed out after 1 seconds");
    expect(text).toMatch(/600s was capped to the 1s maximum/);
    expect(desc).toContain("Default timeout: 1s");
  }, 15_000);

  test("images: an attachment is downscaled to the per-image byte budget", async () => {
    let imgs: Block[] = [];
    const { open } = harness((ctx) => { imgs = imagesIn(ctx); return fauxAssistantMessage("seen"); });
    const big = join(CWD, "noise.png");
    writeFileSync(big, noisePng(1200, 900)); // ~3.2 MB raw, ~4.3 MB base64
    const { s, until } = await open({ options: { imageMaxBytes: 200_000 } });
    await s.send({ text: "look", attachments: [{ kind: "image", path: big }] });
    await until((e) => e.type === "turn_end", 30_000);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.data!.length).toBeLessThanOrEqual(200_000);
  }, 40_000);

  test("images: read-tool images are capped too, and the request's image total stays under budget", async () => {
    const shots = [0, 1, 2, 3].map((i) => { const p = join(CWD, `shot${i}.png`); writeFileSync(p, noisePng(400, 300)); return p; });
    const sizes: number[] = [];
    let notes: string[] = [];
    const step = (i: number): FauxResponseFactory => (ctx) => {
      sizes.push(imagesIn(ctx).reduce((n, b) => n + b.data!.length, 0));
      notes = textsIn(ctx);
      return i < shots.length
        ? fauxAssistantMessage([fauxToolCall("read", { path: shots[i]! })], { stopReason: "toolUse" })
        : fauxAssistantMessage("done");
    };
    const { open } = harness([0, 1, 2, 3, 4].map(step));
    // Each shot is ~480 KB base64 before pi's resize; per-image 150 KB, request total 400 KB.
    const { s, until } = await open({ options: { imageMaxBytes: 150_000, requestImageBytes: 400_000 } });
    await s.send({ text: "read the shots", attachments: [] });
    await until((e) => e.type === "turn_end", 60_000);
    expect(sizes).toHaveLength(5);
    for (const n of sizes) expect(n).toBeLessThanOrEqual(400_000);
    expect(sizes.at(-1)).toBeGreaterThan(0); // the newest images are kept
    expect(notes.some((t) => t.includes("image omitted from this request"))).toBe(true);
  }, 70_000);
});

describe("limits helpers", () => {
  const img = (n: number, tag: string) => ({ type: "image", data: tag.repeat(n / tag.length), mimeType: "image/png" });
  test("ImageBudgeter: oversize images out, oldest evicted to 3/4 and kept out; never empty content", () => {
    const b = new ImageBudgeter({ perImage: 500, total: 1000 });
    const msgs = () => [
      { role: "user", content: [img(400, "a")] },
      { role: "toolResult", content: [img(400, "b")] },
      { role: "toolResult", content: [img(400, "c")] },
      { role: "toolResult", content: [img(600, "d")] },
    ];
    const out = b.apply(msgs())!;
    const kinds = out.map((m) => (m.content as Block[])[0]!.type);
    expect(kinds).toEqual(["text", "text", "image", "text"]); // a,b evicted (1200 → 400 ≤ 750), d over per-image
    expect((out[3]!.content as Block[])[0]!.text).toContain("per-image limit");
    // Next call with one more small image: a/b stay out (stable prefix), total 800 ≤ 1000 needs no new eviction.
    const next = b.apply([...msgs(), { role: "toolResult", content: [img(400, "e")] }])!;
    expect(next.map((m) => (m.content as Block[])[0]!.type)).toEqual(["text", "text", "image", "text", "image"]);
    expect(new ImageBudgeter({ perImage: 0, total: 0 }).apply(msgs())).toBeUndefined();
  });
  test("ImageBudgeter: re-reading an evicted image (same bytes, new message) gets through", () => {
    const b = new ImageBudgeter({ perImage: 0, total: 1000 });
    const tr = (id: string, tag: string) => ({ role: "toolResult", toolCallId: id, content: [img(400, tag)] });
    const base = [tr("1", "a"), tr("2", "b"), tr("3", "c")];
    expect(b.apply(structuredClone(base))!.map((m) => (m.content as Block[])[0]!.type)).toEqual(["text", "text", "image"]);
    const again = b.apply([...structuredClone(base), tr("4", "a")])!;
    expect(again.map((m) => (m.content as Block[])[0]!.type)).toEqual(["text", "text", "image", "image"]);
  });
  test("withImageLimit lowers but never raises the model's own limit", () => {
    const m = { id: "x" } as unknown as Model<Api>;
    expect(withImageLimit(m, 1000).inputLimits?.images?.resize?.maxBytes).toBe(1000);
    const tight = { id: "x", inputLimits: { images: { resize: { maxBytes: 10, maxWidth: 5 } } } } as unknown as Model<Api>;
    expect(withImageLimit(tight, 1000).inputLimits?.images?.resize).toEqual({ maxBytes: 10, maxWidth: 5 });
    expect(withImageLimit(m, 0)).toBe(m);
  });
});

describe("background bash jobs in a session", () => {
  test("a new provider reaps job groups a dead daemon left in <stateDir>/pi-jobs", async () => {
    const { spawn } = await import("node:child_process");
    const { procStart } = await import("../src/jobs.ts");
    const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); c.unref();
    const pid = c.pid!;
    const gone = spawn("true"); await new Promise((r) => gone.once("exit", r));
    const dir = join(ROOT, "state", "pi-jobs", "old_session");
    mkdirSync(dir, { recursive: true });
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    writeFileSync(join(dir, "bg-1.group.json"), JSON.stringify({ pgid: pid, start: procStart(pid), boot, owner: gone.pid, ownerStart: "1" }));
    try {
      harness(() => fauxAssistantMessage("x"));
      for (let i = 0; i < 40; i++) { try { process.kill(pid, 0); } catch { break; } await Bun.sleep(50); }
      expect((() => { try { process.kill(pid, 0); return true; } catch { return false; } })()).toBe(false);
      expect(existsSync(dir)).toBe(false);
    } finally { try { process.kill(-pid, "SIGKILL"); } catch {} }
  });

  const toolNamesIn = (ctx: Parameters<FauxResponseFactory>[0]) => JSON.stringify(ctx);
  const PID_FILE = join(CWD, "bg-job.pid");
  test("timeout moves the command to the background; it survives the turn; its end is noted on the next input; close kills", async () => {
    let bgResult = "";
    let tools = "";
    let nextUser = "";
    let polled = "";
    const { open } = harness([
      (ctx) => { tools = toolNamesIn(ctx); return fauxAssistantMessage([fauxToolCall("bash", { command: "echo started; sleep 1.6; echo FINISHED-7" })], { stopReason: "toolUse" }); },
      (ctx) => { bgResult = lastToolResult(ctx)!.content.map((c) => c.text).join(""); return fauxAssistantMessage("backgrounded"); },
      (ctx) => {
        const users = (ctx.messages as unknown as { role: string; content: unknown }[]).filter((m) => m.role === "user");
        nextUser = JSON.stringify(users.at(-1));
        return fauxAssistantMessage([fauxToolCall("bash_output", { job_id: "bg-1" })], { stopReason: "toolUse" });
      },
      (ctx) => { polled = lastToolResult(ctx)!.content.map((c) => c.text).join(""); return fauxAssistantMessage("ok"); },
      () => fauxAssistantMessage([fauxToolCall("bash", { command: `echo $$ > ${PID_FILE}; exec sleep 30`, run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("started"),
    ]);
    // bashWakeOnJobEnd off: the note waits for the next input (the wake is tested below).
    const { s, until, events } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] }, options: { bashTimeoutSec: 1, bashWakeOnJobEnd: false } });
    const t0 = Date.now();
    await s.send({ text: "run it", attachments: [] });
    await until((e) => e.type === "turn_end", 5000);
    expect(Date.now() - t0).toBeLessThan(3500);
    expect(bgResult).toContain("started");
    expect(bgResult).toContain("moved to the background as job bg-1");
    expect(tools).toContain("bash_output");
    expect(tools).toContain("bash_kill");

    await Bun.sleep(1200); // the job ends between turns
    await s.send({ text: "next", attachments: [] });
    await until((e) => e.type === "turn_end" && events.filter((x) => x.type === "turn_end").length === 2, 5000);
    expect(nextUser).toContain("[Background jobs: job bg-1");
    expect(nextUser).toContain("exited with code 0");
    expect(polled).toContain("FINISHED-7");

    // A job still running when the session closes is killed.
    await s.send({ text: "start a long one", attachments: [] });
    await until((e) => e.type === "turn_end" && events.filter((x) => x.type === "turn_end").length === 3, 5000);
    const log = join(ROOT, "state", "pi-jobs");
    let pid = 0;
    for (let i = 0; i < 40 && !pid; i++) { await Bun.sleep(25); if (existsSync(PID_FILE)) pid = Number(readFileSync(PID_FILE, "utf8").trim()); }
    expect(pid).toBeGreaterThan(0);
    expect((() => { try { process.kill(pid, 0); return true; } catch { return false; } })()).toBe(true);
    const pids = [pid];
    await s.close();
    await Bun.sleep(300);
    const still = pids.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    expect(still).toEqual([]);
    expect(existsSync(log) ? Bun.spawnSync(["ls", log]).stdout.toString().trim() : "").toBe("");
  }, 20_000);

  const msgsOf = (ctx: Parameters<FauxResponseFactory>[0]) => ctx.messages as unknown as { role: string; content: unknown }[];
  const turnEnds = (events: AgentEvent[]) => events.filter((e) => e.type === "turn_end").length;

  test("a job ending while the session is idle wakes it: unsolicited background turn with the note", async () => {
    let woke = "";
    const { open } = harness([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.4; echo WAKE-DONE", run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("started"),
      (ctx) => { woke = JSON.stringify(msgsOf(ctx).filter((m) => m.role === "user").at(-1)); return fauxAssistantMessage("NO_REPLY"); },
    ]);
    const { s, until, events } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] } });
    await s.send({ text: "start it", attachments: [] });
    await until((e) => e.type === "turn_end");
    expect(events.some((e) => e.type === "unsolicited_turn")).toBe(false);
    await until(() => turnEnds(events) === 2, 5000);
    const i = events.findIndex((e) => e.type === "unsolicited_turn");
    expect(events[i]).toEqual({ type: "unsolicited_turn", source: "background" });
    expect(events[i + 1]?.type).toBe("turn_start");
    expect(woke).toContain("not a message from the user");
    expect(woke).toContain("[Background jobs: job bg-1");
    expect(woke).toContain("exited with code 0");
    expect((events.filter((e) => e.type === "turn_end").at(-1) as { reason: string }).reason).toBe("done");
    // Told once: no second wake.
    await Bun.sleep(1500);
    expect(events.filter((e) => e.type === "unsolicited_turn").length).toBe(1);
  }, 15_000);

  test("a job ending mid-turn is injected into the running turn, not a new one", async () => {
    let sawNote = false;
    const { open } = harness([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2", run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1.6" })], { stopReason: "toolUse" }),
      (ctx) => { sawNote = JSON.stringify(msgsOf(ctx)).includes("[Background jobs: job bg-1"); return fauxAssistantMessage("FIN"); },
    ]);
    const { s, until, events } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] } });
    await s.send({ text: "go", attachments: [] });
    await until((e) => e.type === "turn_end", 8000);
    expect(sawNote).toBe(true);
    await Bun.sleep(1300);
    expect(turnEnds(events)).toBe(1);
    expect(events.some((e) => e.type === "unsolicited_turn")).toBe(false);
  }, 15_000);

  test("input arriving while a wake runs joins it as a steer; a job read in-turn wakes nobody", async () => {
    let sawSteer = false;
    const { open } = harness([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3", run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("started"),
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.6" })], { stopReason: "toolUse" }), // the wake turn
      (ctx) => { sawSteer = JSON.stringify(msgsOf(ctx)).includes("HUMAN-STEER-5"); return fauxAssistantMessage("both"); },
      // a job the model waits for with bash_output in the same turn: reported, so no wake afterwards (bg-2 was the wake turn's foreground call)
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2", run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("bash_output", { job_id: "bg-3", wait_seconds: 5 })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("read it"),
    ]);
    const { s, until, events } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] } });
    await s.send({ text: "start", attachments: [] });
    await until((e) => e.type === "unsolicited_turn", 5000);
    await s.send({ text: "HUMAN-STEER-5", attachments: [] });
    await until(() => turnEnds(events) === 2, 5000);
    expect(sawSteer).toBe(true);
    expect(events.filter((e) => e.type === "turn_end").every((e) => (e as { reason: string }).reason === "done")).toBe(true);
    await s.send({ text: "again", attachments: [] });
    await until(() => turnEnds(events) === 3, 5000);
    await Bun.sleep(1500);
    expect(events.filter((e) => e.type === "unsolicited_turn").length).toBe(1);
    expect(turnEnds(events)).toBe(3);
  }, 20_000);

  test("closing the session cancels a pending wake", async () => {
    const { open } = harness([
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2", run_in_background: true })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("started"),
      () => fauxAssistantMessage("SHOULD-NOT-RUN"),
    ]);
    const { s, until, events } = await open({ permissions: { rules: [{ rule: "Bash", action: "allow" }] } });
    await s.send({ text: "start", attachments: [] });
    await until((e) => e.type === "turn_end");
    await Bun.sleep(500); // the job ended; the wake waits for its 1 s batch window
    await s.close();
    await Bun.sleep(1200);
    expect(events.some((e) => e.type === "unsolicited_turn")).toBe(false);
    expect(turnEnds(events)).toBe(1);
  }, 10_000);
});
