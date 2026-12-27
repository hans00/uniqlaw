// `.uniqlaw/permissions.json` (docs §10.5): everything about what agents may do. Settings (level, judge,
// dirScope, timeoutSec) with scoped overrides, and one ordered rule table.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { approvalJudgeSchema } from "./config.ts";
import type { ApprovalJudgeConfig, PermissionPolicy, SecurityLevel } from "./permissions.ts";
import type { ProviderCapabilities } from "./provider.ts";
import { parseRule, scopeMatches, type ParsedRule, type PermissionRule, type ScopeKind } from "./rules.ts";

const scopeSchema = z.object({
  channels: z.array(z.string()).optional(),
  kinds: z.array(z.enum(["chat", "a2a", "a2a-trusted", "cron", "worker"])).optional(),
  profiles: z.array(z.string()).optional(),
}).strict();

const levelSchema = z.enum(["locked", "strict", "moderate", "unrestricted"]);
/** The judge (docs §10.4) without its mode: set, it decides what no rule decided; `shadow: true` only scores, the
 *  operator decides. */
const judgeSchema = approvalJudgeSchema.omit({ mode: true }).extend({ shadow: z.boolean().default(false) });

const settingsFields = {
  level: levelSchema,
  judge: judgeSchema,
  /** Directories besides the session's cwd that `:workspace` stands for (and the moderate / strict presets let it write). */
  dirScope: z.array(z.string()),
  /** Seconds to wait for the operator before denying; 0 = wait indefinitely. */
  timeoutSec: z.number().int().nonnegative(),
};

const ruleSchema = z.object({
  rule: z.string().min(1),
  action: z.enum(["allow", "deny", "default"], { message: `action must be "allow", "deny" or "default" ("ask" was removed: "default" leaves it to the judge and the operator)` }),
  scope: scopeSchema.optional(),
  strict: z.boolean().optional(),
}).strict().superRefine((r, ctx) => { try { parseRule(r); } catch (e) { ctx.addIssue({ code: "custom", message: (e as Error).message }); } });

const overrideSchema = z.object({
  scope: scopeSchema,
  level: settingsFields.level.optional(),
  /** Merged over the judge settings so far (e.g. only a higher allowAbove for A2A). */
  judge: judgeSchema.partial().optional(),
  dirScope: settingsFields.dirScope.optional(),
  timeoutSec: settingsFields.timeoutSec.optional(),
}).strict();

export const permissionsFileSchema = z.object({
  $schema: z.string().optional(),
  level: settingsFields.level.default("moderate"),
  judge: judgeSchema.optional(),
  dirScope: settingsFields.dirScope.default([]),
  timeoutSec: settingsFields.timeoutSec.default(300),
  /** Applied in order to the sessions their scope matches; a later one wins field by field. */
  overrides: z.array(overrideSchema).default([]),
  /** The rule table: of the rules that apply to a session, the last one matching a request decides. */
  rules: z.array(ruleSchema).default([]),
}).strict();

export type PermissionsFile = z.infer<typeof permissionsFileSchema>;

/** Levels as rule presets, placed before the table (docs §10.5). */
export const LEVEL_PRESETS: Record<SecurityLevel, PermissionRule[]> = {
  unrestricted: [],
  moderate: [
    { rule: "Edit(**)", action: "deny" },
    { rule: "Edit(:workspace/**)", action: "default" },
  ],
  strict: [
    { rule: "Edit(**)", action: "deny" },
    { rule: "Edit(:workspace/**)", action: "default" },
    { rule: "Bash", action: "deny" },
    { rule: "WebFetch", action: "deny" },
    { rule: "WebSearch", action: "deny" },
  ],
  locked: [
    { rule: "Edit", action: "deny" },
    { rule: "Bash", action: "deny" },
    { rule: "WebFetch", action: "deny" },
    { rule: "WebSearch", action: "deny" },
    { rule: "Mcp", action: "deny" },
    { rule: "Agent", action: "deny" },
  ],
};

/** What `uniqlaw init` writes, and what applies without a file: an inbound A2A caller may read the web and the
 *  files of its working directory, nothing else (docs §20.6), only on providers that enforce it (strict). */
export const DEFAULT_PERMISSIONS_FILE = {
  level: "moderate",
  rules: [
    { rule: "*", action: "deny", scope: { kinds: ["a2a"] }, strict: true },
    ...(["Read", "WebFetch", "WebSearch"] as const).map((t) => ({ rule: t, action: "default" as const, scope: { kinds: ["a2a" as const] } })),
    // Callers the operator vouches for (a2a.auth.trustedBy) may also talk to other agents; these are ordinary rules,
    // edit or delete them. What touches a human's chat or opens new connections still goes to the judge / operator.
    { rule: "UniQlaw(xsession)", action: "allow", scope: { kinds: ["a2a-trusted"] } },
    ...(["agent_trigger", "a2a_connect", "a2a_disconnect"] as const).map((n) => ({ rule: `UniQlaw(${n})`, action: "default" as const, scope: { kinds: ["a2a-trusted" as const] } })),
  ],
} satisfies z.input<typeof permissionsFileSchema>;

/** A level's preset, parsed (marked `preset`). */
export function presetRules(level: SecurityLevel): ParsedRule[] {
  return LEVEL_PRESETS[level].map((r) => ({ ...parseRule(r), preset: true }));
}

/** A session's permissions with nothing configured: the moderate level (embeddings and tests start here). */
export const DEFAULT_PERMISSIONS: PermissionPolicy = {
  level: "moderate",
  timeoutSec: 300,
  rules: presetRules("moderate"),
};

/** What a session's provider does by itself with a request no rule decides (docs §10.5 "Levels and native modes"):
 *  "ask": its asking mode, so the request comes to the judge and the operator; "auto": its own automatic mode, inside
 *  what the level lets it reach (Claude Code `auto`, codex `on-request` in its sandbox). */
export type NativeAutonomy = "ask" | "auto";

/**
 * The level picks it: `moderate` and `unrestricted` are "auto", `strict` and `locked` are "ask". Two things keep a
 * session at "ask" whatever the level, because each says that somebody else is to decide:
 *  - the table has a `default` rule for this session: it was written to be asked about something;
 *  - a remote caller drives the session (inbound A2A): nobody there is trusted with the provider's own judgement.
 * A judge does not (it did until 2026-12-28): it reviews what the provider's mode still asks about, before the
 * operator, and is not asked about every step the mode settles by itself.
 * A profile that names its provider's mode itself is not asked here (the provider takes the profile's), except for a
 * remote caller's session: there the providers leave the profile's mode out and ask here.
 */
export function nativeAutonomy(p: PermissionPolicy, o: { remote?: boolean } = {}): NativeAutonomy {
  if (p.level !== "moderate" && p.level !== "unrestricted") return "ask";
  if (o.remote) return "ask";
  if (p.rules.some((r) => !r.preset && r.action === "default")) return "ask";
  return "auto";
}

export function permissionsPath(projectDir: string): string {
  return join(projectDir, ".uniqlaw", "permissions.json");
}

const MODE_REMOVED = `"mode" was removed (docs §10.5): what no rule decides goes to the judge when one is set, then the operator; write "allow *" / "deny *" rules for the old allow / deny`;

export function parsePermissionsFile(raw: unknown): PermissionsFile {
  const o = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const overrides = Array.isArray(o.overrides) ? o.overrides as unknown[] : [];
  if ("mode" in o || overrides.some((x) => x && typeof x === "object" && "mode" in x)) throw new Error(`invalid permissions.json: ${MODE_REMOVED}`);
  const r = permissionsFileSchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`invalid permissions.json:\n${msg}`);
  }
  // An override's judge holds only the fields it sets: parsing fills in the judge's defaults (shadow: false,
  // timeoutMs, …), which would replace the judge settings so far instead of being merged over them.
  r.data.overrides.forEach((ov, i) => {
    const given = (overrides[i] as { judge?: unknown } | undefined)?.judge;
    if (ov.judge && given && typeof given === "object") ov.judge = Object.fromEntries(Object.entries(ov.judge).filter(([k]) => k in given)) as typeof ov.judge;
  });
  return r.data;
}

/** `.uniqlaw/permissions.json`, or the defaults when there is none. */
export function loadPermissionsFile(projectDir: string): PermissionsFile {
  const p = permissionsPath(projectDir);
  if (!existsSync(p)) return parsePermissionsFile(DEFAULT_PERMISSIONS_FILE);
  return parsePermissionsFile(JSON.parse(readFileSync(p, "utf8")));
}

export interface SessionScope { channelKey: string; kind: ScopeKind; profile: string }

/** The permissions of one session: settings with the matching overrides applied, and the rules (the level's preset,
 *  then the table rules whose scope matches, in order). */
export function resolvePermissions(f: PermissionsFile, s: SessionScope): PermissionPolicy {
  let level: SecurityLevel = f.level;
  let judge: Partial<z.infer<typeof judgeSchema>> | undefined = f.judge;
  let dirScope = f.dirScope;
  let timeoutSec = f.timeoutSec;
  for (const o of f.overrides) {
    if (!scopeMatches(o.scope, s)) continue;
    if (o.level) level = o.level;
    if (o.judge) judge = { ...judge, ...o.judge };
    if (o.dirScope) dirScope = o.dirScope;
    if (o.timeoutSec !== undefined) timeoutSec = o.timeoutSec;
  }
  const rules: ParsedRule[] = [...presetRules(level), ...f.rules.filter((r) => scopeMatches(r.scope, s)).map(parseRule)];
  const j = judge?.provider ? judgeSchema.parse(judge) : undefined;
  const judgeCfg: ApprovalJudgeConfig | undefined = j
    ? { ...j, mode: j.shadow ? "shadow" : "enforce" } as ApprovalJudgeConfig
    : undefined;
  return { level, timeoutSec, rules, ...(judgeCfg ? { judge: judgeCfg } : {}), ...(dirScope.length ? { dirScope } : {}) };
}

/** Config-load problems that don't stop the daemon: profiles a scope names that don't exist. */
export function permissionsWarnings(f: PermissionsFile, profiles: string[]): string[] {
  const out: string[] = [];
  const known = new Set(profiles);
  const scopes = [...f.overrides.map((o, i) => ({ where: `overrides[${i}]`, sc: o.scope })), ...f.rules.map((r, i) => ({ where: `rules[${i}] (${r.rule})`, sc: r.scope }))];
  for (const { where, sc } of scopes) for (const p of sc?.profiles ?? []) if (!known.has(p)) out.push(`permissions.json ${where}: no profile "${p}"`);
  return out;
}

/** Table rules (not the level's preset) a provider with these capabilities can't enforce (docs §10.5): whole-tool
 *  denies need `toolPolicy`, path rules `pathRules`, command / domain / MCP rules a live check (`liveRules`).
 *  UniQlaw's own tools are held by the MCP gateway on every provider. `allow` and `default` never need anything: the
 *  worst case is a request that is still asked about. */
export function ruleGaps(p: PermissionPolicy, caps: Pick<ProviderCapabilities, "toolPolicy" | "pathRules" | "liveRules"> | undefined): ParsedRule[] {
  return p.rules.filter((r) => {
    if (r.preset || r.action === "allow" || r.action === "default") return false;
    if (r.tool === "UniQlaw" && r.action === "deny") return false;
    if (!r.spec) return !caps?.toolPolicy;
    if (r.tool === "Read" || r.tool === "Edit") return !caps?.pathRules;
    return !caps?.liveRules;
  });
}
