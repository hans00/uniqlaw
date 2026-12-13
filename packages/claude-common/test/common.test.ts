import { claudeShellDialects } from "../src/index.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2A_DEFAULT_TOOL_POLICY, DEFAULT_PERMISSIONS, type ToolPolicy } from "@uniqlaw/core";
import {
  buildPermissionArgs, claudeToolSets, parseLine, locateJsonl, expectedJsonlPath, JsonlTailer, classifyInternalOutput,
  isInterruptMarker, isRejectionText, nativeMemoryArgs, claudeSettingsArgs, nativeMemorySettings, composeAppendSystemPrompt, mcpConfigObject, claudeEnvForCredential, type JsonlEvent,
} from "../src/index.ts";

describe("permissions", () => {
  test("always pins mode and disallows native cross-session tools", () => {
    const a = buildPermissionArgs(DEFAULT_PERMISSIONS);
    expect(a.slice(0, 2)).toEqual(["--permission-mode", "auto"]); // moderate + ask-operator (v2 parity)
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "strict" })[1]).toBe("default");
    const deny = a[a.indexOf("--disallowedTools") + 1];
    expect(deny).toContain("ListAgents");
    expect(deny).toContain("SendMessage");
  });
  test("unrestricted + auto-allow → bypassPermissions; strict adds Bash deny; extra allow", () => {
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "unrestricted", approval: { mode: "auto-allow", timeoutSec: 1 } })[1]).toBe("bypassPermissions");
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, approval: { mode: "auto-allow", timeoutSec: 1 } })[1]).toBe("auto");
    const s = buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "strict" }, { extraAllowed: ["mcp__uniqlaw"] });
    expect(s[s.indexOf("--disallowedTools") + 1]).toContain("Bash");
    expect(s[s.indexOf("--allowedTools") + 1]).toBe("mcp__uniqlaw");
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "locked" })).toContain("Read,Grep,Glob");
  });
  test("channel tool policy: allow mode keeps only the granted built-ins and drops other MCP servers; deny mode disallows", () => {
    const none = buildPermissionArgs(DEFAULT_PERMISSIONS, { extraAllowed: ["mcp__uniqlaw"] });
    expect(none).not.toContain("--tools");
    expect(none).not.toContain("--strict-mcp-config");
    const a = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["chat", "memory", "web", "files.read"] } });
    const kept = a[a.indexOf("--tools") + 1].split(",");
    expect(kept).toEqual(expect.arrayContaining(["TaskCreate", "WebSearch", "WebFetch", "Read", "Grep", "Glob"]));
    expect(kept).not.toContain("Bash");
    expect(a[a.indexOf("--disallowedTools") + 1]).not.toContain(".uniqlaw"); // no path rules of UniQlaw's own
    expect(a).toContain("--strict-mcp-config");
    const empty = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["memory"] } });
    expect(empty[empty.indexOf("--tools") + 1]).toBe("ToolSearch"); // no built-in tools but the MCP tool loader
    expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "allow", groups: ["web"] } })).toContain("WebSearch,WebFetch");
    const locked = buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "locked" }, { toolPolicy: { mode: "allow", groups: ["files.read", "bash"] } });
    expect(locked[locked.indexOf("--tools") + 1]).toBe("Read,Grep,Glob"); // the profile level still caps it
    const d = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: { mode: "deny", groups: ["bash", "web", "cron"] } });
    expect(d).not.toContain("--tools");
    expect(d).toContain("--strict-mcp-config"); // the user's own MCP servers belong to no group: deny mode drops them too
    expect(d[d.indexOf("--disallowedTools") + 1].split(" ")).toEqual(expect.arrayContaining(["Bash", "Monitor", "WebSearch", "WebFetch", "SendMessage"]));
  });
  test("channel tool policy: every policy is strict about MCP servers; no policy keeps the exact old args", () => {
    for (const toolPolicy of [{ mode: "deny", groups: ["web", "notify"] }, { mode: "deny", groups: ["memory"] }, { mode: "allow", groups: ["memory"] }] as ToolPolicy[]) {
      expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy })).toContain("--strict-mcp-config");
      expect(claudeToolSets(DEFAULT_PERMISSIONS, toolPolicy).strictMcp).toBe(true);
    }
    expect(claudeToolSets(DEFAULT_PERMISSIONS).strictMcp).toBe(false);
    expect(buildPermissionArgs(DEFAULT_PERMISSIONS, { extraAllowed: ["mcp__uniqlaw"] }))
      .toEqual(["--permission-mode", "auto", "--allowedTools", "mcp__uniqlaw", "--disallowedTools", "ListAgents SendMessage"]);
    expect(buildPermissionArgs({ ...DEFAULT_PERMISSIONS, level: "strict" }))
      .toEqual(["--permission-mode", "default", "--disallowedTools", "ListAgents SendMessage Bash WebSearch WebFetch"]);
  });
  test("channel tool policy: ToolSearch stays while any UniQlaw MCP group is granted, even without chat", () => {
    const tools = (groups: string[]) => claudeToolSets(DEFAULT_PERMISSIONS, { mode: "allow", groups } as ToolPolicy).tools;
    const denied = (groups: string[]) => claudeToolSets(DEFAULT_PERMISSIONS, { mode: "deny", groups } as ToolPolicy).deny;
    expect(tools(["memory"])).toEqual(["ToolSearch"]);
    expect(tools(["web", "files.read"])).not.toContain("ToolSearch"); // no MCP tool to load
    expect(tools(["chat"])).toContain("ToolSearch");
    expect(denied(["chat"])).not.toContain("ToolSearch");
    expect(denied(["chat"])).toContain("TaskCreate");
    const allMcp = ["chat", "memory", "cron", "worker", "xsession", "notify"];
    // Deny mode never drops it: plugin MCP tools no group names are still served by the gateway.
    expect(denied(allMcp)).not.toContain("ToolSearch");
  });
  test("A2A default policy (allow web + files.read): those tools only, strict MCP; .uniqlaw rules only from the operator", () => {
    const p = buildPermissionArgs(DEFAULT_PERMISSIONS, { toolPolicy: A2A_DEFAULT_TOOL_POLICY });
    expect(p[p.indexOf("--tools") + 1]!.split(",").sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
    expect(p.filter((x) => x === "--strict-mcp-config")).toHaveLength(1);
    expect(p).not.toContain("--setting-sources");
    expect(p[p.indexOf("--disallowedTools") + 1]!).not.toContain(".uniqlaw");
    const own = buildPermissionArgs({ ...DEFAULT_PERMISSIONS, denyTools: ["Read(./.uniqlaw/**)"] }, { toolPolicy: A2A_DEFAULT_TOOL_POLICY });
    expect(own[own.indexOf("--disallowedTools") + 1]!.split(" ")).toContain("Read(./.uniqlaw/**)");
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
  test("native memory off → Claude auto-memory and auto-dream disabled (CLI flag and SDK option)", () => {
    expect(nativeMemoryArgs(false)).toEqual(["--settings", '{"autoMemoryEnabled":false,"autoDreamEnabled":false}']);
    expect(nativeMemoryArgs(undefined)).toEqual([]);
    expect(nativeMemoryArgs(true)).toEqual([]);
    expect(nativeMemorySettings(false)).toEqual({ settings: { autoMemoryEnabled: false, autoDreamEnabled: false } });
    // One --settings flag: without a permission hook exactly nativeMemoryArgs; with one, merged.
    for (const m of [false, true, undefined]) expect(claudeSettingsArgs({ nativeMemory: m })).toEqual(nativeMemoryArgs(m));
    // With the hook: merged settings in a 0600 file, the flag names the file (the hook URL carries a token: not in argv).
    const hook = { hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http", url: "http://h/hook/t/permission", timeout: 10 }] }] } };
    const sdir = mkdtempSync(join(tmpdir(), "uq-settings-"));
    try {
      const file = join(sdir, "settings.json");
      const args = claudeSettingsArgs({ nativeMemory: false, permissionHook: { url: "http://h/hook/t/permission", timeoutSec: 10, file } });
      expect(args).toEqual(["--settings", file]);
      expect(args.join(" ")).not.toContain("/hook/");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false, ...hook });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      claudeSettingsArgs({ nativeMemory: true, permissionHook: { url: "http://h/hook/t/permission", timeoutSec: 10, file } });
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(hook);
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
