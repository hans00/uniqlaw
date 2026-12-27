// One UniQlaw session = one codex thread on a (possibly shared) app-server process.
import type {
  AgentEvent, AgentQuestion, AgentSession, Logger, PermissionDecision, ProviderCapabilities, TurnInput,
} from "@uniqlaw/core";
import { AsyncQueue } from "./queue.ts";
import { RpcError, type AppServer, type RpcId } from "./rpc.ts";
import { errorCode, toolFromItem, toolOk, type CodexPolicy } from "./mapping.ts";
import type { UserInput } from "./protocol/v2/UserInput";
import type { ReasoningEffort } from "./protocol/ReasoningEffort";

export const CODEX_CAPABILITIES: ProviderCapabilities = {
  // Commands are argv vectors (often ["bash", "-lc", script]): no outer shell.
  shellDialects: { bash: "argv" },
  streaming: "token",
  interrupt: true,
  steer: true,
  resume: "native",
  denyEndsTurn: false,
  modelSwitch: "live",
  permissionCallback: true,
  mcp: "per-session",
  nativeTools: false,
  attachments: ["image", "audio"],
  slashCommands: false,
  // SessionSpec.toolPolicy → thread features, MCP overrides and a permissions profile (mapping.ts policyFor/threadConfig).
  toolPolicy: true,
  // SessionSpec.pathRules → permissions-profile entries held by the OS sandbox, shell included (mapping.ts withPathRules).
  pathRules: "sandbox",
  // profile.permissions.rules → a PreToolUse hook in the thread config, run before every tool call codex executes
  // (mapping.ts codexHookDecision; web_search runs on the model's side and is turned off when a rule denies it).
  liveRules: true,
  // codex reads, in each directory from the repository root down to its cwd (the cwd only outside a repository),
  // AGENTS.override.md, else AGENTS.md, and the `.agents/skills` there (codex docs: AGENTS.md discovery, skills; not
  // run here). Core gives the rest of a project's rules, CLAUDE.md and GEMINI.md among them (docs §8.6.1).
  nativeProjectRules: { firstOf: ["AGENTS.override.md", "AGENTS.md"], skills: [".agents/skills"], scope: "repo" },
};

export interface CodexSessionInit {
  server: AppServer;
  log: Logger;
  cwd: string;
  model?: string;
  effort?: string;
  policy: CodexPolicy;
  onClose: (s: CodexSession) => void;
}

type Pending =
  | { kind: "command" | "fileChange" | "legacyExec" | "legacyPatch"; rpcId: RpcId }
  | { kind: "permissions"; rpcId: RpcId; requested: any }
  | { kind: "userInput"; rpcId: RpcId; questionIds: string[]; /** question text → id (structured questions) */ byText?: Record<string, string> }
  | { kind: "elicitation"; rpcId: RpcId };

export class CodexSession implements AgentSession {
  readonly capabilities = CODEX_CAPABILITIES;
  readonly events = new AsyncQueue<AgentEvent>();
  threadId = "";
  private activeTurnId = "";
  private expectingTurns = 0;
  private model?: string;
  private reasoning = new Map<string, string>();
  /** fileChange items by id: the approval request names only the item, its changes come with item/started. */
  private fileChanges = new Map<string, unknown[]>();
  private lastUsage?: { inputTokens: number; outputTokens: number };
  private pending = new Map<string, Pending>();
  private closed = false;

  constructor(private o: CodexSessionInit) {
    this.model = o.model;
  }

  get server() { return this.o.server; }

  emit(ev: AgentEvent) { this.events.push(ev); }

  // ── outbound ────────────────────────────────────────────────────────────

  private toInput(input: TurnInput): UserInput[] {
    const items: UserInput[] = [];
    const extra: string[] = [];
    for (const a of input.attachments) {
      if (a.kind === "image" || a.kind === "sticker") items.push({ type: "localImage", path: a.path });
      else if (a.kind === "audio" || a.kind === "voice") items.push({ type: "localAudio", path: a.path });
      else extra.push(`[Attached ${a.kind}${a.name ? ` ${a.name}` : ""}: ${a.path}]`);
    }
    const text = [...extra, input.text].filter(Boolean).join("\n");
    return [{ type: "text", text, text_elements: [] }, ...items];
  }

  async send(input: TurnInput): Promise<void> {
    this.ensureOpen();
    this.expectingTurns++;
    try {
      // Per-turn overrides are sticky in codex, so always send the full effective settings.
      const r = await this.o.server.request<{ turn: { id: string } }>("turn/start", {
        threadId: this.threadId,
        input: this.toInput(input),
        cwd: this.o.cwd,
        model: this.model ?? null,
        effort: (this.o.effort as ReasoningEffort | undefined) ?? null,
        approvalPolicy: this.o.policy.approvalPolicy,
        approvalsReviewer: "user",
        ...(this.o.policy.profile ? { permissions: this.o.policy.profile.id } : { sandboxPolicy: this.o.policy.sandboxPolicy }),
      });
      if (!this.activeTurnId) this.activeTurnId = r.turn.id;
    } catch (e) {
      this.expectingTurns = Math.max(0, this.expectingTurns - 1);
      throw e;
    }
  }

  async steer(input: TurnInput): Promise<void> {
    this.ensureOpen();
    if (!this.activeTurnId) return this.send(input);
    try {
      await this.o.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.activeTurnId, input: this.toInput(input) });
    } catch (e) {
      // Turn ended (or changed) between our check and the request: start a new turn instead.
      if (e instanceof RpcError && (e.code === -32600 || /no active turn|expected turn/i.test(e.message))) return this.send(input);
      throw e;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.activeTurnId || this.closed) return;
    await this.o.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurnId });
  }

  async setModel(model: string): Promise<void> {
    // Takes effect on the next turn/start (sticky from then on).
    this.model = model;
    this.emit({ type: "model", model });
  }

  async respondPermission(id: string, d: PermissionDecision): Promise<void> {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    const allow = d.behavior === "allow";
    const session = allow && d.scope === "session";
    switch (p.kind) {
      case "command":
      case "fileChange":
        return this.o.server.respond(p.rpcId, { decision: allow ? (session ? "acceptForSession" : "accept") : "decline" });
      case "legacyExec":
      case "legacyPatch":
        return this.o.server.respond(p.rpcId, { decision: allow ? (session ? "approved_for_session" : "approved") : { denied: { rejection: (d.behavior === "deny" && d.message) || "denied by operator" } } });
      case "permissions": {
        const granted: Record<string, unknown> = {};
        if (allow) for (const [k, v] of Object.entries(p.requested ?? {})) if (v != null) granted[k] = v;
        return this.o.server.respond(p.rpcId, { permissions: granted, scope: session ? "session" : "turn" });
      }
      case "userInput": {
        // Not answered (timed out, or the user would rather talk about it): say so in each answer.
        const why = (d.behavior === "deny" && d.message) || "The user did not answer.";
        const answers: Record<string, { answers: string[] }> = {};
        for (const q of p.questionIds) answers[q] = { answers: [why] };
        return this.o.server.respond(p.rpcId, { answers });
      }
      default:
        return;
    }
  }

  /** request_user_input answered from the chat: question text → answer. */
  async answerQuestions(id: string, got: Record<string, string>): Promise<void> {
    const p = this.pending.get(id);
    if (!p || p.kind !== "userInput") return;
    this.pending.delete(id);
    const answers: Record<string, { answers: string[] }> = {};
    for (const [text, qid] of Object.entries(p.byText ?? {})) if (got[text] !== undefined) answers[qid] = { answers: [got[text]!] };
    this.o.server.respond(p.rpcId, { answers });
  }

  async respondInput(id: string, value: string): Promise<void> {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.kind === "userInput") {
      const answers: Record<string, { answers: string[] }> = {};
      for (const q of p.questionIds) answers[q] = { answers: [value] };
      this.o.server.respond(p.rpcId, { answers });
    } else if (p.kind === "elicitation") {
      this.o.server.respond(p.rpcId, { action: "accept", content: null, _meta: null });
    }
  }

  async alive(): Promise<boolean> { return !this.closed && !this.o.server.exited; }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.activeTurnId) await this.interrupt().catch(() => {});
    this.closed = true;
    // Unanswered server requests would hang the thread; decline them.
    for (const [id] of this.pending) await this.respondPermission(id, { behavior: "deny", message: "session closed" });
    if (!this.o.server.exited && this.threadId) await this.o.server.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => {});
    this.events.close();
    this.o.onClose(this);
  }

  private ensureOpen() {
    if (this.closed) throw new Error("codex session is closed");
    if (this.o.server.exited) throw new Error("codex app-server is not running");
  }

  // ── inbound (dispatched by the provider for this thread) ────────────────

  onNotification(method: string, p: any) {
    switch (method) {
      case "turn/started": {
        const id: string = p.turn.id;
        this.activeTurnId = id;
        if (this.expectingTurns > 0) this.expectingTurns--;
        else this.emit({ type: "unsolicited_turn", source: "background" });
        this.emit({ type: "turn_start", turnId: id });
        return;
      }
      case "item/agentMessage/delta":
        this.emit({ type: "text", segmentId: p.itemId, delta: p.delta });
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.reasoning.set(p.itemId, (this.reasoning.get(p.itemId) ?? "") + p.delta);
        return;
      case "item/started": {
        const t = toolFromItem(p.item);
        if (p.item?.type === "fileChange" && Array.isArray(p.item.changes)) this.fileChanges.set(p.item.id, p.item.changes);
        if (t) this.emit({ type: "tool_start", id: p.item.id, name: t.name, input: t.input });
        return;
      }
      case "item/completed": {
        const it = p.item;
        this.fileChanges.delete(it.id);
        if (it.type === "agentMessage") this.emit({ type: "text", segmentId: it.id, final: it.text ?? "" });
        else if (it.type === "reasoning") {
          const text = this.reasoning.get(it.id) ?? [...(it.summary ?? [])].join("\n");
          this.reasoning.delete(it.id);
          if (text.trim()) this.emit({ type: "thinking", segmentId: it.id, text });
        } else if (toolFromItem(it)) {
          // summary: the command's output excerpt when there is one (core's judge trace), else the status.
          const out = typeof it.aggregatedOutput === "string" && it.aggregatedOutput ? it.aggregatedOutput.slice(0, 500) : undefined;
          this.emit({ type: "tool_end", id: it.id, ok: toolOk(it), summary: out ?? (it.status ? String(it.status) : undefined) });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const last = p.tokenUsage?.last;
        if (last) this.lastUsage = { inputTokens: last.inputTokens, outputTokens: last.outputTokens };
        return;
      }
      case "thread/settings/updated": {
        const m = p.threadSettings?.model;
        if (typeof m === "string" && m && m !== this.model) { this.model = m; this.emit({ type: "model", model: m }); }
        return;
      }
      case "turn/completed": {
        const t = p.turn;
        if (this.activeTurnId === t.id) this.activeTurnId = "";
        const reason = t.status === "completed" ? "done" : t.status === "interrupted" ? "interrupted" : "error";
        this.emit({ type: "turn_end", turnId: t.id, reason, usage: this.lastUsage, error: reason === "error" ? errorCode(t.error) ?? "turn failed" : undefined });
        this.lastUsage = undefined;
        return;
      }
      case "error":
        if (!p.willRetry) this.o.log.warn("codex turn error", { threadId: this.threadId, error: p.error?.message, info: p.error?.codexErrorInfo });
        return;
      default:
        return;
    }
  }

  onServerRequest(method: string, p: any, rpcId: RpcId) {
    const id = `codex-${String(rpcId)}`;
    switch (method) {
      case "item/commandExecution/requestApproval":
        this.pending.set(id, { kind: "command", rpcId });
        this.emit({ type: "permission_request", id, tool: "Bash", kind: "permission",
          input: { command: p.command, cwd: p.cwd, reason: p.reason ?? undefined },
          title: p.command ? `Run: ${p.command}` : (p.reason ?? "Run a command") });
        return;
      case "item/fileChange/requestApproval":
        this.pending.set(id, { kind: "fileChange", rpcId });
        this.emit({ type: "permission_request", id, tool: "Edit", kind: "permission",
          input: { changes: fileChangesInput(this.fileChanges.get(p.itemId)), reason: p.reason ?? undefined, grantRoot: p.grantRoot ?? undefined },
          title: p.grantRoot ? `Write files under ${p.grantRoot}` : (p.reason ?? "Apply file changes") });
        return;
      case "item/permissions/requestApproval":
        this.pending.set(id, { kind: "permissions", rpcId, requested: p.permissions });
        this.emit({ type: "permission_request", id, tool: "SandboxPermissions", kind: "permission",
          input: { permissions: p.permissions, reason: p.reason ?? undefined },
          title: p.reason ?? "Grant additional sandbox permissions" });
        return;
      case "execCommandApproval":
        this.pending.set(id, { kind: "legacyExec", rpcId });
        this.emit({ type: "permission_request", id, tool: "Bash", kind: "permission", input: { command: p.command, cwd: p.cwd }, title: `Run: ${[].concat(p.command ?? []).join(" ")}` });
        return;
      case "applyPatchApproval":
        this.pending.set(id, { kind: "legacyPatch", rpcId });
        this.emit({ type: "permission_request", id, tool: "Edit", kind: "permission",
          input: { changes: fileChangesInput(Object.entries(p.fileChanges ?? {}).map(([path, c]: [string, any]) => ({ path, kind: { type: c?.type, move_path: c?.move_path }, diff: c?.unified_diff ?? c?.content }))), reason: p.reason ?? undefined },
          title: p.reason ?? "Apply file changes" });
        return;
      case "item/tool/requestUserInput": {
        const qs: any[] = p.questions ?? [];
        // Multiple choice and nothing secret: the chat's question form (or buttons). A question without options or a
        // secret one stays a typed answer to the operator.
        const choice = qs.length > 0 && qs.every((q) => !q.isSecret && Array.isArray(q.options) && q.options.length > 0 && typeof q.question === "string");
        if (choice) {
          const questions: AgentQuestion[] = qs.map((q) => ({ question: q.question, ...(q.header ? { header: q.header } : {}),
            options: q.options.map((o: any) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })) }));
          this.pending.set(id, { kind: "userInput", rpcId, questionIds: qs.map((q) => q.id), byText: Object.fromEntries(qs.map((q) => [q.question, q.id])) });
          this.emit({ type: "permission_request", id, tool: "request_user_input", input: { questions: qs }, title: qs[0].question, kind: "question", questions });
          return;
        }
        this.pending.set(id, { kind: "userInput", rpcId, questionIds: qs.map((q) => q.id) });
        this.emit({ type: "input_request", id, kind: "elicitation", title: qs.map((q) => q.question || q.header).join("\n") || "The agent needs input" });
        return;
      }
      case "mcpServer/elicitation/request":
        if (p.mode === "url") {
          this.pending.set(id, { kind: "elicitation", rpcId });
          this.emit({ type: "input_request", id, kind: "elicitation", title: p.message, url: p.url });
        } else {
          this.o.log.info("declining MCP elicitation", { server: p.serverName, mode: p.mode });
          this.o.server.respond(rpcId, { action: "decline", content: null, _meta: null });
        }
        return;
      default:
        this.o.log.warn("codex: unhandled server request", { method });
        this.o.server.respondError(rpcId, -32601, `UniQlaw does not handle ${method}`);
    }
  }

  /** The app-server process died. */
  onServerExit(reason: string) {
    if (this.closed) return;
    if (this.activeTurnId) this.emit({ type: "turn_end", turnId: this.activeTurnId, reason: "error", error: "crash" });
    this.emit({ type: "error", error: reason, fatal: true });
    this.closed = true;
    this.events.close();
  }
}

const DIFF_CAP = 4000;
/** codex file changes as the Edit tool's input: path, what happens to it (add / delete / update, move target) and the diff, capped. */
export function fileChangesInput(changes: unknown[] | undefined): { path: string; kind: string; movePath?: string; diff?: string }[] | undefined {
  if (!changes?.length) return undefined;
  return changes.flatMap((c: any) => typeof c?.path === "string" ? [{
    path: c.path, kind: String(c.kind?.type ?? c.kind ?? "update"),
    ...(c.kind?.move_path ? { movePath: String(c.kind.move_path) } : {}),
    ...(typeof c.diff === "string" ? { diff: c.diff.length > DIFF_CAP ? `${c.diff.slice(0, DIFF_CAP)}\n… (${c.diff.length - DIFF_CAP} more chars)` : c.diff } : {}),
  }] : []);
}
