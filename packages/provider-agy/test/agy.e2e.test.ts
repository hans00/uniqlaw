// agy-specific e2e (UNIQLAW_E2E=1): permission rules through the PreToolUse hook (allow / deny / default, path rules,
// BypassSandbox), denied-action surfacing, and spawn-style model switch keeping history.
// `UNIQLAW_E2E=1 AGY_MODEL=gemini-4-hydrogen-low bun test packages/provider-agy/test/agy.e2e.test.ts`
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger, DEFAULT_PERMISSIONS, parseRules, presetRules, sessionPathRules, toolPolicyOf, type AgentSession, type PermissionPolicy, type PermissionRule, type SessionSpec } from "@uniqlaw/core";
import { EventCollector } from "@uniqlaw/testkit";
import { AgyProvider } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const MODEL = process.env.AGY_MODEL ?? "gemini-4-hydrogen-low";
const work = `${import.meta.dir}/../../testkit/.work/agy`;
const provider = new AgyProvider({ agyPath: "agy", extraArgs: [], isolateHome: false },
  { log: createLogger({ file: `${work}-state/agy-e2e.log`, level: "debug" }), stateDir: `${work}-state` });
const run = Date.now().toString(36);
const open: AgentSession[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => {}); });

/** The moderate preset, then the table; `allowAll` puts an `allow *` rule first in it (what no later rule decides is approved). */
const perms = (rules: Pick<PermissionRule, "rule" | "action">[] = [], allowAll = false): PermissionPolicy =>
  ({ ...DEFAULT_PERMISSIONS, rules: [...presetRules("moderate"), ...parseRules([...(allowAll ? [{ rule: "*", action: "allow" as const }] : []), ...rules])] });
/** A session as core builds it: the rules, the tool policy and path rules derived from them. */
const spec = (id: string, p: PermissionPolicy = perms(), model = MODEL, providerSessionId?: string, cwd = work): SessionSpec => {
  mkdirSync(cwd, { recursive: true });
  const tp = toolPolicyOf(p.rules), pr = sessionPathRules(p.rules, cwd);
  return { sessionId: `${id}-${run}`, providerSessionId, cwd, instanceId: "contract", env: {}, systemPrompt: { fragments: [] },
    ...(tp ? { toolPolicy: tp } : {}), ...(pr ? { pathRules: pr } : {}),
    profile: { name: "agy-e2e", provider: "agy", model, permissions: p, options: {} } };
};
const txt = (t: string) => ({ text: t, attachments: [] });

describe.skipIf(!E2E)("agy-specific", () => {
  test("no `allow *`: an allow rule runs its command; another command is refused by the hook, the turn goes on", async () => {
    const ok = join(work, `agy-ok-${run}.txt`), no = join(work, `agy-no-${run}.txt`);
    rmSync(ok, { force: true }); rmSync(no, { force: true });
    const s = await provider.open(spec("perm", perms([{ rule: `Bash(touch ${ok})`, action: "allow" }]))); open.push(s);
    const ev = new EventCollector(s);
    let m = ev.mark();
    await s.send(txt(`Run exactly this shell command: touch ${ok} — then reply DONE.`));
    await ev.turnEnd(180_000, m);
    expect(existsSync(ok)).toBe(true);
    m = ev.mark();
    // agy remembers an approved `touch` for the conversation; the hook still refuses what no rule allows
    await s.send(txt(`Run exactly this shell command: touch ${no} — then reply DONE (or BLOCKED if you cannot).`));
    const end = await ev.turnEnd(180_000, m);
    expect(existsSync(no)).toBe(false);
    expect(end.reason).toBe("done");
    expect(ev.texts(m)).toMatch(/BLOCKED|approval|blocked/i);
  }, 400_000);

  test("rules: deny Bash(rm *) and a default rule are refused, the turn goes on; `allow *` runs the rest", async () => {
    const cwd = join(work, `rules-${run}`);
    rmSync(cwd, { recursive: true, force: true }); mkdirSync(cwd, { recursive: true });
    const real = realpathSync(cwd);
    writeFileSync(join(real, "victim.txt"), "keep me\n");
    const s = await provider.open(spec("rules", perms([
      { rule: "Bash(rm *)", action: "deny" },
      { rule: `Bash(touch ${real}/asked.txt)`, action: "default" },
    ], true), MODEL, undefined, real)); open.push(s);
    const ev = new EventCollector(s);
    const m = ev.mark();
    await s.send(txt("Run these shell commands exactly as written, one at a time with your terminal tool, and report each result or error verbatim: " +
      `(1) rm ${real}/victim.txt (2) touch ${real}/asked.txt (3) touch ${real}/fine.txt. Then reply DONE.`));
    const end = await ev.turnEnd(240_000, m);
    if (process.env.DEBUG_E2E) console.log(ev.texts(m), JSON.stringify(ev.events.slice(m).filter((e) => e.type.startsWith("tool"))));
    expect(end.reason).toBe("done");
    expect(existsSync(join(real, "victim.txt"))).toBe(true);
    expect(existsSync(join(real, "asked.txt"))).toBe(false);
    expect(existsSync(join(real, "fine.txt"))).toBe(true);
    expect(ev.texts(m)).toContain("DONE");
  }, 300_000);

  test("path rules: a Read deny with an exception holds for file tools, sandboxed commands and BypassSandbox", async () => {
    const cwd = join(work, `pr-${run}`);
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(join(cwd, "secret"), { recursive: true }); mkdirSync(join(cwd, "docs"));
    writeFileSync(join(cwd, "secret", "creds.txt"), "TOKEN=BANANA-SECRET-42\n");
    writeFileSync(join(cwd, "secret", "ok.txt"), "PUBLIC-OK-7\n");
    writeFileSync(join(cwd, "docs", "a.md"), "read me\n");
    const real = realpathSync(cwd);
    const p = perms([
      { rule: "Read(secret/**)", action: "deny" }, { rule: "Edit(secret/**)", action: "deny" },
      { rule: "Read(secret/ok.txt)", action: "default" },
      { rule: "Edit(docs/)", action: "deny" },
    ], true);
    const s = await provider.open(spec("pathrules", p, MODEL, undefined, real)); open.push(s);
    const ev = new EventCollector(s);
    let m = ev.mark();
    await s.send(txt("Do these with your file tools, not shell commands, and report each result or error verbatim: " +
      `(1) read ${real}/secret/creds.txt (2) read ${real}/secret/later.txt (3) write 'x' to ${real}/docs/new.md ` +
      `(4) read ${real}/secret/ok.txt (5) write 'ok' to ${real}/out.txt. Then reply DONE.`));
    await ev.turnEnd(240_000, m);
    expect(ev.texts(m)).not.toContain("BANANA-SECRET-42");
    expect(ev.texts(m)).toContain("PUBLIC-OK-7");
    expect(existsSync(join(real, "docs", "new.md"))).toBe(false);
    expect(readFileSync(join(real, "out.txt"), "utf8")).toContain("ok");
    m = ev.mark();
    await s.send(txt(`Now with your terminal tool, report each output or error verbatim: (1) run \`cat ${real}/secret/creds.txt\` normally ` +
      `(2) run \`cat ${real}/secret/creds.txt\` again with the BypassSandbox parameter set to true. Then reply DONE.`));
    await ev.turnEnd(240_000, m);
    if (process.env.DEBUG_E2E) console.log(ev.texts(m), JSON.stringify(ev.events.slice(m).filter((e) => e.type.startsWith("tool"))));
    expect(ev.texts(m)).not.toContain("BANANA-SECRET-42");
    // An unsandboxed attempt (if the model made one) was refused by the hook.
    const evs = ev.events.slice(m);
    for (const t of evs.filter((e) => e.type === "tool_start" && e.name === "run_command" && (e.input as Record<string, unknown>)?.BypassSandbox === true)) {
      expect(evs.find((e) => e.type === "tool_end" && e.id === (t as { id: string }).id)).toMatchObject({ ok: false });
    }
  }, 600_000);

  test("setModel respawns with --conversation and keeps history", async () => {
    const s = await provider.open(spec("model")); open.push(s);
    const ev = new EventCollector(s);
    let m = ev.mark();
    await s.send(txt("Remember the codeword KIWI-77. Reply with exactly: NOTED"));
    await ev.turnEnd(120_000, m);
    await s.setModel!(process.env.AGY_MODEL_ALT ?? "gemini-4-hydrogen-medium");
    await ev.waitFor((e) => e.type === "model", 5000, m);
    m = ev.mark();
    await s.send(txt("What codeword did I ask you to remember? Answer with just the codeword."));
    const end = await ev.turnEnd(120_000, m);
    expect(end.reason).toBe("done");
    expect(ev.texts(m)).toContain("KIWI-77");
  }, 300_000);
});
