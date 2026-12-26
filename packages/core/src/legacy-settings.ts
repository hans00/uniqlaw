// Converting settings from before docs §10.5 / §20 (`uniqlaw doctor --fix`). These fields are refused at startup:
//   profiles.<name>.permissions            level, allowTools / denyTools, approval {mode, timeoutSec, judge}, dirScope
//   channels.<key>.tools / deny / approval tool groups per chat, the judge's bar per channel
//   pathRules                               file rules (none / read / write)
//   plugins.a2a.expose                      exposed profiles (one A2A agent per instance now)
//   plugins.a2a.auth.bearerTokens[].profiles, plugins.a2a.unsafeProviders
// Permissions go to .uniqlaw/permissions.json (an existing file is kept and added to; without one, the defaults the
// daemon uses without a file are the start), the A2A fields to their new names and bindings.channels.
//
// The old pieces were separate gates that all had to agree (a chat's tool groups and the path rules held whatever
// the profile's approval mode said); the new table is one list where the last match wins. The converted table never
// allows more than the old settings did: where the two can't be made equal it is stricter, and a note says so.
// Order: the existing rules, then per profile (auto-allow, auto-deny, allowTools, denyTools), then the channels'
// tool groups (wider scopes first; an entry that gives back a group its parent took replays the earlier rules about
// it), then the path rules' denies.
import { TOOL_GROUP_NAMES } from "./config.ts";
import { DEFAULT_PERMISSIONS_FILE, LEVEL_PRESETS } from "./permissions-file.ts";
import { TOOL_GROUPS } from "./channel-policy.ts";
import { parseRule, type PermissionRule, type RuleScope, type ScopeKind } from "./rules.ts";
import type { SecurityLevel } from "./permissions.ts";

type Obj = Record<string, unknown>;
type Group = (typeof TOOL_GROUP_NAMES)[number];
/** A tool group, or `other`: MCP servers other than UniQlaw's, which any old channel policy turned off. */
type Slot = Group | "other";
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const SLOTS: Slot[] = [...TOOL_GROUP_NAMES, "other"];
/** Every kind but inbound A2A: auto-allow and allowTools never applied to A2A callers (they were asked about). */
const NOT_A2A: ScopeKind[] = ["chat", "cron", "worker"];
/** What an inbound A2A caller gets from the defaults (DEFAULT_PERMISSIONS_FILE). */
const A2A_KEEPS: Slot[] = ["web", "files.read"];

export interface LegacyConversion {
  /** Anything to convert was found. */
  changed: boolean;
  settings: Obj;
  permissions: Obj;
  /** Choices worth a look, in order. */
  notes: string[];
}

/** The fields of a settings object the current schema refuses (as paths, for messages). */
export function legacySettingsFields(raw: unknown): string[] {
  if (!isObj(raw)) return [];
  const out: string[] = [];
  for (const [n, p] of Object.entries(isObj(raw.profiles) ? raw.profiles : {})) if (isObj(p) && "permissions" in p) out.push(`profiles.${n}.permissions`);
  for (const [k, c] of Object.entries(isObj(raw.channels) ? raw.channels : {})) {
    if (isObj(c)) for (const f of ["tools", "deny", "approval"]) if (f in c) out.push(`channels.${k}.${f}`);
  }
  if ("pathRules" in raw) out.push("pathRules");
  const a2a = isObj(raw.plugins) && isObj(raw.plugins.a2a) ? raw.plugins.a2a : undefined;
  if (a2a) {
    if ("expose" in a2a) out.push("plugins.a2a.expose");
    if ("unsafeProviders" in a2a) out.push("plugins.a2a.unsafeProviders");
    const tokens = isObj(a2a.auth) && Array.isArray(a2a.auth.bearerTokens) ? a2a.auth.bearerTokens : [];
    tokens.forEach((t, i) => { if (isObj(t) && "profiles" in t) out.push(`plugins.a2a.auth.bearerTokens[${i}].profiles`); });
  }
  return out;
}

/** The rules a tool group stands for (docs §10.5). UniQlaw's sub-agent tools are requests for `Agent`. */
const SLOT_RULES: Record<Slot, string[]> = {
  chat: ["UniQlaw(chat)"], memory: ["UniQlaw(memory)"], agents: ["Agent"], cron: ["UniQlaw(cron)"], apps: ["UniQlaw(apps)"],
  worker: ["UniQlaw(worker)"], xsession: ["UniQlaw(xsession)"], notify: ["UniQlaw(notify)"], config: ["UniQlaw(config)"],
  web: ["WebFetch", "WebSearch"], "files.read": ["Read"], "files.write": ["Edit"], bash: ["Bash"], other: ["Mcp"],
};

/** A Claude Code permission rule (allowTools / denyTools) in UniQlaw's terms, or undefined. */
export function claudeRule(s: string): string | undefined {
  const m = /^\s*([^()\s]+)\s*(?:\((.*)\))?\s*$/.exec(s);
  if (!m) return undefined;
  const name = m[1]!;
  let spec = m[2]?.trim();
  const mcp = /^mcp__(.+?)(?:__(.+))?$/.exec(name);
  if (mcp) {
    if (mcp[1] === "uniqlaw") return mcp[2] ? `UniQlaw(${mcp[2]})` : "UniQlaw";
    return `Mcp(${mcp[1]}${mcp[2] ? `/${mcp[2]}` : ""})`;
  }
  const n = name.toLowerCase();
  let tool: string | undefined;
  if (["read", "grep", "glob", "ls", "notebookread", "lsp"].includes(n)) tool = "Read";
  else if (["write", "edit", "multiedit", "notebookedit"].includes(n)) tool = "Edit";
  else if (["bash", "powershell"].includes(n)) { tool = "Bash"; if (spec) spec = spec.replace(/:\*$/, " *"); }
  else if (n === "webfetch") tool = "WebFetch";
  else if (n === "websearch") tool = "WebSearch";
  else if (["task", "agent"].includes(n)) tool = "Agent";
  else if (n === "*") tool = "*";
  if (!tool) return undefined;
  const r = spec ? `${tool}(${spec})` : tool;
  try { parseRule({ rule: r, action: "allow" }); return r; } catch { return undefined; }
}

/** Does session-key prefix `p` cover key `k` (as bindings.channels and rule scopes match)? */
function covers(p: string, k: string): boolean {
  if (p.endsWith(":")) return k.startsWith(p);
  return k === p || k.startsWith(`${p}:`);
}

/** `r` limited to the requests of `target` (a whole tool, or `UniQlaw(<group>)`), or undefined when it decides none
 *  of them. `*` becomes the target. */
function forTool(r: PermissionRule, target: string): PermissionRule | undefined {
  const p = parseRule(r), t = parseRule({ rule: target, action: "default" });
  if (p.tool === "*") return { ...r, rule: target };
  if (p.tool !== t.tool) return undefined;
  if (!t.spec || !p.spec || p.spec === t.spec) return p.spec ? r : { ...r, rule: target };
  // UniQlaw(<tool name>) of the target group.
  if (t.tool === "UniQlaw" && TOOL_GROUPS[t.spec as Group]?.mcp.includes(p.spec)) return r;
  return undefined;
}

/** A scope narrowed to the sessions under channel key `k`, or undefined when the two don't meet. */
function withinChannel(scope: RuleScope | undefined, k: string): RuleScope | undefined {
  if (!scope?.channels?.length) return { ...scope, channels: [k] };
  const chans = [...new Set(scope.channels.flatMap((c) => (covers(c, k) ? [k] : covers(k, c) ? [c] : [])))];
  return chans.length ? { ...scope, channels: chans } : undefined;
}

export function convertLegacySettings(settingsIn: unknown, permissionsIn?: unknown): LegacyConversion {
  const settings: Obj = isObj(settingsIn) ? clone(settingsIn) : {};
  const hadFile = isObj(permissionsIn);
  const permissions: Obj = hadFile ? clone(permissionsIn as Obj) : clone(DEFAULT_PERMISSIONS_FILE) as unknown as Obj;
  const notes: string[] = [];
  const changed = legacySettingsFields(settings).length > 0;
  if (!changed) return { changed, settings, permissions, notes };
  const fileRules: PermissionRule[] = Array.isArray(permissions.rules) ? permissions.rules as PermissionRule[] : [];
  const overrides: Obj[] = Array.isArray(permissions.overrides) ? permissions.overrides as Obj[] : [];
  const profileRules: PermissionRule[] = [];
  const channelRules: PermissionRule[] = [];
  const pathDenies: PermissionRule[] = [];
  const rule = (r: string, action: PermissionRule["action"], scope?: RuleScope, strict?: boolean): PermissionRule =>
    ({ rule: r, action, ...(scope && Object.keys(scope).length ? { scope } : {}), ...(strict ? { strict } : {}) });

  // ── plugins.a2a first: whether the A2A rules stay strict ──
  let a2aStrict = true;
  const plugins = isObj(settings.plugins) ? settings.plugins : undefined;
  const a2a = plugins && isObj(plugins.a2a) ? plugins.a2a : undefined;
  const bindings = (): Obj => {
    if (!isObj(settings.bindings)) settings.bindings = {};
    const b = settings.bindings as Obj;
    if (!isObj(b.channels)) b.channels = {};
    return b.channels as Obj;
  };
  if (a2a) {
    if ("expose" in a2a) {
      const exposed = (isObj(a2a.expose) ? Object.entries(a2a.expose) : []).filter(([, e]) => isObj(e)) as [string, Obj][];
      delete a2a.expose;
      if (exposed.length) {
        const [name, e] = exposed[0]!;
        if (a2a.serve === undefined) a2a.serve = true;
        const ch = bindings();
        if (ch.a2a === undefined) ch.a2a = name;
        const card: Obj = isObj(a2a.card) ? a2a.card : {};
        if (card.name === undefined && typeof e.name === "string") card.name = e.name;
        if (card.description === undefined && typeof e.description === "string" && e.description) card.description = e.description;
        if (card.skills === undefined && Array.isArray(e.skills) && e.skills.length) card.skills = e.skills;
        if (Object.keys(card).length) a2a.card = card;
        if (a2a.prompt === undefined && typeof e.prompt === "string") a2a.prompt = e.prompt;
        if (a2a.promptFiles === undefined && Array.isArray(e.promptFiles) && e.promptFiles.length) a2a.promptFiles = e.promptFiles;
        notes.push(`plugins.a2a.expose: the instance is one A2A agent: a2a.serve, bindings.channels["a2a"] = "${String(ch.a2a)}", card and prompt from "${name}"`);
        if (exposed.length > 1) notes.push(`plugins.a2a.expose: ${exposed.slice(1).map(([n]) => `"${n}"`).join(", ")} not carried over (one agent per instance; a caller can get its own profile with bindings.channels["a2a:<token name>"])`);
      }
      if (exposed.some(([, e]) => e.unsafeProvider === true)) a2aStrict = false;
    }
    if ("unsafeProviders" in a2a) {
      if (Array.isArray(a2a.unsafeProviders) && a2a.unsafeProviders.length) a2aStrict = false;
      delete a2a.unsafeProviders;
    }
    const tokens = isObj(a2a.auth) && Array.isArray(a2a.auth.bearerTokens) ? a2a.auth.bearerTokens : [];
    for (const t of tokens) {
      if (!isObj(t) || !("profiles" in t)) continue;
      const ps = strList(t.profiles);
      delete t.profiles;
      if (ps.length && typeof t.name === "string") {
        const ch = bindings();
        const key = `a2a:${t.name}`;
        if (ch[key] === undefined) ch[key] = ps[0];
        notes.push(`plugins.a2a.auth.bearerTokens "${t.name}": profiles → bindings.channels["${key}"] = "${String(ch[key])}"${ps.length > 1 ? ` (one profile per caller now: ${ps.slice(1).join(", ")} dropped)` : ""}`);
      }
    }
    if (!a2aStrict) {
      for (const r of fileRules) if (r.strict && r.scope?.kinds?.includes("a2a")) delete r.strict;
      notes.push(`plugins.a2a: unsafeProvider(s) → the A2A rules are not "strict" (a provider that can't enforce them still answers, with a warning)`);
    }
  }

  // ── profiles.<name>.permissions → overrides (grouped when equal) and rules scoped to the profile ──
  const top = { level: (permissions.level as string) ?? "moderate", timeoutSec: (permissions.timeoutSec as number) ?? 300, dirScope: strList(permissions.dirScope) };
  const byOverride = new Map<string, { o: Obj; profiles: string[] }>();
  for (const [name, p] of Object.entries(isObj(settings.profiles) ? settings.profiles : {})) {
    if (!isObj(p) || !("permissions" in p)) continue;
    const perm = isObj(p.permissions) ? p.permissions : {};
    delete p.permissions;
    const scope = (kinds?: ScopeKind[]): RuleScope => ({ profiles: [name], ...(kinds ? { kinds } : {}) });
    const level = (typeof perm.level === "string" && perm.level in LEVEL_PRESETS ? perm.level : "moderate") as SecurityLevel;
    const approval = isObj(perm.approval) ? perm.approval : {};
    const o: Obj = {};
    if (level !== top.level) o.level = level;
    if (typeof approval.timeoutSec === "number" && approval.timeoutSec !== top.timeoutSec) o.timeoutSec = approval.timeoutSec;
    if (Array.isArray(perm.dirScope) && JSON.stringify(perm.dirScope) !== JSON.stringify(top.dirScope)) o.dirScope = perm.dirScope;
    // The judge: mode "off" (its default) = none; "shadow" only scores.
    const judge = isObj(approval.judge) ? { ...approval.judge } : undefined;
    const judgeMode = judge ? (judge.mode ?? "off") : undefined;
    if (judge && judgeMode !== "off") {
      delete judge.mode;
      o.judge = { ...judge, ...(judgeMode === "shadow" ? { shadow: true } : {}) };
    } else if (judge) notes.push(`profiles.${name}: approval.judge with mode "off" (its default): dropped`);
    if (Object.keys(o).length) {
      const k = JSON.stringify(o);
      const g = byOverride.get(k) ?? { o, profiles: [] };
      g.profiles.push(name);
      byOverride.set(k, g);
    }
    const mode = approval.mode ?? "ask-operator";
    if (mode === "auto-allow") {
      profileRules.push(rule("*", "allow", scope(NOT_A2A)));
      // "allow *" would also lift the level's preset, which auto-allow never did: restate it after.
      const preset = LEVEL_PRESETS[level];
      for (const r of preset) profileRules.push(rule(r.rule, r.action, scope(NOT_A2A)));
      notes.push(`profiles.${name}: approval.mode "auto-allow" → "allow *" for chats, cron and workers${preset.length ? ` (then the ${level} preset again)` : ""}; A2A callers were never auto-allowed and still aren't`);
    } else if (mode === "auto-deny") {
      profileRules.push(rule("*", "deny", scope()));
      profileRules.push(rule("Read(:workspace/**)", "default", scope(NOT_A2A)));
      profileRules.push(rule("UniQlaw", "default", scope(NOT_A2A)));
      notes.push(`profiles.${name}: approval.mode "auto-deny" → "deny *", except reads in its workspace and UniQlaw's tools (never asked about before)`);
    }
    for (const t of strList(perm.allowTools)) {
      const r = claudeRule(t);
      if (r) profileRules.push(rule(r, "allow", scope(NOT_A2A)));
      else notes.push(`profiles.${name}.permissions.allowTools: "${t}" has no rule equivalent; dropped`);
    }
    for (const t of strList(perm.denyTools)) {
      const r = claudeRule(t);
      if (r) profileRules.push(rule(r, "deny", scope()));
      else notes.push(`profiles.${name}.permissions.denyTools: "${t}" has no rule equivalent; dropped: write a rule for it by hand`);
    }
  }
  for (const { o, profiles } of byOverride.values()) overrides.push({ scope: { profiles }, ...o });

  // The level presets as rules, for replays (they come before the table: a later "default" would lift them).
  const levelOf = (l: unknown): SecurityLevel => (typeof l === "string" && l in LEVEL_PRESETS ? l : "moderate") as SecurityLevel;
  const presetReplay: PermissionRule[] = [
    ...LEVEL_PRESETS[levelOf(top.level)],
    ...overrides.filter((o) => typeof o.level === "string").flatMap((o) => [
      rule("*", "default", o.scope as RuleScope), ...LEVEL_PRESETS[levelOf(o.level)].map((r) => rule(r.rule, r.action, o.scope as RuleScope))]),
  ];
  /** Give `target` back to the sessions under `key`: "default", then every earlier rule about it again. */
  const reopen = (target: string, key: string) => {
    channelRules.push(rule(target, "default", { channels: [key] }));
    for (const r of [...presetReplay, ...fileRules, ...profileRules]) {
      const t = forTool(r, target);
      const sc = t && withinChannel(r.scope, key);
      if (t && sc) channelRules.push({ ...t, scope: sc });
    }
  };

  // ── channels.<key>.tools / deny → rules; .approval → judge overrides ──
  const channels = isObj(settings.channels) ? settings.channels : {};
  const entries = Object.fromEntries(Object.entries(channels).filter(([, c]) => isObj(c))) as Record<string, Obj>;
  const defaults = entries.defaults;
  /** The slots a session lost, as the old resolver read it: its most specific entry, missing fields from
   *  "defaults"; no policy at all = nothing lost. */
  const lostBy = (entry: Obj | undefined): Set<Slot> => {
    if (!entry && !defaults) return new Set();
    const tools = (entry?.tools ?? defaults?.tools ?? "*") as unknown;
    const deny = new Set(strList(entry?.deny ?? defaults?.deny ?? []));
    if (tools === "*" && !deny.size) return new Set();
    const kept = new Set<Slot>(tools === "*" ? TOOL_GROUP_NAMES : strList(tools) as Group[]);
    for (const g of deny) kept.delete(g as Group);
    return new Set(SLOTS.filter((g) => !kept.has(g)));
  };
  // Inbound A2A: what the defaults give, narrowed by its entries (an A2A entry could only narrow).
  const A2A_BASE = new Set<Slot>(SLOTS.filter((g) => !A2A_KEEPS.includes(g)));
  const a2aLost = (entry: Obj | undefined): Set<Slot> => new Set([...A2A_BASE, ...lostBy(entry)]);
  const isA2A = (k: string) => k === "a2a" || k.startsWith("a2a:");
  const parentOf = (k: string): string | undefined => {
    const parts = k.split(":");
    for (let n = parts.length - 1; n >= 1; n--) { const p = parts.slice(0, n).join(":"); if (entries[p]) return p; }
    return undefined;
  };
  const stateOf = (k: string) => (isA2A(k) ? a2aLost(entries[k]) : lostBy(entries[k]));
  const emitDiff = (lost: Set<Slot>, before: Set<Slot>, sc: RuleScope, key: string | undefined, strict: boolean) => {
    for (const g of SLOTS) if (lost.has(g) && !before.has(g)) for (const r of SLOT_RULES[g]) channelRules.push(rule(r, "deny", sc, strict));
    for (const g of SLOTS) if (!lost.has(g) && before.has(g) && key) for (const r of SLOT_RULES[g]) reopen(r, key);
  };
  const hasPolicy = Object.values(entries).some((c) => "tools" in c || "deny" in c);
  if (hasPolicy) {
    // Roots: every chat ("defaults"), every A2A caller (the old "defaults" fallback reached them too).
    emitDiff(lostBy(undefined), new Set(), { kinds: ["chat"] }, undefined, false);
    emitDiff(a2aLost(undefined), A2A_BASE, { kinds: ["a2a"] }, undefined, a2aStrict);
    const keys = Object.keys(entries).filter((k) => k !== "defaults").sort((a, b) => a.split(":").length - b.split(":").length || a.localeCompare(b));
    for (const k of keys) {
      const parent = parentOf(k);
      const before = parent ? stateOf(parent) : isA2A(k) ? a2aLost(undefined) : lostBy(undefined);
      emitDiff(stateOf(k), before, { channels: [k] }, k, isA2A(k) && a2aStrict);
      const e = entries[k]!;
      if ("tools" in e || "deny" in e) {
        const widened = isA2A(k) ? (e.tools === "*" ? [...TOOL_GROUP_NAMES] : strList(e.tools)).filter((g) => !A2A_KEEPS.includes(g as Slot)) : [];
        notes.push(`channels.${k}: tool groups → rules for this channel${widened.length ? `; ${widened.join(", ")} not given to A2A callers (an A2A entry could only narrow)` : ""}`);
      }
    }
    if (defaults && ("tools" in defaults || "deny" in defaults)) notes.push(`channels.defaults: tool groups → rules for every chat (kinds ["chat"]) and A2A caller (the old fallback reached them too)`);
  }
  for (const [k, c] of Object.entries(entries)) {
    if (isObj(c.approval)) {
      const j: Obj = {};
      if (typeof c.approval.allowAbove === "number") j.allowAbove = c.approval.allowAbove;
      if (typeof c.approval.inducedAbove === "number") j.inducedAbove = c.approval.inducedAbove;
      if (Object.keys(j).length) {
        overrides.push({ scope: k === "defaults" ? { kinds: ["chat"] } : { channels: [k] }, judge: j });
        notes.push(`channels.${k}.approval → an override of the judge's bar (it applies when a judge is set)`);
      }
    }
    delete c.tools; delete c.deny; delete c.approval;
    if (!Object.keys(c).length) delete channels[k];
  }
  if (isObj(settings.channels) && !Object.keys(settings.channels).length) delete settings.channels;

  // ── pathRules → Read / Edit denies, last (they held whatever else allowed) ──
  if ("pathRules" in settings) {
    const list = Array.isArray(settings.pathRules) ? settings.pathRules : [];
    delete settings.pathRules;
    let denied = false;
    for (const r of list) {
      if (!isObj(r) || typeof r.path !== "string") continue;
      const scope = isObj(r.scope) ? r.scope as RuleScope : undefined;
      const strict = r.strict === true;
      if (r.access === "none") { pathDenies.push(rule(`Read(${r.path})`, "deny", scope, strict), rule(`Edit(${r.path})`, "deny", scope, strict)); denied = true; }
      else if (r.access === "read") { pathDenies.push(rule(`Edit(${r.path})`, "deny", scope, strict)); denied = true; }
      else if (denied) notes.push(`pathRules: "${r.path}" (${String(r.access)}, an exception to an earlier rule) not carried over: the earlier deny still covers it; add a "default" rule after it by hand if it should`);
    }
    if (list.length) notes.push(`pathRules → Read / Edit denies at the end of the table (none: both; read: Edit)`);
  }

  permissions.rules = [...fileRules, ...profileRules, ...channelRules, ...pathDenies];
  if (overrides.length) permissions.overrides = overrides;
  if (!hadFile) notes.unshift("no .uniqlaw/permissions.json yet: starting from the defaults the daemon uses without one (A2A callers: web and reading files)");
  return { changed, settings, permissions, notes };
}
