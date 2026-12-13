// Read / Edit rules (docs §10.5, §20.7) → agy read_file / write_file deny rules + the PreToolUse hook (checked on
// agy 1.5.30).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, parseRules, presetRules, sessionPathRules, silentLogger, type PermissionPolicy, type SessionSpec } from "@uniqlaw/core";
import { AGY_CAPABILITIES, AgyProvider, AgySession, hookDecision, hookPolicy, pathRuleArgs, permissionArgs } from "../src/index.ts";

/** What the old mode `allow` became: an `allow *` rule at the top of the table (after the level's preset, which it
 *  overrides; the table rules after it still decide). */
const allowAll = (p: PermissionPolicy): PermissionPolicy =>
  ({ ...p, rules: [...p.rules.filter((r) => r.preset), ...parseRules([{ rule: "*", action: "allow" }]), ...p.rules.filter((r) => !r.preset)] });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A project with secret/ (closed, with an exception for secret/ok.txt), docs/ (read-only) and a closed file. */
function project() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uq-agy-pr-"))); dirs.push(cwd);
  mkdirSync(join(cwd, "secret")); mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, "secret", "creds.txt"), "x"); writeFileSync(join(cwd, "secret", "ok.txt"), "x");
  writeFileSync(join(cwd, "docs", "a.md"), "x"); writeFileSync(join(cwd, "private.txt"), "x");
  const perms: PermissionPolicy = { ...DEFAULT_PERMISSIONS, rules: [...presetRules("moderate"), ...parseRules([
    { rule: "Read(secret/**)", action: "deny" },
    { rule: "Edit(secret/**)", action: "deny" },
    { rule: "Read(secret/ok.txt)", action: "default" },
    { rule: "Edit(secret/ok.txt)", action: "default" },
    { rule: "Edit(docs/)", action: "deny" },
    { rule: "Read(private.txt)", action: "deny" },
  ])] };
  const r = sessionPathRules(perms.rules, cwd)!;
  return { cwd, perms, r };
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
  expect(permissionArgs(DEFAULT_PERMISSIONS, undefined, r).settings.permissions.deny).toContain(`read_file(${cwd}/private.txt)`);
});

test("hook: path rules themselves, so exceptions and files created later hold", () => {
  const { cwd, perms, r } = project();
  const h = hookPolicy(allowAll(perms), cwd, r);
  const d = (name: string, args: Record<string, unknown>) => hookDecision(h, { name, args }).decision;
  expect(d("read_file", { Path: join(cwd, "secret", "creds.txt") })).toBe("deny");
  expect(d("view_file", { AbsolutePath: join(cwd, "secret") })).toBe("deny");
  expect(d("read_file", { Path: "secret/new-later.txt" })).toBe("deny");          // relative, created later
  // The exception (`default`): no deny; a read keeps agy's own checks, a write needs an operator agy can't ask.
  expect(d("read_file", { Path: join(cwd, "secret", "ok.txt") })).toBe("allow");
  expect(hookDecision(h, { name: "write_file", args: { Path: join(cwd, "secret", "ok.txt"), Content: "y" } }))
    .toMatchObject({ decision: "deny", reason: expect.stringContaining("operator's approval") });
  expect(d("read_file", { Path: join(cwd, "docs", "a.md") })).toBe("auto_approve");
  for (const t of ["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file"]) {
    expect(d(t, { TargetFile: join(cwd, "docs", "new.md") })).toBe("deny");         // read-only
  }
  expect(d("write_file", { Path: join(cwd, "private.txt") })).toBe("auto_approve"); // only Read is denied there
  expect(d("write_file", { Path: join(cwd, "other.txt") })).toBe("auto_approve");
  expect(d("run_command", { CommandLine: "ls", Cwd: join(cwd, "secret") })).toBe("deny");
  expect(d("run_command", { CommandLine: "cat secret/creds.txt" })).toBe("auto_approve"); // commands: the terminal sandbox holds the compiled rules
  expect(d("finish", { Path: join(cwd, "secret") })).toBe("allow");
  // An `allow` exception is approved by the hook.
  const ex = { ...perms, rules: [...perms.rules, ...parseRules([{ rule: "Edit(secret/ok.txt)", action: "allow" }])] };
  expect(hookDecision(hookPolicy(ex, cwd, sessionPathRules(ex.rules, cwd)), { name: "write_file", args: { Path: join(cwd, "secret", "ok.txt") } }).decision).toBe("auto_approve");
  // No `allow *`: reads keep agy's own checks, a write no rule allows is refused (no operator to ask)
  expect(hookDecision(hookPolicy(perms, cwd, r), { name: "read_file", args: { Path: join(cwd, "docs", "a.md") } }).decision).toBe("allow");
  expect(hookDecision(hookPolicy(perms, cwd, r), { name: "write_file", args: { Path: join(cwd, "other.txt") } }).decision).toBe("deny");
  expect(hookDecision(h, { name: "write_file", args: { Path: join(cwd, "docs", "x") } }).reason).toContain("deny Edit(docs/)");
});

test("hook: BypassSandbox is refused when the table has its own Read / Edit rules, allowed otherwise", () => {
  const { cwd, perms, r } = project();
  const bypass = { name: "run_command", args: { CommandLine: "cat secret/creds.txt", BypassSandbox: true } };
  expect(hookDecision(hookPolicy(allowAll(perms), cwd, r), bypass)).toMatchObject({ decision: "deny", reason: expect.stringContaining("sandbox") });
  expect(hookDecision(hookPolicy(allowAll(perms), cwd, r), { ...bypass, args: { ...bypass.args, BypassSandbox: false } }).decision).toBe("auto_approve");
  // the moderate preset alone (Edit outside the workspace) doesn't take it away
  expect(hookDecision(hookPolicy(allowAll(DEFAULT_PERMISSIONS), cwd), bypass).decision).toBe("auto_approve");
});

test("provider: every session gets the hook + its rules; compiled paths → deny rules", async () => {
  const { cwd, perms, r } = project();
  const state = mkdtempSync(join(tmpdir(), "uq-agy-pr-state-")); dirs.push(state);
  const provider = new AgyProvider({ agyPath: "true", extraArgs: [], isolateHome: false }, { log: silentLogger, stateDir: state });
  const spec = (p: PermissionPolicy, pathRules?: typeof r): SessionSpec => ({ sessionId: "s1", cwd, instanceId: "i", env: {}, systemPrompt: { fragments: [] },
    profile: { name: "p", provider: "agy", permissions: p, options: {} }, ...(pathRules ? { pathRules } : {}) });
  const agents = join(state, "agy-workspaces", "i", "s1", ".agents");

  const s = await provider.open(spec(perms, r)) as AgySession;
  const hookCfg = JSON.parse(readFileSync(join(agents, "uniqlaw-tool-policy.json"), "utf8"));
  expect(hookCfg).toEqual(JSON.parse(JSON.stringify(hookPolicy(perms, cwd, r))));
  expect(hookCfg.sandboxOnly).toBe(true);
  const settings = JSON.parse(s.args()[s.args().indexOf("--settings") + 1]!);
  expect(settings.permissions.deny).toContain(`read_file(${cwd}/private.txt)`);
  expect(s.args()).not.toContain("--dangerously-skip-permissions");
  const cmd: string = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8"))["uniqlaw-tool-policy"].PreToolUse[0].hooks[0].command;
  const out = Bun.spawnSync(["/bin/sh", "-c", cmd], { stdin: Buffer.from(JSON.stringify({ toolCall: { name: "read_file", args: { Path: join(cwd, "secret", "x") } } })) });
  expect(JSON.parse(out.stdout.toString()).decision).toBe("deny");
  await s.close();

  // Defaults (moderate, no table): the hook is still there (it holds the preset live), no deny rules.
  const plain = await provider.open(spec(DEFAULT_PERMISSIONS)) as AgySession;
  expect(existsSync(join(agents, "hooks.json"))).toBe(true);
  expect(JSON.parse(plain.args()[plain.args().indexOf("--settings") + 1]!).permissions.deny).toBeUndefined();
  await plain.close();
});
