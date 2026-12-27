import { claudeShellDialects } from "../src/index.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, parsePermissionsFile, parseRules, presetRules, resolvePermissions, toolPolicyOf,
  type PermissionPolicy, type ToolPolicy,
} from "@uniqlaw/core";
import {
  buildPermissionArgs, claudeToolSets, permissionModeFor, preToolDecision, preToolHookOutput, rulesHookCommand, rulesHookPolicy, rulesHookSettings, parseLine, locateJsonl, expectedJsonlPath, JsonlTailer, classifyInternalOutput,
  isInterruptMarker, isRejectionText, nativeMemoryArgs, claudeSettingsArgs, nativeMemorySettings, composeAppendSystemPrompt, mcpConfigObject, claudeEnvForCredential, type JsonlEvent,
} from "../src/index.ts";

const A2A = () => resolvePermissions(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" });

describe("permissions", () => {
  test("always pins the mode and disallows native cross-session tools", () => {
    const a = buildPermissionArgs(DEFAULT_PERMISSIONS);
    expect(a.slice(0, 2)).toEqual(["--permission-mode", "auto"]);
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "strict" }).slice(0, 2)).toEqual(["--permission-mode", "default"]);
    expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { remote: true }).slice(0, 2)).toEqual(["--permission-mode", "default"]);
    const deny = a[a.indexOf("--disallowedTools") + 1];
    expect(deny).toContain("ListAgents");
    expect(deny).toContain("SendMessage");
  });
  test("Claude's permission mode comes from the level (docs §10.5): auto at moderate / unrestricted, else default; the override is raw", () => {
    const want = { locked: "default", strict: "default", moderate: "auto", unrestricted: "auto" } as const;
    for (const level of ["locked", "strict", "moderate", "unrestricted"] as const) {
      const p = { ...DEFAULT_PERMISSIONS, level, rules: presetRules(level) };
      expect(permissionModeFor(p)).toBe(want[level]);
      // allow / deny rules don't change it (the hook answers them under either mode); never bypassPermissions.
      expect(permissionModeFor({ ...p, rules: [...p.rules, ...parseRules([{ rule: "*", action: "allow" }])] })).toBe(want[level]);
      expect(permissionModeFor({ ...p, rules: [...p.rules, ...parseRules([{ rule: "*", action: "deny" }])] })).toBe(want[level]);
      // A judge (shadow too) leaves the level's mode: it reviews what that mode still asks about.
      const judge = { provider: "x", mode: "enforce" as const, allowAbove: 0.9, timeoutMs: 1000, audit: false };
      expect(permissionModeFor({ ...p, judge })).toBe(want[level]);
      expect(permissionModeFor({ ...p, judge: { ...judge, mode: "shadow" } })).toBe(want[level]);
      // Somebody else is to decide: a `default` rule of the table, a remote caller (with a judge too).
      expect(permissionModeFor({ ...p, judge }, undefined, { remote: true })).toBe("default");
      expect(permissionModeFor({ ...p, rules: [...p.rules, ...parseRules([{ rule: "Bash(git push *)", action: "default" }])] })).toBe("default");
      expect(permissionModeFor(p, undefined, { remote: true })).toBe("default");
      // The profile's own setting wins at every level.
      expect(permissionModeFor(p, "acceptEdits")).toBe("acceptEdits");
      expect(permissionModeFor({ ...p, judge }, "auto")).toBe("auto");
      expect(permissionModeFor(p, "default")).toBe("default");
      // ... but not for a remote caller's session: the profile's mode is left out there.
      for (const m of ["auto", "acceptEdits", "bypassPermissions", "dontAsk"]) expect(permissionModeFor(p, m, { remote: true })).toBe("default");
    }
    expect(permissionModeFor(DEFAULT_PERMISSIONS, "acceptEdits")).toBe("acceptEdits");
    const s = buildPermissionArgs(DEFAULT_PERMISSIONS, { extraAllowed: ["mcp__uniqlaw"] });
    expect(s[s.indexOf("--allowedTools") + 1]).toBe("mcp__uniqlaw");
  });
  test("tool policy: allow mode keeps only the granted built-ins and drops other MCP servers; deny mode disallows", () => {
    const none = buildPermissionArgs(DEFAULT_PERMISSIONS, { extraAllowed: ["mcp__uniqlaw"] });
    expect(none).not.toContain("--tools");
    expect(none).not.toContain("--strict-mcp-config");
    const a = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["chat", "memory", "web", "files.read"] } });
    const kept = a[a.indexOf("--tools") + 1].split(",");
    expect(kept).toEqual(expect.arrayContaining(["TaskCreate", "WebSearch", "WebFetch", "Read", "Grep", "Glob"]));
    expect(kept).not.toContain("Bash");
    expect(a).toContain("--strict-mcp-config");
    const empty = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["memory"] } });
    expect(empty[empty.indexOf("--tools") + 1]).toBe("ToolSearch"); // no built-in tools but the MCP tool loader
    expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["web"] } })).toContain("WebSearch,WebFetch");
    const d = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "deny", groups: ["bash", "web", "cron"] } });
    expect(d).not.toContain("--tools");
    expect(d).toContain("--strict-mcp-config");
    expect(d[d.indexOf("--disallowedTools") + 1].split(" ")).toEqual(expect.arrayContaining(["Bash", "Monitor", "WebSearch", "WebFetch", "SendMessage"]));
  });
  test("tool policy: the user's MCP servers stay unless the rules turn Mcp off (policy.mcp); no policy keeps the plain args", () => {
    for (const toolPolicy of [{ mode: "deny", groups: ["web", "notify"] }, { mode: "deny", groups: [] }, { mode: "allow", groups: ["memory"] }] as ToolPolicy[]) {
      expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy })).toContain("--strict-mcp-config");
      expect(claudeToolSets(toolPolicy).strictMcp).toBe(true);
      expect(claudeToolSets({ ...toolPolicy, mcp: true }).strictMcp).toBe(false);
    }
    expect(claudeToolSets().strictMcp).toBe(false);
    expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { extraAllowed: ["mcp__uniqlaw"] }))
      .toEqual(["--permission-mode", "auto", "--allowedTools", "mcp__uniqlaw", "--disallowedTools", "ListAgents SendMessage"]);
    // The strict preset's whole-tool denies reach the flags through the derived policy.
    const strict = toolPolicyOf(presetRules("strict"))!;
    expect(strict.mcp).toBe(true);
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "strict" }, { toolPolicy: strict }))
      .toEqual(["--permission-mode", "default", "--disallowedTools", "ListAgents SendMessage WebSearch WebFetch Bash Monitor PowerShell TaskStop TaskOutput BashOutput KillShell KillBash"]);
  });
  test("tool policy: ToolSearch stays while any UniQlaw MCP group is granted, even without chat", () => {
    const tools = (groups: string[]) => claudeToolSets({ mode: "allow", groups } as ToolPolicy).tools;
    const denied = (groups: string[]) => claudeToolSets({ mode: "deny", groups } as ToolPolicy).deny;
    expect(tools(["memory"])).toEqual(["ToolSearch"]);
    expect(tools(["web", "files.read"])).not.toContain("ToolSearch"); // no MCP tool to load
    expect(tools(["chat"])).toContain("ToolSearch");
    expect(denied(["chat"])).not.toContain("ToolSearch");
    expect(denied(["chat"])).toContain("TaskCreate");
    // Deny mode never drops it: plugin MCP tools no group names are still served by the gateway.
    expect(denied(["chat", "memory", "cron", "worker", "xsession", "notify"])).not.toContain("ToolSearch");
  });
  test("A2A default (permissions.json): read and web built-ins only, strict MCP, no .uniqlaw rules of UniQlaw's own", () => {
    const p = A2A();
    const args = buildPermissionArgs(p, { toolPolicy: toolPolicyOf(p.rules)! });
    expect(args[args.indexOf("--tools") + 1]!.split(",").sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
    expect(args.filter((x) => x === "--strict-mcp-config")).toHaveLength(1);
    expect(args[args.indexOf("--disallowedTools") + 1]!).not.toContain(".uniqlaw");
  });
});

describe("rules hook (PreToolUse)", () => {
  const cwd = "/home/op/project";
  const policy = (rules: { rule: string; action: "allow" | "deny" | "default" }[], level: PermissionPolicy["level"] = "unrestricted") =>
    rulesHookPolicy({ ...DEFAULT_PERMISSIONS, level, rules: [...presetRules(level), ...parseRules(rules)] }, cwd, { bash: "bash", powershell: "powershell" })!;
  test("deny / allow from the last matching rule; default or no match → no decision", () => {
    const h = policy([{ rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(git push *)", action: "allow" }, { rule: "Bash(git push --dry-run *)", action: "default" },
      { rule: "WebFetch(domain:*.example.com)", action: "allow" }, { rule: "Mcp(github/delete_*)", action: "deny" }, { rule: "Read(.env)", action: "deny" }]);
    const d = (tool: string, input: unknown) => preToolDecision(h, tool, input);
    expect(d("Bash", { command: "echo hi && rm -rf build" })).toEqual({ decision: "deny", reason: 'Blocked by UniQlaw permission rule "deny Bash(rm *)".' });
    expect(d("Bash", { command: "git push origin main" }).decision).toBe("allow");
    expect(d("Bash", { command: "git push origin main && rm -rf build" }).decision).toBe("deny");
    expect(d("Bash", { command: "git push --dry-run origin" })).toEqual({}); // a later default takes the allow back
    expect(d("Bash", { command: "ls" })).toEqual({});
    expect(d("WebFetch", { url: "https://docs.example.com/x" }).decision).toBe("allow");
    expect(d("WebFetch", { url: "https://evil.test/" })).toEqual({});
    expect(d("mcp__github__delete_repo", {}).decision).toBe("deny");
    expect(d("mcp__github__create_issue", {})).toEqual({});
    expect(d("Read", { file_path: "/home/op/project/.env" }).decision).toBe("deny");
    expect(d("Read", { file_path: "src/a.ts" })).toEqual({});
    // Grep / Glob without a path search the cwd: no decision, not an uncertain default (Claude drops denied files itself).
    expect(d("Grep", { pattern: "x" })).toEqual({});
    expect(d("Glob", { pattern: "**/*.ts" })).toEqual({});
    expect(d("Grep", { pattern: "x", path: ".env" }).decision).toBe("deny");
  });
  test("allow * (the old allow mode): every call allowed but a later deny, and a later default leaves the call to Claude", () => {
    const h = policy([{ rule: "*", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(echo ASKME*)", action: "default" }]);
    const d = (tool: string, input: unknown) => preToolDecision(h, tool, input);
    expect(d("Bash", { command: "echo hello" }).decision).toBe("allow");
    expect(d("mcp__mail__send", {}).decision).toBe("allow");
    expect(d("Bash", { command: "echo hello && rm -f keep.txt" }).decision).toBe("deny");
    expect(d("Bash", { command: "echo ASKME-1" })).toEqual({});
    expect(preToolDecision(policy([{ rule: "*", action: "deny" }]), "Read", { file_path: "README.md" }).decision).toBe("deny");
  });
  test("presets: moderate denies edits outside the workspace; locked turns tools off; an A2A session reads only", () => {
    const m = policy([], "moderate");
    expect(preToolDecision(m, "Edit", { file_path: "/home/op/project/src/a.ts" })).toEqual({});
    expect(preToolDecision(m, "Write", { file_path: "/etc/passwd" }).decision).toBe("deny");
    expect(preToolDecision(policy([], "locked"), "Bash", { command: "ls" }).decision).toBe("deny");
    const a = rulesHookPolicy(A2A(), cwd)!;
    expect(preToolDecision(a, "Read", { file_path: "README.md" })).toEqual({});
    expect(preToolDecision(a, "Bash", { command: "ls" }).decision).toBe("deny");
    expect(preToolDecision(a, "mcp__mail__send", {}).decision).toBe("deny");
  });
  test("no rules → no hook; hook output shape", () => {
    expect(rulesHookPolicy({ ...DEFAULT_PERMISSIONS, level: "unrestricted", rules: [] }, cwd)).toBeUndefined();
    expect(preToolHookOutput({})).toEqual({});
    expect(preToolHookOutput({ decision: "allow", reason: "r" })).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "r" } });
    expect(preToolHookOutput({ decision: "deny" })).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    const s = rulesHookSettings(rulesHookCommand("/tmp/x y/rules.json"));
    expect(s.hooks.PreToolUse[0]!.hooks[0]!.command).toEndWith("pretool-hook.ts '/tmp/x y/rules.json'");
  });
  test("the command hook script: reads the policy file and the payload; fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uq-hook-"));
    try {
      const file = join(dir, "rules.json");
      writeFileSync(file, JSON.stringify(policy([{ rule: "Bash(rm *)", action: "deny" }])));
      const run = async (f: string, payload: string) => {
        const p = Bun.spawn(["sh", "-c", rulesHookCommand(f)], { stdin: new Blob([payload]), stdout: "pipe" });
        const out = await new Response(p.stdout).text();
        return { code: await p.exited, out: JSON.parse(out) };
      };
      const deny = await run(file, JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -f x" } }));
      expect(deny).toEqual({ code: 0, out: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: 'Blocked by UniQlaw permission rule "deny Bash(rm *)".' } } });
      expect((await run(file, JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }))).out).toEqual({});
      expect((await run(join(dir, "missing.json"), "{}")).out.hookSpecificOutput.permissionDecision).toBe("deny");
      expect((await run(file, "not json")).out.hookSpecificOutput.permissionDecision).toBe("deny");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("jsonl", () => {
  test("parses assistant blocks, tentative end, tool results, stop hook", () => {
    const a = parseLine(JSON.stringify({ type: "assistant", uuid: "u", message: { id: "m1", model: "x", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }] } }));
    expect(a.map((e) => e.type)).toEqual(["assistant-text", "turn-end"]);
    expect(a[1].tentative).toBeUndefined();
    const t = parseLine(JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "hmm" }] } }));
    expect(t[1].tentative).toBe(true);
    const r = parseLine(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: [{ type: "text", text: "no" }] }] } }));
    expect(r[0]).toMatchObject({ type: "user-tool-result", toolUseId: "x", toolResultIsError: true, toolResult: "no" });
    expect(parseLine(JSON.stringify({ type: "system", subtype: "stop_hook_summary" }))[0].type).toBe("stop-hook-summary");
  });
  test("locate by id across project dirs + tailer reads only new bytes", async () => {
    const home = mkdtempSync(join(tmpdir(), "uq-cc-"));
    const env = { CLAUDE_CONFIG_DIR: home };
    const p = expectedJsonlPath("abc", "/some/other cwd", env);
    expect(locateJsonl("abc", env)).toBeUndefined();
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "old" }] } }) + "\n");
    expect(locateJsonl("abc", env)).toBe(p);
    const got: JsonlEvent[] = [];
    const t = new JsonlTailer({ locate: () => locateJsonl("abc", env), startAt: "end", onEvent: (e) => got.push(e), pollMs: 20 });
    t.start();
    await Bun.sleep(50);
    appendFileSync(p, '{"type":"api-request-blob","x":1}\n' + JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "new" }] } }) + "\n{\"type\":\"user\",");
    await Bun.sleep(80);
    appendFileSync(p, '"message":{"content":"[Request interrupted by user]"}}\n');
    await Bun.sleep(80);
    t.stop();
    expect(got.filter((e) => e.type === "assistant-text").map((e) => e.text)).toEqual(["new"]);
    expect(got.some((e) => e.type === "user-message" && isInterruptMarker(e.userText!))).toBe(true);
  });
});

describe("classify + prompt + mcp + credentials", () => {
  test("classifiers", () => {
    expect(classifyInternalOutput("<local-command-stdout>Set model to sonnet (claude-sonnet)</local-command-stdout>")).toEqual({ kind: "model-switch", model: "sonnet" });
    expect(isRejectionText("[Request interrupted by user for tool use]")).toBe(true);
    expect(isInterruptMarker("[Request interrupted by user for tool use]")).toBe(false);
  });
  test("prompt lists gateway tools; mcp config alwaysLoad", () => {
    const s = composeAppendSystemPrompt({ parts: { fragments: [{ id: "a", text: "IDENTITY" }] }, permissions: DEFAULT_PERMISSIONS, cwd: "/w", mcpToolNames: ["agent_ask"] });
    expect(s).toContain("IDENTITY");
    expect(s).toContain("mcp__uniqlaw__agent_ask");
    expect(s).toContain("/w");
    expect(mcpConfigObject("http://x").mcpServers.uniqlaw.alwaysLoad).toBe(true);
  });
  test("the dir-scope exception of the daemon's prompt (the inbox of files sent to the session) is kept in Claude's own", () => {
    const parts = { fragments: [{ id: "dir-scope", text: "CRITICAL…\nOne exception: files other agents send you (send_file) are kept in /m/inbox; you may read them there." }] };
    const s = composeAppendSystemPrompt({ parts, permissions: { ...DEFAULT_PERMISSIONS, level: "moderate" }, cwd: "/w" });
    expect(s.split("One exception:").length).toBe(3); // the daemon's fragment, and Claude's own dir scope
  });
  test("native memory off → Claude auto-memory and auto-dream disabled (CLI flag and SDK option)", () => {
    expect(nativeMemoryArgs(false)).toEqual(["--settings", '{"autoMemoryEnabled":false,"autoDreamEnabled":false}']);
    expect(nativeMemoryArgs(undefined)).toEqual([]);
    expect(nativeMemoryArgs(true)).toEqual([]);
    expect(nativeMemorySettings(false)).toEqual({ settings: { autoMemoryEnabled: false, autoDreamEnabled: false } });
    // One --settings flag: without a permission hook exactly nativeMemoryArgs; with one, merged.
    for (const m of [false, true, undefined]) expect(claudeSettingsArgs({ nativeMemory: m, file: "/nonexistent/settings.json" })).toEqual(nativeMemoryArgs(m));
    // With the hook: merged settings in a 0600 file, the flag names the file (the hook URL carries a token: not in argv).
    const hook = { hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http", url: "http://h/hook/t/permission", timeout: 10 }] }] } };
    const sdir = mkdtempSync(join(tmpdir(), "uq-settings-"));
    try {
      const file = join(sdir, "settings.json");
      const args = claudeSettingsArgs({ nativeMemory: false, file, permissionHook: { url: "http://h/hook/t/permission", timeoutSec: 10 } });
      expect(args).toEqual(["--settings", file]);
      expect(args.join(" ")).not.toContain("/hook/");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false, ...hook });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      claudeSettingsArgs({ nativeMemory: true, file, permissionHook: { url: "http://h/hook/t/permission", timeoutSec: 10 } });
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(hook);
      // Both hooks: one settings file with PreToolUse (the rules) and PermissionRequest (the judge).
      claudeSettingsArgs({ nativeMemory: true, file, rulesHook: { command: "x" }, permissionHook: { url: "http://h/hook/t/permission", timeoutSec: 10 } });
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: { ...rulesHookSettings("x").hooks, ...hook.hooks } });
    } finally { rmSync(sdir, { recursive: true, force: true }); }
    expect(nativeMemorySettings(true)).toEqual({});
  });
  test("credential env", async () => {
    delete process.env.UQ_TEST_KEY; // other test files in the same `bun test` run may have set it
    expect(await claudeEnvForCredential({ kind: "anthropic-api-key", key: { env: "UQ_TEST_KEY" } }).catch((e) => String(e))).toContain("UQ_TEST_KEY");
    process.env.UQ_TEST_KEY = "k";
    expect(await claudeEnvForCredential({ kind: "anthropic-api-key", key: { env: "UQ_TEST_KEY" } })).toEqual({ ANTHROPIC_API_KEY: "k" });
    expect(await claudeEnvForCredential({ kind: "gcp", project: "p", location: "us-east5" })).toMatchObject({ CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "p", CLOUD_ML_REGION: "us-east5" });
    expect(await claudeEnvForCredential({ kind: "aws", region: "us-west-2", profile: "dev" })).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "dev" });
    expect(await claudeEnvForCredential({ kind: "provider-login", provider: "claude", home: "/tmp/cc" })).toEqual({ CLAUDE_CONFIG_DIR: "/tmp/cc" });
    await expect(claudeEnvForCredential({ kind: "openai-api-key", key: { env: "X" } })).rejects.toThrow();
  });
});

test("Claude Code's Bash tool shell: CLAUDE_CODE_SHELL (bash/zsh), else $SHELL (bash/zsh), else zsh if present, else bash; PowerShell tool: pwsh", () => {
  const has = (b: string) => (b === "zsh" ? "/usr/bin/zsh" : null);
  expect(claudeShellDialects({ CLAUDE_CODE_SHELL: "/opt/homebrew/bin/bash", SHELL: "/bin/zsh" }, has)).toEqual({ bash: "bash", powershell: "powershell" });
  expect(claudeShellDialects({ CLAUDE_CODE_SHELL: "/usr/bin/fish", SHELL: "/bin/bash" }, has).bash).toBe("bash");
  expect(claudeShellDialects({ SHELL: "/usr/bin/fish" }, has).bash).toBe("zsh");
  expect(claudeShellDialects({ SHELL: "/usr/bin/fish" }, () => null).bash).toBe("bash");
  expect(claudeShellDialects({ SHELL: "/bin/zsh" }, () => null).bash).toBe("zsh");
});

describe("path rules (settings.pathRules, docs §20.7)", () => {
  test("compiled entries → deny rules: none closes reads and edits, read closes edits; directories also by /**", async () => {
    const { pathRuleDenies, buildPermissionArgs: build } = await import("../src/index.ts");
    const r = { rules: [], strict: false, compiled: [
      { path: "/p/.uniqlaw/state.db", dir: false, access: "none" as const },
      { path: "/p/.uniqlaw/logs", dir: true, access: "read" as const },
      { path: "/p/has space", dir: false, access: "none" as const },
    ] };
    const d = pathRuleDenies(r);
    expect(d).toEqual(expect.arrayContaining(["Read(//p/.uniqlaw/state.db)", "Grep(//p/.uniqlaw/state.db)", "Edit(//p/.uniqlaw/state.db)",
      "Edit(//p/.uniqlaw/logs)", "Edit(//p/.uniqlaw/logs/**)", "Write(//p/.uniqlaw/logs/**)"]));
    expect(d.some((x) => x.startsWith("Read(//p/.uniqlaw/logs"))).toBe(false);
    expect(d.some((x) => x.includes("has space"))).toBe(false); // left to the core gate
    const args = build(DEFAULT_PERMISSIONS, { pathRules: r });
    expect(args[args.indexOf("--disallowedTools") + 1]!.split(" ")).toContain("Read(//p/.uniqlaw/state.db)");
    expect(args).not.toContain("--strict-mcp-config"); // path rules alone are no tool policy
  });
});
