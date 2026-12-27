// CodexProvider: pools `codex app-server` processes by (args, env) and hosts one
// thread per UniQlaw session. Per-thread MCP isolation holds (M0 S6 + contract S6b),
// so sessions with the same credentials share a process.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome, type AgentProvider, type AgentSession, type Logger, type Profile, type ProviderCapabilities, type SessionSpec } from "@uniqlaw/core";
import { AppServer } from "./rpc.ts";
import { CODEX_CAPABILITIES, CodexSession } from "./session.ts";
import { APPROVAL_POLICIES, codexHooks, credentialSetup, extraDefaultPermissions, policyFor, processArgs, threadConfig, type CodexApprovalPolicy, type CodexHookPolicy } from "./mapping.ts";

export interface CodexProviderConfig {
  codexPath: string;
  /** Default reasoning effort when the profile doesn't set options.effort. */
  effort?: string;
  /** Extra `codex app-server` args (e.g. ["-c", "foo=bar"]). */
  extraArgs: string[];
  /** Kill a process this long after its last thread closes. */
  idleKillMs: number;
}

interface PoolEntry {
  key: string;
  server: AppServer;
  ready: Promise<unknown>;
  threads: Map<string, CodexSession>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export const VERSION = "0.1.0";

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class CodexProvider implements AgentProvider {
  readonly name = "codex";
  private pool = new Map<string, PoolEntry>();

  /** Where the PreToolUse hook's policy files live (one per thread, 0600 in a 0700 dir). */
  private hookDir?: string;

  constructor(private cfg: CodexProviderConfig, private deps: { log: Logger; stateDir?: string }) {
    const extra = extraDefaultPermissions(cfg.extraArgs);
    if (extra !== undefined) {
      deps.log.warn(`codex: extraArgs sets default_permissions = "${extra}", against the sandbox UniQlaw gives every thread from its security level `
        + `(a legacy sandbox mode, or a permissions profile of its own that the thread config names as default_permissions). `
        + `The level's sandbox is the one in force; remove the override from plugins.codex.extraArgs`);
    }
  }

  private policyFile(sessionId: string): string {
    if (!this.hookDir) {
      if (this.deps.stateDir) { this.hookDir = join(this.deps.stateDir, "codex-hooks"); mkdirSync(this.hookDir, { recursive: true }); }
      else this.hookDir = mkdtempSync(join(tmpdir(), "uniqlaw-codex-hooks-"));
      chmodSync(this.hookDir, 0o700);
    }
    return join(this.hookDir, `${sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60)}-${randomBytes(4).toString("hex")}.json`);
  }

  capabilities(_profile: Profile): ProviderCapabilities { return CODEX_CAPABILITIES; }

  /** Terminal takeover: core closes the thread, the human resumes it with `codex resume`.
   *  Only for the default login or a provider-login home (API-key profiles need a secret we don't hand out). */
  attachCommand(o: { providerSessionId?: string; profile: Profile }) {
    const c = o.profile.credentialResolved;
    if (!o.providerSessionId || (c && c.kind !== "provider-login")) return undefined;
    return { argv: [this.cfg.codexPath, "resume", o.providerSessionId], live: false,
      ...(c?.kind === "provider-login" && c.home ? { env: { CODEX_HOME: expandHome(c.home) } } : {}) };
  }

  async open(spec: SessionSpec): Promise<AgentSession> {
    const opts = spec.profile.options as { effort?: string; wireApi?: string; approvalPolicy?: string };
    const cred = await credentialSetup(spec.profile.credentialResolved, { wireApi: opts.wireApi });
    // codex needs PATH (to find itself/tools) and HOME (for ~/.codex); take them from the
    // daemon only when the spec doesn't provide them. Nothing else leaks in.
    const base: Record<string, string> = {};
    for (const k of ["PATH", "HOME", "LANG", "USER", "TMPDIR"]) if (process.env[k]) base[k] = process.env[k]!;
    const env = { ...base, ...spec.env, ...cred.env };
    const args = [...processArgs(), ...cred.configArgs, ...this.cfg.extraArgs];
    const entry = await this.process(args, env, spec.cwd);
    try {
      return await this.openThread(entry, spec, opts, cred);
    } catch (e) {
      // No thread was added: a process this open started (or an idle one it reused) must not stay up forever.
      this.armIdle(entry);
      throw e;
    }
  }

  private async openThread(entry: PoolEntry, spec: SessionSpec, opts: { effort?: string; approvalPolicy?: string }, cred: Awaited<ReturnType<typeof credentialSetup>>): Promise<AgentSession> {
    const log = this.deps.log.child(`codex:${spec.sessionId}`);
    // An idle process reused here must not be killed while the thread opens (probe thread, start, checks); open()
    // re-arms the timer if this fails.
    clearTimeout(entry.idleTimer);
    if (opts.approvalPolicy !== undefined && !(APPROVAL_POLICIES as readonly string[]).includes(opts.approvalPolicy)) {
      throw new Error(`profile "${spec.profile.name}": options.approvalPolicy "${opts.approvalPolicy}" is not one of ${APPROVAL_POLICIES.join(", ")}`);
    }
    const policy = policyFor(spec.profile.permissions, spec.cwd, spec.toolPolicy, spec.pathRules?.compiled,
      { ...(opts.approvalPolicy ? { approvalPolicy: opts.approvalPolicy as CodexApprovalPolicy } : {}), ...(spec.remote ? { remote: true } : {}) });
    // A tool policy turns off every MCP server but UniQlaw's: the user's own by name, as configured for this cwd.
    const userMcpServers = spec.toolPolicy
      ? Object.keys((await entry.server.request<{ config: { mcp_servers?: Record<string, unknown> } }>("config/read", { cwd: spec.cwd })).config.mcp_servers ?? {})
      : [];
    // Permission rules (docs §10.5): a PreToolUse hook applies the table to every tool call (mapping.ts codexHookDecision).
    const perms = spec.profile.permissions;
    const hookFile = this.policyFile(spec.sessionId);
    const hookPolicy: CodexHookPolicy = { rules: perms.rules, cwd: resolve(spec.cwd), ...(perms.dirScope?.length ? { dirScope: perms.dirScope } : {}),
      approvalPolicy: policy.approvalPolicy === "never" ? "never" : "untrusted" };
    writeFileSync(hookFile, JSON.stringify(hookPolicy), { mode: 0o600 });
    const hookCommand = [process.execPath, resolve(import.meta.dir, "policy-hook.ts"), hookFile].map(shellQuote).join(" ");
    const session: CodexSession = new CodexSession({
      server: entry.server, log, cwd: spec.cwd, model: spec.profile.model, effort: opts.effort ?? this.cfg.effort, policy,
      onClose: (s) => { rmSync(hookFile, { force: true }); this.release(entry, s); },
    });
    const common = {
      model: spec.profile.model ?? null,
      modelProvider: cred.modelProvider ?? null,
      cwd: spec.cwd,
      approvalPolicy: policy.approvalPolicy,
      // What codex asks about is UniQlaw's to answer (rules, judge, operator), not codex's own reviewer: the user's
      // config may say `approvals_reviewer = "auto_review"`, which under "on-request" would settle every request
      // before it reached the gate (seen on 0.179).
      approvalsReviewer: "user",
      ...(policy.profile ? { permissions: policy.profile.id } : { sandbox: policy.sandbox }),
      developerInstructions: spec.systemPrompt.fragments.map((f) => f.text).join("\n\n") || null,
    };
    const config = (hooks: Record<string, unknown>) => threadConfig(spec.mcp, perms, { toolPolicy: spec.toolPolicy, policy, userMcpServers, cwd: spec.cwd, hooks });
    let trust: { key: string; hash: string };
    try {
      trust = await this.hookTrust(entry, { ...common, config: config(codexHooks(hookCommand)) }, hookCommand);
    } catch (e) {
      rmSync(hookFile, { force: true });
      throw e;
    }
    Object.assign(common, { config: config(codexHooks(hookCommand, trust)) });
    let threadId: string | undefined;
    if (spec.providerSessionId) {
      try {
        const r = await entry.server.request<{ thread: { id: string } }>("thread/resume", { threadId: spec.providerSessionId, ...common, excludeTurns: true });
        threadId = r.thread.id;
      } catch (e) {
        log.warn("thread/resume failed; starting a new thread", { e: String(e) });
      }
    }
    if (!threadId) {
      const r = await entry.server.request<{ thread: { id: string } }>("thread/start", { ...common, ephemeral: false });
      threadId = r.thread.id;
    }
    session.threadId = threadId;
    // Fail closed: the thread must run the hook (trusted, enabled), or no tool call would be checked.
    const ours = await this.threadHook(entry, threadId, hookCommand).catch(() => undefined);
    if (!ours || ours.trustStatus !== "trusted" || !ours.enabled) {
      await entry.server.request("thread/unsubscribe", { threadId }).catch(() => {});
      rmSync(hookFile, { force: true });
      throw new Error(`codex: the permission hook is not active on this thread (${ours ? `${ours.trustStatus}${ours.enabled ? "" : ", disabled"}` : "not loaded"})`);
    }
    if (spec.toolPolicy && !spec.toolPolicy.mcp) {
      const left = await this.liveMcpServers(entry, threadId).catch((e) => [`(status unavailable: ${e instanceof Error ? e.message : String(e)})`]);
      if (left.length) {
        await entry.server.request("thread/unsubscribe", { threadId }).catch(() => {});
        throw new Error(`codex: MCP servers other than UniQlaw's are still on under this conversation's tool policy: ${left.join(", ")}`);
      }
    }
    clearTimeout(entry.idleTimer);
    entry.threads.set(threadId, session);
    session.emit({ type: "session", providerSessionId: threadId });
    return session;
  }

  /** The trust key and hash codex gives the PreToolUse hook (only codex computes the hash): read from a probe thread
   *  started with the same hooks and dropped again. */
  private async hookTrust(entry: PoolEntry, params: Record<string, unknown>, command: string): Promise<{ key: string; hash: string }> {
    const r = await entry.server.request<{ thread: { id: string } }>("thread/start", { ...params, ephemeral: true });
    try {
      const h = await this.threadHook(entry, r.thread.id, command);
      if (!h) throw new Error("codex: the permission hook did not load (hooks feature off?)");
      return { key: h.key, hash: h.currentHash };
    } finally {
      await entry.server.request("thread/unsubscribe", { threadId: r.thread.id }).catch(() => {});
    }
  }

  private async threadHook(entry: PoolEntry, threadId: string, command: string) {
    type Hook = { key: string; currentHash: string; trustStatus: string; enabled: boolean; eventName: string; source: string; command?: string };
    const r = await entry.server.request<{ data: { hooks: Hook[] }[] }>("hooks/list", { threadId });
    return r.data.flatMap((e) => e.hooks).find((h) => h.eventName === "preToolUse" && h.source === "sessionFlags" && h.command === command);
  }

  /** MCP servers of a thread that are not off, UniQlaw's aside (fail closed: a tool policy allows no other). */
  private async liveMcpServers(entry: PoolEntry, threadId: string): Promise<string[]> {
    const left: string[] = [];
    let cursor: string | null = null;
    do {
      const r: { data: { name: string; runtimeStatus: string | null }[]; nextCursor: string | null } =
        await entry.server.request("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", cursor });
      for (const s of r.data) if (s.name !== "uniqlaw" && s.runtimeStatus !== "disabled") left.push(s.name);
      cursor = r.nextCursor;
    } while (cursor);
    return left;
  }

  private async process(args: string[], env: Record<string, string>, cwd: string): Promise<PoolEntry> {
    const key = createHash("sha256").update(JSON.stringify({ p: this.cfg.codexPath, args, env })).digest("hex").slice(0, 16);
    const existing = this.pool.get(key);
    if (existing && !existing.server.exited) { await existing.ready; return existing; }
    const log = this.deps.log.child(`codex-proc:${key.slice(0, 6)}`);
    const server = new AppServer({ codexPath: this.cfg.codexPath, args, env, cwd, log });
    const entry: PoolEntry = { key, server, threads: new Map(), ready: server.initialize(VERSION) };
    server.onNotification = (method, params) => {
      const s = params?.threadId ? entry.threads.get(params.threadId) : undefined;
      s?.onNotification(method, params);
    };
    server.onServerRequest = (method, params, id) => {
      const s = params?.threadId ? entry.threads.get(params.threadId) : undefined;
      if (s) return s.onServerRequest(method, params, id);
      if (method === "currentTime/read") return server.respond(id, { currentTimeAt: Date.now() });
      log.warn("codex: server request for unknown thread", { method });
      server.respondError(id, -32601, `UniQlaw does not handle ${method}`);
    };
    server.onExit((code) => {
      log.warn("codex app-server exited", { code, stderr: server.stderrTail.slice(-300) });
      for (const s of entry.threads.values()) s.onServerExit(`codex app-server exited (${code})`);
      entry.threads.clear();
      if (this.pool.get(key) === entry) this.pool.delete(key);
    });
    this.pool.set(key, entry);
    try {
      await entry.ready;
    } catch (e) {
      this.pool.delete(key);
      await server.kill();
      throw new Error(`codex app-server failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }
    log.info("codex app-server started", { pid: server.pid });
    return entry;
  }

  private release(entry: PoolEntry, s: CodexSession) {
    if (entry.threads.get(s.threadId) === s) entry.threads.delete(s.threadId);
    this.armIdle(entry);
  }

  /** A process with no thread left is killed after idleKillMs (unless a thread arrives first). */
  private armIdle(entry: PoolEntry) {
    if (entry.threads.size === 0) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => {
        if (entry.threads.size) return;
        if (this.pool.get(entry.key) === entry) this.pool.delete(entry.key);
        void entry.server.kill();
      }, this.cfg.idleKillMs);
    }
  }

  /** Stop all processes (tests / daemon shutdown). */
  async shutdown() {
    const all = [...this.pool.values()];
    this.pool.clear();
    for (const e of all) { clearTimeout(e.idleTimer); await e.server.kill(); }
  }
}
