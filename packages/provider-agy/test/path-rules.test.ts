// settings.pathRules (docs §20.7) → agy read_file / write_file deny rules + the PreToolUse hook (checked on agy 1.5.30).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, sessionPathRules, silentLogger, type PathRule, type SessionSpec } from "@uniqlaw/core";
import { AGY_CAPABILITIES, AgyProvider, AgySession, hookDecision, pathRuleArgs, permissionArgs, toolPolicyArgs, withPathRules } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A project with secret/ (none, with an exception for secret/ok.txt), docs/ (read) and a plain file. */
function project() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uq-agy-pr-"))); dirs.push(cwd);
  mkdirSync(join(cwd, "secret")); mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, "secret", "creds.txt"), "x"); writeFileSync(join(cwd, "secret", "ok.txt"), "x");
  writeFileSync(join(cwd, "docs", "a.md"), "x"); writeFileSync(join(cwd, "private.txt"), "x");
  const rules: PathRule[] = [
    { path: "secret/**", access: "none" },
    { path: "secret/ok.txt", access: "write" },
    { path: "docs/", access: "read" },
    { path: "private.txt", access: "none" },
  ];
  const r = sessionPathRules(rules, { channelKey: "a2a:x", kind: "a2a", profile: "p" }, cwd)!;
  return { cwd, rules, r };
}

test("declares pathRules: tools", () => { expect(AGY_CAPABILITIES.pathRules).toBe("tools"); });

test("compiled entries → read_file / write_file deny rules (files and dirs, exceptions expanded)", () => {
  const { cwd, r } = project();
  const deny = pathRuleArgs(r);
  expect(deny).toEqual(expect.arrayContaining([
    `read_file(${cwd}/secret/creds.txt)`, `write_file(${cwd}/secret/creds.txt)`,
    `read_file(${cwd}/private.txt)`, `write_file(${cwd}/private.txt)`,
    `write_file(${cwd}/docs)`,
  ]));
  expect(deny).not.toContain(`read_file(${cwd}/docs)`);
  expect(deny.some((d) => d.includes("ok.txt"))).toBe(false);
  expect(deny.some((d) => d.endsWith(`${cwd}/secret)`))).toBe(false); // secret/ has an exception → its children
  expect(pathRuleArgs(undefined)).toEqual([]);
});

test("withPathRules adds to profile and policy deny rules; no rules → args unchanged", () => {
  const { cwd, r } = project();
  const base = permissionArgs({ ...DEFAULT_PERMISSIONS, allowTools: ["Read"] });
  expect(withPathRules(base, undefined)).toBe(base);
  const a = withPathRules(base, r);
  expect(a.settings.permissions.allow).toEqual(base.settings.permissions.allow);
  expect(a.settings.permissions.deny).toContain(`read_file(${cwd}/private.txt)`);
  expect(base.settings.permissions.deny).toBeUndefined();
  const p = withPathRules(toolPolicyArgs(base, { mode: "allow", groups: ["files.read"] }, cwd), r);
  expect(p.settings.permissions.deny).toEqual(expect.arrayContaining(["command(*)", `write_file(${cwd}/docs)`]));
  expect(p.hook.policy).toBeDefined();
});

test("hook without a tool policy: path rules only, everything else allowed", () => {
  const { cwd, rules } = project();
  const h = { pathRules: rules, cwd };
  const d = (name: string, args: Record<string, unknown>) => hookDecision(h, { name, args }).decision;
  expect(d("read_file", { Path: join(cwd, "secret", "creds.txt") })).toBe("deny");
  expect(d("read_file", { Path: join(cwd, "secret") })).toBe("deny");
  expect(d("read_file", { Path: "secret/new-later.txt" })).toBe("deny");          // relative, created later
  expect(d("read_file", { Path: join(cwd, "secret", "ok.txt") })).toBe("allow");  // exception
  expect(d("write_file", { Path: join(cwd, "secret", "ok.txt"), Content: "y" })).toBe("allow");
  expect(d("read_file", { Path: join(cwd, "docs", "a.md") })).toBe("allow");
  for (const t of ["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file"]) {
    expect(d(t, { Path: join(cwd, "docs", "new.md") })).toBe("deny");              // read-only
  }
  expect(d("write_file", { Path: join(cwd, "private.txt") })).toBe("deny");
  expect(d("write_file", { Path: join(cwd, "other.txt") })).toBe("allow");
  expect(d("run_command", { CommandLine: "ls", Cwd: join(cwd, "secret") })).toBe("deny");
  expect(d("run_command", { CommandLine: "cat secret/creds.txt" })).toBe("allow"); // commands are not parsed (bash gap)
  expect(d("call_mcp_tool", { ServerName: "github", ToolName: "x" })).toBe("allow"); // no tool policy
  expect(d("finish", { Path: join(cwd, "secret") })).toBe("allow");
  expect(hookDecision(h, { name: "write_file", args: { Path: join(cwd, "docs", "x") } }).reason).toContain("read-only");
});

test("hook with a tool policy too: path rules first, then the policy", () => {
  const { cwd, rules } = project();
  const h = { policy: { mode: "allow" as const, groups: ["files.read" as const] }, pathRules: rules, cwd };
  expect(hookDecision(h, { name: "read_file", args: { Path: join(cwd, "private.txt") } }).reason).toContain("settings.pathRules");
  expect(hookDecision(h, { name: "read_file", args: { Path: join(cwd, "docs", "a.md") } }).decision).toBe("allow");
  expect(hookDecision(h, { name: "write_file", args: { Path: join(cwd, "other.txt") } }).reason).toContain("tool policy");
});

test("provider: path rules alone get the hook + deny rules; neither policy nor rules → no hook files", async () => {
  const { cwd, r } = project();
  const state = mkdtempSync(join(tmpdir(), "uq-agy-pr-state-")); dirs.push(state);
  const provider = new AgyProvider({ agyPath: "true", extraArgs: [], isolateHome: false }, { log: silentLogger, stateDir: state });
  const spec = (pathRules?: typeof r): SessionSpec => ({ sessionId: "s1", cwd, instanceId: "i", env: {}, systemPrompt: { fragments: [] },
    profile: { name: "p", provider: "agy", permissions: DEFAULT_PERMISSIONS, options: {} }, ...(pathRules ? { pathRules } : {}) });
  const agents = join(state, "agy-workspaces", "i", "s1", ".agents");

  const s = await provider.open(spec(r)) as AgySession;
  const hookCfg = JSON.parse(readFileSync(join(agents, "uniqlaw-tool-policy.json"), "utf8"));
  expect(hookCfg).toEqual({ cwd, pathRules: r.rules });
  expect(existsSync(join(agents, "hooks.json"))).toBe(true);
  const settings = JSON.parse(s.args()[s.args().indexOf("--settings") + 1]!);
  expect(settings.permissions.deny).toContain(`read_file(${cwd}/private.txt)`);
  // the hook script answers from that file
  const cmd: string = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8"))["uniqlaw-tool-policy"].PreToolUse[0].hooks[0].command;
  const out = Bun.spawnSync(["/bin/sh", "-c", cmd], { stdin: Buffer.from(JSON.stringify({ toolCall: { name: "read_file", args: { Path: join(cwd, "secret", "x") } } })) });
  expect(JSON.parse(out.stdout.toString()).decision).toBe("deny");
  await s.close();

  // Same workspace, no rules now: stale hook files go, no deny rules.
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "hooks.json"), "{}"); writeFileSync(join(agents, "uniqlaw-tool-policy.json"), "{}");
  const plain = await provider.open(spec()) as AgySession;
  expect(existsSync(join(agents, "hooks.json"))).toBe(false);
  expect(existsSync(join(agents, "uniqlaw-tool-policy.json"))).toBe(false);
  expect(JSON.parse(plain.args()[plain.args().indexOf("--settings") + 1]!).permissions.deny).toBeUndefined();
  await plain.close();
});
