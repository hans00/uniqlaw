// Permission rules and the permissions file (docs §10.5): parsing, scope, last match wins, exceptions, requests the
// parser can't fully read, level presets, the derived tool policy, capability gaps and scoped overrides.
import { expect, test } from "bun:test";
import {
  DEFAULT_PERMISSIONS_FILE, decide, parsePermissionsFile, parseRule, parseRules, permissionsWarnings, presetRules,
  resolvePermissions, ruleGaps, ruleRequest, scopeMatches, toolPolicyOf, type ParsedRule, type PermissionRule,
} from "../src/index.ts";

const ctx = { cwd: "/proj" };
const r = (...list: [string, PermissionRule["action"]][]) => parseRules(list.map(([rule, action]) => ({ rule, action })));
const act = (rules: ParsedRule[], tool: string, input: unknown) => decide(rules, ruleRequest(tool, input), ctx).action;

test("parse: Tool or Tool(specifier); `*` / `**` is the whole tool; //abs; unknown tools and bad specifiers refused", () => {
  expect(parseRule({ rule: "Bash(git push *)", action: "deny" })).toEqual({ tool: "Bash", spec: "git push *", action: "deny", strict: false, source: "deny Bash(git push *)" });
  expect(parseRule({ rule: "read", action: "allow" }).tool).toBe("Read");
  expect(parseRule({ rule: "Edit(**)", action: "deny" }).spec).toBeUndefined();
  expect(parseRule({ rule: "Read(//etc/passwd)", action: "deny" }).spec).toBe("/etc/passwd");
  expect(() => parseRule({ rule: "Shell(ls)", action: "deny" })).toThrow(/expected Tool/);
  expect(() => parseRule({ rule: "WebFetch(example.com)", action: "deny" })).toThrow(/domain:/);
  expect(() => parseRule({ rule: "WebSearch(x)", action: "deny" })).toThrow(/no specifier/);
  expect(() => parsePermissionsFile({ rules: [{ rule: "Nope", action: "deny" }] })).toThrow(/rules\.0/);
  expect(() => parsePermissionsFile({ rules: [{ rule: "Bash", action: "block" }] })).toThrow();
});

test("scope: kinds, channel-key prefixes, profiles; all given fields must match", () => {
  const s = (channelKey: string, kind: "chat" | "a2a" | "cron" | "worker", profile = "x") => ({ channelKey, kind, profile });
  expect(scopeMatches(undefined, s("tg:1", "chat"))).toBe(true);
  expect(scopeMatches({ channels: ["a2a:anonymous"] }, s("a2a:anonymous:c1", "a2a"))).toBe(true);
  expect(scopeMatches({ channels: ["a2a:anonymous"] }, s("a2a:anonymousx:c1", "a2a"))).toBe(false);
  expect(scopeMatches({ channels: ["slack:"], kinds: ["chat"] }, s("slack:C1", "chat"))).toBe(true);
  expect(scopeMatches({ channels: ["slack:"], kinds: ["chat"] }, s("slack:C1", "cron"))).toBe(false);
  expect(scopeMatches({ profiles: ["main"] }, s("tg:1", "chat", "main"))).toBe(true);
  expect(scopeMatches({ profiles: ["main"] }, s("tg:1", "chat", "other"))).toBe(false);
});

test("requests: every provider's tool names map to UniQlaw's tools", () => {
  expect(ruleRequest("Bash", { command: "ls" })).toEqual({ tool: "Bash", commands: ["ls"] });
  expect(ruleRequest("execute", { command: ["rm", "-rf", "a b"] })).toEqual({ tool: "Bash", commands: ["rm -rf 'a b'"] });
  expect(ruleRequest("run_command", { CommandLine: "ls" }).commands).toEqual(["ls"]);
  expect(ruleRequest("edit", { filePath: "a", patterns: ["b"] })).toEqual({ tool: "Edit", paths: ["a", "b"] });
  expect(ruleRequest("read_file", { path: "a" })).toEqual({ tool: "Read", paths: ["a"] });
  expect(ruleRequest("WebFetch", { url: "https://x.dev/a" })).toEqual({ tool: "WebFetch", url: "https://x.dev/a" });
  expect(ruleRequest("WebSearch", { query: "x" })).toEqual({ tool: "WebSearch" });
  expect(ruleRequest("Task", {})).toEqual({ tool: "Agent" });
  expect(ruleRequest("mcp__gmail__send", {})).toEqual({ tool: "Mcp", name: "gmail/send" });
  expect(ruleRequest("mcp__uniqlaw__cron_save", {})).toEqual({ tool: "UniQlaw", name: "cron_save", group: "cron" });
  expect(ruleRequest("some_extension_tool", {})).toEqual({ tool: undefined });
});

test("last match wins; `default` carves an exception; per facet, the strictest decides", () => {
  const rules = r(["Bash", "deny"], ["Bash(git status)", "allow"], ["Bash(git *)", "default"], ["Bash(git log *)", "allow"]);
  expect(act(rules, "Bash", { command: "rm -rf x" })).toBe("deny");
  expect(act(rules, "Bash", { command: "git status" })).toBe("default"); // a later rule matches too: it wins
  expect(act(rules, "Bash", { command: "git log -1" })).toBe("allow");
  expect(act(rules, "Bash", { command: "git log -1 && rm -rf x" })).toBe("deny");
  expect(act(rules, "Bash", { command: "git log -1 | git push" })).toBe("default");
  // No matching rule: default (the judge, then the operator); `*` matches every tool, an extension's included.
  expect(act(r(["Bash", "deny"]), "Read", { file_path: "a" })).toBe("default");
  expect(act(r(["*", "deny"]), "some_extension_tool", {})).toBe("deny");
  expect(act(r(["*", "deny"], ["Read", "default"]), "Read", { file_path: "a" })).toBe("default");
});

test("specifiers: command prefixes and globs, domains, MCP server/tool, UniQlaw groups and names, paths", () => {
  expect(act(r(["Bash(npm run:*)", "deny"]), "Bash", { command: "npm run build" })).toBe("deny");
  expect(act(r(["Bash(npm run:*)", "deny"]), "Bash", { command: "npm runx" })).toBe("default");
  expect(act(r(["Bash(curl *example.com*)", "deny"]), "Bash", { command: "curl https://example.com/x" })).toBe("deny");
  expect(act(r(["WebFetch(domain:*.example.com)", "deny"]), "WebFetch", { url: "https://a.example.com/x" })).toBe("deny");
  expect(act(r(["WebFetch(domain:*.example.com)", "deny"]), "WebFetch", { url: "https://example.com/x" })).toBe("deny");
  expect(act(r(["WebFetch(domain:*.example.com)", "deny"]), "WebFetch", { url: "https://badexample.com" })).toBe("default");
  expect(act(r(["Mcp(gmail)", "deny"]), "mcp__gmail__send", {})).toBe("deny");
  expect(act(r(["Mcp(gmail/read*)", "deny"]), "mcp__gmail__send", {})).toBe("default");
  expect(act(r(["UniQlaw(cron)", "deny"]), "mcp__uniqlaw__cron_save", {})).toBe("deny");
  expect(act(r(["UniQlaw(cron)", "deny"], ["UniQlaw(cron_list)", "allow"]), "mcp__uniqlaw__cron_list", {})).toBe("allow");
  expect(act(r(["Read(secret/**)", "deny"]), "Read", { file_path: "/proj/secret/a" })).toBe("deny");
  expect(act(r(["Edit(/proj/src)", "deny"]), "Write", { file_path: "src/a.ts" })).toBe("deny");
});

test("requests that can't be fully read: denies found hold; exceptions and narrower rules turn into default", () => {
  // The parser can't read what runs: a deny the split still finds holds.
  expect(act(r(["Bash(rm *)", "deny"]), "Bash", { command: "sudo -s 'rm -rf x'" })).toBe("deny");
  // No command at all (raw dialog text): a whole allow with a narrower deny after it can't be trusted.
  expect(act(r(["Bash", "allow"], ["Bash(rm *)", "deny"]), "Bash", {})).toBe("default");
  expect(act(r(["Bash", "allow"]), "Bash", {})).toBe("allow");
  // A whole deny with exceptions after it: maybe the exception applies.
  expect(act(r(["Edit", "deny"], ["Edit(src/**)", "default"]), "Edit", {})).toBe("default");
  expect(act(r(["Edit", "deny"]), "Edit", {})).toBe("deny");
  // A command word from a variable.
  expect(act(r(["Bash", "allow"], ["Bash(rm *)", "deny"]), "Bash", { command: "$X -rf /" })).toBe("default");
});

test("level presets: rules before the table, marked preset", () => {
  expect(presetRules("unrestricted")).toEqual([]);
  expect(presetRules("moderate").map((x) => x.source)).toEqual(["deny Edit(**)", "default Edit(:workspace/**)"]);
  expect(presetRules("strict").every((x) => x.preset)).toBe(true);
  expect(presetRules("locked").map((x) => x.tool)).toEqual(["Edit", "Bash", "WebFetch", "WebSearch", "Mcp", "Agent"]);
  // A table rule after the preset wins.
  const f = parsePermissionsFile({ level: "strict", rules: [{ rule: "Bash(git status)", action: "allow" }] });
  const p = resolvePermissions(f, { channelKey: "tg:1", kind: "chat", profile: "main" });
  expect(decide(p.rules, ruleRequest("Bash", { command: "git status" }), ctx).action).toBe("allow");
  expect(decide(p.rules, ruleRequest("Bash", { command: "ls" }), ctx).action).toBe("deny");
});

test("the tool policy: groups off for every request; `deny *` makes an allow list; mcp off only when Mcp is", () => {
  expect(toolPolicyOf([])).toBeUndefined();
  expect(toolPolicyOf(presetRules("moderate"))).toBeUndefined(); // Edit has an exception: not off
  expect(toolPolicyOf(presetRules("strict"))).toEqual({ mode: "deny", groups: ["web", "bash"], mcp: true });
  expect(toolPolicyOf(presetRules("locked"))).toEqual({ mode: "deny", groups: ["web", "files.write", "bash", "agents"], mcp: false });
  const a2a = resolvePermissions(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" });
  expect(toolPolicyOf(a2a.rules)).toEqual({ mode: "allow", groups: ["web", "files.read"], mcp: false });
  expect(toolPolicyOf(r(["*", "deny"], ["UniQlaw(memory)", "default"]))).toEqual({ mode: "allow", groups: ["memory"], mcp: false });
  expect(toolPolicyOf(r(["UniQlaw(cron)", "deny"], ["Bash(git *)", "deny"]))).toEqual({ mode: "deny", groups: ["cron"], mcp: true });
  // A spec rule that isn't a deny reopens the tool; WebFetch alone off isn't the web group off.
  expect(toolPolicyOf(r(["Bash", "deny"], ["Bash(ls)", "allow"]))).toBeUndefined();
  expect(toolPolicyOf(r(["WebFetch", "deny"]))).toBeUndefined();
});

test("capability gaps: table rules only; what each kind of rule needs", () => {
  const rules = [...presetRules("locked"), ...parseRules([
    { rule: "Bash", action: "deny" }, { rule: "Read(x)", action: "deny", strict: true }, { rule: "Bash(rm *)", action: "deny" },
    { rule: "WebFetch(domain:x.com)", action: "deny" }, { rule: "UniQlaw(cron)", action: "deny" }, { rule: "Bash(ls)", action: "allow" }, { rule: "Edit", action: "default" },
  ])];
  const p = { level: "locked" as const, timeoutSec: 0, rules };
  const gaps = (caps: Parameters<typeof ruleGaps>[1]) => ruleGaps(p, caps).map((x) => x.source);
  expect(gaps(undefined)).toEqual(["deny Bash", "deny Read(x)", "deny Bash(rm *)", "deny WebFetch(domain:x.com)"]);
  expect(gaps({ toolPolicy: true })).toEqual(["deny Read(x)", "deny Bash(rm *)", "deny WebFetch(domain:x.com)"]);
  expect(gaps({ toolPolicy: true, pathRules: "tools" })).toEqual(["deny Bash(rm *)", "deny WebFetch(domain:x.com)"]);
  expect(gaps({ toolPolicy: true, pathRules: "sandbox", liveRules: true })).toEqual([]);
  expect(ruleGaps(p, undefined).find((x) => x.strict)?.source).toBe("deny Read(x)");
});

test("the file: defaults, scoped overrides field by field (judge merged), scoped rules in order", () => {
  const none = parsePermissionsFile(DEFAULT_PERMISSIONS_FILE);
  const chat = resolvePermissions(none, { channelKey: "tg:1", kind: "chat", profile: "main" });
  expect(chat).toMatchObject({ level: "moderate", timeoutSec: 300 });
  expect(chat.judge).toBeUndefined();
  expect(chat.rules.map((x) => x.source)).toEqual(["deny Edit(**)", "default Edit(:workspace/**)"]); // A2A rules don't apply
  const f = parsePermissionsFile({
    level: "moderate", dirScope: ["~/notes"],
    judge: { provider: "claude-sdk", model: "haiku", allowAbove: 0.8 },
    overrides: [
      { scope: { kinds: ["a2a"] }, level: "strict", judge: { allowAbove: 0.95 } },
      { scope: { channels: ["a2a:key.vip"] }, judge: { shadow: true }, timeoutSec: 60 },
      { scope: { profiles: ["main"] }, dirScope: [] },
    ],
    rules: [
      { rule: "Bash(rm *)", action: "deny" },
      { rule: "Bash(rm *)", action: "default", scope: { profiles: ["admin"] } },
    ],
  });
  const a2a = resolvePermissions(f, { channelKey: "a2a:alice:c", kind: "a2a", profile: "main" });
  expect(a2a).toMatchObject({ level: "strict", timeoutSec: 300 });
  expect(a2a.judge).toMatchObject({ mode: "enforce", allowAbove: 0.95, model: "haiku" });
  expect(a2a.dirScope).toBeUndefined();
  const vip = resolvePermissions(f, { channelKey: "a2a:key.vip:c", kind: "a2a", profile: "x" });
  expect(vip).toMatchObject({ timeoutSec: 60, dirScope: ["~/notes"] });
  expect(vip.judge!.mode).toBe("shadow"); // scores only: the operator decides
  const admin = resolvePermissions(f, { channelKey: "tg:1", kind: "chat", profile: "admin" });
  expect(decide(admin.rules, ruleRequest("Bash", { command: "rm x" }), ctx).action).toBe("default");
  expect(decide(a2a.rules, ruleRequest("Bash", { command: "rm x" }), ctx).action).toBe("deny");
  expect(() => parsePermissionsFile({ level: "moderate", extra: 1 })).toThrow(/permissions\.json/);
  // Removed: `mode` (top level or in an override) and the `ask` action.
  expect(() => parsePermissionsFile({ mode: "ask" })).toThrow(/"mode" was removed/);
  expect(() => parsePermissionsFile({ overrides: [{ scope: { kinds: ["a2a"] }, mode: "allow" }] })).toThrow(/"mode" was removed/);
  expect(() => parsePermissionsFile({ rules: [{ rule: "Bash", action: "ask" }] })).toThrow(/"ask" was removed/);
});

test("warnings: unknown profiles a scope names", () => {
  const w = permissionsWarnings(parsePermissionsFile({ overrides: [{ scope: { profiles: ["ghost"] }, timeoutSec: 5 }],
    rules: [{ rule: "Bash", action: "deny", scope: { profiles: ["main", "nope"] } }] }), ["main"]);
  expect(w.some((x) => x.includes("overrides[0]") && x.includes("ghost"))).toBe(true);
  expect(w.some((x) => x.includes("rules[0]") && x.includes("nope"))).toBe(true);
  expect(permissionsWarnings(parsePermissionsFile(DEFAULT_PERMISSIONS_FILE), ["main"])).toEqual([]);
});
