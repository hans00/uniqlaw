// One UniQlaw session = one long-lived Agent SDK query() in streaming-input mode.
import { randomUUID } from "node:crypto";
import { query, type CanUseTool, type HookCallback, type PermissionMode, type PermissionResult, type PermissionUpdate, type Query } from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentEvent, AgentQuestion, AgentSession, Logger, PermissionDecision, ProviderCapabilities, SessionSpec, TurnInput,
} from "@uniqlaw/core";
import {
  claudeShellDialects,
  MCP_SERVER_NAME, claudeToolSets, baseChildEnv, claudeEnvForCredential, composeAppendSystemPrompt,
  mcpToolId, permissionModeFor, nativeMemorySettings, preToolDecision, preToolHookOutput, rulesHookPolicy,
  CLAUDE_NATIVE_PROJECT_RULES, memoryClaims, projectRulesHookConfig, projectRulesHookOutput,
} from "@uniqlaw/claude-common";
import { InputQueue } from "./input.ts";
import { SdkMapper } from "./mapper.ts";
import { EventQueue } from "./queue.ts";

export const CLAUDE_SDK_CAPABILITIES: ProviderCapabilities = {
  // Bash tool: bash or zsh as Claude Code picks it; PowerShell tool: pwsh (approval judge normalizer).
  shellDialects: claudeShellDialects(),
  streaming: "token",
  interrupt: true,
  steer: true,
  resume: "native",
  denyEndsTurn: false,
  modelSwitch: "live",
  permissionCallback: true,
  mcp: "per-session",
  nativeTools: false,
  attachments: ["image", "file"],
  slashCommands: true,
  toolPolicy: true,
  pathRules: "tools",
  // A PreToolUse hook callback (claude-common rules-hook.ts) checks every tool call against the rules: canUseTool
  // alone is only called when Claude would ask.
  liveRules: true,
  // Project rules of the projects a worker enters: a PostToolUse hook (claude-common project-rules.ts). Claude Code
  // loads CLAUDE.md / CLAUDE.local.md and .claude/skills of its cwd and the cwd's ancestors itself.
  projectRulesHook: true,
  nativeProjectRules: CLAUDE_NATIVE_PROJECT_RULES,
};

export interface ClaudeSdkConfig {
  claudePath?: string;
  /** Extra CLI args passed through to the bundled claude (e.g. {"debug": null}). */
  extraArgs?: Record<string, string | null>;
}

export interface ClaudeSdkProfileOptions {
  /** Default true. false → settingSources ["project","local"] (no user plugins/hooks/skills). */
  userSettings?: boolean;
  /** Override the permission mode the level picks (docs §10.5: `auto` or `default`). */
  permissionMode?: string;
}

type Pending = { resolve: (r: PermissionResult) => void; input: Record<string, unknown>; suggestions?: PermissionUpdate[] };

export class ClaudeSdkSession implements AgentSession {
  readonly capabilities = CLAUDE_SDK_CAPABILITIES;
  readonly events: EventQueue<AgentEvent>;
  private readonly input = new InputQueue();
  private readonly mapper = new SdkMapper();
  private q!: Query;
  private pending = new Map<string, Pending>();
  private closed = false;
  readonly providerSessionId: string;

  constructor(private spec: SessionSpec, private cfg: ClaudeSdkConfig, private log: Logger) {
    this.events = new EventQueue<AgentEvent>();
    this.providerSessionId = spec.providerSessionId ?? randomUUID();
    this.mapper.sessionId = this.providerSessionId;
  }

  async start(): Promise<void> {
    const { spec } = this;
    const opts = (spec.profile.options ?? {}) as ClaudeSdkProfileOptions;
    const policy = spec.profile.permissions;

    // Env isolation: minimal base env + core's base + this profile's credential. Never the daemon env.
    const env: Record<string, string> = {
      ...baseChildEnv(process.env),
      ...spec.env,
      ...(await claudeEnvForCredential(spec.profile.credentialResolved)),
      CLAUDE_AGENT_SDK_CLIENT_APP: "uniqlaw",
    };

    const sets = claudeToolSets(spec.toolPolicy, spec.pathRules);
    const allow = new Set<string>();
    if (spec.mcp) for (const t of spec.mcp.toolNames) allow.add(mcpToolId(t));
    // The permission rules (docs §10.5), live: allow / deny decided before Claude's mode for every tool call; no
    // decision (`default` or no match) leaves it to Claude, and what Claude asks about reaches canUseTool.
    const rules = rulesHookPolicy(policy, spec.cwd, CLAUDE_SDK_CAPABILITIES.shellDialects);
    // A worker: the rules of each project it enters (docs §8.6.1), given by a PostToolUse callback (claims in memory:
    // one SDK session is one process here; compaction starts them over).
    const prSpec = spec.projectRules;
    const prConfig = prSpec ? projectRulesHookConfig(prSpec, spec.cwd, undefined, rules) : undefined;
    const prClaims = memoryClaims();
    const projectRulesHook: HookCallback = async (input) => {
      if (!prConfig) return {};
      try { return projectRulesHookOutput(prConfig, input as never, prClaims) as never; }
      catch (e) { this.log.warn("project rules hook failed", { e: String(e) }); return {}; }
    };
    const preToolUse: HookCallback = async (input) => {
      if (!rules || input.hook_event_name !== "PreToolUse") return {};
      return preToolHookOutput(preToolDecision(rules, input.tool_name, input.tool_input));
    };

    // "manual" is a TUI-only alias of "default".
    const pinned = permissionModeFor(policy, opts.permissionMode, { remote: spec.remote });
    const mode: PermissionMode = pinned === "manual" ? "default" : pinned;
    const canUseTool: CanUseTool = (toolName, input, o) => this.onCanUseTool(toolName, input, o);

    this.q = query({
      prompt: this.input,
      options: {
        cwd: spec.cwd,
        ...(spec.profile.model ? { model: spec.profile.model } : {}),
        ...(spec.providerSessionId ? { resume: spec.providerSessionId } : { sessionId: this.providerSessionId }),
        includePartialMessages: true,
        // A remote-driven (A2A) session loads no settings files: no CLAUDE.md, hooks, plugins, skills or settings env.
        settingSources: spec.remote ? [] : opts.userSettings === false ? ["project", "local"] : ["user", "project", "local"],
        ...nativeMemorySettings(spec.nativeMemory),
        permissionMode: mode,
        ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        canUseTool,
        ...(rules || prConfig ? { hooks: {
          ...(rules ? { PreToolUse: [{ hooks: [preToolUse] }] } : {}),
          ...(prConfig ? { PostToolUse: [{ hooks: [projectRulesHook] }], SessionStart: [{ matcher: "compact", hooks: [projectRulesHook] }] } : {}),
        } } : {}),
        ...(sets.tools ? { tools: sets.tools } : {}),
        ...(sets.strictMcp ? { strictMcpConfig: true } : {}),
        ...(allow.size ? { allowedTools: [...allow] } : {}),
        disallowedTools: sets.deny,
        systemPrompt: {
          type: "preset", preset: "claude_code",
          append: composeAppendSystemPrompt({ parts: spec.systemPrompt, permissions: policy, cwd: spec.cwd, mcpToolNames: spec.mcp?.toolNames }),
        },
        ...(spec.mcp ? { mcpServers: { [MCP_SERVER_NAME]: { type: "http", url: spec.mcp.url, alwaysLoad: true } } } : {}),
        env,
        ...(this.cfg.claudePath ? { pathToClaudeCodeExecutable: this.cfg.claudePath } : {}),
        // Operator extras could re-add settings sources or MCP servers: not for a remote-driven (A2A) session.
        ...(this.cfg.extraArgs && !spec.remote ? { extraArgs: this.cfg.extraArgs } : {}),
        stderr: (d: string) => this.log.debug("claude stderr", { d: d.slice(0, 500) }),
      },
    });

    // The id is ours (sessionId/resume), so it's known before the first prompt.
    this.events.push({ type: "session", providerSessionId: this.providerSessionId });
    void this.pump();
  }

  private async pump() {
    try {
      for await (const m of this.q) {
        for (const ev of this.mapper.map(m as never)) this.events.push(ev);
      }
    } catch (e) {
      if (!this.closed) {
        const msg = e instanceof Error ? e.message : String(e);
        this.log.error("sdk query failed", { msg });
        if (this.mapper.inTurn) this.events.push({ type: "turn_end", turnId: "crash", reason: "error", error: "crash" });
        this.events.push({ type: "error", error: msg, fatal: true });
      }
    } finally {
      for (const p of this.pending.values()) p.resolve({ behavior: "deny", message: "session closed" });
      this.pending.clear();
      this.events.end();
    }
  }

  private onCanUseTool(toolName: string, input: Record<string, unknown>, o: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const id = o.toolUseID || randomUUID();
    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(id, { resolve, input, suggestions: o.suggestions });
      o.signal?.addEventListener("abort", () => {
        if (this.pending.delete(id)) { resolve({ behavior: "deny", message: "aborted" }); this.events.push({ type: "permission_withdrawn", id }); }
      });
      const questions = toolName === "AskUserQuestion" ? agentQuestions(input) : undefined;
      if (questions) {
        this.events.push({ type: "permission_request", id, tool: toolName, input, title: questions[0]!.question, kind: "question", questions });
        return;
      }
      this.events.push({
        type: "permission_request", id, tool: toolName, input,
        title: o.title ?? o.displayName ?? `Claude wants to use ${toolName}`, kind: "permission",
      });
    });
  }

  /** AskUserQuestion answered: the tool runs with `answers` (question text → label; several labels joined by ", "). */
  async answerQuestions(id: string, answers: Record<string, string>): Promise<void> {
    const p = this.pending.get(id);
    if (!p) throw new Error(`no pending question ${id}`);
    this.pending.delete(id);
    p.resolve({ behavior: "allow", updatedInput: { ...p.input, answers } });
  }

  async respondPermission(id: string, d: PermissionDecision): Promise<void> {
    const p = this.pending.get(id);
    if (!p) throw new Error(`no pending permission request ${id}`);
    this.pending.delete(id);
    if (d.behavior === "allow") {
      p.resolve({ behavior: "allow", updatedInput: p.input, ...(d.scope === "session" && p.suggestions ? { updatedPermissions: p.suggestions } : {}) });
    } else {
      p.resolve({ behavior: "deny", message: d.message ?? "Denied by the operator." });
    }
  }

  private format(input: TurnInput): string {
    if (input.slashCommand || !input.attachments.length) return input.text;
    const lines = input.attachments.map((a) => `[Attached ${a.kind}${a.name ? ` "${a.name}"` : ""}: ${a.path}]`);
    return `${lines.join("\n")}\n\n${input.text}`;
  }

  async send(input: TurnInput): Promise<void> {
    if (this.closed) throw new Error("session closed");
    for (const ev of this.mapper.beginTurn()) this.events.push(ev);
    this.input.push(this.format(input));
  }

  async steer(input: TurnInput): Promise<void> {
    if (!this.mapper.inTurn) return this.send(input); // turn just ended: start a new one
    this.input.push(this.format(input), "next");
  }

  async interrupt(): Promise<void> {
    if (!this.mapper.inTurn) return;
    await this.q.interrupt();
  }

  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
    this.mapper.model = model;
    this.events.push({ type: "model", model });
  }

  async alive(): Promise<boolean> { return !this.closed; }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.close();
    try { this.q?.close(); } catch {}
    for (const p of this.pending.values()) p.resolve({ behavior: "deny", message: "session closed" });
    this.pending.clear();
    this.events.end();
  }
}

/** AskUserQuestion's input as core questions; undefined when it isn't that shape. */
export function agentQuestions(input: Record<string, unknown>): AgentQuestion[] | undefined {
  const qs = Array.isArray(input.questions) ? input.questions : [];
  const out: AgentQuestion[] = [];
  for (const q of qs as any[]) {
    if (typeof q?.question !== "string" || !Array.isArray(q.options)) return undefined;
    out.push({
      question: q.question,
      ...(typeof q.header === "string" && q.header ? { header: q.header } : {}),
      options: q.options.filter((o: any) => typeof o?.label === "string")
        .map((o: any) => ({ label: o.label, ...(typeof o.description === "string" && o.description ? { description: o.description } : {}) })),
      ...(q.multiSelect ? { multiSelect: true } : {}),
    });
  }
  return out.length ? out : undefined;
}
