// provider-pi: UniQlaw's own harness for raw LLM APIs, built on the in-process
// @earendil-works/pi-coding-agent SDK (docs §5.1). Findings: docs/spikes/pi.md.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  createAgentSession, createBashToolDefinition, createMcpExtension, defineTool, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession as PiSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, type Api, type ImageContent, type Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { z } from "zod";
import type {
  AgentEvent, AgentProvider, AgentSession, Logger, NativeProjectRules, PermissionDecision, Profile, ProviderCapabilities, SessionSpec, ToolDef, TurnInput,
} from "@uniqlaw/core";
import { expandHome, groupAllowed, openRefLoops } from "@uniqlaw/core";
import { PI_COMPAT_PROVIDER, PI_PROVIDER_FOR_KIND, azureDeploymentMap, piAuthFor, resolveCredential, type ResolvedCredential } from "@uniqlaw/credentials";
import { decide, pathBlock, pathFilterResult, policyBlock, policyExcludedTools, searchFiltered, summarize } from "./policy.ts";
import { EventQueue } from "./queue.ts";
import { CodexAuthStore, codexAuthProblem } from "./codex-auth.ts";
import { ImageBudgeter, withBashTimeout, withImageLimit } from "./limits.ts";
import { JobRegistry, createJobTools, reapOrphanJobs } from "./jobs.ts";

export const configSchema = z.object({
  /** Fallback model when a profile has none, as "<pi provider>/<model id>". */
  defaultModel: z.string().optional(),
  /** Let pi refresh model catalogs over the network at startup. */
  allowModelNetwork: z.boolean().default(false),
});
export type PiConfig = z.infer<typeof configSchema>;

/** Per-profile options (profile.options). */
export const profileOptionsSchema = z.object({
  /** Load the agent project's own pi resources (.pi/settings.json, .pi/mcp.json, extensions…).
   *  Default true: the project dir is the operator's agent project and its settings are the
   *  override layer (architecture §10.2), like Claude's project .claude/settings.json. */
  trustProject: z.boolean().default(true),
  /** Use a UniQlaw-private pi agent dir instead of the user's ~/.pi/agent (default false = inherit). */
  isolate: z.boolean().default(false),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
  /** Load Agent Skills (user-level ~/.agents/skills etc.; project ones only with trustProject). Parity with Claude's user skills. */
  skills: z.boolean().default(true),
  /** Extra skill directories. */
  skillPaths: z.array(z.string()).default([]),
  /** Load AGENTS.md-style context files from cwd. */
  contextFiles: z.boolean().default(true),
  /** Model metadata for openai-compatible endpoints. */
  contextWindow: z.number().int().positive().default(128_000),
  maxTokens: z.number().int().positive().default(8192),
  /** Seconds a bash call waits when the model gives no timeout. With bashBackground (default) a command still running
   *  then moves to the background as a job instead of being killed; without it, it is killed. 0 = no default. */
  bashTimeoutSec: z.number().int().nonnegative().default(120),
  /** Longest one bash call blocks the turn, whatever `timeout` the model gives; then it moves to the background
   *  (with bashBackground). 0 = no cap. */
  bashForegroundMaxSec: z.number().int().nonnegative().default(600),
  /** Hard maximum run time of any bash command or job, in seconds: it is killed then (0 = none; pi itself waits forever). */
  bashMaxTimeoutSec: z.number().int().nonnegative().default(1800),
  /** Background bash jobs: timeout moves a command to the background, `run_in_background`, bash_output / bash_kill.
   *  false = pi's plain bash tool with the timeouts above (killed at the timeout). */
  bashBackground: z.boolean().default(true),
  /** Background jobs running at once per session; a command reaching its timeout past this is killed instead. */
  bashMaxJobs: z.number().int().positive().default(4),
  /** Output bytes kept per job in its log file (the rest is read and dropped). */
  bashJobOutputMaxBytes: z.number().int().positive().default(16_000_000),
  /** When a background job ends, tell the model at once, like the other providers' agents do with their own
   *  background tasks: an idle session gets a turn of its own (unsolicited, origin system/background, its reply
   *  routed by backgroundNotify); a running turn gets the note injected before its next model call. false = the
   *  note waits for the next input. */
  bashWakeOnJobEnd: z.boolean().default(true),
  /** Per-image size sent to the model, base64 bytes; larger images are downscaled / re-encoded by pi
   *  (pi's own default is 4.5 MB). 0 = pi's default. */
  imageMaxBytes: z.number().int().nonnegative().default(750_000),
  /** All images in one request together, base64 bytes; the oldest are left out past it. Keeps requests
   *  under providers' byte caps (~30 MB) with room for text. 0 = no budget. */
  requestImageBytes: z.number().int().nonnegative().default(20_000_000),
}).passthrough();

/** What pi 1.8 loads by itself (read in its source): with `contextFiles`, the first of AGENTS.override.md, AGENTS.md,
 *  AGENTS.MD, CLAUDE.md, CLAUDE.MD in its cwd and each ancestor (resource-loader loadProjectContextFiles; never
 *  GEMINI.md); with `skills` and a trusted project, `.agents/skills` from the cwd up to the repository root and the
 *  cwd's `.pi/skills` (package-manager collectAncestorAgentsSkillDirs). Nothing for a remote (A2A) session. */
export function piNativeProjectRules(o: { contextFiles?: boolean; skills?: boolean; trustProject?: boolean }, remote = false): NativeProjectRules {
  const files = (o.contextFiles ?? true) && !remote;
  const skills = (o.skills ?? true) && (o.trustProject ?? true);
  return {
    ...(files ? { firstOf: ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] } : {}),
    ...(skills ? { skills: [".agents/skills"], cwdSkills: [".pi/skills"] } : {}),
  };
}

export const PI_CAPABILITIES: ProviderCapabilities = {
  // What pi loads with the default options (piNativeProjectRules); core gives the rest of a project's rules (docs §8.6.1).
  nativeProjectRules: piNativeProjectRules({}),
  // pi's bash tool: /bin/bash, else bash on PATH, else sh (a custom shellPath is not read here).
  shellDialects: { bash: "bash" },
  streaming: "token",
  interrupt: true,
  steer: true,
  resume: "native",
  denyEndsTurn: false,
  modelSwitch: "live",
  permissionCallback: true,
  mcp: "per-session",
  nativeTools: true,
  attachments: ["image"],
  slashCommands: true,
  // Every tool call (built-in, extension, MCP) passes the tool_call gate, which applies SessionSpec.toolPolicy.
  toolPolicy: true,
  pathRules: "tools",
  // The tool_call gate evaluates the whole rule table (policy.ts decide) before every call runs.
  liveRules: true,
};

export interface PiDeps {
  log: Logger;
  stateDir: string;
  /** Test hook: register extra providers (e.g. pi-ai's faux provider) on each runtime. */
  configureRuntime?: (rt: ModelRuntime) => void | Promise<void>;
}

const RATE_LIMIT_RE = /rate.?limit|\b429\b|too many requests|overloaded|quota exceeded|resource.?exhausted/i;
const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|invalid.{0,20}(api.?key|token|credential)|authentication|no (api key|credentials?)|missing.{0,20}(api.?key|auth)/i;

export function classifyError(msg: string): string {
  if (RATE_LIMIT_RE.test(msg)) return "rate_limit";
  if (AUTH_RE.test(msg)) return "auth";
  return msg;
}

/** provider-login names that are not pi-ai provider ids ("pi" = pi's own logins, any provider: the model says which). */
const PI_LOGIN_PROVIDER: Record<string, string> = { codex: "openai-codex" };

export class PiProvider implements AgentProvider {
  readonly name = "pi";
  /** The user's own pi agent dir, captured before we ever set PI_CODING_AGENT_DIR ourselves. */
  private readonly userAgentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  private claimedAgentDir?: string;
  constructor(private cfg: PiConfig, private deps: PiDeps) {
    // Background bash job groups a previous daemon left running (it died without closing its sessions).
    try {
      const r = reapOrphanJobs(join(deps.stateDir, "pi-jobs"));
      if (r.killed.length || r.removed) deps.log.info("pi: reaped background jobs of a previous daemon", { killed: r.killed.length, stale: r.removed });
    } catch (e) { deps.log.warn("pi: reaping old background jobs failed", { e: String(e) }); }
  }

  capabilities(p: Profile): ProviderCapabilities {
    const o = profileOptionsSchema.safeParse(p.options ?? {});
    return o.success ? { ...PI_CAPABILITIES, nativeProjectRules: piNativeProjectRules(o.data) } : PI_CAPABILITIES;
  }

  async open(spec: SessionSpec): Promise<AgentSession> {
    const opts = profileOptionsSchema.parse(spec.profile.options ?? {});
    const log = this.deps.log.child(`pi:${spec.sessionId}`);

    const cred = spec.profile.credentialResolved ? await resolveCredential(spec.profile.credentialResolved) : undefined;
    // Inherit + override (architecture §10.2): use pi's own global agent dir (settings, skills,
    // logins, MCP) like Claude/codex use theirs. A provider-login credential with its own
    // `home` (another account) or `isolate: true` switches to a separate dir.
    // (A "codex" login's `home` is the Codex CLI's CODEX_HOME, not a pi agent dir.)
    const altHome = cred?.kind === "provider-login" && cred.provider !== "codex" && cred.home ? expandHome(cred.home) : undefined;
    const agentDir = altHome ?? (opts.isolate ? join(this.deps.stateDir, "pi-agent", spec.instanceId)
      : this.userAgentDir);
    mkdirSync(agentDir, { recursive: true });
    // pi's MCP OAuth store reads PI_CODING_AGENT_DIR process-wide (spike finding): one agent dir per daemon.
    if (this.claimedAgentDir && this.claimedAgentDir !== agentDir) {
      throw new Error(`pi profiles in one UniQlaw instance must share one agent dir (have ${this.claimedAgentDir}, profile wants ${agentDir}); run the other account in a separate instance`);
    }
    this.claimedAgentDir = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const { runtime, model } = await this.buildRuntime(spec.profile, cred, opts, agentDir);

    const session = new PiAgentSession(spec, log);
    const jobsDir = join(this.deps.stateDir, "pi-jobs", spec.sessionId.replace(/[^\w.-]+/g, "_"));
    await session.start({ runtime, model, agentDir, sessionDir: join(this.deps.stateDir, "pi-sessions"), jobsDir, opts });
    return session;
  }

  /** One ModelRuntime per session with an in-memory credential store holding only this
   *  profile's credential (pi reads provider-scoped env from it before process.env). */
  private async buildRuntime(profile: Profile, cred: ResolvedCredential | undefined, opts: z.infer<typeof profileOptionsSchema>, agentDir: string) {
    const auth = cred ? piAuthFor(cred) : undefined;
    const { provider, modelId } = this.parseModel(profile.model ?? this.cfg.defaultModel, cred);
    const usesLogin = cred?.kind === "provider-login" && !auth?.codexHome;
    let store: InMemoryCredentialStore | CodexAuthStore | undefined;
    if (auth?.codexHome) {
      const problem = codexAuthProblem(auth.codexHome);
      if (problem) throw new Error(`pi: ${problem}`);
      store = new CodexAuthStore(auth.codexHome);
    } else if (!usesLogin) {
      store = new InMemoryCredentialStore();
      if (auth?.credential) {
        const credential = cred?.kind === "azure"
          ? { ...auth.credential, env: { ...auth.credential.env, ...azureDeploymentMap(modelId, cred.deployment) } }
          : auth.credential;
        await store.modify(provider, async () => credential);
      }
    }
    const runtime = await ModelRuntime.create({
      ...(usesLogin ? { authPath: auth?.authPath ?? join(agentDir, "auth.json") } : { credentials: store }),
      modelsPath: null,
      allowModelNetwork: this.cfg.allowModelNetwork,
      refreshOnCreate: false,
    });
    await this.deps.configureRuntime?.(runtime);
    if (auth?.compat) {
      runtime.registerProvider(PI_COMPAT_PROVIDER, {
        baseUrl: auth.compat.baseUrl, apiKey: auth.compat.apiKey ?? "unused", api: "openai-completions",
        models: [{ id: modelId, name: modelId, input: ["text"], reasoning: false, contextWindow: opts.contextWindow, maxTokens: opts.maxTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      } as never);
    }
    if (auth?.requestEnv) scopeRequestEnv(runtime, auth.requestEnv);
    const found = runtime.getModel(provider, modelId);
    if (!found) throw new Error(`pi: unknown model "${provider}/${modelId}" (check profile.model and the credential kind)`);
    const o = auth?.modelOverrides;
    const model = o ? { ...found, ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}), ...(o.headers ? { headers: { ...found.headers, ...o.headers } } : {}) } : found;
    return { runtime, model };
  }

  private parseModel(raw: string | undefined, cred: ResolvedCredential | undefined): { provider: string; modelId: string } {
    if (!raw) throw new Error("pi: profile.model is required (\"<provider>/<model>\", or a model id plus a credential)");
    const slash = raw.indexOf("/");
    // "provider/model" unless the credential pins the provider (model ids may contain "/").
    const credProvider = cred && cred.kind !== "provider-login"
      ? (cred.kind === "openai-compatible" ? PI_COMPAT_PROVIDER : PI_PROVIDER_FOR_KIND[cred.kind])
      : cred?.kind === "provider-login" ? PI_LOGIN_PROVIDER[cred.provider] ?? (cred.provider === "pi" ? undefined : cred.provider) : undefined;
    if (credProvider && !raw.startsWith(`${credProvider}/`)) return { provider: credProvider, modelId: raw };
    if (slash <= 0) throw new Error(`pi: model "${raw}" needs a provider prefix ("openai/${raw}") or a credential`);
    return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
  }
}

interface StartArgs {
  runtime: ModelRuntime;
  model: Model<Api>;
  agentDir: string;
  sessionDir: string;
  /** Where background bash job logs go (per session). */
  jobsDir: string;
  opts: z.infer<typeof profileOptionsSchema>;
}

type Pending = { resolve: (d: PermissionDecision) => void; timer: ReturnType<typeof setTimeout> | undefined };

class PiAgentSession implements AgentSession {
  readonly capabilities = PI_CAPABILITIES;
  readonly events = new EventQueue<AgentEvent>();
  private pi!: PiSession;
  private runtime!: ModelRuntime;
  private disposed = false;
  private turnN = 0;
  private turnOpen = false;
  private aborted = false;
  private lastError?: string;
  private usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  private pending = new Map<string, Pending>();
  private busToolNames = new Set<string>();
  private imageMaxBytes = 0;
  private jobs?: JobRegistry;
  private wakeOnJobEnd = false;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  /** A wake prompt was sent and its run has not started yet: input arriving now joins it as a steer. */
  private wakeStarting?: Promise<void>;
  private wakeStarted?: () => void;
  /** Job notes steered into a running turn that the model has not been shown yet (agent_settled re-delivers them). */
  private steeredNotes = new Set<string>();
  /** Job notes held back (the turn they were steered into was interrupted): sent with the next input. */
  private heldNotes: string[] = [];

  constructor(private spec: SessionSpec, private log: Logger) {}

  async start(a: StartArgs) {
    this.runtime = a.runtime;
    this.imageMaxBytes = a.opts.imageMaxBytes;
    const spec = this.spec;
    const images = new ImageBudgeter({ perImage: a.opts.imageMaxBytes, total: a.opts.requestImageBytes });
    for (const t of spec.nativeTools ?? []) this.busToolNames.add(t.name);
    const mcp = !spec.nativeTools?.length ? spec.mcp : undefined;

    const extension = (pi: ExtensionAPI) => {
      pi.on("tool_call", async (event: { toolCallId: string; toolName: string; input: unknown }) => {
        try { return await this.gate(event.toolCallId, event.toolName, event.input, mcpName(pi, event.toolName)); }
        catch (e) { return { block: true, reason: `permission check failed: ${e instanceof Error ? e.message : String(e)}` }; }
      });
      // Read rules that deny: a recursive grep / find / ls never returns what they close.
      if (searchFiltered(spec.profile.permissions.rules)) pi.on("tool_result", (event: { toolName: string; input: unknown; content: { type: string; text?: string }[] }) => {
        if (this.busToolNames.has(event.toolName)) return undefined;
        let changed = false;
        const content = event.content.map((c) => {
          if (c.type !== "text" || typeof c.text !== "string") return c;
          const text = pathFilterResult(spec.profile.permissions, event.toolName, event.input, c.text, spec.cwd);
          if (text === undefined) return c;
          changed = true;
          return { ...c, text };
        });
        return changed ? { content: content as never } : undefined;
      });
      // Runs on pi's per-request copy of the context: history keeps its images.
      pi.on("context", async (event: { messages: unknown[] }) => {
        const messages = images.apply(event.messages as never);
        return messages ? { messages: messages as never } : undefined;
      });
      // Tools of any origin (a project's own .pi/mcp.json servers too): pi hands their schemas to Gemini as they are.
      pi.on("before_provider_request", (event: { payload: unknown }) => forGemini(event.payload));
      if (mcp) pi.registerMcpServer("uniqlaw", { url: mcp.url, exposure: "direct" } as never);
    };
    const fragments = spec.systemPrompt.fragments.map((f) => f.text).filter(Boolean);
    const settingsManager = SettingsManager.inMemory();
    // Skills carry their own instructions: part of the `agents` group, like Claude Code's Skill tool.
    const skills = a.opts.skills && groupAllowed(spec.toolPolicy, "agents");
    const resourceLoader = new DefaultResourceLoader({
      cwd: spec.cwd, agentDir: a.agentDir, settingsManager,
      extensionFactories: [extension, ...(mcp ? [createMcpExtension({ logPath: join(a.agentDir, "mcp.log") })] : [])],
      appendSystemPromptOverride: (base: string[]) => [...base, ...fragments],
      noSkills: !skills,
      additionalSkillPaths: skills ? a.opts.skillPaths : [],
      ...(skills ? {} : { skillsOverride: (base: { skills: unknown[] }) => ({ ...base, skills: [] }) }),
      // A remote-driven (A2A) session gets none of the operator's context files (AGENTS.md / CLAUDE.md).
      noContextFiles: !a.opts.contextFiles || !!spec.remote,
    } as never);
    // Always decide project trust explicitly: without a resolver pi loads .pi/ resources (M0 #6).
    await resourceLoader.reload({ resolveProjectTrust: async () => a.opts.trustProject });

    mkdirSync(a.sessionDir, { recursive: true });
    // Whole tools the rules turn off (the level's preset included: core derives toolPolicy from the rules).
    const excluded = policyExcludedTools(spec.toolPolicy);
    if (a.opts.bashBackground && !excluded.includes("bash")) {
      this.jobs = new JobRegistry(a.jobsDir, {
        backgroundAfterSec: a.opts.bashTimeoutSec, foregroundMaxSec: a.opts.bashForegroundMaxSec, hardMaxSec: a.opts.bashMaxTimeoutSec,
        maxJobs: a.opts.bashMaxJobs, maxOutputBytes: a.opts.bashJobOutputMaxBytes,
      });
      this.wakeOnJobEnd = a.opts.bashWakeOnJobEnd;
      this.jobs.onJobEnd = () => this.scheduleJobWake();
    }
    const sessionManager = await this.sessionManager(a.sessionDir);
    const { session } = await createAgentSession({
      cwd: spec.cwd, model: withImageLimit(a.model, a.opts.imageMaxBytes), modelRuntime: a.runtime, resourceLoader, settingsManager, sessionManager,
      ...(a.opts.thinkingLevel ? { thinkingLevel: a.opts.thinkingLevel } : {}),
      // pi runs in-process, so its bash tool would see the daemon's env: replace it with one that adds the session's
      // env (settings `env` / `profiles.<name>.env`). Same name = it takes the built-in's place.
      // It also gets timeouts (pi has none: a hung command would block the turn forever) and, by default, background
      // jobs: a command still running at its timeout moves to the background instead of being killed (jobs.ts).
      customTools: [...this.bashTools(a), ...(spec.nativeTools ?? []).map(toPiTool)],
      // pi's default tools are read/bash/edit/write: without bash (a channel policy, a strict level) the agent could
      // only read paths it already knows, so the read-only search tools take its place.
      ...(excluded.includes("bash") ? { tools: ["+grep", "+find", "+ls"] } : {}),
      excludeTools: excluded,
    } as never);
    this.pi = session;
    await session.bindExtensions({});
    session.subscribe((e: unknown) => this.onPiEvent(e as PiEvent));
    this.events.push({ type: "session", providerSessionId: session.sessionId });
  }

  private bashTools(a: StartArgs): unknown[] {
    const spawnHook = (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({ ...c, env: { ...c.env, ...this.spec.env } });
    if (!this.jobs) {
      return [withBashTimeout(createBashToolDefinition(this.spec.cwd, { spawnHook }), { defaultSec: a.opts.bashTimeoutSec, maxSec: a.opts.bashMaxTimeoutSec })];
    }
    const t = createJobTools(this.spec.cwd, this.jobs, spawnHook);
    return [t.bash, t.bashOutput, t.bashKill];
  }

  /** Background jobs that ended since the model last looked: told on its next input (after the text, so a
   *  slash command still leads). */
  private withJobNotes(text: string): string {
    const held = this.heldNotes.splice(0);
    const notes = this.jobs?.takeNotes() ?? [];
    const all = [...held, ...(notes.length ? [jobNoteText(notes)] : [])];
    return all.length ? `${text}\n\n${all.join("\n")}` : text;
  }

  // ── waking on background job end ──
  /** Batch endings that come close together into one note. */
  private scheduleJobWake() {
    if (!this.wakeOnJobEnd || this.disposed) return;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; void this.deliverJobNotes(); }, JOB_WAKE_BATCH_MS);
    this.wakeTimer.unref?.();
  }

  /** Mid-turn: inject the note into the running turn (pi delivers a steer before its next model call, and keeps
   *  the run going for it). Idle: start a turn of our own, announced to core as unsolicited (origin background). */
  private async deliverJobNotes(carried: string[] = []): Promise<void> {
    if (this.disposed || !this.jobs) return;
    if (this.wakeStarting) { await this.wakeStarting; return this.deliverJobNotes(carried); }
    const notes = this.jobs.takeNotes();
    const texts = [...carried, ...(notes.length ? [jobNoteText(notes)] : [])];
    if (!texts.length) return;
    const text = texts.join("\n");
    if (this.pi.isStreaming || this.turnOpen) {
      this.steeredNotes.add(text);
      await this.pi.steer(text).catch((e: unknown) => { this.steeredNotes.delete(text); this.heldNotes.push(text); this.log.warn("steering a job note failed", { e: String(e) }); });
      return;
    }
    this.wakeStarting = new Promise((r) => { this.wakeStarted = () => { this.wakeStarting = undefined; this.wakeStarted = undefined; r(); }; });
    this.events.push({ type: "unsolicited_turn", source: "background" });
    void this.pi.prompt(`${WAKE_PREFIX}\n${text}`).catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn("job wake prompt rejected", { msg });
      this.heldNotes.push(text);
      this.wakeStarted?.();
      if (!this.turnOpen) { this.turnN++; this.events.push({ type: "turn_start", turnId: this.turnId() }); }
      this.turnOpen = false;
      this.events.push({ type: "turn_end", turnId: this.turnId(), reason: "error", error: classifyError(msg) });
    });
  }

  /** The run ended: job notes steered into it that the model never saw are sent again (or held, after an interrupt). */
  private afterRun(aborted: boolean) {
    if (!this.steeredNotes.size) return;
    const lost = [...this.steeredNotes];
    this.steeredNotes.clear();
    // Still in pi's queue (steered just as the run ended): take them out, unless a human steer waits there too.
    const queued = (this.pi.getSteeringMessages?.() ?? []) as string[];
    if (queued.length && queued.every((t) => lost.includes(t))) this.pi.clearQueue();
    else if (queued.some((t) => lost.includes(t))) return; // they go out with that steer at the next run
    if (aborted || !this.wakeOnJobEnd) { this.heldNotes.push(...lost); return; }
    setTimeout(() => void this.deliverJobNotes(lost), 0);
  }

  private async sessionManager(dir: string) {
    const id = this.spec.providerSessionId;
    if (id) {
      const found = (await SessionManager.list(this.spec.cwd, dir)).find((s: { id: string }) => s.id === id)
        ?? findSessionFile(dir, id);
      if (found) return SessionManager.open((found as { path: string }).path, dir);
      this.log.warn("pi session not found; starting a new one", { providerSessionId: id });
      this.events.push({ type: "error", error: `pi session ${id} not found in ${dir}; started a new conversation`, fatal: false });
    }
    return SessionManager.create(this.spec.cwd, dir);
  }

  // ── permission gate ──
  /** `name`: the call's tool in UniQlaw's naming (`mcp__<server>__<tool>` for an MCP server's tool). */
  private async gate(id: string, tool: string, input: unknown, name = tool): Promise<undefined | { block: true; reason: string }> {
    const isBus = this.busToolNames.has(tool) || name.startsWith("mcp__uniqlaw__");
    // Whole tools off first (bus tools are already filtered by the gateway): a tool of a group the rules turn off,
    // and under a `deny *` any tool no granted group names (extensions', other MCP servers'). Then a path Read
    // closes, whatever the tool (writes included).
    const blocked = isBus ? undefined : policyBlock(this.spec.toolPolicy, name) ?? pathBlock(this.spec.pathRules, tool, input, this.spec.cwd);
    if (blocked) return { block: true, reason: blocked };
    const perms = this.spec.profile.permissions;
    const d = decide(perms, name, input, this.spec.cwd, isBus);
    if (d.action === "allow") return undefined;
    if (d.action === "deny") return { block: true, reason: d.reason };
    const decision = await new Promise<PermissionDecision>((resolve) => {
      // timeoutSec 0 = wait for the operator indefinitely (core's own prompt has no deadline either).
      const sec = perms.timeoutSec;
      const timer = sec > 0 ? setTimeout(() => { this.pending.delete(id); resolve({ behavior: "deny", message: "approval timed out" }); }, sec * 1000) : undefined;
      this.pending.set(id, { resolve, timer });
      this.events.push({ type: "permission_request", id, tool: name, input, title: summarize(tool, input), kind: "permission" });
    });
    return decision.behavior === "allow" ? undefined : { block: true, reason: decision.message ?? `${tool} was denied by the operator` };
  }

  async respondPermission(id: string, decision: PermissionDecision) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(decision);
  }

  private denyAllPending(reason: string) {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ behavior: "deny", message: reason }); this.pending.delete(id); }
  }

  // ── input ──
  async send(input: TurnInput) {
    if (this.disposed) throw new Error("session closed");
    const prompt = await toPrompt(input);
    const images = prompt.images;
    if (this.wakeStarting) await this.wakeStarting;
    // A turn started on its own (a job wake) or the caller raced it: join it as a steer.
    if (this.pi.isStreaming) { await this.pi.steer(this.withJobNotes(prompt.text), images); return; }
    const text = this.withJobNotes(prompt.text);
    // prompt() resolves when the whole run (incl. retries) ends; events carry the progress.
    void this.pi.prompt(text, { images, expandPromptTemplates: !!input.slashCommand || text.startsWith("/") }).catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn("prompt rejected", { msg });
      if (!this.turnOpen) { this.turnN++; this.events.push({ type: "turn_start", turnId: this.turnId() }); }
      this.turnOpen = false;
      this.events.push({ type: "turn_end", turnId: this.turnId(), reason: "error", error: classifyError(msg) });
    });
  }

  async steer(input: TurnInput) {
    if (!this.pi.isStreaming) return this.send(input);
    const { text, images } = await toPrompt(input);
    await this.pi.steer(this.withJobNotes(text), images);
  }

  async interrupt() {
    this.aborted = true;
    this.denyAllPending("interrupted");
    await this.pi.abort();
  }

  async setModel(model: string) {
    const cur = this.pi.model as { provider: string } | undefined;
    const slash = model.indexOf("/");
    const [provider, id] = slash > 0 && this.runtime.getModel(model.slice(0, slash), model.slice(slash + 1))
      ? [model.slice(0, slash), model.slice(slash + 1)] : [cur?.provider ?? "", model];
    const m = this.runtime.getModel(provider, id);
    if (!m) throw new Error(`pi: unknown model "${provider}/${id}"`);
    await this.pi.setModel(withImageLimit(m, this.imageMaxBytes));
    this.events.push({ type: "model", model: `${provider}/${id}` });
  }

  async close() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.wakeTimer);
    this.wakeStarted?.();
    this.denyAllPending("session closed");
    this.jobs?.closeAll({ removeLogs: true });
    try { this.pi?.dispose(); } catch (e) { this.log.warn("dispose failed", { e: String(e) }); }
    this.events.close();
  }

  async alive() { return !this.disposed; }

  // ── pi events → AgentEvent ──
  private turnId() { return `${this.pi?.sessionId ?? this.spec.sessionId}#${this.turnN}`; }

  private onPiEvent(e: PiEvent) {
    switch (e.type) {
      case "agent_start":
        this.wakeStarted?.();
        if (this.turnOpen) return; // retries / queued follow-ups stay inside the same turn
        this.turnN++; this.turnOpen = true; this.aborted = false; this.lastError = undefined;
        this.usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
        this.events.push({ type: "turn_start", turnId: this.turnId() });
        return;
      case "message_update": {
        const ev = e.assistantMessageEvent;
        const seg = String(e.message?.responseId ?? e.message?.timestamp ?? this.turnN);
        if (ev?.type === "text_delta") this.events.push({ type: "text", segmentId: seg, delta: ev.delta });
        else if (ev?.type === "thinking_delta") this.events.push({ type: "thinking", segmentId: seg, text: ev.delta ?? "" });
        return;
      }
      case "message_end": {
        const m = e.message;
        if (m?.role === "user" && this.steeredNotes.size) {
          const seen = (m.content ?? []).map((c) => c.text ?? "").join("");
          for (const t of this.steeredNotes) if (seen.includes(t)) this.steeredNotes.delete(t);
        }
        if (m?.role !== "assistant") return;
        if (m.stopReason === "aborted") this.aborted = true;
        if (m.stopReason === "error" && m.errorMessage) this.lastError = m.errorMessage;
        const u = m.usage;
        if (u) {
          this.usage.inputTokens += u.input ?? 0;
          this.usage.outputTokens += u.output ?? 0;
          this.usage.costUsd += u.cost?.total ?? 0;
        }
        const text = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
        if (text) this.events.push({ type: "text", segmentId: String(m.responseId ?? m.timestamp ?? this.turnN), final: text });
        return;
      }
      case "tool_execution_start":
        this.events.push({ type: "tool_start", id: e.toolCallId!, name: e.toolName!, input: e.args });
        return;
      case "tool_execution_end": {
        const first = e.result?.content?.[0];
        this.events.push({ type: "tool_end", id: e.toolCallId!, ok: !e.isError, summary: typeof first?.text === "string" ? first.text.slice(0, 200) : undefined });
        return;
      }
      case "agent_settled": {
        if (!this.turnOpen) return;
        this.turnOpen = false;
        const reason = e.aborted || this.aborted ? "interrupted" : this.lastError ? "error" : "done";
        this.events.push({ type: "turn_end", turnId: this.turnId(), reason, usage: { ...this.usage },
          ...(reason === "error" ? { error: classifyError(this.lastError!) } : {}) });
        this.aborted = false;
        this.afterRun(reason === "interrupted");
        // A job ended while the run was winding down (its note was not taken): deliver it now.
        if (this.jobs?.hasNotes()) this.scheduleJobWake();
        return;
      }
    }
  }
}

/** Endings of background jobs that come within this long of each other go out as one note. */
const JOB_WAKE_BATCH_MS = 1000;
const WAKE_PREFIX = "[UniQlaw: background job update. This is not a message from the user.]";
const jobNoteText = (notes: string[]) => `[Background jobs: ${notes.join("; ")}.]`;

interface PiEvent {
  type: string;
  aborted?: boolean;
  assistantMessageEvent?: { type: string; delta?: string };
  message?: {
    role?: string; stopReason?: string; errorMessage?: string; responseId?: string; timestamp?: number;
    content?: { type: string; text?: string }[];
    usage?: { input?: number; output?: number; cost?: { total?: number } };
  };
  toolCallId?: string; toolName?: string; args?: unknown; isError?: boolean;
  result?: { content?: { text?: unknown }[] };
}

function toPiTool(t: ToolDef) {
  return defineTool({
    name: t.name, label: t.name, description: t.description,
    parameters: Type.Unsafe(t.inputSchema),
    async execute(_id: string, params: unknown) {
      const r = await t.handler(params);
      if (r.isError) throw new Error(r.text);
      return { content: [{ type: "text" as const, text: r.text }], details: undefined };
    },
  } as never);
}

/** A request to Gemini (Gemini API or Vertex) with the tool schemas it would refuse made acceptable; undefined when
 *  there is nothing to change, or it goes to another API. */
export function forGemini(payload: unknown): unknown {
  type Declaration = { parametersJsonSchema?: unknown };
  const p = payload as { config?: { tools?: { functionDeclarations?: Declaration[] }[] } } | null | undefined;
  if (!Array.isArray(p?.config?.tools)) return undefined;
  let changed = false;
  const tools = p.config.tools.map((t) => (!Array.isArray(t.functionDeclarations) ? t : { ...t, functionDeclarations: t.functionDeclarations.map((d) => {
    const schema = openRefLoops(d.parametersJsonSchema);
    if (schema === d.parametersJsonSchema) return d;
    changed = true;
    return { ...d, parametersJsonSchema: schema };
  }) }));
  return changed ? { ...p, config: { ...p.config, tools } } : undefined;
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

async function toPrompt(input: TurnInput): Promise<{ text: string; images?: ImageContent[] }> {
  const images: ImageContent[] = [];
  const notes: string[] = [];
  for (const a of input.attachments) {
    const ext = a.path.split(".").pop()?.toLowerCase() ?? "";
    const mime = a.mime ?? IMAGE_MIME[ext];
    if ((a.kind === "image" || a.kind === "sticker") && mime?.startsWith("image/") && existsSync(a.path)) {
      images.push({ type: "image", data: readFileSync(a.path).toString("base64"), mimeType: mime });
    } else {
      notes.push(`[Attached ${a.kind}${a.durationSec ? ` · ${a.durationSec}s` : ""}: ${a.path}]`);
    }
  }
  const text = notes.length ? `${notes.join("\n")}\n${input.text}` : input.text;
  return { text, images: images.length ? images : undefined };
}

function findSessionFile(dir: string, id: string): { path: string } | undefined {
  // Fallback when list() filters by cwd: scan session files for the id.
  try {
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (f.endsWith(".jsonl") && f.includes(id)) return { path: join(dir, f) };
    }
  } catch {}
  return undefined;
}

/** Merge this profile's credential env into every request the session's runtime makes (pi-ai
 *  overlays `options.env` onto auth resolution and passes it to the provider API). The runtime is
 *  per session, so values never reach other profiles. */
function scopeRequestEnv(runtime: ModelRuntime, env: Record<string, string>) {
  const r = runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const m of ["stream", "streamSimple", "complete", "completeSimple"]) {
    const orig = r[m];
    if (typeof orig !== "function") continue;
    r[m] = (...args: unknown[]) => {
      const [model, ctx, options] = args as [unknown, unknown, { env?: Record<string, string> } | undefined];
      return orig.call(runtime, model, ctx, { ...options, env: { ...env, ...options?.env } });
    };
  }
}


/** A tool's name in UniQlaw's terms: an MCP server's tool (pi names it plainly, in the namespace `mcp__<server>`)
 *  as `mcp__<server>__<tool>`, so Mcp rules and the tool policy can name it; any other tool as it is. */
function mcpName(pi: ExtensionAPI, tool: string): string {
  if (tool.startsWith("mcp__")) return tool;
  let ns: string | undefined;
  try { ns = pi.getAllTools().find((t) => t.name === tool)?.namespace?.name; } catch { /* not bound yet */ }
  return ns?.startsWith("mcp__") ? `${ns}__${tool}` : tool;
}
