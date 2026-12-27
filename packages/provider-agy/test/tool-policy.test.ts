// Permission rules (docs §10.5) → agy --settings rules, flags and the PreToolUse hook (behaviour checked on agy
// 1.5.25 / 1.5.30, headless).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, parseRules, presetRules, resolvePermissions, parsePermissionsFile, silentLogger, toolPolicyOf,
  type PermissionPolicy, type PermissionRule,
} from "@uniqlaw/core";
import { AGY_CAPABILITIES, AgySession, hookDecision, hookPolicy, permissionArgs } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const perms = (rules: Pick<PermissionRule, "rule" | "action">[], o: Partial<PermissionPolicy> = {}): PermissionPolicy =>
  ({ ...DEFAULT_PERMISSIONS, ...o, rules: [...presetRules(o.level ?? "moderate"), ...parseRules(rules)] });
/** The A2A default of `uniqlaw init` (deny *, then Read / WebFetch / WebSearch back to `default`). */
/** What the old mode `allow` became: an `allow *` rule at the top of the table (after the level's preset, which it
 *  overrides; the table rules after it still decide). */
const allowAll = (p: PermissionPolicy): PermissionPolicy =>
  ({ ...p, rules: [...p.rules.filter((r) => r.preset), ...parseRules([{ rule: "*", action: "allow" }]), ...p.rules.filter((r) => !r.preset)] });
const a2a = resolvePermissions(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), { channelKey: "a2a:x", kind: "a2a", profile: "p" });

test("declares toolPolicy and liveRules", () => {
  expect(AGY_CAPABILITIES.toolPolicy).toBe(true);
  expect(AGY_CAPABILITIES.liveRules).toBe(true);
});

test("A2A default: native deny rules for commands, writes and browser actions; never the skip flag", () => {
  const p = permissionArgs(a2a, toolPolicyOf(a2a.rules));
  expect(p.flags).toEqual([]);
  expect(p.settings.permissions.deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "execute_url(*)"]));
  expect(p.settings.permissions.deny).not.toContain("read_file(*)");
  expect(p.settings.permissions.deny).not.toContain("read_url(*)");
  expect(p.settings.permissions.allow).toEqual(["mcp(uniqlaw/*)"]);
});

test("no whole tool off → no deny rules; locked → plan mode; `allow *` adds no flag", () => {
  expect(permissionArgs(DEFAULT_PERMISSIONS, toolPolicyOf(DEFAULT_PERMISSIONS.rules)).settings.permissions.deny).toBeUndefined();
  expect(permissionArgs(perms([], { level: "locked" })).flags).toEqual(["--mode", "plan"]);
  expect(permissionArgs(allowAll(perms([]))).flags).toEqual([]);
  // The profile's own mode is taken as is, but not for a remote caller's session (the level names it there).
  expect(permissionArgs(perms([]), undefined, undefined, "auto").flags).toEqual(["--mode", "auto"]);
  expect(permissionArgs(perms([]), undefined, undefined, "auto", { remote: true }).flags).toEqual([]);
  expect(permissionArgs(perms([], { level: "locked" }), undefined, undefined, "auto", { remote: true }).flags).toEqual(["--mode", "plan"]);
  const strict = perms([], { level: "strict" });
  expect(permissionArgs(strict, toolPolicyOf(strict.rules)).settings.permissions.deny).toEqual(["command(*)", "read_url(*)", "execute_url(*)"]);
  // a whole-tool deny with an exception under it isn't off: the hook holds it
  const ex = perms([{ rule: "Bash", action: "deny" }, { rule: "Bash(git status *)", action: "allow" }]);
  expect(toolPolicyOf(ex.rules)).toBeUndefined();
});

test("hook: the table decides every tool call; allow → auto_approve, deny → deny, default / no match → agy's checks for reads, else deny with a note", () => {
  const p = perms([
    { rule: "Bash(rm *)", action: "deny" },
    { rule: "Bash(git push *)", action: "default" },
    { rule: "Bash(git status *)", action: "allow" },
    { rule: "Mcp(github)", action: "deny" },
    { rule: "WebFetch(domain:evil.example)", action: "deny" },
    { rule: "Agent", action: "deny" },
  ]);
  const h = hookPolicy(p, "/proj");
  const d = (name: string, args: Record<string, unknown> = {}) => hookDecision(h, { name, args });
  expect(d("run_command", { CommandLine: "rm -rf x" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("deny Bash(rm *)") });
  expect(d("run_command", { CommandLine: "ls && rm a" }).decision).toBe("deny");
  expect(d("run_command", { CommandLine: "git status -s && rm a" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("deny Bash(rm *)") });
  expect(d("run_command", { CommandLine: "git push origin main" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("operator's approval") });
  expect(d("run_command", { CommandLine: "git status -s" }).decision).toBe("auto_approve");
  expect(d("run_command", { CommandLine: "echo hi" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("no permission rule allows this") }); // no operator to ask
  expect(d("command_status", { CommandId: "1" }).decision).toBe("allow");                 // no command of its own
  expect(d("send_command_input", { Input: "rm x\n" }).decision).toBe("deny");            // can't be read: only whole-tool rules → default → deny
  expect(d("call_mcp_tool", { ServerName: "github", ToolName: "create_issue" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("deny Mcp(github)") });
  expect(d("call_mcp_tool", { ServerName: "linear", ToolName: "x" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("operator's approval") }); // no rule
  expect(d("call_mcp_tool", { ServerName: "uniqlaw", ToolName: "notify" }).decision).toBe("allow"); // UniQlaw's own: the gateway decides
  expect(d("read_url_content", { Url: "https://evil.example/x" }).reason).toContain("domain:evil.example");
  expect(d("read_file", { Path: "/proj/a.txt" }).decision).toBe("allow");
  expect(d("search_web", { query: "x" }).decision).toBe("allow");
  expect(d("open_browser_url", { Url: "https://evil.example/" }).decision).toBe("deny");
  for (const t of ["invoke_subagent", "define_subagent", "swarm", "browser_subagent"]) expect(d(t).reason).toContain("deny Agent");
  expect(d("finish").decision).toBe("allow");
  // moderate preset: writes outside the workspace are refused
  expect(d("write_to_file", { TargetFile: "/elsewhere/x.txt", CodeContent: "x" }).reason).toContain("deny Edit(**)");

  // `allow *` first in the table: what no later rule decides is approved by the hook (the sandbox stays on); the later
  // rules still hold, and a later `default` falls back to the deny with a note. It overrides the preset before it.
  const ha = hookPolicy(allowAll(p), "/proj");
  const da = (name: string, args: Record<string, unknown> = {}) => hookDecision(ha, { name, args });
  expect(da("write_to_file", { TargetFile: "/proj/x.txt" }).decision).toBe("auto_approve");
  expect(da("write_to_file", { TargetFile: "/elsewhere/x.txt" }).decision).toBe("auto_approve"); // preset's deny Edit(**) overridden
  expect(da("read_url_content", { Url: "https://ok.example/x" }).decision).toBe("auto_approve");
  expect(da("read_url_content", { Url: "https://evil.example/x" }).reason).toContain("domain:evil.example");
  expect(da("run_command", { CommandLine: "echo hi" }).decision).toBe("auto_approve");
  expect(da("run_command", { CommandLine: "rm x" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("deny Bash(rm *)") });
  expect(da("run_command", { CommandLine: "git push" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("operator's approval") });
  expect(da("call_mcp_tool", { ServerName: "github", ToolName: "x" }).decision).toBe("deny");
  expect(da("invoke_subagent").decision).toBe("deny");
});

test("hook: the A2A default (deny * with Read / web back) — tools by kind, unknown tools off", () => {
  const h = hookPolicy(a2a, "/proj");
  const d = (name: string, args: Record<string, unknown> = {}) => hookDecision(h, { name, args }).decision;
  expect(d("read_file", { Path: "/proj/a.txt" })).toBe("allow");
  expect(d("search_web", { query: "x" })).toBe("allow");
  for (const t of ["run_command", "write_file", "edit_file", "invoke_subagent", "swarm", "schedule", "generate_image",
    "open_browser_url", "execute_browser_javascript", "browser_click_element", "browser_subagent", "ask_question", "delete_knowledge"]) expect(d(t)).toBe("deny");
  expect(d("call_mcp_tool", { ServerName: "github", ToolName: "x" })).toBe("deny");
  expect(d("list_resources", { ServerName: "github" })).toBe("deny");
  expect(d("read_file", { Path: "/proj/.uniqlaw/settings.json" })).toBe("allow"); // no path rules of UniQlaw's own
});

test("session writes hooks.json + policy file; the hook script answers, and refuses when it can't read its policy", async () => {
  const ws = mkdtempSync(join(tmpdir(), "uq-agy-tp-")); dirs.push(ws);
  const hookCmd = [process.execPath, join(import.meta.dir, "..", "src", "policy-hook.ts")];
  const s = new AgySession({ agyPath: "agy", cwd: ws, env: {}, workspaceDir: join(ws, "w it's"), settings: {}, flags: [], extraArgs: [], log: silentLogger,
    policyHook: { command: hookCmd, policy: hookPolicy(a2a, ws) } });
  const hooks = JSON.parse(readFileSync(join(ws, "w it's", ".agents", "hooks.json"), "utf8"));
  const cmd: string = hooks["uniqlaw-tool-policy"].PreToolUse[0].hooks[0].command;
  expect(hooks["uniqlaw-tool-policy"].PreToolUse[0].matcher).toBe("*");
  const run = (toolCall: object, c = cmd) => {
    const p = Bun.spawnSync(["/bin/sh", "-c", c], { stdin: Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", toolCall })) });
    return JSON.parse(p.stdout.toString());
  };
  expect(run({ name: "run_command", args: { CommandLine: "ls" } }).decision).toBe("deny");
  expect(run({ name: "read_file", args: { Path: join(ws, "a.txt") } })).toEqual({ decision: "allow" });
  expect(run({ name: "read_file" }, `${cmd}.missing`).decision).toBe("deny");
  await s.close();
});

test("the mode: plan at locked, none named otherwise; a profile's own options.mode is taken as is", () => {
  const flags = (level: "locked" | "strict" | "moderate" | "unrestricted", mode?: string) => permissionArgs({ ...DEFAULT_PERMISSIONS, level }, undefined, undefined, mode).flags;
  expect((["locked", "strict", "moderate", "unrestricted"] as const).map((l) => flags(l))).toEqual([["--mode", "plan"], [], [], []]);
  // A judge changes nothing here (agy can ask nobody, so no judge is reached either).
  const judge = { provider: "x", mode: "enforce" as const, allowAbove: 0.9, timeoutMs: 1000, audit: false };
  expect((["locked", "strict", "moderate", "unrestricted"] as const).map((level) => permissionArgs({ ...DEFAULT_PERMISSIONS, level, judge }).flags)).toEqual([["--mode", "plan"], [], [], []]);
  expect(flags("moderate", "accept-edits")).toEqual(["--mode", "accept-edits"]);
  expect(flags("locked", "auto")).toEqual(["--mode", "auto"]);
  expect(() => flags("moderate", "yolo")).toThrow("options.mode");
  expect(flags("unrestricted").join(" ")).not.toContain("dangerously");
});
