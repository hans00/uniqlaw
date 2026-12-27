import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentProvider, AgentSession, Logger, PaneInspection, Profile, ProviderCapabilities, SessionSpec } from "@uniqlaw/core";
import {
  baseChildEnv, buildPermissionArgs, claudeSettingsArgs, claudeEnvForCredential, composeAppendSystemPrompt, locateJsonl,
  MCP_SERVER_NAME, mcpToolId, projectRulesHookCommand, projectRulesHookConfig, rulesHookCommand, rulesHookPolicy, writeMcpConfig,
} from "@uniqlaw/claude-common";
import { Tmux } from "./tmux.ts";
import { ClaudeTmuxSession, CLAUDE_TMUX_CAPABILITIES, newProviderSessionId, type Timings } from "./session.ts";
import { killLegacySessions, systemLegacyDeps, type LegacyDeps } from "./legacy.ts";
import { classifyBlocker } from "./mcp.ts";

export interface ClaudeTmuxConfig {
  claudePath: string;
  readyTimeoutMs: number;
  width: number;
  height: number;
  /** Kill v2 `claudeclaw-*` processes on the default tmux socket that hold the session being resumed. */
  takeOverLegacy: boolean;
  timings?: Partial<Timings>;
  /** Stop auto mode's auto-deny countdown on a forwarded dialog (a harmless Down + Up), so it waits for the operator. */
  stopAutoDenyCountdown?: boolean;
}

export interface ClaudeTmuxDeps {
  log: Logger;
  stateDir: string;
  legacy?: LegacyDeps;
}

export function slug(s: string): string {
  const clean = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (clean.length <= 40) return clean || "s";
  // keep it unique but short
  const h = Bun.hash(s).toString(36).slice(0, 8);
  return `${clean.slice(0, 31)}-${h}`;
}

export class ClaudeTmuxProvider implements AgentProvider {
  readonly name = "claude-tmux";
  private sessions = new Map<string, ClaudeTmuxSession>();

  constructor(private cfg: ClaudeTmuxConfig, private deps: ClaudeTmuxDeps) {}

  capabilities(_p: Profile): ProviderCapabilities { return CLAUDE_TMUX_CAPABILITIES; }

  tmuxFor(instanceId: string): Tmux {
    return new Tmux(`uniqlaw-${instanceId}`, baseChildEnv());
  }

  sessionName(instanceId: string, sessionId: string): string {
    return `uq-${instanceId}-${slug(sessionId)}`;
  }

  /** Live terminal takeover: attach to the agent's own tmux session (core keeps watching). */
  attachCommand(o: { instanceId: string; sessionId: string }): { argv: string[]; live: boolean } {
    return { argv: ["tmux", "-L", this.tmuxFor(o.instanceId).socket, "attach-session", "-t", this.sessionName(o.instanceId, o.sessionId)], live: true };
  }

  /** A session's tmux pane, without opening it (pane watchdog). */
  async inspect(o: { instanceId: string; sessionId: string }): Promise<PaneInspection> {
    return inspectPane(this.tmuxFor(o.instanceId), this.sessionName(o.instanceId, o.sessionId));
  }

  /** `uq-<instance>-*` panes that belong to none of the known sessions (e.g. a worker whose record is gone). */
  async orphans(o: { instanceId: string; known: string[] }): Promise<{ id: string; inspection: PaneInspection }[]> {
    const tmux = this.tmuxFor(o.instanceId);
    const prefix = `uq-${o.instanceId}-`;
    const known = new Set(o.known.map((k) => this.sessionName(o.instanceId, k)));
    const out: { id: string; inspection: PaneInspection }[] = [];
    for (const name of await tmux.listSessions()) {
      if (!name.startsWith(prefix) || known.has(name)) continue;
      out.push({ id: name, inspection: await inspectPane(tmux, name) });
    }
    return out;
  }

  async open(spec: SessionSpec): Promise<AgentSession> {
    const log = this.deps.log.child(spec.sessionId);
    const tmux = this.tmuxFor(spec.instanceId);
    const name = this.sessionName(spec.instanceId, spec.sessionId);
    const credEnv = await claudeEnvForCredential(spec.profile.credentialResolved);
    const env: Record<string, string> = { ...baseChildEnv(), ...spec.env, ...credEnv };
    const providerSessionId = spec.providerSessionId ?? newProviderSessionId();
    const opts = spec.profile.options as { permissionMode?: string; extraArgs?: string[] };

    this.sessions.get(spec.sessionId)?.detach();

    const existing = spec.providerSessionId ? locateJsonl(providerSessionId, env) : undefined;
    const dir = join(this.deps.stateDir, "claude-tmux", slug(spec.sessionId));
    mkdirSync(dir, { recursive: true });
    const settingsFile = join(dir, "settings.json");
    const rulesFile = join(dir, "rules.json");
    const projectRulesFile = join(dir, "project-rules.json");
    const launchArgs = (resume: boolean) => {
      const argv = [this.cfg.claudePath, resume ? "--resume" : "--session-id", providerSessionId];
      if (spec.profile.model) argv.push("--model", spec.profile.model);
      argv.push(...buildPermissionArgs(spec.profile.permissions, {
        modeOverride: opts.permissionMode,
        ...(spec.remote ? { remote: true } : {}),
        // With a channel policy the granted UniQlaw tools are named one by one, so a policy change also changes
        // the launch flags (fingerprint below) and a reattached claude is respawned with the new tool list.
        extraAllowed: !spec.mcp ? [] : spec.toolPolicy ? spec.mcp.toolNames.map(mcpToolId) : [`mcp__${MCP_SERVER_NAME}`],
        ...(spec.toolPolicy ? { toolPolicy: spec.toolPolicy } : {}),
        ...(spec.pathRules ? { pathRules: spec.pathRules } : {}),
      }));
      const append = composeAppendSystemPrompt({
        parts: spec.systemPrompt, permissions: spec.profile.permissions, cwd: spec.cwd, mcpToolNames: spec.mcp?.toolNames,
      });
      // Via a file: tmux rejects a new-session command over ~16 KB ("command too long"),
      // and MEMORY.md alone may be up to 24 KB.
      if (append) {
        const file = join(dir, "append-system-prompt.md");
        writeFileSync(file, append, { mode: 0o600 });
        argv.push("--append-system-prompt-file", file);
      }
      if (spec.mcp) argv.push("--mcp-config", writeMcpConfig(join(dir, "mcp.json"), spec.mcp.url));
      // The permission rules (docs §10.5), checked live: a PreToolUse command hook reads them from rulesFile on every
      // tool call, so rewriting the file (here, on every open) also updates a reattached claude.
      const perms = spec.profile.permissions;
      const rules = rulesHookPolicy(perms, spec.cwd, CLAUDE_TMUX_CAPABILITIES.shellDialects);
      if (rules) writeFileSync(rulesFile, JSON.stringify(rules), { mode: 0o600 });
      else rmSync(rulesFile, { force: true });
      // Approval judge on: Claude Code's PermissionRequest hook hands the structured request to the daemon first
      // (judge off: no hook).
      // A worker: the rules of each project it enters (docs §8.6.1), from a PostToolUse command hook; its claims (which
      // projects this conversation was given) live next to it, per Claude session id.
      if (spec.projectRules) writeFileSync(projectRulesFile, JSON.stringify(projectRulesHookConfig(spec.projectRules, spec.cwd, join(dir, "project-rules"), rules)), { mode: 0o600 });
      else rmSync(projectRulesFile, { force: true });
      const judge = perms.judge;
      const hookUrl = judge && judge.mode !== "off" ? spec.mcp?.permissionHookUrl : undefined;
      argv.push(...claudeSettingsArgs({ nativeMemory: spec.nativeMemory, file: settingsFile,
        ...(rules ? { rulesHook: { command: rulesHookCommand(rulesFile) } } : {}),
        ...(spec.projectRules ? { projectRulesHook: { command: projectRulesHookCommand(projectRulesFile) } } : {}),
        ...(hookUrl ? { permissionHook: { url: hookUrl, timeoutSec: Math.ceil(judge!.timeoutMs / 1000) + 5 } } : {}) }));
      // No hook now: a settings file left from an earlier launch (it may hold the judge hook's token) goes.
      if (!hookUrl && !rules && !spec.projectRules) rmSync(settingsFile, { force: true });
      // A remote-driven (A2A) session loads no settings files (no CLAUDE.md, hooks, plugins, skills, settings env;
      // the --settings file above still applies), and operator extras could re-add them or MCP servers.
      if (spec.remote) argv.push("--setting-sources", "");
      else if (opts.extraArgs?.length) argv.push(...opts.extraArgs);
      return argv;
    };
    // Hooks in the --settings file are not in argv: a session launched without the project rules hook (an older
    // daemon) is stale for a worker that should have it, and respawns (--resume) to get it.
    const hookMarks = spec.projectRules ? ["project-rules-hook"] : [];
    const launchFile = join(dir, "launch.sha");
    // Kept apart from launch.sha: a session launched before env was fingerprinted has no file and is not stale.
    const envFile = join(dir, "env.sha");
    const tailStateFile = join(dir, "tail.json");
    const spawn = async (resume: boolean) => {
      const argv = launchArgs(resume);
      await tmux.newSession(name, { cwd: spec.cwd, env, argv, width: this.cfg.width, height: this.cfg.height });
      writeFileSync(launchFile, launchFingerprint(argv, hookMarks));
      writeFileSync(envFile, envFingerprint(env));
    };
    // Restart claude with the current profile flags, keeping the conversation (stale launch flags, MCP recovery).
    const respawn = async () => {
      log.info("respawning claude with the current profile flags (--resume)", { name });
      await tmux.killSession(name);
      await spawn(!!locateJsonl(providerSessionId, env));
    };

    // Reattach after a daemon restart.
    if (spec.providerSessionId && (await tmux.hasSession(name)) && !(await tmux.paneDead(name))) {
      // The live claude keeps the flags it was started with (permission mode, model, tools, …). If the profile
      // changed since, respawn it with --resume once it is idle; the conversation is kept.
      const want = launchFingerprint(launchArgs(true), hookMarks);
      const had = existsSync(launchFile) ? readFileSync(launchFile, "utf8").trim() : undefined;
      // Same for its environment (settings env / profiles.<name>.env, credential env): a tmux pane keeps the one it
      // was started with, so a reload with a changed env respawns it too.
      const hadEnv = existsSync(envFile) ? readFileSync(envFile, "utf8").trim() : undefined;
      const staleEnv = hadEnv !== undefined && hadEnv !== envFingerprint(env);
      const stale = had !== want || staleEnv;
      log.info("reattaching to existing tmux session", { name, ...(had !== want ? { staleLaunchArgs: true } : {}), ...(staleEnv ? { staleEnv: true } : {}) });
      const s = new ClaudeTmuxSession({ tmux, name, providerSessionId, cwd: spec.cwd, env, log, timings: this.cfg.timings, stopAutoDenyCountdown: this.cfg.stopAutoDenyCountdown,
        respawn, readyTimeoutMs: this.cfg.readyTimeoutMs, tailStateFile, settingsFile }, "end");
      await s.start({ reattach: true, staleLaunch: stale });
      this.sessions.set(spec.sessionId, s);
      return s;
    }
    await tmux.killSession(name); // dead pane left by remain-on-exit

    if (existing && this.cfg.takeOverLegacy) {
      const killed = await killLegacySessions(providerSessionId, this.deps.legacy ?? systemLegacyDeps());
      if (killed.length) log.warn("killed legacy tmux sessions holding this claude session", { killed });
    }

    log.info("spawning claude", { name, resume: !!existing, providerSessionId });
    await spawn(!!existing);
    // A fresh session id: an old position means nothing. --resume (claude exited while the daemon was down) keeps
    // appending to the same jsonl, so the saved position still applies.
    if (!existing) rmSync(tailStateFile, { force: true });
    const s = new ClaudeTmuxSession({ tmux, name, providerSessionId, cwd: spec.cwd, env, log, timings: this.cfg.timings, stopAutoDenyCountdown: this.cfg.stopAutoDenyCountdown, tailStateFile, settingsFile,
      respawn, readyTimeoutMs: this.cfg.readyTimeoutMs }, existing ? "end" : "start");
    await s.start({ reattach: false, readyTimeoutMs: this.cfg.readyTimeoutMs });
    this.sessions.set(spec.sessionId, s);
    return s;
  }
}

async function inspectPane(tmux: Tmux, name: string): Promise<PaneInspection> {
  const info = await tmux.paneInfo(name).catch(() => undefined);
  if (!info) return { process: "absent" };
  const cwd = info.cwd ? { cwd: info.cwd } : {};
  if (info.dead) return { process: "dead", ...(info.status !== undefined ? { exitStatus: info.status } : {}), ...cwd };
  const blocker = classifyBlocker(await tmux.capture(name).catch(() => ""));
  return { process: "alive", ...(blocker ? { blocker } : {}), ...cwd };
}

/** Launch flags that matter for a live process: everything but the session-id/resume pair. */
export function launchFingerprint(argv: string[], marks: string[] = []): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([argv[0], ...argv.slice(3), ...marks])).digest("hex");
}

/** Hash of a launch environment, key order ignored (values never stored). */
export function envFingerprint(env: Record<string, string>): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex");
}
