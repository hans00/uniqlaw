// Daemon bootstrap: settings → instance lock → plugins → manager → gateway → HTTP API.
import { existsSync, readFileSync } from "node:fs";
import type { CronScheduler, DreamingScheduler } from "@uniqlaw/scheduler";
import { AppStore, Apps, appTools, appsPromptFragment, type AppTool, type Scripts } from "@uniqlaw/apps";
import { z } from "zod";
import { basename, join, resolve } from "node:path";
import {
  BRAND_PROMPT, ChannelManager, TOOL_GROUPS, groupAllowed, settingsWarnings, A2A_SCOPE_PROMPT, a2aSessionKey, McpGateway, REACTION_PROMPT, SILENT_REPLY_PROMPT, StateStore, TranscriptStore, busToolsPrompt, internalSessionPrompt, expandHome, workerSessionPrompt, workersPrompt,
  createLogger, dirScopePrompt, agentInbox, legacySettingsFields, memoryPrompt, rankCandidates, DEFAULT_DREAMING, parseSettings, settingsSchema, describeSchema, resolveEnvLayers, resolveSecret, MemoryStore, migrateMemoryProvenance, RecallHinter, RestartCoordinator, type MemoryOriginKind, type RestartKind,
  ApprovalAudit, type ApprovalJudge, type ApprovalJudgeConfig, loadPermissionsFile, permissionsWarnings, resolvePermissions, type PermissionsFile, ChannelSupervisor, withDeadline, type SupervisorOptions,
  HealthMonitor, type HealthOptions,
  type AgentProvider, type Credential, type Logger, type PlatformAdapter, type PluginContext, type PluginDef,
  type Profile, type Scheduler, type SecretRef, type Settings, type SessionContext, type SystemPromptParts, type Transcriber, type Transport, type RuntimeEvent, WORKER_PREFIX, takesPermissionMode,
} from "@uniqlaw/core";
import { acquireLock, claim, deriveInstanceId, listInstances, registerInstance, stateDirOf, transportAddr, writeRuntime } from "./instance.ts";
import { identityFrom, startApi } from "./api.ts";
import { PhoneAlerts, PhoneUploads, phonePush } from "./phone.ts";
import { avatarImage } from "./identity.ts";
import { migrateHubRemotes } from "./hub.ts";
import { NodeHub } from "./nodes.ts";
import { NodeUplink, ownerLink, readNodeLinks, removeNodeLink, rootOwner, type NodeLinkConfig } from "./node-uplink.ts";
import { NodeLinks } from "./node-links.ts";
import { NodePairing } from "./node-pair.ts";
import { NodeNotifications } from "./node-notify.ts";
import { MAIN_CREDENTIAL_PREFIX, MODEL_APIS, localProxyToken, mainModelProxy, nodeModelRoute, proxyCredential, type ModelApi } from "./model-proxy.ts";
import { type Decider, agentDesktop, DESKTOP_NAME, DesktopContainer, DRIVERS, Guard, PLAY_TOOL, playTool, screenLocked, TASK_TOOL, Turnstile } from "@uniqlaw/computer-use";
import { ComputerUse } from "./computer.ts";
import { ActivityNotice } from "./computer-notify.ts";
import { StopHotkey } from "./computer-hotkey.ts";
import { KnownTools, WorkerDesktops, type DeskOwner } from "./worker-desktops.ts";
import { hostname } from "node:os";

export * from "./instance.ts";
export * from "./hub.ts";
export * from "./hub-server.ts";
export * from "./a2a-hub.ts";
export * from "./identity.ts";
export * from "./nodes.ts";
export * from "./node-uplink.ts";
export * from "./node-links.ts";
export * from "./node-notify.ts";
export * from "./computer.ts";
export * from "./computer-notify.ts";
export * from "./computer-hotkey.ts";
export * from "./worker-desktops.ts";
export * from "./model-proxy.ts";
export * from "./node-pair.ts";
export * from "./node-setup.ts";
export * from "./dbus.ts";
export { writeSettingsFile } from "./settings-file.ts";
export { writePermissionsDoc } from "./permissions-file.ts";

export const VERSION = "0.1.0";

/** Built-in plugins. External plugins: `plugins.<name>.module` = import specifier. */
const BUILTIN: Record<string, () => Promise<{ default: PluginDef }>> = {
  "claude-tmux": () => import("@uniqlaw/provider-claude-tmux") as Promise<{ default: PluginDef }>,
  "claude-sdk": () => import("@uniqlaw/provider-claude-sdk") as Promise<{ default: PluginDef }>,
  pi: () => import("@uniqlaw/provider-pi") as Promise<{ default: PluginDef }>,
  codex: () => import("@uniqlaw/provider-codex") as Promise<{ default: PluginDef }>,
  opencode: () => import("@uniqlaw/provider-opencode") as Promise<{ default: PluginDef }>,
  acp: () => import("@uniqlaw/provider-acp") as Promise<{ default: PluginDef }>,
  agy: () => import("@uniqlaw/provider-agy") as Promise<{ default: PluginDef }>,
  telegram: () => import("@uniqlaw/platform-telegram") as Promise<{ default: PluginDef }>,
  discord: () => import("@uniqlaw/platform-discord") as Promise<{ default: PluginDef }>,
  slack: () => import("@uniqlaw/platform-slack") as Promise<{ default: PluginDef }>,
  line: () => import("@uniqlaw/platform-line") as Promise<{ default: PluginDef }>,
  cron: () => import("@uniqlaw/scheduler/cron") as Promise<{ default: PluginDef }>,
  heartbeat: () => import("@uniqlaw/scheduler/heartbeat") as Promise<{ default: PluginDef }>,
  dreaming: () => import("@uniqlaw/scheduler/dreaming") as Promise<{ default: PluginDef }>,
  a2a: () => import("@uniqlaw/transport-a2a") as Promise<{ default: PluginDef }>,
  whisper: () => import("@uniqlaw/transcriber/whisper") as Promise<{ default: PluginDef }>,
  "transcribe-api": () => import("@uniqlaw/transcriber/api") as Promise<{ default: PluginDef }>,
};
/** `judge.options` with the `credential` / `model` shorthands folded in (options win). */
export function judgeOptions(cfg: ApprovalJudgeConfig): Record<string, unknown> {
  return { ...(cfg.credential ? { credential: cfg.credential } : {}), ...(cfg.model ? { model: cfg.model } : {}), ...cfg.options };
}

/** The judge backend a config names: one judge instance per key (thresholds and taint settings don't change it). */
export function judgeKey(cfg: Pick<ApprovalJudgeConfig, "provider" | "model" | "credential" | "options">): string {
  return JSON.stringify([cfg.provider, cfg.model ?? null, cfg.credential ?? null, cfg.options ?? {}]);
}

/** Every judge config permissions.json can resolve to: the top-level one, and each override's merged over it. */
function judgeConfigs(f: PermissionsFile): ApprovalJudgeConfig[] {
  const out: ApprovalJudgeConfig[] = [];
  const add = (j: Partial<ApprovalJudgeConfig> | undefined) => { if (j?.provider) out.push(j as ApprovalJudgeConfig); };
  add(f.judge as Partial<ApprovalJudgeConfig> | undefined);
  for (const o of f.overrides) if (o.judge) add({ ...f.judge, ...o.judge } as Partial<ApprovalJudgeConfig>);
  return out;
}

/** Approval judge backends (permissions.json `judge.provider`, docs §10.4). Each validates its own
 *  `judge.options`; a key is resolved on the first request (a command ref such as `nibwarden read …` runs only then). */
export const JUDGE_PROVIDERS: Record<string, (cfg: ApprovalJudgeConfig) => Promise<ApprovalJudge>> = {
  "typesafe-jev": async (cfg) => (await import("@uniqlaw/judge-typesafe")).createTypeSafeJudge("typesafe-jev", judgeOptions(cfg), (r) => resolveSecret(r)),
  "typesafe-compatible": async (cfg) => (await import("@uniqlaw/judge-typesafe")).createTypeSafeJudge("typesafe-compatible", judgeOptions(cfg), (r) => resolveSecret(r)),
  "openai-decision": async (cfg) => (await import("@uniqlaw/judge-openai")).createOpenAIDecisionJudge(judgeOptions(cfg), (r) => resolveSecret(r)),
};

/** settings.json as JSON Schema (the console's settings form); built once. */
let coreSchemaJson: unknown;

/** Built-ins that load unless explicitly disabled. */
const DEFAULT_ON = ["cron"];

export function loadSettings(projectDir: string): Settings {
  const p = join(stateDirOf(projectDir), "settings.json");
  if (!existsSync(p)) throw new Error(`no settings at ${p} — run \`uniqlaw init\` (ClaudeClaw v2: follow docs/MIGRATE.md)`);
  const raw = JSON.parse(readFileSync(p, "utf8"));
  try { return parseSettings(raw); } catch (e) { throw withMigrateHint(e, raw); }
}

/** Settings from before docs §10.5 / §20 are refused; say which command converts them. */
export const MIGRATE_HINT = "Settings from before .uniqlaw/permissions.json (docs §10.5) / one A2A agent per instance (§20): `uniqlaw doctor` lists them and what the conversion would change (writes nothing); `uniqlaw doctor --fix` converts them.";
function withMigrateHint(e: unknown, raw: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(legacySettingsFields(raw).length ? `${msg}\n${MIGRATE_HINT}` : msg);
}

/** The plugins a start would load: the ones configured and enabled, the profiles' providers and the default-on ones. */
function enabledPluginNames(settings: Settings): string[] {
  const neededProviders = Object.values(settings.profiles).map((p) => p.provider);
  return [...new Set([...Object.keys(settings.plugins), ...neededProviders, ...DEFAULT_ON])]
    .filter((name) => (settings.plugins[name] as { enabled?: boolean } | undefined)?.enabled !== false);
}

function pluginConfigError(name: string, error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return `plugins.${name}: ${error.issues.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("; ")}`;
}

/** What a start would refuse in the enabled plugins' own config (their configSchema), without starting any of them.
 *  `uniqlaw doctor --fix` checks a conversion with it before writing. */
export async function pluginConfigProblems(settings: Settings, projectDir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of enabledPluginNames(settings)) {
    const raw = (settings.plugins[name] ?? { enabled: true }) as Record<string, unknown>;
    let def: PluginDef;
    try { def = await loadPlugin(name, raw, projectDir); } catch (e) { out.push(`plugins.${name}: ${e instanceof Error ? e.message : String(e)}`); continue; }
    const { enabled: _e, module: _m, ...rest } = raw;
    const parsed = def.configSchema.safeParse(rest);
    if (!parsed.success) out.push(pluginConfigError(name, parsed.error));
  }
  return out;
}

async function loadPlugin(name: string, cfg: Record<string, unknown>, projectDir: string): Promise<PluginDef> {
  const mod = typeof cfg.module === "string" ? await import(resolve(projectDir, cfg.module)) : await BUILTIN[name]?.();
  if (!mod?.default) throw new Error(`unknown plugin "${name}" (no built-in and no "module" given)`);
  return mod.default as PluginDef;
}

const BASE_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "XDG_RUNTIME_DIR", "TZ"];

export interface Daemon {
  stop(): Promise<void>;
  manager: ChannelManager;
  /** Graceful restart / reload requests (drain → persist → execute via onRestart). */
  restart: RestartCoordinator;
  webPort?: number;
  gatewayPort?: number;
  /** Chat platforms, started in the background (their health: channels.health()). */
  channels: ChannelSupervisor;
  /** Paired computers (main daemon side, docs §18). */
  nodes: NodeHub;
  /** This instance as a computer node (when `.uniqlaw/node.json` exists): its links, one per main daemon. */
  links?: NodeLinks;
  /** The first of them. */
  uplink?: NodeUplink;
}

/** Deadline of each shutdown step (a platform that hangs must not hold up a restart). */
export const CLEANUP_TIMEOUT_MS = 10_000;
/** How long a start waits for the GUI drivers' tool lists. */
const DRIVER_WAIT_MS = 5_000;

export interface DaemonOptions {
  logToStderr?: boolean;
  /** Called once a graceful restart/reload has drained and written its record: stop this daemon and bring up the
   *  next one (runForever: reload = in-process, restart = new process). Resolve false if nothing was stopped.
   *  Without it restart requests are refused. */
  onRestart?: (kind: RestartKind) => void | boolean | Promise<void | boolean>;
  /** Called once the daemon is up and runtime.json is written, before it takes anything over from the previous
   *  process (reattaching sessions, the restart record, deferred input, open tasks). false = don't: this start is
   *  being abandoned (runForever: the restarting parent gave up on us) and is about to be stopped. */
  beforeResume?: () => Promise<boolean>;
  /** Channel supervisor timings (tests). */
  channels?: SupervisorOptions;
  /** Session health timings (tests). */
  health?: Partial<HealthOptions>;
  /** The notification that an agent uses this desktop: false = off; an address = that bus (as `node.notifications`). */
  notices?: false | { address: string };
  /** Computer node link timings (tests). */
  node?: { heartbeatMs?: number; linkDownNoticeMs?: number;
    /** Desktop notifications of a node: false = off; an address = that bus. Default: the session bus, except under
     *  `bun test` (NODE_ENV=test), where only an explicit address turns them on (tests never reach a real desktop). */
    notifications?: false | { address: string };
    /** Test hook: how often a pairing from the app asks the main daemon for the answer. */
    pairPollMs?: number };
}

export async function startDaemon(projectDirIn: string, opts: DaemonOptions = {}): Promise<Daemon> {
  const projectDir = resolve(projectDirIn);
  const stateDir = stateDirOf(projectDir);
  const settings = loadSettings(projectDir);
  const instanceId = deriveInstanceId(projectDir, settings.instance.id);
  const releaseLock = acquireLock(projectDir);
  const cleanups: (() => void | Promise<void>)[] = [releaseLock];
  const log: Logger = createLogger({ file: join(stateDir, "logs", "daemon.log"), stderr: opts.logToStderr });
  log.info("starting", { projectDir, instanceId, version: VERSION });
  for (const w of settingsWarnings(settings)) log.warn(w);
  // .uniqlaw/permissions.json (docs §10.5): read once at startup, like settings.json.
  const permissions = loadPermissionsFile(projectDir);
  for (const w of permissionsWarnings(permissions, Object.keys(settings.profiles))) log.warn(w);
  // Read / Edit rules hold for agents' file tools; a shell can read around them (codex's sandbox aside).
  if (permissions.rules.some((r) => /^\s*(read|edit)\s*\(/i.test(r.rule) && r.action === "deny")) {
    log.warn("permissions.json: Read / Edit rules can be got around by a shell (Bash) on every provider but codex; deny Bash where they must hold");
  }

  try {
    registerInstance(instanceId, projectDir);
    try { migrateHubRemotes(stateDir, log); } catch (e) { log.warn("hub: moving remote instances failed", { e: String(e) }); }
    const store = new StateStore(join(stateDir, "state.db"));
    cleanups.push(() => store.close());

    // ── MCP gateway first ── Bound before anything slow so sessions that outlived the previous process (claude-tmux)
    // find it as soon as possible; requests wait until the manager exists (markReady below).
    let manager!: ChannelManager;
    const gateway = new McpGateway(() => manager, log.child("gateway"), join(stateDirOf(projectDir), "gateway.json"));
    gateway.hold();
    const gatewayPort = gateway.start(settings.mcpGateway.host, settings.mcpGateway.port);
    cleanups.push(() => gateway.stop());
    const ctx = (scope: string): PluginContext => ({ log: log.child(scope), instanceId, projectDir, stateDir, timezone: settings.timezone });

    // ── plugins ──
    const providers = new Map<string, AgentProvider>();
    const platforms = new Map<string, PlatformAdapter>();
    const schedulers = new Map<string, Scheduler>();
    const transports = new Map<string, Transport>();
    const transcribers = new Map<string, Transcriber>();
    for (const name of enabledPluginNames(settings)) {
      const raw = (settings.plugins[name] ?? { enabled: true }) as Record<string, unknown> & { enabled: boolean };
      const def = await loadPlugin(name, raw, projectDir);
      const { enabled: _e, module: _m, ...rest } = raw;
      const parsed = def.configSchema.safeParse(rest);
      if (!parsed.success) throw withMigrateHint(new Error(pluginConfigError(name, parsed.error)), { plugins: { [name]: rest } });
      if (def.kind === "platform") {
        const secret = await claimSecret(rest);
        if (secret) cleanups.push(claim(`${name} bot token`, `${name}:${secret}`, projectDir));
      }
      const inst = await def.create(ctx(name), parsed.data);
      if (def.kind === "provider") providers.set(name, inst as AgentProvider);
      else if (def.kind === "scheduler") schedulers.set(name, inst as Scheduler);
      else if (def.kind === "transport") transports.set(name, inst as Transport);
      else if (def.kind === "transcriber") { transcribers.set(name, inst as Transcriber); cleanups.push(() => (inst as Transcriber).stop?.()); }
      else platforms.set(name, inst as PlatformAdapter);
      log.info("plugin loaded", { name, kind: def.kind });
    }

    // ── profiles ──
    // A computer (paired as a node) may run profiles on the main daemon's API keys: credential "main:<api>" (§18.5).
    const nodeConfig = readNodeLinks(stateDir);
    const proxyToken = nodeConfig.links.length ? localProxyToken(stateDir) : undefined;
    const gwHost = ["0.0.0.0", "::", ""].includes(settings.mcpGateway.host) ? "127.0.0.1" : settings.mcpGateway.host;
    const gwBase = `http://${gwHost.includes(":") ? `[${gwHost}]` : gwHost}:${gatewayPort}`;
    const profiles = new Map<string, Profile>();
    for (const [name, p] of Object.entries(settings.profiles)) {
      if (!providers.has(p.provider)) throw new Error(`profile "${name}": provider "${p.provider}" is not loaded`);
      let credentialResolved: Credential | undefined;
      if (p.credential?.startsWith(MAIN_CREDENTIAL_PREFIX)) {
        const api = p.credential.slice(MAIN_CREDENTIAL_PREFIX.length) as ModelApi;
        if (!MODEL_APIS.includes(api)) throw new Error(`profile "${name}": credential "${p.credential}": expected main:anthropic or main:openai`);
        if (!proxyToken) throw new Error(`profile "${name}": credential "${p.credential}" works only on a paired computer (\`uniqlaw node pair\`)`);
        credentialResolved = proxyCredential(api, gwBase, proxyToken.file);
      } else if (p.credential) {
        credentialResolved = settings.credentials[p.credential] as Credential | undefined;
        if (!credentialResolved) throw new Error(`profile "${name}": unknown credential "${p.credential}"`);
      }
      profiles.set(name, { name, provider: p.provider, model: p.model, credential: p.credential, credentialResolved,
        permissions: resolvePermissions(permissions, { channelKey: "", kind: "chat", profile: name }), options: { ...p.options, prompts: p.prompts }, ...(p.fallback.length ? { fallback: p.fallback } : {}) });
    }
    for (const [name, p] of Object.entries(settings.profiles)) {
      for (const f of p.fallback) if (!settings.profiles[f]) throw new Error(`profile "${name}": fallback "${f}" is not a profile`);
    }
    if (!profiles.has(settings.bindings.default)) throw new Error(`bindings.default "${settings.bindings.default}" is not a profile`);

    // ── approval judges ── one per backend (provider, model, options) named in permissions.json; a judge that can't
    // be built leaves its requests with the operator.
    const judges = new Map<string, ApprovalJudge>();
    for (const cfg of judgeConfigs(permissions)) {
      const key = judgeKey(cfg);
      if (judges.has(key)) continue;
      const make = JUDGE_PROVIDERS[cfg.provider];
      if (!make) { log.error(`permissions.json: unknown approval judge provider "${cfg.provider}"; requests go to the operator`); continue; }
      try { judges.set(key, await make(cfg)); log.info(`approval judge ${cfg.provider}${cfg.model ? ` (${cfg.model})` : ""}`); }
      catch (e) { log.error(`approval judge ${cfg.provider} unavailable: ${e instanceof Error ? e.message : String(e)}; requests go to the operator`); }
    }
    const approvalAudit = new ApprovalAudit(join(stateDir, "approvals"));

    // ── memory ──
    const memory = settings.memory.enabled
      ? new MemoryStore(projectDir, store, { dir: settings.memory.dir, maxInjectBytes: settings.memory.maxInjectBytes, timezone: settings.timezone })
      : undefined;
    const recall = memory && settings.memory.recallHints.enabled ? new RecallHinter(memory, settings.memory.recallHints) : undefined;
    if (memory) {
      // One-time provenance migration of MEMORY.md (by:, for dreaming's conflict checks); a no-op once recorded.
      try {
        const m = migrateMemoryProvenance(memory);
        if (m.changed.length) log.info("memory: provenance migration applied", { entries: m.changed.length, backup: m.backup, unknown: m.changed.filter((c) => c.by === "unknown").length, bytesBefore: m.bytesBefore, bytesAfter: m.bytesAfter });
        if (m.changed.length && m.bytesAfter > memory.maxInjectBytes && m.bytesBefore <= memory.maxInjectBytes) log.warn("memory: MEMORY.md is over memory.maxInjectBytes after the provenance migration; prompts get a cut copy and dreaming adds nothing until entries are removed", { bytes: m.bytesAfter, limit: memory.maxInjectBytes });
      } catch (e) { log.warn("memory: provenance migration failed (retried before the next dreaming sweep)", { e: String(e) }); }
    }

    // ── gateway tools + manager ──
    if (memory) {
      const classify = (caller: string): MemoryOriginKind => {
        const k = manager.kindOf(caller);
        // Group chats include people who aren't operators: their notes are kept but never promoted.
        if (k === "chat") return store.getSession(caller)?.multiparty ? "group" : "chat";
        return k === "worker" ? "worker" : k === "a2a" ? "remote" : "internal";
      };
      gateway.addTools(memory.tools(classify, (caller) => caller !== DREAM_SESSION));
    }
    for (const s of schedulers.values()) if (s.tools) gateway.addTools(s.tools());

    const turnstile = new Turnstile();
    const box = settings.computers.desktop && new DesktopContainer({ settings: settings.computers.desktop, projectDir, stateDir, instanceId, log: log.child("desktop") });
    const computer = new ComputerUse({ dir: join(stateDir, "computer"), log: log.child("computer"), drivers: Object.entries(settings.computers.drivers).filter(([, s]) => s).map(([n]) => n), ...(box ? { box } : {}),
      emit: (e) => manager.events.emit("event", e) });
    cleanups.push(() => computer.close());
    const dc = settings.computers.decider;
    const api = dc && (await import("@uniqlaw/judge-typesafe")).createSystemOne(dc.provider, { ...(dc.credential ? { credential: dc.credential } : {}), model: dc.model, ...dc.options }, (r) => resolveSecret(r), "computers.decider");
    const decider = api && { decider: { name: api.name, doneAt: dc.doneAt, ask: api.ask.bind(api) } satisfies Decider };
    let workerDesktops: WorkerDesktops | undefined;
    const guards = Object.entries(settings.computers.drivers).filter(([, s]) => s).map(([name, s]) => new Guard({ descriptor: DRIVERS[name]!, settings: s!, turnstile, ...decider, log: log.child("computer"),
      ask: (caller, req, signal) => manager.requestPermission(caller, req, signal), ...("askWithScreenshot" in s! && s.askWithScreenshot ? { askWithPicture: true } : {}), locked: () => screenLocked(), ...computer.guard(name, { screenshots: "screenshots" in s! && s.screenshots }) }));
    if (box) {
      // Nobody else uses that screen: the driver may move the pointer and take the focus. It has its own turnstile.
const ds = settings.computers.desktop!;
            const guardOf = (box: DesktopContainer, desktop: string) => new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, ...decider, settings: box.driver("agent-desktop"), prompt: () => box.prompt(agentDesktop.prompt.replace("Desktop apps on this computer (driver agent-desktop): read", "Read")),
        local: [box.tool(), ...(api && dc.play ? [playTool({ watcher: { name: api.name, see: api.see.bind(api) }, connect: async (signal) => { await box.ensure(signal ? { signal } : {}); return box.screen(); } })] : [])], picture: () => box.picture(), before: (signal) => box.ensure({ signal }), log: log.child("computer"), ask: (caller, req, signal) => manager.requestPermission(caller, req, signal), askWithPicture: ds.askWithScreenshot, ...computer.guard(desktop, { screenshots: ds.screenshots }) });
      guards.push(guardOf(box, DESKTOP_NAME));
      const boxFor = (w: DeskOwner) => new DesktopContainer({ settings: ds, projectDir, stateDir, instanceId, log: log.child("desktop"), worker: { name: w.name, created: w.created }, shared: box });
      const own = workerDesktops = new WorkerDesktops({ on: ds.perWorker, box, computer, log: log.child("desktop"), boxFor, guardFor: (_w, b, desktop) => guardOf(b, desktop),
        workers: () => { const open = new Set(manager.listAgents().filter((a) => a.state !== "closed" || a.heldBy).map((a) => a.name)); return manager.listWorkers().map((w) => ({ name: w.key.slice(WORKER_PREFIX.length), created: w.createdAt, open: open.has(w.key) })); } });
      cleanups.push(() => own.close());
    }

    for (const g of guards) {
      const s = settings.computers.drivers[g.name as keyof typeof settings.computers.drivers];
      if (g.name === DESKTOP_NAME || s?.liveView) computer.canLook(g.name, () => g.look());
    }

    const transcript = new TranscriptStore(store);
    const engine = settings.transcription.engine;
    const transcriber = engine === "none" ? undefined : transcribers.get(engine);
    if (engine !== "none" && !transcriber) throw new Error(`transcription.engine "${engine}" is not a loaded transcriber plugin; add "plugins": { "${engine}": { … } } (built-in: whisper, transcribe-api)`);
    manager = new ChannelManager({
      log, settings, store, transcript, projectDir, instanceId, providers, platforms, profiles, ...(transcriber ? { transcriber } : {}), attachmentsDir: join(stateDir, "attachments"),
      chatCommands: [...schedulers.values()].flatMap((s) => s.chatCommands?.() ?? []).concat(guards.length ? [computer.chatCommand()] : []),
      gatewayFor: (key) => gateway.endpointFor(key),
      approvalJudge: (cfg) => judges.get(judgeKey(cfg)),
      permissions,
      approvalAudit,
      systemPrompt: async (profile, multiparty, toolNames, session) => {
        const parts = await buildSystemPrompt(projectDir, settings, profile, multiparty, toolNames, session, memory,
          (key, tools) => platforms.get(key.split(":")[0]!)?.sessionPrompt?.(key, tools), () => manager.computerSummaries());
        // Plugin guidance (e.g. the heartbeat agenda), for sessions that have the plugin's tools; never inbound A2A.
        if (session && !session.a2a) for (const [name, sch] of schedulers) {
          const text = sch.promptFragment?.({ channelKey: session.channelKey, toolNames })?.trim();
          if (text) parts.fragments.push({ id: `plugin:${name}`, text });
        }
        for (const g of guards) if (toolNames.some((n) => n.startsWith(`${g.name}__`))) parts.fragments.push({ id: `driver:${g.name}`, text: g.prompt });
        const appsText = session && !session.a2a ? appsPromptFragment(toolNames) : undefined;
        if (appsText) parts.fragments.push({ id: "apps", text: appsText });
        return parts;
      },
      // The dream session reads memory as data; hints are for sessions that talk to someone.
      ...(recall ? { recall: { hint: (k, o, t) => (k === DREAM_SESSION ? undefined : recall.hint(k, o, t)), forget: (k) => recall.forget(k) } } : {}),
      providerEnv: async (profile, o) => {
        const env: Record<string, string> = {};
        for (const k of BASE_ENV_KEYS) if (process.env[k]) env[k] = process.env[k]!;
        // Inbound A2A sessions (a remote party drives them) get none of the operator's env: it may hold secrets.
        if (!o?.isolated) try {
          Object.assign(env, await resolveEnvLayers([settings.env, settings.profiles[profile.name]?.env]));
        } catch (e) { throw new Error(`profile "${profile.name}": ${(e as Error).message}`); }
        env.UNIQLAW_INSTANCE = instanceId;
        return env;
      },
    });
    // ── apps (docs/design/apps.md): the store, the agents' tools, and the actions and sources run here ──
    const appStore = new AppStore({ projectDir });
    // A chat that may not run programs here (no `bash` tool group) can't get one run through an app's command either.
    // The apps runtime is made below; a tool is only called long after.
    let appScripts: (() => Scripts) | undefined;
    gateway.addTools(appTools(appStore, { mayRunCommands: (caller) => groupAllowed(manager.toolPolicy(caller), "bash"), scripts: () => appScripts!() }));
    // What an app's `tool` action may call, as the app (`app:<id>`): tools that tell or schedule, and the memory. Not
    // the tools that change apps, start workers or restart the daemon.
    const appOwnTools: Record<string, AppTool> = {
      notify: (a, caller) => manager.notify(caller, String(a.target ?? ""), String(a.text ?? "")),
      send_file: (a, caller) => manager.sendFile(caller, { path: String(a.path ?? ""), target: String(a.target ?? ""), ...(typeof a.caption === "string" ? { caption: a.caption } : {}), ...(typeof a.name === "string" ? { name: a.name } : {}) }),
      agent_trigger: (a, caller) => manager.trigger(caller, String(a.to ?? ""), String(a.prompt ?? "")),
    };
    const appCron = schedulers.get("cron") as Partial<Pick<CronScheduler, "runJob">> | undefined;
    if (appCron?.runJob) appOwnTools.cron_run = async (a) => { await appCron.runJob!(String(a.name ?? "")); return { started: a.name }; };
    const appPluginTools = () => [...TOOL_GROUPS.cron.mcp, ...TOOL_GROUPS.memory.mcp].filter((n) => gateway.pluginTool(n));
    let appEnv: { at: number; env: Promise<Record<string, string>> } | undefined;
    const apps = new Apps({ store: appStore, stateDir, log: log.child("apps"), emit: (ev) => manager.emitApp(ev),
      // The settings' env, secrets resolved here; kept for a short while, so a poll every few seconds doesn't run a
      // secret's command each time.
      env: async (names) => {
        if (!appEnv || Date.now() - appEnv.at > 30_000) appEnv = { at: Date.now(), env: resolveEnvLayers([settings.env]) };
        const all = await appEnv.env.catch((e) => { appEnv = undefined; throw e; });
        return Object.fromEntries(names.map((n) => [n, all[n]]));
      },
      tool: (name) => appOwnTools[name] ?? (appPluginTools().includes(name) ? (args, caller) => gateway.pluginTool(name)!.handler(args, caller) : undefined),
      toolNames: () => [...Object.keys(appOwnTools), ...appPluginTools()],
      agentSend: (o) => manager.appSend(o), note: (key, label, text) => manager.appNote(key, label, text),
      tiles: () => settings.apps.mapTiles });
    appScripts = () => apps.scripts;
    cleanups.push(() => apps.stop());

    const restart = new RestartCoordinator({ manager, store, log: log.child("restart"), settings,
      validate: () => {
        if (!opts.onRestart) throw new Error("this daemon was started without a restart handler (run it with `uniqlaw run` / `uniqlaw start`)");
        loadSettings(projectDir);
      },
      execute: (kind) => opts.onRestart!(kind) });
    gateway.addTools(restart.tools());
    // GUI drivers (docs §18.5). Their tools are there before sessions open when the driver starts in time; later, open
    // sessions are told that their tools changed.
    // People at this computer see when an agent works on its desktop, and can stop it there.
    if (Object.values(settings.computers.drivers).some(Boolean) && opts.notices !== false && (opts.notices || process.env.NODE_ENV !== "test")) {
      const notice = ActivityNotice.start({ computer, log: log.child("notify"), ...(opts.notices ? { address: opts.notices.address } : {}) });
      cleanups.push(async () => (await notice)?.close());
    }
    if (settings.computers.stopHotkey && opts.notices !== false && (opts.notices || process.env.NODE_ENV !== "test")) {
      // Not waited for: a person may have to answer first.
      const stop = new AbortController(), key = StopHotkey.start({ computer, log: log.child("hotkey"), keys: settings.computers.stopHotkey, ...(opts.notices ? { address: opts.notices.address } : {}) }, stop.signal);
      cleanups.push(async () => { stop.abort(); (await key)?.close(); });
    }
    if (guards.length) {
      cleanups.push(async () => { await Promise.all(guards.map((g) => g.close())); });
      const offer = (g: Guard, tools: Guard["tools"]) => gateway.setForwarded(g.name, tools.map((t) => {
        const name = `${g.name}__${t.name}`;
        return { name, description: t.description ?? "", jsonSchema: t.inputSchema,
          handler: (args, caller, o) => (g.name === DESKTOP_NAME && workerDesktops?.has(caller) ? workerDesktops : g).call(caller, t.name, args, { exposed: `mcp__uniqlaw__${name}`, ...o }) };
      }));
      // Workers' desktops don't depend on the shared one: when that can't start (its settings changed, it waits for a
      // reset), workers still get the tools it had.
      const known = new KnownTools(join(stateDir, "computer", "desktop-tools.json"));
      const shared = settings.computers.desktop?.perWorker ? guards.find((g) => g.name === DESKTOP_NAME) : undefined;
      if (shared) { const t = known.read([...(decider ? [] : [TASK_TOOL]), ...(dc?.play ? [] : [PLAY_TOOL])]); if (t.length) offer(shared, t); }
      const up = Promise.all(guards.map((g) => g.start(() => { offer(g, g.tools); if (g.name === DESKTOP_NAME) known.write(g.tools); })));
      await Promise.race([up, Bun.sleep(DRIVER_WAIT_MS)]);
    }
    gateway.markReady();
    // Before restore(): reopening a session consumes its inflight-turn key, which re-arms the tasks it answers.
    restart.prepare();
    manager.start();
    cleanups.push(() => manager.stop());
    if (workerDesktops) {
      const own = workerDesktops, onEvent = (e: RuntimeEvent) => { if (e.type === "state" && e.state === "closed" && e.channelKey.startsWith(WORKER_PREFIX)) own.changed(); };
      manager.events.on("event", onEvent);
      cleanups.push(() => { manager.events.off("event", onEvent); });
      void own.sweep();
    }
    // Computers (docs §18): as the main daemon, paired computers dial in through the web API; as a node
    // (`.uniqlaw/node.json`, written by `uniqlaw node pair`), this instance dials out to its main daemon.
    const nodes = new NodeHub(manager, log.child("nodes"), store, { ...(opts.node?.linkDownNoticeMs !== undefined ? { linkDownNoticeMs: opts.node.linkDownNoticeMs } : {}),
      attachmentsDir: join(stateDir, "attachments"), apps: { apps, store: appStore },
      ...(box ? { desktop: { computer, allowed: (name: string) => { const v = settings.computers.desktop?.fromComputers; return Array.isArray(v) ? v.includes(name) : v === true; } } } : {}),
      identity: async () => {
        const id = identityFrom(projectDir, stateDir);
        const img = id.avatar ? await avatarImage(projectDir, id.avatar) : undefined;
        const avatar = img && "body" in img && img.body.length <= 512 * 1024 ? { type: img.type, data: Buffer.from(img.body).toString("base64") } : undefined;
        return { name: id.name ?? basename(resolve(projectDir)), ...(id.emoji ? { emoji: id.emoji } : {}), ...(avatar ? { avatar } : {}) };
      } });
    cleanups.push(() => nodes.close());
    // As a node: a link to each main daemon (docs §18.8), their tools, notifications and model proxy. At start when
    // paired, or as soon as a pairing from the desktop app is approved (no restart; `main:<api>` profiles need one).
    let links: NodeLinks | undefined;
    let nodeLive = false;
    const nodeLinks = () => {
      if (links) return links;
      const l = links = new NodeLinks({ manager, store, log: log.child("uplink"), version: VERSION, hostname: hostname(), computer,
        ...(opts.node?.heartbeatMs ? { heartbeatMs: opts.node.heartbeatMs } : {}),
        profiles: Object.entries(settings.profiles).filter(([n]) => !settings.workers.profiles.length || settings.workers.profiles.includes(n))
          .map(([name, p]) => ({ name, provider: p.provider, ...(p.model ? { model: p.model } : {}) })) });
      manager.setUplink(l.platform); manager.setRelay(l.relay); cleanups.push(() => l.stop());
      // `/model/<api>` (no link named): a worker no main daemon started, or link "": the first link, or the only one.
      gateway.addRoute("/model/", nodeModelRoute({ link: (id) => { const u = l.get(id) ?? (id === "" && l.size === 1 ? l.first() : undefined); return u ? { main: u.main, token: u.config.token } : undefined; },
        localToken: localProxyToken(stateDir).token, log: log.child("model-proxy") }));
      // A worker a main daemon started here follows that main daemon (one started on this computer itself does not).
      manager.setProfileAdjust((key, p) => {
        if (!manager.workerMeta(key)) return p;
        const id = ownerLink(rootOwner(manager, key));
        if (id === undefined) return p;
        let out = p;
        // Its `main:<api>` profile spends that main daemon's key (link "": the route without a link, as built).
        if (proxyToken && id && p.credential?.startsWith(MAIN_CREDENTIAL_PREFIX)) {
          out = { ...out, credentialResolved: proxyCredential(p.credential.slice(MAIN_CREDENTIAL_PREFIX.length) as ModelApi, gwBase, proxyToken.file, id) };
        }
        // Its Claude Code permission mode is that main daemon's, unless this computer's profile sets one (docs §18.4a).
        const mode = takesPermissionMode(p.provider) && p.options.permissionMode === undefined ? l.get(id)?.permissionMode(p.name) : undefined;
        if (mode) out = { ...out, options: { ...out.options, permissionMode: mode } };
        return out;
      });
      const nopt = opts.node?.notifications;
      if (nodeConfig.notifications !== false && nopt !== false && (nopt || process.env.NODE_ENV !== "test")) {
        // In the background: a slow or missing bus never holds up the daemon.
        const started = NodeNotifications.start({ links: l, manager, log: log.child("notify"), ...(nopt ? { address: nopt.address } : {}) });
        cleanups.push(async () => (await started)?.close());
      }
      if (nodeLive) l.start();
      return l;
    };
    const startNode = (cfg: NodeLinkConfig) => nodeLinks().add(cfg);
    await NodeLinks.reconcile({ manager, store, log: log.child("uplink") }, nodeConfig.links);
    for (const l of nodeConfig.links) startNode(l);
    const unpair = async (which: string) => {
      const cfg = removeNodeLink(stateDir, which);
      if (cfg) await links?.remove(cfg.id);
      return cfg;
    };
    const pairing = new NodePairing({ stateDir, ...(opts.node?.pairPollMs ? { pollMs: opts.node.pairPollMs } : {}), onPaired: (cfg) => {
      log.info("paired as a computer node", { main: cfg.main, computer: cfg.computer });
      startNode(cfg);
    } });
    cleanups.push(() => pairing.close());
    // Session health: MCP recovery for reattached sessions, pane watchdog (docs §11.4).
    const health = new HealthMonitor(manager, gateway, log.child("health"), opts.health);
    manager.setHealth(health);
    health.start();
    cleanups.push(() => health.stop());

    manager.pairing.sync(); // before start: paired users must be accepted from the first message
    // ── chat platforms: in the background, with a deadline and retry each ── A platform that can't be reached
    // (Telegram's servers misbehaving) is degraded; the daemon, its sessions and the other platforms carry on.
    const channels = new ChannelSupervisor(platforms, (name) => ({
      message: (m) => void manager.handleInbound(m).catch((e) => log.error("inbound failed", { platform: name, e: String(e) })),
      unknownSender: (u) => void manager.pairing.onUnknownSender(u).catch((e) => log.error("pairing failed", { platform: name, e: String(e) })),
      interrupt: (key) => void manager.interrupt(key).catch((e) => log.error("interrupt failed", { platform: name, e: String(e) })),
      feedback: (key, f) => manager.feedback(key, f),
    }), log.child("channels"), opts.channels, async (_name, p) => {
      if (!p.setCommands) return;
      await withDeadline(CLEANUP_TIMEOUT_MS, "setCommands", () => p.setCommands!([
        { name: "stop", description: "Interrupt the agent and clear the queue" },
        { name: "new", description: "Start a fresh agent session" },
        { name: "status", description: "Show this channel's session status" },
        { name: "model", description: "Show or switch the model" },
        { name: "activation", description: "Group: answer only when mentioned, or every message (mention / always / reset)" },
        { name: "profile", description: "Show or switch this chat's profile (agent / model); reset = default" },
        { name: "pair", description: "Operator: list / approve / deny DM pairing requests" },
      ]));
    });
    manager.setChannelHealth(() => channels.health());
    channels.start();
    cleanups.push(() => channels.stop());

    // ── schedulers (platform adapters exist, so replyTo targets resolve; they connect in the background) ──
    for (const [name, sch] of schedulers) {
      await sch.start({
        fire: (o) => manager.fireScheduled(o),
        isBusy: (k) => manager.isBusy(k),
        kvGet: (k) => store.get(`${name}:${k}`),
        kvSet: (k, v) => store.set(`${name}:${k}`, v),
        complete: (o) => manager.complete(o),
        ...(memory ? { memory } : {}),
        noteToOpenChats: (label, text) => manager.noteToOpenChats(label, text),
        sessionInfo: (k) => manager.sessionInfo(k),
        toolAllowed: (k, tool) => manager.toolAllowed(k, tool),
        chatActivity: (k) => manager.chatActivity(k),
        ...(restart.lastRestart() ? { lastRestart: restart.lastRestart()! } : {}),
      });
      cleanups.push(() => sch.stop());
    }

    // ── transports (A2A …): remote agents join agents_list; inbound requests run on profiles ──
    for (const [name, t] of transports) {
      await t.start({
        runInbound: (o) => manager.runInbound(o),
        inboundProfile: (caller) => manager.bindingProfile(a2aSessionKey(caller, "")),
        inboundStrictGaps: (caller) => manager.strictGaps(a2aSessionKey(caller, "")),
        identity: () => identityFrom(projectDir, stateDir),
        // Same user, same machine: other instances that serve A2A (a2a_discover). The A2A server binds 127.0.0.1 by default.
        localA2A: () => listInstances().filter((r) => r.instanceId !== instanceId && r.transportPorts?.a2a)
          .map((r) => ({ instance: r.instanceId, url: `http://${transportAddr(r, "a2a")}` })),
        kv: { get: (k) => store.get(`transport:${name}:${k}`), set: (k, v) => store.set(`transport:${name}:${k}`, v) },
        notify: (text) => manager.notifyOperators(text),
        profiles: () => [...profiles.values()].map((p) => ({ name: p.name, provider: p.provider })),
        maxHops: settings.bus.maxHops,
      });
      // A directory's agents change as they are found; others are a fixed list.
      if (t.directory) manager.setRemoteDirectory(t.directory());
      else if (t.remoteAgents) manager.addRemoteAgents(t.remoteAgents());
      cleanups.push(() => t.stop());
      log.info("transport started", { name });
    }

    // ── HTTP API ──
    let webPort: number | undefined;
    if (settings.web.enabled) {
      const token = settings.web.token ? await resolveSecret(settings.web.token as SecretRef) : undefined;
      const cronDir = (settings.plugins.cron as { dir?: string } | undefined)?.dir ?? ".uniqlaw/jobs";
      const push = await phonePush(settings.web.push, log.child("push"));
      const alerts = new PhoneAlerts({ manager, log: log.child("phones"), instanceId, agentName: () => identityFrom(projectDir, stateDir).name ?? basename(resolve(projectDir)), ...(push ? { push } : {}) });
      const uploads = new PhoneUploads(join(stateDir, "attachments", "phone"));
      cleanups.push(() => { alerts.stop(); uploads.stop(); });
      const api = startApi({ manager, store, instanceId, phone: { alerts, uploads, ...(push ? { push } : {}) }, nodes, computer, links: () => links, unpair, pairing,
        modelProxy: (req, rest, deviceId) => mainModelProxy(req, rest, { settings, computer: nodes.nameOf(deviceId) ?? deviceId, log: log.child("model-proxy") }),
        apps: { apps, store: appStore, ...(settings.apps.mapTiles ? { tiles: settings.apps.mapTiles } : {}) }, host: settings.web.host, port: settings.web.port, log: log.child("api"), version: VERSION, token, localTrust: settings.web.localTrust, trustedProxies: settings.web.trustedProxies, restart,
        sessionForToken: (t) => gateway.sessionForToken(t),
        logFile: join(stateDir, "logs", "daemon.log"), jobsDir: resolve(projectDir, cronDir), timezone: settings.timezone,
        projectDir, stateDir, checkPlugin: (name, cfg) => checkPluginConfig(name, cfg, projectDir),
        settingsSchema: () => (coreSchemaJson ??= describeSchema(z.toJSONSchema(settingsSchema, { io: "input", unrepresentable: "any" }))),
        pluginSchema: async (name, cfg) => z.toJSONSchema((await loadPlugin(name, cfg, projectDir)).configSchema, { io: "input", unrepresentable: "any" }),
        builtinPlugins: Object.keys(BUILTIN),
        endpoints: () => [...transports.values()].flatMap((t) => t.endpoints?.() ?? []), ...(memory ? { memoryDir: memory.dir } : {}), dreamingEnabled: schedulers.has("dreaming"),
        ...(() => { const cron = schedulers.get("cron") as Partial<Pick<CronScheduler, "runJob" | "lastRun">> | undefined;
          return cron?.runJob && cron.lastRun ? { runJob: (n: string) => cron.runJob!(n), jobLastRun: (n: string) => cron.lastRun!(n) } : {}; })(),
        ...(memory ? { dreamStatus: () => {
          const sch = schedulers.get("dreaming");
          const st = (sch as Partial<Pick<DreamingScheduler, "status">> | undefined)?.status?.();
          // What the next sweep would look at (ranking only: no model, no writes).
          const ranked = rankCandidates(memory, st?.thresholds ?? DEFAULT_DREAMING, new Date());
          return { ...(st ? { status: st } : {}), stats: { shortTerm: ranked.all.length, ready: ranked.all.filter((c) => c.passed.length).length,
            recalled: ranked.all.filter((c) => c.recallCount > 0).length, recurring: ranked.rem.recurring.length, reinforced: ranked.rem.reinforced.length } };
        } } : {}) });
      webPort = api.port;
      cleanups.push(() => api.stop());
    }

    cleanups.push(() => restart.stop());
    const transportPorts: Record<string, number> = {};
    const transportHosts: Record<string, string> = {};
    for (const t of transports.values()) { Object.assign(transportPorts, t.ports?.() ?? {}); Object.assign(transportHosts, t.hosts?.() ?? {}); }
    writeRuntime(projectDir, { pid: process.pid, instanceId, projectDir, startedAt: Date.now(), webPort, ...(webPort ? { webHost: settings.web.host } : {}), gatewayPort,
      ...(Object.keys(transportPorts).length ? { transportPorts } : {}), ...(Object.keys(transportHosts).length ? { transportHosts } : {}), version: VERSION });
    log.info("ready", { webPort, gatewayPort, platforms: [...platforms.keys()], providers: [...providers.keys()], schedulers: [...schedulers.keys()] });

    // Take over from the previous process only now (runtime.json is written, the restarting parent has acked):
    // reattach sessions, replay deferred input, fail/re-arm open tasks, send the restart notices.
    if (await (opts.beforeResume?.() ?? Promise.resolve(true))) {
      await manager.restore();
      await restart.resume().catch((e) => log.error("restart resume failed", { e: String(e) }));
      restart.start();
      nodeLive = true;
      links?.start();
    } else {
      log.warn("not taking over from the previous process: this start is being abandoned");
    }

    let stopped: Promise<void> | undefined;
    return {
      manager, restart, webPort, gatewayPort, channels, nodes, get links() { return links; }, get uplink() { return links?.first(); },
      // Idempotent and single-flight: a second call (SIGTERM during a restart) waits for the first.
      stop: () => (stopped ??= (async () => {
        log.info("stopping");
        for (const c of cleanups.reverse()) {
          await withDeadline(CLEANUP_TIMEOUT_MS, "cleanup step", () => Promise.resolve(c())).catch((e) => log.warn("cleanup failed", { e: String(e) }));
        }
      })()),
    };
  } catch (e) {
    log.error("startup failed", { e: e instanceof Error ? e.message : String(e) });
    for (const c of cleanups.reverse()) await withDeadline(CLEANUP_TIMEOUT_MS, "cleanup step", () => Promise.resolve(c())).catch(() => {});
    throw e;
  }
}

/** A plugin config's problems under its own schema (settings editor). Loads the plugin module to get it. */
async function checkPluginConfig(name: string, cfg: Record<string, unknown>, projectDir: string): Promise<string[]> {
  const def = await loadPlugin(name, cfg, projectDir);
  const { enabled: _e, module: _m, ...rest } = cfg;
  const r = def.configSchema.safeParse(rest);
  return r.success ? [] : r.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
}

async function claimSecret(cfg: Record<string, unknown>): Promise<string | undefined> {
  for (const k of ["token", "botToken", "channelAccessToken"]) {
    const v = cfg[k];
    if (typeof v === "string" && v) return v;
    if (v && typeof v === "object") { try { return await resolveSecret(v as SecretRef); } catch { return undefined; } }
  }
  return undefined;
}

/** Internal session the dreaming sweep runs its model turns in. */
export const DREAM_SESSION = "dream";

export async function buildSystemPrompt(projectDir: string, settings: Settings, profile: Profile, multiparty: boolean, toolNames: string[],
  session?: SessionContext, memory?: MemoryStore,
  platformPrompt?: (channelKey: string, toolNames: string[]) => string | undefined,
  computers?: () => Parameters<typeof workersPrompt>[2]): Promise<SystemPromptParts> {
  // Inbound A2A: a remote caller drives the session. It gets the instance's A2A prompt and nothing of the operator's
  // own (no brand, persona files, memory, workers); its tools are what its channel policy grants.
  if (session?.a2a) {
    const fragments: { id: string; text: string }[] = [];
    if (session.a2a.prompt?.trim()) fragments.push({ id: "a2a-prompt", text: session.a2a.prompt.trim() });
    fragments.push({ id: "a2a-scope", text: A2A_SCOPE_PROMPT });
    if (profile.permissions.level !== "unrestricted") fragments.push({ id: "dir-scope", text: dirScopePrompt(session.cwd ?? projectDir) });
    if (toolNames.length) fragments.push({ id: "bus-tools", text: busToolsPrompt(toolNames) });
    return { fragments };
  }
  const fragments: { id: string; text: string }[] = [{ id: "brand", text: BRAND_PROMPT }];
  // Workers get the profile's own prompt files only: the assistant persona (IDENTITY/USER/SOUL) is for chats.
  const files = (profile.options.prompts as string[] | undefined) ?? (session?.worker ? [] : settings.prompts.files);
  for (const f of files) {
    const p = resolve(projectDir, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8").trim();
    if (text) fragments.push({ id: `file:${f}`, text });
  }
  // Files other agents send it (send_file) are kept outside its directory: it may read them there.
  if (profile.permissions.level !== "unrestricted") fragments.push({ id: "dir-scope", text: dirScopePrompt(session?.cwd ?? projectDir,
    session ? agentInbox(join(stateDirOf(projectDir), "attachments"), session.channelKey) : undefined) });
  if (multiparty) fragments.push({ id: "silent", text: SILENT_REPLY_PROMPT });
  fragments.push({ id: "reactions", text: REACTION_PROMPT });
  if (toolNames.length) fragments.push({ id: "bus-tools", text: busToolsPrompt(toolNames) });
  if (session?.internal) fragments.push({ id: "internal-session", text: internalSessionPrompt(session.channelKey) });
  const chat = session && !session.worker && !session.internal ? platformPrompt?.(session.channelKey, toolNames)?.trim() : undefined;
  if (chat) fragments.push({ id: "platform", text: chat });
  // Memory: chats and internal sessions share one memory; workers work on code elsewhere and don't get it.
  if (memory && !session?.worker && session?.channelKey !== DREAM_SESSION && toolNames.includes("memory_search")) {
    fragments.push({ id: "memory", text: memoryPrompt(memory.injectText(), { canWrite: true, promotable: !session?.internal && !multiparty }) });
  }
  if (toolNames.includes("worker_start")) {
    const roots = settings.workers.roots.length ? settings.workers.roots.map((r) => resolve(projectDir, expandHome(r))) : [projectDir];
    const allowed = Object.entries(settings.profiles).filter(([n]) => !settings.workers.profiles.length || settings.workers.profiles.includes(n))
      .map(([name, p]) => ({ name, provider: p.provider, ...(p.model ? { model: p.model } : {}) }));
    fragments.push({ id: "workers", text: workersPrompt(roots, allowed, computers?.() ?? []) });
  }
  if (session?.worker) fragments.push({ id: "worker-session", text: workerSessionPrompt(session.channelKey, session.cwd ?? projectDir, session.worker.owner, { ownerOnMain: session.worker.ownerOnMain === true }) });
  return { fragments };
}

export { runForever, selfCommand } from "./run.ts";

/** Foreground entry: `bun packages/daemon/src/index.ts <projectDir>`. */
// No top-level await here: run.ts imports this module, and awaiting it during this module's own
// evaluation is a circular-import deadlock (Bun >= 1.4 follows the spec and hangs).
if (import.meta.main) {
  void import("./run.ts").then(({ runForever }) => runForever(process.argv[2] ?? process.cwd(), { logToStderr: true }))
    .catch((e) => { console.error(e); process.exit(1); });
}
