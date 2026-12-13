// SessionSpec.toolPolicy → agy --settings rules, flags and the PreToolUse hook (behaviour checked on agy 1.5.25).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, silentLogger, type ToolPolicy } from "@uniqlaw/core";
import { AGY_CAPABILITIES, AgySession, hookDecision, permissionArgs, toolPolicyArgs } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const A2A: ToolPolicy = { mode: "allow", groups: ["web", "files.read"] };
const autoAllow = { ...DEFAULT_PERMISSIONS, approval: { mode: "auto-allow" as const, timeoutSec: 1 } };

test("declares toolPolicy", () => { expect(AGY_CAPABILITIES.toolPolicy).toBe(true); });

test("A2A default: no commands, writes, browser actions or .uniqlaw reads; skip flag dropped", () => {
  const p = toolPolicyArgs(permissionArgs(autoAllow), A2A, "/proj");
  expect(p.flags).not.toContain("--dangerously-skip-permissions");
  expect(p.settings.permissions.deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "execute_url(*)", "read_file(/proj/.uniqlaw)", "read_file(.uniqlaw/)"]));
  expect(p.settings.permissions.deny).not.toContain("read_file(*)");
  expect(p.settings.permissions.deny).not.toContain("read_url(*)");
  // auto-allow → the granted groups' rules instead of the flag; UniQlaw's MCP server stays reachable
  expect(p.settings.permissions.allow).toEqual(["mcp(uniqlaw/*)", "read_file(*)", "read_url(*)"]);
  expect(p.hook).toEqual({ policy: A2A, cwd: "/proj" });
});

test("without auto-allow the policy only narrows: no allow rules added", () => {
  const p = toolPolicyArgs(permissionArgs(DEFAULT_PERMISSIONS), A2A, "/proj");
  expect(p.settings.permissions.allow).toEqual(["mcp(uniqlaw/*)"]);
});

test("foreign MCP allow rules are dropped under any policy", () => {
  const base = permissionArgs({ ...DEFAULT_PERMISSIONS, allowTools: ["mcp(github/*)", "mcp(*)", "mcp(uniqlaw/notify)", "Bash(ls)"] });
  const p = toolPolicyArgs(base, { mode: "deny", groups: ["cron"] }, "/proj");
  expect(p.settings.permissions.allow).toEqual(["mcp(uniqlaw/*)", "mcp(uniqlaw/notify)", "command(ls)"]);
});

test("deny mode: only the denied groups' rules; denied rules removed from allow", () => {
  const p = toolPolicyArgs(permissionArgs(autoAllow), { mode: "deny", groups: ["bash"] }, "/proj");
  expect(p.settings.permissions.deny).toEqual(["command(*)", "execute_url(*)", "read_file(/proj/.uniqlaw)", "read_file(.uniqlaw/)"]);
  expect(p.settings.permissions.allow).toEqual(["mcp(uniqlaw/*)", "write_file(*)", "read_file(*)", "read_url(*)"]);
  const w = toolPolicyArgs(permissionArgs(DEFAULT_PERMISSIONS), { mode: "deny", groups: ["web", "files.read"] }, "/proj");
  expect(w.settings.permissions.deny).toEqual(expect.arrayContaining(["read_file(*)", "read_url(*)", "execute_url(*)"]));
});

test("hook: tools by group, MCP by server, unknown tools by mode, .uniqlaw reads", () => {
  const h = { policy: A2A, cwd: "/proj" };
  const d = (name: string, args: Record<string, unknown> = {}) => hookDecision(h, { name, args }).decision;
  expect(d("read_file", { Path: "/proj/a.txt" })).toBe("allow");
  expect(d("search_web", { query: "x" })).toBe("allow");
  for (const t of ["run_command", "write_file", "edit_file", "invoke_subagent", "define_subagent", "swarm", "schedule", "generate_image",
    "open_browser_url", "execute_browser_javascript", "browser_click_element", "browser_subagent", "ask_question", "delete_knowledge"]) expect(d(t)).toBe("deny");
  expect(d("call_mcp_tool", { ServerName: "uniqlaw", ToolName: "notify" })).toBe("allow");
  expect(d("call_mcp_tool", { ServerName: "github", ToolName: "x" })).toBe("deny");
  expect(d("list_resources", {})).toBe("deny");
  expect(d("finish")).toBe("allow");
  expect(d("read_file", { Path: "/proj/.uniqlaw/state.db" })).toBe("deny");
  expect(d("view_file", { AbsolutePath: ".uniqlaw/settings.json" })).toBe("deny");
  expect(d("list_dir", { DirectoryPath: "file:///proj/.uniqlaw" })).toBe("deny");
  expect(hookDecision(h, { name: "run_command" }).reason).toContain("bash");

  const deny = { policy: { mode: "deny", groups: ["bash"] } as ToolPolicy, cwd: "/proj" };
  expect(hookDecision(deny, { name: "delete_knowledge" }).decision).toBe("allow");   // unknown: on in deny mode
  expect(hookDecision(deny, { name: "write_file" }).decision).toBe("allow");
  expect(hookDecision(deny, { name: "open_browser_url" }).decision).toBe("deny");    // browser = web + bash
  expect(hookDecision(deny, { name: "call_mcp_tool", args: { ServerName: "other" } }).decision).toBe("deny");
});

test("session writes hooks.json + policy file; the hook script answers", async () => {
  const ws = mkdtempSync(join(tmpdir(), "uq-agy-tp-")); dirs.push(ws);
  const hookCmd = [process.execPath, join(import.meta.dir, "..", "src", "policy-hook.ts")];
  const s = new AgySession({ agyPath: "agy", cwd: ws, env: {}, workspaceDir: join(ws, "w it's"), settings: {}, flags: [], extraArgs: [], log: silentLogger,
    policyHook: { command: hookCmd, policy: { policy: A2A, cwd: ws } } });
  const hooks = JSON.parse(readFileSync(join(ws, "w it's", ".agents", "hooks.json"), "utf8"));
  const cmd: string = hooks["uniqlaw-tool-policy"].PreToolUse[0].hooks[0].command;
  expect(hooks["uniqlaw-tool-policy"].PreToolUse[0].matcher).toBe("*");
  const run = (toolCall: object) => {
    const p = Bun.spawnSync(["/bin/sh", "-c", cmd], { stdin: Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", toolCall })) });
    return JSON.parse(p.stdout.toString());
  };
  expect(run({ name: "run_command", args: { CommandLine: "ls" } }).decision).toBe("deny");
  expect(run({ name: "read_file", args: { Path: join(ws, "a.txt") } })).toEqual({ decision: "allow" });
  await s.close();
});
