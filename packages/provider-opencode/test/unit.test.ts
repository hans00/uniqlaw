import { describe, expect, test } from "bun:test";
import { DEFAULT_PERMISSIONS, silentLogger, type AgentEvent } from "@uniqlaw/core";
import { OpencodeSession, configContent, errorCode, parseModel, permissionConfig, permissionRules, serveEnv } from "../src/index.ts";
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
  test("permission rules per level, allow/deny lists, bus tools always allowed", () => {
    const m = permissionRules({ ...DEFAULT_PERMISSIONS, allowTools: ["Read"], denyTools: ["WebFetch"] });
    expect(m).toContainEqual({ permission: "bash", pattern: "*", action: "ask" });
    expect(m.at(-3)).toEqual({ permission: "read", pattern: "*", action: "allow" });
    expect(m.at(-2)).toEqual({ permission: "webfetch", pattern: "*", action: "deny" });
    expect(m.at(-1)).toEqual({ permission: "uniqlaw_*", pattern: "*", action: "allow" });
    expect(permissionRules({ ...DEFAULT_PERMISSIONS, level: "locked" })).toContainEqual({ permission: "bash", pattern: "*", action: "deny" });
    expect(permissionRules({ ...DEFAULT_PERMISSIONS, level: "unrestricted", approval: { mode: "auto-allow", timeoutSec: 1 } })[0])
      .toEqual({ permission: "*", pattern: "*", action: "allow" });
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

describe("tool policy → permission rules", () => {
  const last = (rules: { permission: string; pattern: string; action: string }[], permission: string, pattern = "*") =>
    rules.filter((r) => (r.permission === permission || r.permission === "*") && (r.pattern === pattern || r.pattern === "*")).at(-1)?.action;
  test("A2A default (allow web + files.read): reads allowed (.uniqlaw too), everything else denied, uniqlaw MCP kept", () => {
    const rules = permissionRules({ ...DEFAULT_PERMISSIONS, level: "unrestricted", approval: { mode: "auto-allow", timeoutSec: 1 } }, "uniqlaw", { mode: "allow", groups: ["web", "files.read"] });
    expect(rules[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
    expect(last(rules, "read")).toBe("allow");
    expect(rules.some((r) => r.pattern.includes(".uniqlaw"))).toBe(false); // no path rules of UniQlaw's own
    for (const p of ["bash", "edit", "task", "skill", "gmail_send"]) expect(last(rules, p)).toBe("deny");
    expect(rules.at(-1)).toEqual({ permission: "uniqlaw_*", pattern: "*", action: "allow" });
  });
  test("deny mode: only the denied groups and other MCP servers' tools; external_directory keeps the level rule", () => {
    const rules = permissionRules(DEFAULT_PERMISSIONS, "uniqlaw", { mode: "deny", groups: ["bash"] });
    expect(last(rules, "bash")).toBe("deny");
    expect(rules.some((r) => r.permission === "*_*" && r.action === "deny")).toBe(true);
    expect(rules.filter((r) => r.permission === "external_directory").at(-1)!.action).toBe("ask");
  });
  test("the profile's denyTools still win under unrestricted auto-allow; allowTools can't reopen what the policy closes", () => {
    const perms = { ...DEFAULT_PERMISSIONS, level: "unrestricted" as const, approval: { mode: "auto-allow" as const, timeoutSec: 1 }, denyTools: ["Bash"], allowTools: ["Edit", "gmail_send"] };
    const rules = permissionRules(perms, "uniqlaw", { mode: "allow", groups: ["bash", "files.read"] });
    expect(last(rules, "bash")).toBe("deny");
    expect(last(rules, "read")).toBe("allow");
    expect(last(rules, "edit")).toBe("deny");
    expect(last(rules, "gmail_send")).toBe("deny");
    const cfg = permissionConfig(rules);
    expect(cfg.bash).toBe("deny");
    expect(cfg.edit).toBe("deny");
  });
  test("config form keeps the order across ids: external_directory comes after *_* in deny mode", () => {
    const cfg = permissionConfig(permissionRules(DEFAULT_PERMISSIONS, "uniqlaw", { mode: "deny", groups: ["bash"] }));
    const keys = Object.keys(cfg);
    expect(cfg.external_directory).toBe("ask");
    expect(keys.indexOf("external_directory")).toBeGreaterThan(keys.indexOf("*_*"));
    expect(keys.at(-1)).toBe("uniqlaw_*");
  });
  test("config form keeps rule order and patterns", () => {
    const cfg = permissionConfig(permissionRules(DEFAULT_PERMISSIONS, "uniqlaw", { mode: "allow", groups: ["files.read"] }));
    expect(Object.keys(cfg)[0]).toBe("*");
    expect(cfg.read).toBe("allow");
    expect(cfg.bash).toBe("deny");
    expect(permissionConfig(permissionRules(DEFAULT_PERMISSIONS)).bash).toBe("ask"); // no policy: as before
  });
});

describe("path rules (settings.pathRules, docs §20.7)", () => {
  test("compiled entries → deny patterns (relative to the worktree); grep / glob results in closed paths dropped", async () => {
    const { pathPatterns } = await import("../src/mapping.ts");
    const { filterGrep, filterGlob } = await import("../src/path-rules-plugin.ts");
    const r = { rules: [], strict: false, cwd: "/nogit/p", compiled: [
      { path: "/nogit/p/.uniqlaw/state.db", dir: false, access: "none" as const },
      { path: "/nogit/p/.uniqlaw/logs", dir: true, access: "read" as const },
    ] };
    expect(pathPatterns(r)).toEqual([
      { pattern: "nogit/p/.uniqlaw/state.db", access: "none" },
      { pattern: "nogit/p/.uniqlaw/logs", access: "read" }, { pattern: "nogit/p/.uniqlaw/logs/*", access: "read" },
    ]);
    const rules = permissionRules(DEFAULT_PERMISSIONS, "uniqlaw", undefined, r);
    expect(rules).toContainEqual({ permission: "read", pattern: "nogit/p/.uniqlaw/state.db", action: "deny" });
    expect(rules).toContainEqual({ permission: "edit", pattern: "nogit/p/.uniqlaw/logs/*", action: "deny" });
    expect(rules).not.toContainEqual({ permission: "read", pattern: "nogit/p/.uniqlaw/logs/*", action: "deny" });
    expect(rules.at(-1)!.permission).toBe("uniqlaw_*");
    const hide = (p: string) => p.includes("/.uniqlaw/") && !p.endsWith("settings.json");
    expect(filterGrep("Found 3 matches\n/p/.uniqlaw/gateway.json:\n  Line 1: t\n\n/p/.uniqlaw/settings.json:\n  Line 2: t\n\n/p/a.ts:\n  Line 3: t\n", hide))
      .toBe("Found 2 matches\n/p/.uniqlaw/settings.json:\n  Line 2: t\n\n/p/a.ts:\n  Line 3: t\n");
    expect(filterGrep("Found 1 matches\n/p/.uniqlaw/gateway.json:\n  Line 1: t\n", hide)).toStartWith("No files found");
    expect(filterGlob("/p/a.txt\n/p/.uniqlaw/x.txt", hide)).toBe("/p/a.txt");
    // Sessions with rules load the plugin and pass the rules in the serve env; others don't.
    const spec = (pathRules?: object) => ({ cwd: "/nogit/p", env: {}, profile: { permissions: DEFAULT_PERMISSIONS }, ...(pathRules ? { pathRules } : {}) }) as never;
    expect((configContent(spec(r)) as { plugin?: string[] }).plugin?.[0]).toEndWith("path-rules-plugin.ts");
    expect((configContent(spec()) as { plugin?: string[] }).plugin).toBeUndefined();
    expect(JSON.parse(serveEnv(spec(r), undefined, { stateDir: "/s", userConfig: true, userData: true }, {}).UNIQLAW_PATH_RULES!)).toEqual({ cwd: "/nogit/p", rules: [] });
  });
});
