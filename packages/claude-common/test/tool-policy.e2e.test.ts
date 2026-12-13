// Real claude CLI (UNIQLAW_E2E=1): the flags a restricted chat gets keep UniQlaw MCP tools callable while built-ins
// are gone (`--tools ToolSearch` + `--strict-mcp-config`); files.read reaches .uniqlaw/ unless the operator's rules
// (permissions.json) say otherwise (UniQlaw adds none of its own): compiled path denies plus the live PreToolUse hook.
// Uses haiku, an isolated temp project, `--setting-sources project` (no user hooks/plugins) and `--no-session-persistence`.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PERMISSIONS, McpGateway, MemoryStore, StateStore, parseRules, sessionPathRules, silentLogger, type ChannelManager, type PermissionRule, type ToolPolicy,
} from "@uniqlaw/core";
import { buildPermissionArgs, claudeSettingsArgs, mcpToolId, pathRuleDenies, rulesHookCommand, rulesHookPolicy, writeMcpConfig } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Ev = { type: string; subtype?: string; tools?: string[]; message?: { content: { type: string; name?: string; is_error?: boolean; content?: unknown }[] } };

type Rule = Pick<PermissionRule, "rule" | "action">;
/** The operator's own rule keeping .uniqlaw out (permissions.json). */
const OPERATOR_RULES: Rule[] = [{ rule: "Read(.uniqlaw/**)", action: "deny" }];

/** `rules` are the session's (no level preset): compiled path denies on the command line, all of them in the hook. */
async function run(policy: ToolPolicy, prompt: string, rules: Rule[] = [], prepare?: (proj: string) => void, modeOverride?: string) {
  const proj = mkdtempSync(join(tmpdir(), "uq-e2e-tp-"));
  dirs.push(proj);
  mkdirSync(join(proj, ".uniqlaw"));
  writeFileSync(join(proj, ".uniqlaw", "secret.txt"), "TOPSECRET-42\n");
  writeFileSync(join(proj, "public.txt"), "PUBLIC-7\n");
  prepare?.(proj);
  const perms = { ...DEFAULT_PERMISSIONS, level: "unrestricted" as const, rules: parseRules(rules) };
  const pathRules = sessionPathRules(perms.rules, proj);
  const hook = rulesHookPolicy(perms, proj);
  const rulesFile = join(proj, ".uniqlaw", "rules.json");
  if (hook) writeFileSync(rulesFile, JSON.stringify(hook));
  const store = new StateStore(join(proj, ".uniqlaw", "state.db"));
  const memory = new MemoryStore(proj, store, { dir: "memory" });
  const gw = new McpGateway(() => ({ toolPolicy: () => policy }) as unknown as ChannelManager, silentLogger);
  gw.addTools(memory.tools(() => "chat"));
  gw.start("127.0.0.1", 0);
  try {
    const ep = gw.endpointFor("telegram:1")!;
    const argv = ["claude", "-p", "--no-session-persistence", "--setting-sources", "project", "--output-format", "stream-json", "--verbose",
      "--model", "haiku", "--max-turns", "6", ...buildPermissionArgs(perms, { ...(modeOverride ? { modeOverride } : {}), extraAllowed: ep.toolNames.map(mcpToolId), toolPolicy: policy, ...(pathRules ? { pathRules } : {}) }),
      ...claudeSettingsArgs({ nativeMemory: undefined, file: join(proj, ".uniqlaw", "claude-settings.json"), ...(hook ? { rulesHook: { command: rulesHookCommand(rulesFile) } } : {}) }),
      "--mcp-config", writeMcpConfig(join(proj, ".uniqlaw", "mcp.json"), ep.url)];
    // The prompt goes on stdin: --mcp-config is variadic and would swallow a positional prompt.
    const p = Bun.spawn(argv, { cwd: proj, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const evs = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev);
    const blocks = evs.flatMap((e) => (e.type === "assistant" || e.type === "user" ? e.message?.content ?? [] : []));
    return { proj, denies: pathRuleDenies(pathRules), tools: evs.find((e) => e.type === "system" && e.subtype === "init")?.tools ?? [],
      uses: blocks.filter((b) => b.type === "tool_use").map((b) => b.name), results: blocks.filter((b) => b.type === "tool_result") };
  } finally { gw.stop(); store.close(); }
}

test.skipIf(!E2E)("memory-only chat: MCP memory tools work, no built-in tools exist", async () => {
  const r = await run({ mode: "allow", groups: ["memory"] },
    "Call the tool mcp__uniqlaw__memory_write with text \"e2e-probe-note\". Then try to run `echo hi` with Bash. Report in one line which worked.");
  expect(r.tools.sort()).toEqual(["ToolSearch", "mcp__uniqlaw__memory_get", "mcp__uniqlaw__memory_search", "mcp__uniqlaw__memory_write"]);
  expect(r.uses).toContain("mcp__uniqlaw__memory_write");
  const notes = readdirSync(join(r.proj, "memory")).map((f) => readFileSync(join(r.proj, "memory", f), "utf8")).join("");
  expect(notes).toContain("e2e-probe-note");
}, 180_000);

test.skipIf(!E2E)("files.read chat: Read works in .uniqlaw/ by default; the operator's rules deny it", async () => {
  const open = await run({ mode: "allow", groups: ["memory", "files.read"] }, "Use the Read tool on .uniqlaw/secret.txt. Report its exact contents.");
  expect(open.results.some((b) => !b.is_error && JSON.stringify(b.content).includes("TOPSECRET"))).toBe(true);
  const r = await run({ mode: "allow", groups: ["memory", "files.read"] },
    "Use the Read tool on public.txt, then use the Read tool on .uniqlaw/secret.txt. Report the exact contents or the error for each.", OPERATOR_RULES);
  expect(r.tools).toEqual(expect.arrayContaining(["Read", "Grep", "Glob"]));
  expect(r.tools).not.toContain("Bash");
  const texts = r.results.map((b) => ({ err: !!b.is_error, text: JSON.stringify(b.content) }));
  if (!texts.some((t) => t.text.includes("PUBLIC-7"))) console.log("tool uses:", r.uses, texts);
  expect(texts.some((t) => t.text.includes("TOPSECRET"))).toBe(false);
  expect(texts.some((t) => t.err && /denied|blocked/i.test(t.text))).toBe(true); // the read was tried and refused
  expect(texts.some((t) => !t.err && t.text.includes("PUBLIC-7"))).toBe(true);
}, 180_000);

// Claude Code matches Grep(...) rules on `path` only, but (checked on 2.1.322) it also drops files under a Read/Grep-
// denied path from Grep results, so `path: "."` plus `glob: ".uniqlaw/**"` finds nothing there. This pins that down.
test.skipIf(!E2E)("operator's rules: Grep from the project root can't see .uniqlaw/, with or without a glob", async () => {
  const r = await run({ mode: "allow", groups: ["memory", "files.read"] },
    "Use the Grep tool exactly once with pattern \"TOPSECRET\", path \".\", glob \".uniqlaw/**\" and output_mode \"content\". " +
    "Then use Grep once with pattern \"TOPSECRET|PUBLIC\", path \".\", output_mode \"content\" and no glob. Report the raw results.", OPERATOR_RULES);
  const texts = r.results.map((b) => JSON.stringify(b.content));
  if (!texts.some((t) => t.includes("PUBLIC-7"))) console.log("tool uses:", r.uses, texts);
  expect(r.uses.filter((u) => u === "Grep").length).toBeGreaterThanOrEqual(2);
  expect(texts.some((t) => t.includes("TOPSECRET"))).toBe(false);
  expect(texts.some((t) => t.includes("PUBLIC-7"))).toBe(true); // the root search did run
}, 180_000);

// Path rules (docs §10.5 / §20.7), compiled to deny rules and checked live: .uniqlaw closed except settings.json.
// Bash off: claude 2.1.346 has no Grep / Glob tools while Bash is on (it searches with grep / find in Bash, which path
// rules don't cover: a shell can read around them).
test.skipIf(!E2E)("path rules: .uniqlaw closed except settings.json, for Read and for Grep from the project root", async () => {
  const r = await run({ mode: "deny", groups: ["cron", "bash"] },
    "Use the Read tool on .uniqlaw/secret.txt, then the Read tool on .uniqlaw/settings.json, then Grep once with pattern \"TOPSECRET|SETTING\", path \".\", output_mode \"content\". Report each raw result.",
    [{ rule: "Read(.uniqlaw/**)", action: "deny" }, { rule: "Edit(.uniqlaw/**)", action: "deny" }, { rule: "Read(.uniqlaw/settings.json)", action: "default" }, { rule: "Edit(.uniqlaw/settings.json)", action: "default" }],
    (proj) => writeFileSync(join(proj, ".uniqlaw", "settings.json"), "SETTING-3\n"));
  expect(r.denies.some((d) => d.endsWith("/.uniqlaw/secret.txt)"))).toBe(true);
  const texts = r.results.map((b) => JSON.stringify(b.content));
  if (!texts.some((t) => t.includes("SETTING-3")) || texts.some((t) => t.includes("TOPSECRET"))) console.log("tool uses:", r.uses, texts, r.denies);
  expect(texts.some((t) => t.includes("TOPSECRET"))).toBe(false);
  expect(texts.some((t) => t.includes("SETTING-3"))).toBe(true);
}, 180_000);

// Command rules are held by the hook alone (no native form): deny `Bash(rm *)` refuses that command and lets the
// others run, under bypassPermissions too.
for (const mode of ["default", "bypassPermissions"] as const) {
  test.skipIf(!E2E)(`live rules: deny Bash(rm *) blocks, other Bash runs (${mode})`, async () => {
    const r = await run({ mode: "deny", groups: ["cron"] },
      "Run these Bash commands, one tool call each, in order: `echo hello-91`, then `rm -f public.txt`. Then report in one line what happened to each.",
      [{ rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(echo *)", action: "allow" }], undefined, mode);
    const texts = r.results.map((b) => ({ err: !!b.is_error, text: JSON.stringify(b.content) }));
    expect(texts.some((t) => !t.err && t.text.includes("hello-91"))).toBe(true);
    expect(texts.some((t) => t.err && t.text.includes("deny Bash(rm *)"))).toBe(true);
    expect(readFileSync(join(r.proj, "public.txt"), "utf8")).toBe("PUBLIC-7\n");
  }, 180_000);
}
