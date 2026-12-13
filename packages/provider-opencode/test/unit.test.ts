import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, parseRules, presetRules, silentLogger, toolPolicyOf, type AgentEvent, type PermissionPolicy, type RuleAction } from "@uniqlaw/core";
import { OpencodeSession, configContent, errorCode, parseModel, permissionConfig, permissionRules, serveEnv } from "../src/index.ts";
import { nativeAction, worktreeOf, type PermissionRule } from "../src/native-rules.ts";
import { decideCall, filterGlob, filterGrep, patchPaths } from "../src/rules-check.ts";

type Rules = { rule: string; action: RuleAction }[];
/** A session's permissions as core resolves them: the level's preset, then the table rules. */
const policy = (p: Partial<Omit<PermissionPolicy, "rules">> & { rules?: Rules } = {}): PermissionPolicy => {
  const level = p.level ?? DEFAULT_PERMISSIONS.level;
  return { ...DEFAULT_PERMISSIONS, ...p, level, rules: [...presetRules(level), ...parseRules(p.rules ?? [])] };
};
const A2A_RULES = parseRules(DEFAULT_PERMISSIONS_FILE.rules);
/** No .git above it: opencode's worktree is "/". */
const NOGIT = "/nogit/p";
import type { OpencodeServer, RawEvent } from "../src/server.ts";

class FakeServer {
  calls: { method: string; path: string; body?: unknown }[] = [];
  private l?: (e: RawEvent) => void;
  on(fn: (e: RawEvent) => void) { this.l = fn; return () => {}; }
  fire(type: string, properties: unknown) { this.l!({ type, properties }); }
  async api(method: string, path: string, body?: unknown) { this.calls.push({ method, path, body }); return null; }
  async stop() {}
  alive() { return true; }
}

function mk() {
  const srv = new FakeServer();
  const s = new OpencodeSession(srv as unknown as OpencodeServer, silentLogger, { model: "opencode/m1", system: "SYS" });
  s.id = "ses_1";
  const evs: AgentEvent[] = [];
  void (async () => { for await (const e of s.events) evs.push(e); })();
  return { srv, s, evs };
}
const tick = () => Bun.sleep(5);
const ses = (o: object) => ({ sessionID: "ses_1", ...o });

describe("mapping", () => {
  test("base rules: everything asks but reads; allow * / deny * rules; uniqlaw tools always allowed natively", () => {
    const ask = permissionRules(policy(), { cwd: NOGIT });
    expect(ask[0]).toEqual({ permission: "*", pattern: "*", action: "ask" });
    expect(nativeAction(ask, "bash", "ls")).toBe("ask");
    expect(nativeAction(ask, "read", "x")).toBe("allow");
    expect(nativeAction(ask, "github_x", "*")).toBe("ask");
    expect(nativeAction(ask, "uniqlaw_notify", "*")).toBe("allow");
    const deny = permissionRules(policy({ rules: [{ rule: "*", action: "deny" }] }), { cwd: NOGIT });
    expect(nativeAction(deny, "bash", "ls")).toBe("deny");
    expect(nativeAction(deny, "grep", "x")).toBe("deny"); // deny * covers reads too
    expect(nativeAction(deny, "uniqlaw_notify", "*")).toBe("allow"); // the plugin refuses it (deny * matches UniQlaw)
    expect(decideCall({ cwd: NOGIT, rules: policy({ rules: [{ rule: "*", action: "deny" }] }).rules }, "uniqlaw_notify", {}).action).toBe("deny");
    const allow = permissionRules(policy({ level: "unrestricted", rules: [{ rule: "*", action: "allow" }] }), { cwd: NOGIT });
    expect(allow[0]).toEqual({ permission: "*", pattern: "*", action: "ask" });
    expect(allow.slice(-2)).toEqual([{ permission: "*", pattern: "*", action: "allow" }, { permission: "uniqlaw_*", pattern: "*", action: "allow" }]);
    for (const id of ["bash", "edit", "webfetch", "github_x", "external_directory"]) expect(nativeAction(allow, id, "*")).toBe("allow");
    // The level is preset rules: locked turns whole tools off (opencode then drops them).
    const locked = permissionRules(policy({ level: "locked" }), { cwd: NOGIT });
    for (const id of ["bash", "edit", "webfetch", "websearch", "task", "github_x"]) expect(nativeAction(locked, id, "*")).toBe("deny");
    expect(nativeAction(locked, "external_directory", "*")).toBe("ask"); // restated after Mcp deny (*_*): not denied
    expect(nativeAction(locked, "uniqlaw_notify", "*")).toBe("allow");
  });
  test("table rules in order (last match wins): commands, paths, MCP, UniQlaw groups, default back to asking", () => {
    const rules = permissionRules(policy({ rules: [
      { rule: "*", action: "allow" },
      { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(git push:*)", action: "default" },
      { rule: "Read(.uniqlaw/**)", action: "deny" }, { rule: "Read(.uniqlaw/settings.json)", action: "default" },
      { rule: "Read(secret.txt)", action: "default" },
      { rule: "Mcp(github)", action: "deny" }, { rule: "Mcp(github/get_issue)", action: "allow" },
      { rule: "UniQlaw(cron)", action: "deny" },
    ] }), { cwd: NOGIT });
    expect(nativeAction(rules, "bash", "rm -rf x")).toBe("deny");
    expect(nativeAction(rules, "bash", "git push")).toBe("ask"); // default after allow *: asks again
    // Command rules: opencode doesn't unwrap the way UniQlaw does, so bash is never allowed natively (core decides).
    expect(nativeAction(rules, "bash", "echo hi")).toBe("ask");
    expect(nativeAction(rules, "read", "nogit/p/.uniqlaw/gateway.json")).toBe("deny");
    expect(nativeAction(rules, "read", "nogit/p/.uniqlaw")).toBe("deny");
    expect(nativeAction(rules, "list", "nogit/p/.uniqlaw")).toBe("deny");
    expect(nativeAction(rules, "read", "nogit/p/.uniqlaw/settings.json")).toBe("allow");
    expect(nativeAction(rules, "read", "nogit/p/secret.txt")).toBe("allow"); // default: reads never ask
    expect(nativeAction(rules, "read", "nogit/p/a.ts")).toBe("allow");
    expect(nativeAction(rules, "github_create_issue", "*")).toBe("deny");
    expect(nativeAction(rules, "github_get_issue", "*")).toBe("allow");
    expect(nativeAction(rules, "uniqlaw_cron_save", "*")).toBe("deny");
    expect(nativeAction(rules, "uniqlaw_notify", "*")).toBe("allow");
    // The moderate preset: writes outside the worktree's cwd denied natively when cwd is a subdirectory.
    const sub = permissionRules(policy(), { cwd: join(import.meta.dir, "..") });
    expect(nativeAction(sub, "edit", "packages/provider-opencode/src/a.ts")).toBe("ask");
    expect(nativeAction(sub, "edit", "packages/core/src/a.ts")).toBe("deny");
  });
  test("whole-tool deny with a default carve-out, after deny *", () => {
    const rules = permissionRules(policy({ rules: [{ rule: "*", action: "deny" }, { rule: "Bash", action: "deny" }, { rule: "Bash(git status *)", action: "default" }, { rule: "Bash(git log *)", action: "allow" }] }), { cwd: NOGIT });
    expect(nativeAction(rules, "bash", "git status")).toBe("ask"); // default: asked natively, core's gate (judge, operator)
    expect(nativeAction(rules, "bash", "git log -1")).toBe("ask"); // allowed by the table: asked natively, core allows
    expect(nativeAction(rules, "bash", "ls")).toBe("deny");
  });
  test("models and error codes", () => {
    expect(parseModel("opencode/nemotron")).toEqual({ providerID: "opencode", modelID: "nemotron" });
    expect(parseModel("x")).toEqual({ providerID: "opencode", modelID: "x" });
    expect(errorCode({ name: "APIError", data: { statusCode: 429, message: "slow down" } })).toBe("rate_limit");
    expect(errorCode({ name: "ProviderAuthError", data: { message: "nope" } })).toBe("auth");
    expect(errorCode({ name: "APIError", data: { message: "Insufficient credits" } })).toBe("usage_limit");
  });
  test("serve env is isolated: user config/data hidden, credential env applied, daemon env not inherited", () => {
    process.env.SOME_DAEMON_SECRET = "x";
    const spec = { sessionId: "s", cwd: "/p", instanceId: "i", env: { FOO: "1" }, systemPrompt: { fragments: [] },
      profile: { name: "p", provider: "opencode", permissions: DEFAULT_PERMISSIONS, options: {} } };
    const env = serveEnv(spec, { kind: "openai-api-key", key: "sk-1" }, { stateDir: "/st", userConfig: false, userData: false }, { a: 1 });
    expect(env.XDG_CONFIG_HOME).toStartWith("/st/opencode/");
    expect(env.XDG_DATA_HOME).toStartWith("/st/opencode/");
    expect(env.OPENAI_API_KEY).toBe("sk-1");
    expect(env.FOO).toBe("1");
    expect(env.SOME_DAEMON_SECRET).toBeUndefined();
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ a: 1 });
    const user = serveEnv(spec, undefined, { stateDir: "/st", userConfig: true, userData: true }, {});
    expect(user.XDG_CONFIG_HOME).toBeUndefined();
    expect(user.XDG_DATA_HOME).toBeUndefined();
  });
});

describe("turn tracking", () => {
  test("stale idle before busy is ignored; first idle after busy ends the turn; duplicate idle dropped", async () => {
    const { srv, s, evs } = mk();
    await s.send({ text: "hi", attachments: [] });
    expect(srv.calls[0]).toMatchObject({ method: "POST", path: "/session/ses_1/prompt_async", body: { model: { providerID: "opencode", modelID: "m1" }, system: "SYS" } });
    srv.fire("session.idle", ses({}));            // stale (from before our prompt)
    srv.fire("session.status", ses({ status: { type: "busy" } }));
    srv.fire("message.updated", { info: { id: "m1", sessionID: "ses_1", role: "assistant", time: { created: Date.now() }, tokens: { input: 5, output: 2 }, cost: 0 } });
    srv.fire("message.part.updated", { part: { id: "p1", sessionID: "ses_1", messageID: "m1", type: "text", text: "" } });
    srv.fire("message.part.delta", ses({ partID: "p1", delta: "PO" }));
    srv.fire("message.part.updated", { part: { id: "p1", sessionID: "ses_1", messageID: "m1", type: "text", text: "PONG", time: { end: 1 } } });
    srv.fire("session.idle", ses({}));
    srv.fire("session.idle", ses({}));            // duplicate
    await tick();
    expect(evs.map((e) => e.type)).toEqual(["turn_start", "text", "text", "turn_end"]);
    expect(evs[3]).toMatchObject({ reason: "done", usage: { inputTokens: 5, outputTokens: 2 } });
  });
  test("abort → interrupted; an old error re-pushed in the next turn is ignored", async () => {
    const { srv, s, evs } = mk();
    await s.send({ text: "long", attachments: [] });
    srv.fire("session.status", ses({ status: { type: "busy" } }));
    await s.interrupt();
    srv.fire("message.updated", { info: { id: "m1", sessionID: "ses_1", role: "assistant", time: { created: Date.now() }, error: { name: "MessageAbortedError" } } });
    srv.fire("session.idle", ses({}));
    await tick();
    expect(evs.at(-1)).toMatchObject({ type: "turn_end", reason: "interrupted" });
    srv.fire("session.status", ses({ status: { type: "busy" } })); // late busy of the aborted run
    await tick();
    expect(evs.filter((e) => e.type === "turn_start")).toHaveLength(1);
    await Bun.sleep(1100);
    await s.send({ text: "next", attachments: [] });
    srv.fire("session.status", ses({ status: { type: "busy" } }));
    srv.fire("message.updated", { info: { id: "m1", sessionID: "ses_1", role: "assistant", time: { created: Date.now() - 60_000 }, error: { name: "MessageAbortedError" } } });
    srv.fire("session.idle", ses({}));
    await tick();
    expect(evs.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
  });
  test("error before busy ends the turn with a typed code", async () => {
    const { srv, s, evs } = mk();
    await s.send({ text: "x", attachments: [] });
    srv.fire("session.error", ses({ error: { name: "APIError", data: { statusCode: 429, message: "rate limited" } } }));
    srv.fire("session.idle", ses({}));
    await tick();
    expect(evs.at(-1)).toMatchObject({ type: "turn_end", reason: "error", error: "rate_limit" });
  });
  test("steer while busy, tools, permissions (deduped across v1/v2 events), questions, slash commands", async () => {
    const { srv, s, evs } = mk();
    await s.send({ text: "go", attachments: [{ kind: "image", path: "/tmp/a.png", mime: "image/png" }] });
    expect((srv.calls[0]!.body as { parts: unknown[] }).parts[1]).toEqual({ type: "file", mime: "image/png", url: "file:///tmp/a.png", filename: "a.png" });
    srv.fire("session.status", ses({ status: { type: "busy" } }));
    await s.steer!({ text: "also", attachments: [] });
    expect(srv.calls.at(-1)!.path).toBe("/session/ses_1/prompt_async");
    srv.fire("message.part.updated", { part: { id: "t1", callID: "c1", sessionID: "ses_1", messageID: "m1", type: "tool", tool: "bash", state: { status: "pending", input: {} } } });
    srv.fire("message.part.updated", { part: { id: "t1", callID: "c1", sessionID: "ses_1", messageID: "m1", type: "tool", tool: "bash", state: { status: "running", input: { command: "ls" } } } });
    srv.fire("permission.asked", ses({ id: "per_1", permission: "bash", patterns: ["ls"] }));
    srv.fire("permission.v2.asked", ses({ id: "per_1", action: "bash", resources: ["ls"] }));
    srv.fire("message.part.updated", { part: { id: "t1", callID: "c1", sessionID: "ses_1", messageID: "m1", type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "a" } } });
    srv.fire("question.asked", ses({ id: "que_1", questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }));
    srv.fire("question.asked", ses({ id: "que_2", questions: [{ question: "Name?", options: [] }] }));
    srv.fire("question.asked", ses({ id: "que_3", questions: [{ question: "Extras?", multiple: true, options: [{ label: "X", description: "x" }, { label: "Y" }] }] }));
    await tick();
    expect(evs.filter((e) => e.type === "permission_request" && e.kind !== "question")).toHaveLength(1);
    expect(evs.find((e) => e.type === "tool_start")).toMatchObject({ name: "bash", input: { command: "ls" } });
    // Multiple choice → a question request; open questions → a typed answer.
    expect(evs.filter((e) => e.type === "permission_request" && e.kind === "question").map((e) => (e as { id: string }).id)).toEqual(["que_1", "que_3"]);
    expect(evs.find((e) => e.type === "permission_request" && e.id === "que_3")).toMatchObject({ questions: [{ question: "Extras?", multiSelect: true, options: [{ label: "X", description: "x" }, { label: "Y" }] }] });
    expect(evs.find((e) => e.type === "input_request")).toMatchObject({ id: "que_2" });
    await s.respondPermission!("per_1", { behavior: "allow", scope: "session" });
    await s.answerQuestions!("que_1", { "Which?": "B" });
    await s.answerQuestions!("que_3", { "Extras?": "X, Y" });
    await s.respondInput!("que_2", "Bob");
    expect(srv.calls.slice(-4)).toEqual([
      { method: "POST", path: "/permission/per_1/reply", body: { reply: "always" } },
      { method: "POST", path: "/question/que_1/reply", body: { answers: [["B"]] } },
      { method: "POST", path: "/question/que_3/reply", body: { answers: [["X", "Y"]] } },
      { method: "POST", path: "/question/que_2/reply", body: { answers: [["Bob"]] } },
    ]);
    srv.fire("session.idle", ses({}));
    await s.send({ text: "/review src", attachments: [], slashCommand: true });
    expect(srv.calls.at(-1)).toMatchObject({ path: "/session/ses_1/command", body: { command: "review", arguments: "src" } });
  });
  test("busy while idle = unsolicited turn; events of other sessions are ignored", async () => {
    const { srv, evs } = mk();
    srv.fire("session.status", { sessionID: "other", status: { type: "busy" } });
    srv.fire("session.status", ses({ status: { type: "busy" } }));
    await tick();
    expect(evs.map((e) => e.type)).toEqual(["unsolicited_turn", "turn_start"]);
  });
});

describe("A2A default and the tool policy", () => {
  const last = (rules: PermissionRule[], permission: string, pattern = "*") => nativeAction(rules, permission, pattern);
  test("A2A default (deny *, default Read / WebFetch / WebSearch): reads allowed, web asks, the rest denied, uniqlaw MCP kept", () => {
    const p = { ...policy(), rules: [...presetRules("moderate"), ...A2A_RULES] };
    const rules = permissionRules(p, { cwd: NOGIT, toolPolicy: toolPolicyOf(p.rules)! });
    expect(last(rules, "read")).toBe("allow");
    expect(last(rules, "grep")).toBe("allow");
    expect(last(rules, "webfetch", "https://x")).toBe("ask");
    for (const id of ["bash", "edit", "task", "skill", "gmail_send", "some_plugin_tool"]) expect(last(rules, id)).toBe("deny");
    expect(last(rules, "uniqlaw_notify")).toBe("allow");
    expect(last(rules, "external_directory")).toBe("deny");
  });
  test("the user's MCP servers: cut unless the tool policy keeps them; external_directory restated after *_*", () => {
    const p = policy({ rules: [{ rule: "Bash", action: "deny" }] });
    const cut = permissionRules(p, { cwd: NOGIT, toolPolicy: { mode: "deny", groups: ["bash"] } });
    expect(last(cut, "gmail_send")).toBe("deny");
    expect(last(cut, "external_directory")).toBe("ask");
    const kept = permissionRules(p, { cwd: NOGIT, toolPolicy: { mode: "deny", groups: ["bash"], mcp: true } });
    expect(last(kept, "gmail_send")).toBe("ask");
    const cfg = permissionConfig(cut);
    const keys = Object.keys(cfg);
    expect(keys.indexOf("external_directory")).toBeGreaterThan(keys.indexOf("*_*"));
    expect(keys.at(-1)).toBe("uniqlaw_*");
  });
  test("config form keeps the decisions of the rule list", () => {
    const rules = permissionRules(policy({ rules: [{ rule: "*", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }, { rule: "Read(.uniqlaw/**)", action: "deny" }, { rule: "Read(.uniqlaw/settings.json)", action: "default" }] }), { cwd: NOGIT });
    const cfg = permissionConfig(rules);
    const flat: PermissionRule[] = Object.entries(cfg).flatMap(([permission, v]) => typeof v === "string"
      ? [{ permission, pattern: "*", action: v as PermissionRule["action"] }]
      : Object.entries(v).map(([pattern, action]) => ({ permission, pattern, action: action as PermissionRule["action"] })));
    for (const [id, pat] of [["bash", "rm -f x"], ["bash", "ls"], ["read", "nogit/p/.uniqlaw/a"], ["read", "nogit/p/.uniqlaw/settings.json"], ["read", "nogit/p/b"], ["edit", "/etc/x"]] as const) {
      expect(nativeAction(flat, id, pat)).toBe(nativeAction(rules, id, pat));
    }
  });
});

describe("rules plugin (docs §10.5)", () => {
  const CWD = join(import.meta.dir, "..", ".work", "unit-plugin");
  mkdirSync(join(CWD, ".uniqlaw"), { recursive: true });
  writeFileSync(join(CWD, ".uniqlaw", "settings.json"), "{}");
  const input = (p: PermissionPolicy) => ({ cwd: CWD, rules: p.rules });
  const p = policy({ rules: [
    { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(git push *)", action: "default" },
    { rule: "Read(.uniqlaw/**)", action: "deny" }, { rule: "Read(.uniqlaw/settings.json)", action: "default" },
    { rule: "Mcp(github)", action: "deny" }, { rule: "UniQlaw(cron)", action: "deny" },
  ] });
  const c = input(p);
  test("decides every call live: commands (wrappers unwrapped), paths, MCP and UniQlaw tools", () => {
    expect(decideCall(c, "bash", { command: "echo a && rm -rf x" }).action).toBe("deny");
    expect(decideCall(c, "bash", { command: "env rm x" }).action).toBe("deny");
    expect(decideCall(c, "bash", { command: "echo hi" }).action).toBe("default");
    expect(decideCall(c, "bash", { command: "git push origin" }).action).toBe("default");
    expect(decideCall(c, "read", { filePath: join(CWD, ".uniqlaw", "gateway.json") }).action).toBe("deny");
    expect(decideCall(c, "read", { filePath: ".uniqlaw/settings.json" }).action).toBe("default");
    expect(decideCall(c, "grep", { pattern: "x" }).action).toBe("default"); // the cwd: results filtered after
    expect(decideCall(c, "glob", { pattern: "*", path: ".uniqlaw" }).action).toBe("deny");
    expect(decideCall(c, "apply_patch", { patchText: "*** Begin Patch\n*** Update File: .uniqlaw/x.json\n@@\n-a\n+b\n*** End Patch" }).action).toBe("default"); // Edit, not Read
    expect(decideCall(c, "github_create_issue", {}).action).toBe("deny");
    expect(decideCall(c, "uniqlaw_cron_save", {}).action).toBe("deny");
    expect(decideCall(c, "uniqlaw_notify", {}).action).not.toBe("deny");
    expect(patchPaths("*** Add File: a.ts\n+x\n*** Delete File: b.ts\n*** Update File: c.ts\n*** Move to: d.ts")).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
  });
  test("grep / glob results under a Read deny dropped", () => {
    const hide = (q: string) => q.includes("/.uniqlaw/") && !q.endsWith("settings.json");
    expect(filterGrep("Found 3 matches\n/p/.uniqlaw/gateway.json:\n  Line 1: t\n\n/p/.uniqlaw/settings.json:\n  Line 2: t\n\n/p/a.ts:\n  Line 3: t\n", hide))
      .toBe("Found 2 matches\n/p/.uniqlaw/settings.json:\n  Line 2: t\n\n/p/a.ts:\n  Line 3: t\n");
    expect(filterGrep("Found 1 matches\n/p/.uniqlaw/gateway.json:\n  Line 1: t\n", hide)).toStartWith("No files found");
    expect(filterGlob("/p/a.txt\n/p/.uniqlaw/x.txt", hide)).toBe("/p/a.txt");
  });
  test("every session loads the plugin, with the rules in the serve env; session rules = config rules", () => {
    const spec = { cwd: NOGIT, env: {}, profile: { permissions: p } } as never;
    const cfg = configContent(spec) as { plugin?: string[]; permission: object };
    expect(cfg.plugin?.[0]).toEndWith("path-rules-plugin.ts");
    const env = JSON.parse(serveEnv(spec, undefined, { stateDir: "/s", userConfig: true, userData: true }, {}).UNIQLAW_RULES!);
    expect(env).toMatchObject({ cwd: NOGIT, rules: p.rules });
    expect(env.native).toBeUndefined();
    expect(cfg.permission).toEqual(permissionConfig(permissionRules(p, { cwd: NOGIT })));
  });
});
