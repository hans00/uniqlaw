// MCP Gateway (docs §8.3): Streamable HTTP at /mcp/<token>. The token identifies
// the calling session; tools never accept a "who am I" argument.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { ChannelManager } from "./manager.ts";
import type { GatewayTool, Logger } from "./plugin.ts";
import { groupAllowed, mcpToolAllowed } from "./channel-policy.ts";

/** What the gateway has seen of one session's MCP client since it started (docs §11.4). Claude Code holds a GET
 *  event-stream open while connected, but after an outage it may stay "connected" without one (tools still work by
 *  POST), or give up for good: only contact since this gateway started is positive evidence. */
export interface McpLink {
  /** Last request of any kind. */
  lastRequestAt?: number;
  /** Last `initialize`: the client (re)connected. */
  lastInitializeAt?: number;
  /** Open GET event-streams right now. */
  streams: number;
  /** When the last event-stream closed. */
  streamClosedAt?: number;
}

export type McpLinkState = "connected" | "seen" | "unknown";

/** connected = an event-stream is open; seen = requests since the gateway started but no stream; unknown = nothing. */
export function mcpLinkState(l: McpLink | undefined): McpLinkState {
  if (!l) return "unknown";
  if (l.streams > 0) return "connected";
  return l.lastRequestAt ? "seen" : "unknown";
}

/** Keep-alive comment interval on GET event-streams (well under Bun's idleTimeout). */
export const SSE_KEEPALIVE_MS = 25_000;

/** How long a request that arrives before the daemon is ready waits for it (then 503). */
const READY_WAIT_MS = 30_000;

export const GATEWAY_TOOL_NAMES = ["agents_list", "agent_ask", "agent_trigger", "notify", "send_file", "suggest_replies", "chat_title", "ask_user", "task_status", "worker_start", "worker_stop"];

export class McpGateway {
  private extra: GatewayTool[] = [];
  private tokens = new Map<string, string>(); // token → channelKey
  private byKey = new Map<string, string>();  // channelKey → token
  /** Separate per-session tokens for the permission hook URL only (it sits in a provider's settings file): they
   *  open /hook/<t>/permission for that session and nothing else, never the MCP endpoint. */
  private hookTokens = new Map<string, string>(); // hook token → channelKey
  private hookByKey = new Map<string, string>();  // channelKey → hook token
  private server?: ReturnType<typeof Bun.serve>;

  private lastPort?: number;
  /** After hold(): bound early (restart: reattached sessions reconnect as soon as possible) but requests wait for
   *  markReady(). */
  private ready = true;
  private readyWaiters: (() => void)[] = [];
  private links = new Map<string, McpLink>();
  /** When this gateway started listening. */
  startedAt = 0;

  /** `stateFile` keeps the port and channel tokens across daemon restarts: claude-tmux sessions outlive
   *  the daemon and are reattached with the MCP URL they were spawned with, so that URL must stay valid. */
  constructor(private manager: () => ChannelManager, private log: Logger, private stateFile?: string) {
    if (stateFile && existsSync(stateFile)) {
      try {
        const s = JSON.parse(readFileSync(stateFile, "utf8")) as { port?: number; tokens?: Record<string, string>; hookTokens?: Record<string, string> };
        this.lastPort = s.port;
        for (const [key, token] of Object.entries(s.tokens ?? {})) {
          this.byKey.set(key, token);
          this.tokens.set(token, key);
        }
        for (const [key, token] of Object.entries(s.hookTokens ?? {})) {
          this.hookByKey.set(key, token);
          this.hookTokens.set(token, key);
        }
      } catch (e) { log.warn("ignoring unreadable gateway state file", { file: stateFile, error: String(e) }); }
    }
  }

  private save() {
    if (this.stateFile) writeFileSync(this.stateFile, JSON.stringify({ port: this.server?.port, tokens: Object.fromEntries(this.byKey), hookTokens: Object.fromEntries(this.hookByKey) }, null, 2), { mode: 0o600 });
  }

  /** With `port` 0, the previous run's port is tried first (see constructor). */
  start(host: string, port: number) {
    const serve = (p: number) => Bun.serve({ hostname: host, port: p, idleTimeout: 255, fetch: (req) => this.handle(req) });
    if (port === 0 && this.lastPort) {
      try { this.server = serve(this.lastPort); } catch { this.log.warn("previous gateway port taken; reattached sessions lose MCP until respawned", { port: this.lastPort }); }
    }
    this.server ??= serve(port);
    this.startedAt = Date.now();
    this.save();
    this.log.info("mcp gateway listening", { url: `http://${host}:${this.server.port}` });
    return this.server.port;
  }

  stop() { this.server?.stop(true); }

  /** Hold requests until markReady() (call before start() when the manager does not exist yet). */
  hold() { this.ready = false; }

  /** The manager exists: held requests go ahead. */
  markReady() {
    this.ready = true;
    for (const w of this.readyWaiters.splice(0)) w();
  }

  private waitReady(): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), READY_WAIT_MS);
      this.readyWaiters.push(() => { clearTimeout(t); resolve(true); });
    });
  }

  /** What the gateway has seen of this session's MCP client since it started. */
  link(channelKey: string): McpLink | undefined {
    const l = this.links.get(channelKey);
    return l ? { ...l } : undefined;
  }

  private touch(channelKey: string): McpLink {
    let l = this.links.get(channelKey);
    if (!l) { l = { streams: 0 }; this.links.set(channelKey, l); }
    l.lastRequestAt = Date.now();
    return l;
  }

  /** Count an open event-stream until the client goes away or the stream ends. */
  private trackStream(req: Request, res: Response, l: McpLink): Response {
    if (!res.body || !res.headers.get("content-type")?.includes("text/event-stream")) return res;
    l.streams++;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      l.streams = Math.max(0, l.streams - 1);
      l.streamClosedAt = Date.now();
    };
    // (Not req.signal: Bun aborts it once the handler has returned the Response; the body is cancelled on disconnect.)
    const reader = res.body.getReader();
    // Keep-alive comments (ignored by SSE clients): without traffic Bun closes the stream at idleTimeout (255 s), and
    // Claude Code does not reopen it (probed), which would look like a lost link. The first one also flushes the
    // headers at once (Bun sends them with the first chunk).
    const ping = new TextEncoder().encode(": keepalive\n\n");
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopPing = () => { clearInterval(timer); timer = undefined; };
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(ping);
        timer = setInterval(() => { try { c.enqueue(ping); } catch { stopPing(); } }, SSE_KEEPALIVE_MS);
      },
      async pull(c) {
        try {
          const r = await reader.read();
          if (r.done) { stopPing(); end(); c.close(); } else c.enqueue(r.value);
        } catch (e) { stopPing(); end(); c.error(e); }
      },
      cancel(reason) { stopPing(); end(); return reader.cancel(reason); },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  /** Plugin-contributed tools (registered before sessions open, so prompts list them). */
  addTools(tools: GatewayTool[]) { this.extra.push(...tools); }

  /** Plain HTTP routes under a path prefix (a computer's model proxy, docs §18.5); they do their own auth. */
  private readonly routes: [string, (req: Request, rest: string) => Promise<Response>][] = [];
  addRoute(prefix: string, fn: (req: Request, rest: string) => Promise<Response>) { this.routes.push([prefix, fn]); }

  /** Tools a session may see and call: all of them, minus what its tool policy leaves out (settings.channels for a
   *  chat, the fixed A2A_TOOL_POLICY for an inbound A2A session; see ChannelManager.toolPolicy). */
  toolNames(channelKey?: string) {
    const all = [...GATEWAY_TOOL_NAMES, ...this.extra.map((t) => t.name)];
    if (channelKey === undefined) return all;
    const policy = this.manager().toolPolicy(channelKey);
    return all.filter((n) => mcpToolAllowed(policy, n));
  }

  get port() { return this.server?.port; }

  /** The session a gateway token belongs to (proof that a caller runs as that session, e.g. `uniqlaw restart`). */
  sessionForToken(token: string): string | undefined { return this.tokens.get(token); }

  /** Stable per-channel token (kept across restarts when a state file is set). */
  endpointFor(channelKey: string) {
    if (!this.server) return undefined;
    let token = this.byKey.get(channelKey);
    let hookToken = this.hookByKey.get(channelKey);
    if (!token || !hookToken) {
      if (!token) { token = crypto.randomUUID().replace(/-/g, ""); this.byKey.set(channelKey, token); this.tokens.set(token, channelKey); }
      if (!hookToken) { hookToken = crypto.randomUUID().replace(/-/g, ""); this.hookByKey.set(channelKey, hookToken); this.hookTokens.set(hookToken, channelKey); }
      this.save();
    }
    const base = `http://${this.server.hostname}:${this.server.port}`;
    return { url: `${base}/mcp/${token}`, token, toolNames: this.toolNames(channelKey), permissionHookUrl: `${base}/hook/${hookToken}/permission` };
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    for (const [prefix, fn] of this.routes) if (path.startsWith(prefix)) return fn(req, path.slice(prefix.length));
    const hook = path.match(/^\/hook\/([a-f0-9]+)\/permission$/);
    if (hook) return this.permissionHook(req, hook[1]!);
    const m = path.match(/^\/mcp\/([a-f0-9]+)$/);
    const caller = m ? this.tokens.get(m[1]!) : undefined;
    if (!caller) return new Response("unknown token", { status: 401 });
    if (!(await this.waitReady())) return new Response("daemon starting", { status: 503 });
    const link = this.touch(caller);
    if (req.method === "POST") {
      try {
        const body = await req.clone().json() as unknown;
        const msgs = Array.isArray(body) ? body : [body];
        if (msgs.some((x) => (x as { method?: unknown } | null)?.method === "initialize")) link.lastInitializeAt = Date.now();
      } catch { /* not JSON: the transport answers it */ }
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await this.build(caller).connect(transport);
    const res = await transport.handleRequest(req);
    return req.method === "GET" ? this.trackStream(req, res, link) : res;
  }

  /** Claude Code `PermissionRequest` HTTP hook (docs §10.4): the approval judge decides on the structured request.
   *  `{}` defers to the normal dialog (judge off or escalated, or any error); the session is the token's. */
  private async permissionHook(req: Request, token: string): Promise<Response> {
    const caller = this.hookTokens.get(token); // hook tokens only: an MCP token doesn't open this, nor the reverse
    if (!caller) return new Response("unknown token", { status: 401 });
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    if (!(await this.waitReady())) return Response.json({}); // not ready: defer to the dialog
    try {
      const body = await req.json() as { tool_name?: unknown; tool_input?: unknown };
      if (typeof body?.tool_name !== "string" || !body.tool_input || typeof body.tool_input !== "object") return Response.json({});
      const d = await this.manager().permissionHook(caller, { tool: body.tool_name, input: body.tool_input });
      if (!d) return Response.json({});
      return Response.json({ hookSpecificOutput: { hookEventName: "PermissionRequest",
        decision: d.behavior === "allow" ? { behavior: "allow" } : { behavior: "deny", message: d.message } } });
    } catch (e) {
      this.log.warn("permission hook failed; deferring to the dialog", { caller, e: String(e) });
      return Response.json({});
    }
  }

  private build(caller: string): McpServer {
    const real = new McpServer({ name: "uniqlaw", version: "0.1.0" });
    const mgr = this.manager();
    // Tool policy (channel capabilities, or the A2A deny-by-default policy): a tool the caller was not given is
    // never registered, so it is neither listed nor callable ("tool not found"; checked per request, so a settings
    // change applies at once).
    const policy = mgr.toolPolicy(caller);
    const s = { registerTool: ((name: string, ...rest: unknown[]) => {
      if (mcpToolAllowed(policy, name)) (real.registerTool as (...a: unknown[]) => unknown)(name, ...rest);
    }) as McpServer["registerTool"] };
    const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
    const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
    const wrap = <A>(fn: (a: A) => Promise<unknown>) => async (a: A) => {
      try { return ok(await fn(a)); } catch (e) { this.log.warn("tool failed", { caller, e: String(e) }); return fail(e); }
    };

    s.registerTool("agents_list", { description: "List other UniQlaw agent sessions you can reach (name, profile, provider, state).", inputSchema: {} },
      wrap(async () => mgr.listAgents().filter((a) => a.name !== caller)));

    s.registerTool("agent_ask", {
      description: "Ask another agent session something. Its answer comes back to YOU; no human sees it. wait=true (default) blocks until it answers; wait=false returns a taskId and the answer arrives later as a new message.",
      inputSchema: { to: z.string().describe("agent name from agents_list"), message: z.string(), wait: z.boolean().optional() } },
      wrap(async ({ to, message, wait }) => {
        const r = await mgr.ask(caller, to, message, wait ?? true);
        return r.result ? (r.result.ok ? r.result.text : `failed: ${r.result.text}`) : { taskId: r.taskId, status: "working" };
      }));

    s.registerTool("agent_trigger", {
      description: "Make another session answer ITS OWN human: it runs a turn and its reply is posted to that session's chat.",
      inputSchema: { to: z.string(), prompt: z.string(),
        replyTo: z.object({ platform: z.string(), chatId: z.string(), threadId: z.string().optional() }).optional() } },
      wrap(async ({ to, prompt, replyTo }) => mgr.trigger(caller, to, prompt, replyTo)));

    s.registerTool("notify", {
      description: "Send text you wrote to a chat target (a human sees it verbatim), e.g. target \"telegram:<chatId>\".",
      inputSchema: { target: z.string(), text: z.string() } },
      wrap(async ({ target, text }) => mgr.notify(caller, target, text)));

    s.registerTool("send_file", {
      description: "Post a local file (image, audio, voice note, video or document) to a chat; a human sees it. Default target: your own chat. "
        + "Use this instead of calling a chat platform's API yourself. Files must be inside the project, your working directory, the temp dir or the configured roots.",
      inputSchema: {
        path: z.string().describe("absolute, ~ or relative to your working directory"),
        target: z.string().optional().describe("chat target like \"telegram:<chatId>\"; omit for your own chat"),
        caption: z.string().optional(),
        kind: z.enum(["image", "audio", "voice", "video", "file"]).optional().describe("how to show it; default from the extension (.ogg/.opus = voice note)"),
        name: z.string().optional().describe("file name shown in the chat"),
      } },
      wrap(async (a) => {
        // Posting into another chat is what the notify group grants.
        if (a.target && !groupAllowed(policy, "notify") && mgr.parseTargetString(a.target) && mgr.channelKeyForTarget(a.target) !== caller) {
          throw new Error("this chat may only send files to itself (its channel lacks the notify tool group)");
        }
        return mgr.sendFile(caller, a);
      }));

    s.registerTool("suggest_replies", {
      description: "Offer the human up to 5 short next steps as buttons under your reply (shown when your turn ends). "
        + "A click sends that text as their next message. Use it when there are clear follow-ups; keep each under ~60 characters.",
      inputSchema: { options: z.array(z.string()).min(1).max(5) } },
      wrap(async ({ options }) => mgr.suggestReplies(caller, options)));

    s.registerTool("ask_user", {
      description: "Ask the human multiple-choice questions before you go on and wait for the answers (a form in Slack, "
        + "buttons elsewhere; they may type their own answer, or choose to talk about it instead). Use it when a decision is "
        + "theirs to make. If you have a built-in tool for asking the user (e.g. AskUserQuestion), use that instead.",
      inputSchema: { questions: z.array(z.object({
        question: z.string().describe("the full question, ending with ?"),
        header: z.string().optional().describe("a very short label, e.g. \"Language\""),
        options: z.array(z.object({ label: z.string().describe("1-5 words"), description: z.string().optional() })).min(2).max(6),
        multiSelect: z.boolean().optional().describe("allow several choices"),
      })).min(1).max(4) } },
      wrap(async ({ questions }) => mgr.askUser(caller, questions.map((q) => ({
        question: q.question, ...(q.header ? { header: q.header } : {}),
        options: q.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
        ...(q.multiSelect ? { multiSelect: true } : {}),
      })))));

    s.registerTool("chat_title", {
      description: "Name this chat (shown where the platform has session titles, e.g. Slack's agent sessions). Call it once a "
        + "conversation's topic is clear, with a few words; again only if the topic changes. A title the human set is kept.",
      inputSchema: { title: z.string() } },
      wrap(async ({ title }) => mgr.chatTitle(caller, title)));

    s.registerTool("task_status", { description: "Status/result of an agent_ask or agent_trigger task, with elapsed time. While it is "
      + "still working: whether it runs or waits in the session's queue, the latest assistant text and its recent activity.", inputSchema: { taskId: z.string() } },
      wrap(async ({ taskId }) => {
        const t = mgr.taskStatus(taskId);
        if (!t || (t.fromSession !== caller && t.toSession !== caller)) throw new Error("unknown task");
        return mgr.taskReport(taskId)!;
      }));

    s.registerTool("worker_start", {
      description: "Start (or reuse) a worker: another coding agent session (a profile, e.g. Claude Code or Codex) working in a directory on this machine. "
        + "With a task, it works on it like agent_ask; wait=false (default) returns a taskId and its final report arrives later as a new message. "
        + "Talk to it afterwards with agent_ask to \"worker:<name>\". A human can take it over (/attach in chat, `uniqlaw attach` in a terminal); while they do, it rejects your messages.",
      inputSchema: {
        name: z.string().describe("short id, lowercase (becomes worker:<name>); reusing a name continues that worker's conversation"),
        profile: z.string().optional().describe("profile to run (which agent/model/permissions); required for a new worker"),
        cwd: z.string().optional().describe("working directory (absolute, ~ or relative to the project); must be inside the allowed worker roots; fixed per worker"),
        task: z.string().optional().describe("what to do; omit to just start it"),
        wait: z.boolean().optional(),
        computer: z.string().optional().describe("run it on a paired computer instead of this machine (agents_list shows its workers as worker:<name>@<computer>); cwd is then a directory on that computer"),
      } },
      wrap(async (a) => {
        const r = await mgr.startWorker(caller, a);
        const { result, ...rest } = r;
        return result ? { ...rest, result: result.ok ? result.text : `failed: ${result.text}` } : { ...rest, ...(r.taskId ? { status: "working" } : {}) };
      }));

    s.registerTool("worker_stop", {
      description: "Stop a worker's agent process. Its conversation is kept (worker_start with the same name resumes it) unless forget=true. Files it changed are never touched.",
      inputSchema: { name: z.string(), forget: z.boolean().optional() } },
      wrap(async ({ name, forget }) => mgr.stopWorker(name, forget ?? false)));

    for (const t of this.extra) {
      s.registerTool(t.name, { description: t.description, inputSchema: t.inputSchema },
        wrap(async (a: Record<string, unknown>) => t.handler(a, caller)));
    }
    return real;
  }
}
