import { describe, expect, test } from "bun:test";
import {
  claudeRule, convertLegacySettings, decide, legacySettingsFields, parsePermissionsFile, parseRule, parseSettings,
  presetRules, resolvePermissions, DEFAULT_PERMISSIONS_FILE, type PermissionRule, type RuleRequest, type ScopeKind,
  type SecurityLevel,
} from "../src/index.ts";

// Settings as they were before docs §10.5 / §20 (master before #8), plus the two fields #8's branch had for a while
// (pathRules, channels.<key>.approval).
const OLD = {
  timezone: "Asia/Taipei",
  profiles: {
    main: { provider: "claude-tmux", permissions: { level: "unrestricted", allowTools: ["Bash(git:*)", "mcp__github__create_issue"], denyTools: ["Read(./.env)"],
      approval: { mode: "auto-allow", judge: { provider: "openai", mode: "shadow", model: "x" } } } },
    dreamer: { provider: "claude-tmux", model: "haiku", permissions: { level: "locked", approval: { mode: "auto-deny" } } },
    helper: { provider: "codex", permissions: { level: "strict", approval: { mode: "ask-operator", timeoutSec: 60, judge: { provider: "openai", mode: "enforce", allowAbove: 0.9 } }, dirScope: ["/data"] } },
    plain: { provider: "claude-tmux" },
  },
  channels: {
    defaults: { deny: ["bash"] },
    "telegram:1": { tools: "*", toolStatus: "on" }, // deny falls back to defaults: bash stays off
    "telegram:2": { tools: "*", deny: [] }, // everything, MCP servers included
    slack: { tools: ["chat", "memory", "files.read"] },
    "slack:C1": { deny: ["memory"] }, // replaces "slack": everything but memory (and MCP servers)
    a2a: { tools: ["web", "files.read", "memory"], approval: { allowAbove: 0.95 } },
    "a2a:peer": { tools: ["web"] },
  },
  pathRules: [
    { path: ".uniqlaw/**", access: "none", scope: { kinds: ["a2a"] }, strict: true },
    { path: "secret/**", access: "read" },
    { path: "secret/ok/**", access: "write" },
  ],
  plugins: { a2a: {
    expose: { main: { description: "My bot", prompt: "Be nice", skills: [{ id: "s", name: "S", description: "d" }] }, helper: { description: "other" } },
    auth: { bearerTokens: [{ name: "peer", token: { env: "TOK" }, profiles: ["helper", "main"] }, { env: "PLAIN" }] },
  } },
};

const CWD = "/proj";
const ctx = { cwd: CWD };
type Slot = string;
interface Req { name: string; req: RuleRequest; slot: Slot; asked: boolean }
const R = (name: string, req: RuleRequest, slot: Slot, asked = true): Req => ({ name, req, slot, asked });
const REQS: Req[] = [
  R("read src", { tool: "Read", paths: ["/proj/src/a.ts"] }, "files.read", false),
  R("read /etc", { tool: "Read", paths: ["/etc/passwd"] }, "files.read"),
  R("read .env", { tool: "Read", paths: ["/proj/.env"] }, "files.read", false),
  R("read secret", { tool: "Read", paths: ["/proj/secret/x"] }, "files.read", false),
  R("read .uniqlaw", { tool: "Read", paths: ["/proj/.uniqlaw/state.db"] }, "files.read", false),
  R("edit src", { tool: "Edit", paths: ["/proj/src/a.ts"] }, "files.write"),
  R("edit secret/ok", { tool: "Edit", paths: ["/proj/secret/ok/y"] }, "files.write"),
  R("edit secret", { tool: "Edit", paths: ["/proj/secret/y"] }, "files.write"),
  R("edit /etc", { tool: "Edit", paths: ["/etc/x"] }, "files.write"),
  R("bash ls", { tool: "Bash", commands: ["ls"] }, "bash"),
  R("bash git", { tool: "Bash", commands: ["git status"] }, "bash"),
  R("fetch", { tool: "WebFetch", url: "https://example.com/" }, "web"),
  R("search", { tool: "WebSearch" }, "web"),
  R("agent", { tool: "Agent" }, "agents"),
  R("mcp github", { tool: "Mcp", name: "github/create_issue" }, "other"),
  R("mcp other", { tool: "Mcp", name: "jira/x" }, "other"),
  R("memory", { tool: "UniQlaw", name: "memory_search", group: "memory" }, "memory", false),
  R("cron", { tool: "UniQlaw", name: "cron_save", group: "cron" }, "cron", false),
  R("xsession", { tool: "UniQlaw", name: "agent_ask", group: "xsession" }, "xsession", false),
  R("send_file", { tool: "UniQlaw", name: "send_file", group: "chat" }, "chat", false),
];
interface Session { channelKey: string; kind: ScopeKind }
const SESSIONS: Session[] = [
  ...["telegram:1", "telegram:2", "telegram:3", "slack:C1", "slack:C2", "discord:9"].map((channelKey) => ({ channelKey, kind: "chat" as const })),
  { channelKey: "cron:job", kind: "cron" }, { channelKey: "worker:w", kind: "worker" },
  { channelKey: "a2a:anonymous:c1", kind: "a2a" }, { channelKey: "a2a:peer:c2", kind: "a2a" },
];
const GROUPS = ["chat", "memory", "web", "files.read", "files.write", "bash", "agents", "cron", "worker", "xsession", "notify", "config"];
const RANK = { allow: 0, default: 1, deny: 2 } as const;

/** What the old settings decided (each old gate; any deny holds). A2A starts from today's defaults (web + reads),
 *  which #8 chose; old A2A entries could only narrow them. */
function oldDecision(s: typeof OLD, profile: string, ses: Session, q: Req): keyof typeof RANK {
  const a2a = ses.kind === "a2a";
  const channels = s.channels as Record<string, { tools?: "*" | string[]; deny?: string[] }>;
  if (ses.kind === "chat" || a2a) {
    const parts = ses.channelKey.split(":");
    let entry: { tools?: "*" | string[]; deny?: string[] } | undefined;
    for (let n = parts.length; n >= 1 && !entry; n--) entry = channels[parts.slice(0, n).join(":")];
    const d = channels.defaults;
    let kept: Set<string> | undefined;
    if (entry || d) {
      const tools = entry?.tools ?? d?.tools ?? "*", deny = new Set(entry?.deny ?? d?.deny ?? []);
      if (!(tools === "*" && !deny.size)) kept = new Set((tools === "*" ? GROUPS : tools).filter((g) => !deny.has(g)));
    }
    if (kept && !kept.has(q.slot)) return "deny";
    if (a2a && !["web", "files.read"].includes(q.slot)) return "deny";
  }
  const scopeOk = (sc?: { kinds?: string[] }) => !sc?.kinds || sc.kinds.includes(ses.kind);
  const pathRules: PermissionRule[] = s.pathRules.filter((r) => scopeOk(r.scope)).flatMap((r) =>
    r.access === "none" ? [{ rule: `Read(${r.path})`, action: "deny" as const }, { rule: `Edit(${r.path})`, action: "deny" as const }]
      : r.access === "read" ? [{ rule: `Read(${r.path})`, action: "default" as const }, { rule: `Edit(${r.path})`, action: "deny" as const }]
        : [{ rule: `Read(${r.path})`, action: "default" as const }, { rule: `Edit(${r.path})`, action: "default" as const }]);
  if (decide(pathRules.map(parseRule), q.req, ctx).action === "deny") return "deny";
  const p = (s.profiles as Record<string, { permissions?: { level?: string; allowTools?: string[]; denyTools?: string[]; approval?: { mode?: string } } }>)[profile]!.permissions ?? {};
  const list = (l: string[] | undefined, action: "allow" | "deny") => (l ?? []).map((t) => parseRule({ rule: claudeRule(t)!, action }));
  if (decide(list(p.denyTools, "deny"), q.req, ctx).action === "deny") return "deny";
  if (!a2a && decide(list(p.allowTools, "allow"), q.req, ctx).action === "allow") return "allow";
  // Today's defaults give A2A callers the web after the level's preset (they are table rules): not the converter's.
  if (!(a2a && q.slot === "web") && decide(presetRules((p.level ?? "moderate") as SecurityLevel), q.req, ctx).action === "deny") return "deny";
  const mode = p.approval?.mode ?? "ask-operator";
  if (mode === "auto-allow" && !a2a) return "allow";
  if (mode === "auto-deny") return q.asked ? "deny" : "default";
  return "default";
}

describe("convertLegacySettings", () => {
  const c = convertLegacySettings(OLD);
  const file = parsePermissionsFile(c.permissions);
  const newDecision = (profile: string, ses: Session, q: Req) => {
    const pol = resolvePermissions(file, { ...ses, profile });
    return decide(pol.rules, q.req, { cwd: CWD, ...(pol.dirScope ? { dirScope: pol.dirScope } : {}) }).action;
  };

  test("finds every field the current schema refuses, and the result parses", () => {
    expect(legacySettingsFields(OLD)).toEqual([
      "profiles.main.permissions", "profiles.dreamer.permissions", "profiles.helper.permissions",
      "channels.defaults.deny", "channels.telegram:1.tools", "channels.telegram:2.tools", "channels.telegram:2.deny", "channels.slack.tools",
      "channels.slack:C1.deny", "channels.a2a.tools", "channels.a2a.approval", "channels.a2a:peer.tools", "pathRules",
      "plugins.a2a.expose", "plugins.a2a.auth.bearerTokens[0].profiles",
    ]);
    expect(c.changed).toBe(true);
    expect(() => parseSettings(c.settings)).not.toThrow();
    expect(legacySettingsFields(c.settings)).toEqual([]);
    // Converting again finds nothing.
    expect(convertLegacySettings(c.settings, c.permissions).changed).toBe(false);
  });

  test("never allows more than the old settings did", () => {
    const wider: string[] = [];
    let same = 0, total = 0;
    for (const profile of Object.keys(OLD.profiles)) for (const ses of SESSIONS) for (const q of REQS) {
      const o = oldDecision(OLD, profile, ses, q), n = newDecision(profile, ses, q);
      total++;
      if (o === n) same++;
      else if (RANK[n] < RANK[o]) wider.push(`${profile} ${ses.channelKey} ${q.name}: was ${o}, now ${n}`);
    }
    expect(wider).toEqual([]);
    expect(same / total).toBeGreaterThan(0.95); // and stays close to it
  });

  test("decides like the old settings where they can be expressed", () => {
    const d = (profile: string, channelKey: string, name: string) => {
      const ses = SESSIONS.find((s) => s.channelKey === channelKey)!;
      return newDecision(profile, ses, REQS.find((q) => q.name === name)!);
    };
    expect(d("main", "telegram:2", "bash ls")).toBe("allow"); // auto-allow, no policy left
    expect(d("main", "telegram:2", "mcp other")).toBe("allow");
    expect(d("main", "telegram:1", "bash ls")).toBe("deny"); // "deny" fell back to defaults
    expect(d("main", "telegram:1", "mcp other")).toBe("deny"); // any policy cut MCP servers
    expect(d("main", "slack:C1", "bash ls")).toBe("allow"); // given back by slack:C1, auto-allow replayed
    expect(d("dreamer", "slack:C1", "bash ls")).toBe("deny"); // ... and auto-deny too
    expect(d("helper", "slack:C1", "bash ls")).toBe("deny"); // ... and the strict preset
    expect(d("plain", "slack:C1", "bash ls")).toBe("default");
    expect(d("main", "slack:C2", "bash ls")).toBe("deny"); // "slack": only chat, memory, files.read
    expect(d("main", "slack:C1", "memory")).toBe("deny");
    expect(d("main", "telegram:2", "read .env")).toBe("deny"); // denyTools
    expect(d("helper", "telegram:3", "bash git")).toBe("deny"); // defaults deny bash
    expect(d("main", "cron:job", "bash git")).toBe("allow"); // no channel policy for cron
    expect(d("main", "worker:w", "edit /etc")).toBe("allow"); // unrestricted + auto-allow
    expect(d("plain", "telegram:2", "edit /etc")).toBe("deny"); // moderate preset
    expect(d("main", "a2a:anonymous:c1", "bash git")).toBe("deny"); // never auto-allowed for A2A
    expect(d("main", "a2a:anonymous:c1", "read src")).toBe("default");
    expect(d("main", "a2a:anonymous:c1", "memory")).toBe("deny"); // an A2A entry could only narrow
    expect(d("main", "a2a:peer:c2", "read src")).toBe("deny"); // a2a:peer: web only
    expect(d("main", "a2a:peer:c2", "fetch")).toBe("default");
    expect(d("main", "a2a:anonymous:c1", "read .uniqlaw")).toBe("deny"); // pathRules
    expect(d("main", "telegram:2", "edit secret")).toBe("deny");
    expect(d("main", "telegram:2", "edit src")).toBe("allow");
    // The one exception that can't be carried over: secret/ok/** stays read-only (stricter), with a note.
    expect(d("main", "telegram:2", "edit secret/ok")).toBe("deny");
    expect(c.notes.some((n) => n.includes("secret/ok/**"))).toBe(true);
  });

  test("profile settings become overrides; the judge keeps its fields", () => {
    expect(file.overrides).toContainEqual({ scope: { profiles: ["main"] }, level: "unrestricted", judge: { provider: "openai", model: "x", shadow: true } } as never);
    expect(file.overrides).toContainEqual({ scope: { profiles: ["dreamer"] }, level: "locked" } as never);
    expect(file.overrides).toContainEqual({ scope: { profiles: ["helper"] }, level: "strict", timeoutSec: 60, dirScope: ["/data"], judge: { provider: "openai", allowAbove: 0.9 } } as never);
    expect(file.overrides).toContainEqual({ scope: { channels: ["a2a"] }, judge: { allowAbove: 0.95 } } as never);
    const helper = resolvePermissions(file, { channelKey: "telegram:3", kind: "chat", profile: "helper" });
    expect(helper.judge).toMatchObject({ provider: "openai", mode: "enforce", allowAbove: 0.9 });
    expect(helper.timeoutSec).toBe(60);
    const main = resolvePermissions(file, { channelKey: "telegram:3", kind: "chat", profile: "main" });
    expect(main.judge).toMatchObject({ mode: "shadow" });
    expect(resolvePermissions(file, { channelKey: "telegram:3", kind: "chat", profile: "plain" }).judge).toBeUndefined();
  });

  test("a2a.expose and token profiles become a2a.serve, the card, the prompt and bindings", () => {
    const a2a = (c.settings.plugins as { a2a: Record<string, unknown> }).a2a;
    expect(a2a).toMatchObject({ serve: true, card: { description: "My bot", skills: [{ id: "s" }] }, prompt: "Be nice" });
    expect(a2a.expose).toBeUndefined();
    expect((a2a.auth as { bearerTokens: unknown[] }).bearerTokens).toEqual([{ name: "peer", token: { env: "TOK" } }, { env: "PLAIN" }]);
    expect(c.settings.bindings).toEqual({ channels: { a2a: "main", "a2a:peer": "helper" } });
    expect(c.notes.some((n) => n.includes('"helper" not carried over'))).toBe(true);
    expect(c.notes.some((n) => n.includes("main dropped"))).toBe(true);
  });

  test("unsafeProviders makes the A2A rules non-strict; channels keep their other fields", () => {
    const u = convertLegacySettings({ profiles: { main: { provider: "pi" } }, channels: { "telegram:1": { toolStatus: "on", deny: ["bash"] } }, plugins: { a2a: { unsafeProviders: ["pi"] } } });
    expect((u.permissions.rules as PermissionRule[]).filter((r) => r.strict)).toEqual([]);
    expect(u.settings.channels).toEqual({ "telegram:1": { toolStatus: "on" } });
    expect((u.settings.plugins as { a2a: object }).a2a).toEqual({});
  });

  test("an existing permissions.json is kept and added to", () => {
    const existing = { level: "strict", rules: [{ rule: "Bash(rm *)", action: "deny" }], overrides: [{ scope: { kinds: ["cron"] }, level: "locked" }] };
    const e = convertLegacySettings({ profiles: { a: { provider: "x", permissions: { level: "strict", denyTools: ["WebFetch"] } } } }, existing);
    expect(e.permissions.level).toBe("strict");
    expect((e.permissions.rules as PermissionRule[])[0]).toEqual({ rule: "Bash(rm *)", action: "deny" });
    expect(e.permissions.rules).toContainEqual({ rule: "WebFetch", action: "deny", scope: { profiles: ["a"] } });
    expect(e.permissions.overrides).toEqual(existing.overrides); // same level as the file: no override
    expect(e.notes.some((n) => n.startsWith("no .uniqlaw/permissions.json"))).toBe(false);
    expect(() => parsePermissionsFile(e.permissions)).not.toThrow();
  });

  test("without a file: the defaults first", () => {
    expect((c.permissions.rules as PermissionRule[]).slice(0, DEFAULT_PERMISSIONS_FILE.rules.length)).toEqual(DEFAULT_PERMISSIONS_FILE.rules as PermissionRule[]);
  });

  test("Claude Code rules map onto UniQlaw's tools", () => {
    expect(claudeRule("Bash(npm run:*)")).toBe("Bash(npm run *)");
    expect(claudeRule("Write")).toBe("Edit");
    expect(claudeRule("Grep")).toBe("Read");
    expect(claudeRule("mcp__github")).toBe("Mcp(github)");
    expect(claudeRule("mcp__github__create_issue")).toBe("Mcp(github/create_issue)");
    expect(claudeRule("mcp__uniqlaw__notify")).toBe("UniQlaw(notify)");
    expect(claudeRule("WebFetch(domain:example.com)")).toBe("WebFetch(domain:example.com)");
    expect(claudeRule("TodoWrite")).toBeUndefined();
  });
});

test("an override's judge only sets what it names (a shadow judge stays shadow under a higher bar)", () => {
  const f = parsePermissionsFile({ judge: { provider: "p", shadow: true, timeoutMs: 9000 }, overrides: [{ scope: { kinds: ["a2a"] }, judge: { allowAbove: 0.95 } }] });
  expect(f.overrides[0]!.judge).toEqual({ allowAbove: 0.95 });
  const pol = resolvePermissions(f, { channelKey: "a2a:x:1", kind: "a2a", profile: "main" });
  expect(pol.judge).toMatchObject({ mode: "shadow", allowAbove: 0.95, timeoutMs: 9000 });
});
