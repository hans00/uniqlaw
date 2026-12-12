// A2A v1.0 transport (docs §9, §20): serves the instance as one A2A agent (one Agent Card, at the root; each inbound
// conversation is a channel whose profile core picks like a chat's) and makes configured remote A2A agents reachable
// as `a2a:<name>`.
import { z } from "zod";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, defaultServerCallContextBuilder, validateVersion,
  type AgentExecutor, type ExecutionEventBus, type RequestContext,
} from "@a2a-js/sdk/server";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory, type TransportFactory } from "@a2a-js/sdk/client";
import { handleRest } from "./rest.ts";
export { startGrpcHub, type GrpcRoute } from "./grpc-hub.ts";
import { startGrpcServer } from "./grpc.ts";
import { definePlugin, resolveSecret, type A2ACardInfo, type Logger, type RemoteAgent, type RemoteDirectory, type SecretRef, type Transport, type TransportApi } from "@uniqlaw/core";

// Enum values from the A2A v1.0 proto (TaskState / Role).
const STATE = { SUBMITTED: 1, WORKING: 2, COMPLETED: 3, FAILED: 4, CANCELED: 5, INPUT_REQUIRED: 6, REJECTED: 7 } as const;
const TERMINAL = new Set<number>([STATE.COMPLETED, STATE.FAILED, STATE.CANCELED, STATE.REJECTED]);
const ROLE_USER = 1, ROLE_AGENT = 2;
const A2A_VERSION_HEADER = "A2A-Version";
const SSE_HEADERS = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" };

const secretRef = z.union([z.object({ env: z.string() }), z.object({ file: z.string() }), z.object({ command: z.string() })]);
const skill = z.object({ id: z.string(), name: z.string(), description: z.string().default(""), tags: z.array(z.string()).default([]), examples: z.array(z.string()).default([]) });

const a2aConfigObject = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().nonnegative().default(0),
  /** Externally reachable base URL (behind a proxy or the hub); default http://host:port. */
  publicUrl: z.string().url().optional(),
  /** Serve this instance as an A2A agent. Which profile answers is chosen like a chat's: bindings.channels
   *  (`"a2a"` for every A2A conversation, `"a2a:<token name>"` for one caller), else bindings.default. */
  serve: z.boolean().default(false),
  /** The instance's Agent Card. Name, description and icon default to the agent's identity (settings.identity, or the
   *  `- **Name:** / **Description:** / **Avatar:**` lines of IDENTITY.md); set them here only to differ from it. */
  card: z.object({ name: z.string().optional(), description: z.string().optional(), iconUrl: z.string().url().optional(),
    skills: z.array(skill).default([]) }).prefault({}),
  /** System prompt for remote callers, whatever profile answers. The operator's own prompt files (settings.prompts.files:
   *  IDENTITY/USER/SOUL…) are never used for them. `promptFiles` are relative to the project and appended. */
  prompt: z.string().optional(),
  promptFiles: z.array(z.string()).default([]),
  /** Profiles allowed to answer remote callers although their provider can't isolate them (only claude-tmux and
   *  claude-sdk can): remote callers then run with the operator's settings, MCP servers and file access. */
  unsafeProviders: z.array(z.string()).default([]),
  auth: z.object({
    /** Accepted bearer tokens; the caller is identified as `token#<index>` (or the entry's name). Names are the
     *  caller's identity (and the `a2a:<name>` binding key), so they must be unique and must not look like a
     *  generated `token#<n>`. */
    bearerTokens: z.array(z.union([secretRef, z.object({ name: z.string().min(1), token: secretRef }).strict()])).default([])
      .superRefine((list, ctx) => {
        const seen = new Set<string>();
        list.forEach((t, i) => {
          if (!("token" in t)) return;
          if (/^token#\d+$/.test(t.name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `"${t.name}" is reserved for unnamed tokens` });
          else if (seen.has(t.name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `duplicate token name "${t.name}"` });
          seen.add(t.name);
        });
      }),
  }).prefault({}),
  /** Which A2A agents agents may connect to themselves (a2a_connect), like who may DM the bot: `deny` wins, then
   *  `allow`, else `pairing` asks the operators with a code (`/pair approve <code>`), else refused. Entries: "local"
   *  (UniQlaw instances on this machine), a URL prefix ("https://agents.example.com/team"), a host ("example.com",
   *  "*.example.com"), or "*". Which tools an agent may call, and with what (a token reference), is the provider's
   *  permission check and the approval judge's, as for any tool. */
  connect: z.object({
    allow: z.array(z.string()).default(["local"]),
    deny: z.array(z.string()).default([]),
    pairing: z.boolean().default(true),
  }).prefault({}),
  remotes: z.record(z.string(), z.object({
    url: z.string().url(), bearer: secretRef.optional(), description: z.string().optional(),
    /** Transport preference when the remote card offers several (default: the card's own order). */
    preferredTransports: z.array(z.enum(["JSONRPC", "HTTP+JSON", "GRPC"])).optional(),
  })).prefault({}),
  /** Bindings served for exposed profiles, in card preference order. */
  transports: z.array(z.enum(["JSONRPC", "HTTP+JSON", "GRPC"])).min(1).default(["JSONRPC"]),
  /** gRPC port when "GRPC" is enabled (0 = auto). */
  grpcPort: z.number().int().nonnegative().default(0),
  /** Host advertised for the gRPC endpoint (default: host). */
  grpcPublicHost: z.string().optional(),
});

/** Settings from before docs §20 are refused with the new field names, so nothing is silently exposed or hidden. */
export const a2aConfigSchema = z.preprocess((raw, ctx) => {
  if (raw && typeof raw === "object" && "expose" in raw) {
    ctx.addIssue({ code: "custom", path: ["expose"], input: raw,
      message: "a2a.expose was removed: the instance is one A2A agent now. Set a2a.serve: true; the Agent Card is a2a.card {name, description, skills}; the prompt is a2a.prompt / promptFiles; unsafeProvider is a2a.unsafeProviders; which profile answers is bindings.channels[\"a2a\"] (else bindings.default)" });
    return z.NEVER;
  }
  return raw;
}, a2aConfigObject);
export type A2AConfig = z.infer<typeof a2aConfigObject>;

const isLoopback = (h: string) => h === "127.0.0.1" || h === "::1" || h === "localhost";
const textPart = (text: string) => ({ content: { $case: "text" as const, value: text }, metadata: undefined, filename: "", mediaType: "text/plain" });
type AnyPart = { content?: { $case: string; value: unknown } };
const partsText = (parts: AnyPart[] | undefined) => (parts ?? []).filter((p) => p.content?.$case === "text").map((p) => String(p.content!.value)).join("\n");

// ── server side ────────────────────────────────────────────────────────────

class UniqlawExecutor implements AgentExecutor {
  private contexts = new Map<string, string>(); // taskId → contextId
  private canceled = new Set<string>();
  constructor(private api: () => TransportApi, private log: Logger,
    private opts: { prompt?: string; unsafeProviders: string[] }) {}

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    this.contexts.set(taskId, contextId);
    const now = () => new Date().toISOString();
    const status = (state: number, msg?: string) => ({ state, message: msg ? agentMessage(msg, contextId, taskId) : undefined, timestamp: now() });
    bus.publish({ kind: "task", data: { id: taskId, contextId, status: status(STATE.SUBMITTED), artifacts: [], history: [ctx.userMessage], metadata: {} } as never });
    bus.publish({ kind: "statusUpdate", data: { taskId, contextId, status: status(STATE.WORKING), metadata: {} } as never });

    const meta = { ...(ctx.request.metadata ?? {}), ...(ctx.userMessage.metadata ?? {}) } as Record<string, unknown>;
    const hop = Number(meta["uniqlaw.hop"] ?? 1) || 1;
    // The session key uses `caller` (authenticated identity only); `uniqlaw.from` is caller-claimed, so it is a label.
    const caller = callerOf(ctx.context);
    const remote = caller !== ANONYMOUS ? caller : `anonymous${meta["uniqlaw.from"] ? `(${String(meta["uniqlaw.from"])})` : ""}`;
    let r: { ok: boolean; text: string };
    try {
      r = await this.api().runInbound({ caller, remote, contextId, taskId, text: partsText(ctx.userMessage.parts as AnyPart[]), hop,
        ...(this.opts.prompt ? { prompt: this.opts.prompt } : {}), unsafeProviders: this.opts.unsafeProviders });
    } catch (e) {
      r = { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
    if (this.canceled.has(taskId)) { bus.finished(); return; }
    if (r.ok) {
      bus.publish({ kind: "artifactUpdate", data: { taskId, contextId, append: false, lastChunk: true, metadata: {},
        artifact: { artifactId: crypto.randomUUID(), name: "answer", description: "", parts: [textPart(r.text)], metadata: {}, extensions: [] } } as never });
      bus.publish({ kind: "statusUpdate", data: { taskId, contextId, status: status(STATE.COMPLETED), metadata: {} } as never });
    } else {
      this.log.warn("inbound A2A task failed", { caller, taskId, error: r.text });
      bus.publish({ kind: "statusUpdate", data: { taskId, contextId, status: status(STATE.FAILED, r.text), metadata: {} } as never });
    }
    bus.finished();
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    this.canceled.add(taskId);
    const contextId = this.contexts.get(taskId) ?? "";
    bus.publish({ kind: "statusUpdate", data: { taskId, contextId, status: { state: STATE.CANCELED, message: undefined, timestamp: new Date().toISOString() }, metadata: {} } as never });
    bus.finished();
  }
}

function agentMessage(text: string, contextId: string, taskId: string) {
  return { messageId: crypto.randomUUID(), contextId, taskId, role: ROLE_AGENT, parts: [textPart(text)], metadata: undefined, extensions: [], referenceTaskIds: [] };
}

const ANONYMOUS = "anonymous";
/** Authenticated caller of a request: the token's name, or "anonymous" when the server runs without tokens. */
const callerOf = (context: { user?: { isAuthenticated?: boolean; userName?: string } }) =>
  context.user?.isAuthenticated && context.user.userName ? context.user.userName : ANONYMOUS;

interface Served { card: Record<string, unknown>; rpc: JsonRpcTransportHandler; handler: DefaultRequestHandler }
type RemoteConfig = { url: string; bearer?: z.infer<typeof secretRef>; description?: string; preferredTransports?: Binding[] };

const CARD_MAX_BYTES = 256 * 1024;
const clip = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
/** The Agent Card URL for a base URL (or the card's own URL). */
const cardUrlOf = (url: string) => { const u = url.replace(/\/+$/, ""); return u.endsWith(".json") ? u : `${u}/.well-known/agent-card.json`; };
const baseOf = (url: string) => url.replace(/\/+$/, "").replace(/\/\.well-known\/agent-card\.json$/, "");
const originOf = (url: string) => { try { const u = new URL(url); return `${u.protocol}//${["localhost", "[::1]"].includes(u.hostname) ? "127.0.0.1" : u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}${u.pathname.replace(/\/+$/, "")}`; } catch { return url; } };

/** Read an Agent Card (v1.0 JSON; v0.3 field names too). Its text comes from the other side: clipped, never instructions. */
export async function readAgentCard(url: string, fetcher: typeof fetch = fetch): Promise<A2ACardInfo> {
  if (!/^https?:\/\//i.test(url)) throw new Error("the URL must start with http:// or https://");
  const at = cardUrlOf(url);
  const r = await fetcher(at, { signal: AbortSignal.timeout(8000), redirect: "error", headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`no Agent Card at ${at} (HTTP ${r.status})`);
  const text = await r.text();
  if (text.length > CARD_MAX_BYTES) throw new Error(`the Agent Card at ${at} is too large`);
  let c: Record<string, unknown>;
  try { c = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error(`${at} is not an Agent Card (not JSON)`); }
  if (typeof c.name !== "string") throw new Error(`${at} is not an Agent Card (no name)`);
  const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
  const security = list(c.securityRequirements).length > 0 || list(c.security).length > 0;
  return {
    url: baseOf(url), name: clip(c.name, 80), description: clip(c.description, 500),
    skills: list(c.skills).slice(0, 20).map((k) => ({ name: clip(k.name ?? k.id, 80), description: clip(k.description, 200) })),
    auth: security ? "bearer" : "none",
    bindings: [...new Set([...list(c.supportedInterfaces), ...list(c.additionalInterfaces)].map((i) => String(i.protocolBinding ?? i.transport ?? "")).filter(Boolean))],
  };
}
type Binding = "JSONRPC" | "HTTP+JSON" | "GRPC";

// ── client side ────────────────────────────────────────────────────────────

class A2ARemote implements RemoteAgent {
  readonly name: string;
  private client?: Promise<Awaited<ReturnType<ClientFactory["createFromAgentCard"]>>>;
  private contexts = new Map<string, string>(); // calling session → contextId (conversation continuity)
  constructor(private short: string, private cfg: RemoteConfig, private log: Logger) {
    this.name = `a2a:${short}`;
  }
  get description() { return this.cfg.description; }
  get endpoint() { return this.cfg.url; }

  private async fetchImpl(): Promise<typeof fetch> {
    const token = this.cfg.bearer ? await resolveSecret(this.cfg.bearer as SecretRef) : undefined;
    if (!token) return fetch;
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    }) as typeof fetch;
  }

  private bearer?: string;

  private getClient() {
    this.client ??= (async () => {
      this.bearer = this.cfg.bearer ? await resolveSecret(this.cfg.bearer as SecretRef) : undefined;
      const fetchImpl = await this.fetchImpl();
      const resolver = new DefaultAgentCardResolver({ fetchImpl });
      // The card URL is built here: the SDK resolver resolves "/.well-known/…" against the origin, which drops a path
      // prefix (an agent behind the hub at /<name>, or behind a proxy) and would read another agent's card.
      const card = await resolver.resolve(cardUrlOf(this.cfg.url), "");
      const transports: TransportFactory[] = [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })];
      const offersGrpc = ((card as { supportedInterfaces?: { protocolBinding: string }[] }).supportedInterfaces ?? []).some((i) => i.protocolBinding === "GRPC");
      if (offersGrpc) {
        // Loaded lazily: grpc-js is only needed when a remote actually offers gRPC.
        const { GrpcTransportFactory } = await import("@a2a-js/sdk/client/grpc");
        transports.push(new GrpcTransportFactory());
      }
      const factory = new ClientFactory({ transports, cardResolver: resolver, ...(this.cfg.preferredTransports ? { preferredTransports: this.cfg.preferredTransports } : {}) });
      return factory.createFromAgentCard(card);
    })().catch((e) => { this.client = undefined; throw e; });
    return this.client;
  }

  /** Per-call options: bearer as a service parameter (HTTP header / gRPC metadata). */
  private callOptions(signal?: AbortSignal) {
    return { signal, ...(this.bearer ? { serviceParameters: { authorization: `Bearer ${this.bearer}` } } : {}) };
  }

  /** Protocol actually selected for this remote (for diagnostics/tests). */
  async protocol(): Promise<string> { return (await this.getClient() as unknown as { transport?: { protocolName?: string } }).transport?.protocolName ?? "?"; }

  async ask(o: { from: string; message: string; hop: number; signal?: AbortSignal }): Promise<{ ok: boolean; text: string }> {
    try {
      const client = await this.getClient();
      let contextId = this.contexts.get(o.from) ?? "";
      const meta = { "uniqlaw.hop": o.hop, "uniqlaw.from": o.from };
      const res = await client.sendMessage({
        tenant: "",
        message: { messageId: crypto.randomUUID(), contextId, taskId: "", role: ROLE_USER, parts: [textPart(o.message)], metadata: meta, extensions: [], referenceTaskIds: [] },
        configuration: { acceptedOutputModes: ["text/plain"], taskPushNotificationConfig: undefined, returnImmediately: false },
        metadata: meta,
      } as never, this.callOptions(o.signal));
      const r = res as unknown as { role?: number; parts?: AnyPart[]; id?: string; contextId?: string; status?: { state: number; message?: { parts?: AnyPart[] } }; artifacts?: { parts?: AnyPart[] }[] };
      if (r.contextId) { contextId = r.contextId; this.contexts.set(o.from, contextId); }
      if (r.role !== undefined && !r.status) return { ok: true, text: partsText(r.parts) }; // direct Message
      let task = r;
      // Non-blocking servers may return a working task: poll until terminal.
      for (let i = 0; task.status && !TERMINAL.has(task.status.state) && i < 600; i++) {
        if (o.signal?.aborted) return { ok: false, text: "aborted" };
        await Bun.sleep(1000);
        task = (await client.getTask({ tenant: "", id: r.id!, historyLength: 0 } as never, this.callOptions(o.signal))) as never;
      }
      const state = task.status?.state;
      const answer = (task.artifacts ?? []).map((a) => partsText(a.parts)).filter(Boolean).join("\n\n");
      if (state === STATE.COMPLETED) return { ok: true, text: answer || partsText(task.status?.message?.parts) };
      return { ok: false, text: partsText(task.status?.message?.parts) || `remote task ended in state ${state}` };
    } catch (e) {
      this.log.warn("A2A ask failed", { remote: this.short, e: e instanceof Error ? e.message : String(e) });
      return { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
  }
}

// ── transport ──────────────────────────────────────────────────────────────

export class A2ATransport implements Transport {
  private server?: ReturnType<typeof Bun.serve>;
  private grpc?: { port: number; stop: () => void };
  private api?: TransportApi;
  private served?: Served;
  private tokens: { name: string; token: string }[] = [];
  private remotes: A2ARemote[];
  constructor(private cfg: A2AConfig, private log: Logger, private projectDir = process.cwd(), private fetcher: typeof fetch = fetch) {
    this.remotes = Object.entries(cfg.remotes).map(([n, r]) => new A2ARemote(n, r, log.child(`remote:${n}`)));
  }

  get port() { return this.server?.port; }
  get grpcPort() { return this.grpc?.port; }
  /** Actual listening ports, published by the daemon in runtime.json. */
  ports(): Record<string, number> {
    const out: Record<string, number> = {};
    if (this.server?.port) out.a2a = this.server.port;
    if (this.grpc?.port) out["a2a-grpc"] = this.grpc.port;
    return out;
  }
  endpoints(): string[] {
    if (!this.server?.port) return [];
    return [...new Set([this.baseUrl, `http://${this.cfg.host}:${this.server.port}`])];
  }
  get baseUrl() { return this.cfg.publicUrl?.replace(/\/$/, "") ?? `http://${this.cfg.host}:${this.server?.port}`; }
  remoteAgents(): RemoteAgent[] { return this.remotes; }

  /** a2a.connect for a URL: deny wins, then allow, then pairing. */
  private async access(url: string): Promise<"allow" | "deny" | "pair"> {
    const base = baseOf(url);
    let host = "";
    try { host = new URL(base).hostname.toLowerCase(); } catch { return "deny"; }
    const here = originOf(base); // scheme, host (localhost = 127.0.0.1), port, path
    const local = (this.api?.localA2A?.() ?? []).some((p) => originOf(p.url) === here);
    const hit = (e: string) => {
      if (e === "*") return true;
      if (e === "local") return local;
      if (/^https?:\/\//i.test(e)) { const n = originOf(e); return here === n || here.startsWith(`${n}/`); } // URL prefix, on a path boundary
      const h = e.toLowerCase();
      return h.startsWith("*.") ? host.endsWith(h.slice(1)) : host === h;
    };
    const c = this.cfg.connect;
    if (c.deny.some(hit)) return "deny";
    if (c.allow.some(hit)) return "allow";
    return c.pairing ? "pair" : "deny";
  }

  directory(): RemoteDirectory {
    const self = this;
    const local = async () => {
      const peers = this.api?.localA2A?.() ?? [];
      const cards = await Promise.all(peers.map(async (p) => {
        try { return { ...(await readAgentCard(p.url, this.fetcher)), instance: p.instance }; } catch { return undefined; }
      }));
      return cards.filter((c): c is A2ACardInfo & { instance: string } => !!c);
    };
    return {
      localAgents: local,
      connected: () => this.remotes.map((r) => ({ name: r.name, url: r.endpoint, ...(r.description ? { description: r.description } : {}) })),
      card: (url) => readAgentCard(url, this.fetcher),
      access: (url) => this.access(url),
      async connect({ url, name, bearer }) {
        const base = baseOf(url);
        const known = self.remotes.find((r) => originOf(baseOf(r.endpoint)) === originOf(base));
        if (known && !bearer) return known;
        const card = await readAgentCard(base, self.fetcher);
        if (card.auth === "bearer" && !bearer) throw new Error(`"${card.name}" asks for a token: pass bearer (a secret reference: {"env": …}, {"file": …} or {"command": …})`);
        let n = known?.name.slice(4);
        if (!n) {
          const short = (name ?? card.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";
          n = short;
          for (let i = 2; self.remotes.some((r) => r.name === `a2a:${n}`); i++) n = `${short}-${i}`;
        }
        const cfg: RemoteConfig = { url: base, ...(bearer ? { bearer: bearer as RemoteConfig["bearer"] } : {}), ...(card.description ? { description: card.description } : {}) };
        const r = new A2ARemote(n, cfg, self.log.child(`remote:${n}`));
        self.remotes = [...self.remotes.filter((x) => x.name !== r.name), r];
        // Like any remote: in settings.json (plugins.a2a.remotes), where the operator and agents edit it.
        self.api?.saveRemote?.(n, cfg);
        self.log.info("A2A remote connected", { name: r.name, url: base });
        return r;
      },
      disconnect(name) {
        const full = name.startsWith("a2a:") ? name : `a2a:${name}`;
        if (!self.remotes.some((r) => r.name === full)) return false;
        self.remotes = self.remotes.filter((r) => r.name !== full);
        self.api?.saveRemote?.(full.slice(4), undefined);
        return true;
      },
    };
  }

  async start(api: TransportApi) {
    this.api = api;
    this.tokens = await Promise.all(this.cfg.auth.bearerTokens.map(async (t, i) =>
      "token" in t ? { name: t.name, token: await resolveSecret(t.token as SecretRef) }
        : { name: `token#${i}`, token: await resolveSecret(t as SecretRef) }));
    if (!this.cfg.serve) {
      this.log.info("a2a: not serving (a2a.serve is off)", { remotes: this.remoteAgents().map((r) => r.name) });
      return;
    }
    if (!this.tokens.length && !isLoopback(this.cfg.host)) {
      throw new Error("a2a: auth.bearerTokens is required when serving on a non-loopback host");
    }
    const known = new Map(api.profiles().map((p) => [p.name, p]));
    for (const name of this.cfg.unsafeProviders) {
      if (!known.has(name)) throw new Error(`a2a.unsafeProviders: unknown profile "${name}"`);
      this.log.warn("UNSAFE: this profile may answer remote callers although its provider cannot isolate them — they run with the operator's settings, MCP servers and file access", { profile: name, provider: known.get(name)!.provider });
    }
    // The profiles a new conversation starts on (bindings): refuse to start on one that would fail every request.
    for (const caller of [...new Set(["anonymous", ...this.tokens.map((t) => t.name)])]) {
      const name = api.inboundProfile(caller);
      const p = known.get(name);
      if (!p) throw new Error(`a2a: inbound conversations${caller === "anonymous" ? "" : ` from "${caller}"`} are bound to unknown profile "${name}"`);
      if (!p.isolation && !this.cfg.unsafeProviders.includes(name)) {
        throw new Error(`a2a: inbound conversations${caller === "anonymous" ? "" : ` from "${caller}"`} are bound to profile "${name}", whose provider "${p.provider}" cannot isolate remote callers (no separate working directory, settings or MCP servers); bind them to a claude-tmux / claude-sdk profile with bindings.channels["a2a"], or add "${name}" to a2a.unsafeProviders to accept the risk`);
      }
    }
    if (!this.tokens.length) {
      this.log.warn("a2a: no auth.bearerTokens — every local process can call this agent, and all of them are the same caller (\"anonymous\": they share sessions and tasks)", { host: this.cfg.host });
    }

    this.server = Bun.serve({ hostname: this.cfg.host, port: this.cfg.port, idleTimeout: 255, fetch: (req) => this.handle(req) });
    let grpcHandler: DefaultRequestHandler | undefined;
    if (this.cfg.transports.includes("GRPC")) {
      this.grpc = await startGrpcServer({ host: this.cfg.host, port: this.cfg.grpcPort, handler: () => grpcHandler!,
        auth: { check: (a) => this.checkBearer(a) } });
    }
    const card: Record<string, unknown> = {
      ...this.cardIdentity(), version: "1.0.0", provider: { organization: "UniQlaw", url: "" },
      supportedInterfaces: this.cfg.transports.map((b) => this.interfaceFor(b)),
      capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
      securitySchemes: this.tokens.length ? { bearer: { scheme: { $case: "httpAuthSecurityScheme", value: { description: "UniQlaw bearer token", scheme: "Bearer", bearerFormat: "" } } } } : {},
      securityRequirements: this.tokens.length ? [{ schemes: { bearer: { list: [] } } }] : [],
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
      skills: this.cfg.card.skills.map((s) => ({ ...s, inputModes: ["text/plain"], outputModes: ["text/plain"], securityRequirements: [] })),
      signatures: [],
    };
    // Tasks are stored per caller: GetTask / CancelTask / SubscribeToTask (and continuing a task by id) from another
    // caller find nothing, so they answer "task not found" and task ids don't leak.
    const prompt = [this.cfg.prompt ?? "", ...this.cfg.promptFiles.map((f) => readFileSync(resolve(this.projectDir, f), "utf8"))].map((t) => t.trim()).filter(Boolean).join("\n\n");
    const handler = new DefaultRequestHandler(card as never, new InMemoryTaskStore(callerOf), new UniqlawExecutor(() => this.api!, this.log.child("inbound"),
      { ...(prompt ? { prompt } : {}), unsafeProviders: this.cfg.unsafeProviders }));
    this.served = { card, handler, rpc: new JsonRpcTransportHandler(handler) };
    grpcHandler = handler;
    this.log.info("a2a listening", { url: this.baseUrl, grpcPort: this.grpc?.port, transports: this.cfg.transports, remotes: this.remotes.map((r) => r.name) });
  }

  stop() { this.server?.stop(true); this.grpc?.stop(); }

  /** Name, description and icon: a2a.card where set, else the agent's identity (read on each call, so an edit shows
   *  without a restart). */
  private cardIdentity(): { name: string; description: string; iconUrl?: string } {
    const c = this.cfg.card;
    let id: { name?: string; description?: string; avatar?: string } = {};
    try { id = this.api?.identity?.() ?? {}; } catch (e) { this.log.warn("a2a: identity unreadable", { e: String(e) }); }
    const icon = c.iconUrl ?? (id.avatar && /^https:\/\//i.test(id.avatar) ? id.avatar : undefined);
    return { name: c.name ?? id.name ?? "UniQlaw agent", description: c.description ?? id.description ?? "", ...(icon ? { iconUrl: icon } : {}) };
  }

  private interfaceFor(b: Binding) {
    if (b === "JSONRPC") return { url: this.baseUrl, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" };
    if (b === "HTTP+JSON") return { url: `${this.baseUrl}/rest`, protocolBinding: "HTTP+JSON", tenant: "", protocolVersion: "1.0" };
    const host = this.cfg.grpcPublicHost ?? this.cfg.host;
    return { url: `${host.includes(":") ? `[${host}]` : host}:${this.grpc?.port ?? this.cfg.grpcPort}`, protocolBinding: "GRPC", tenant: "", protocolVersion: "1.0" };
  }

  private checkBearer(authorization: string | null | undefined): { ok: boolean; name?: string } {
    if (!this.tokens.length) return { ok: true };
    const m = authorization?.match(/^Bearer\s+(.+)$/i);
    const hit = m ? this.tokens.find((t) => timingSafeEqual(t.token, m[1]!.trim())) : undefined;
    return hit ? { ok: true, name: hit.name } : { ok: false };
  }

  private auth(req: Request): { ok: boolean; name?: string } { return this.checkBearer(req.headers.get("authorization")); }

  /** 401 for missing or invalid credentials; undefined = allowed. */
  private deny(who: { ok: boolean }): Response | undefined {
    return who.ok ? undefined : new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }

  private context(req: Request, who: { name?: string }) {
    return defaultServerCallContextBuilder({
      extensions: undefined,
      user: who.name ? { isAuthenticated: true, userName: who.name } : undefined,
      headers: Object.fromEntries(req.headers),
      requestedVersion: req.headers.get(A2A_VERSION_HEADER) ?? undefined,
    });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const e = this.served;
    // One agent per instance, at the root (docs §20). Paths of the per-profile agents from before are not served.
    if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") {
      if (!e) return new Response("not found", { status: 404 });
      // The same object the request handler holds, so GetExtendedAgentCard agrees.
      delete e.card.iconUrl;
      Object.assign(e.card, this.cardIdentity());
      return Response.json(e.card, { headers: { "Cache-Control": "no-cache" } });
    }
    if (!e) return new Response("not found", { status: 404 });
    // REST binding: /rest/...
    if ((url.pathname === "/rest" || url.pathname.startsWith("/rest/")) && this.cfg.transports.includes("HTTP+JSON")) {
      const who = this.auth(req);
      const denied = this.deny(who);
      if (denied) return denied;
      return handleRest(e.handler, e.card, url.pathname.slice("/rest".length) || "/", req, this.context(req, who));
    }
    if (url.pathname !== "/" || req.method !== "POST" || !this.cfg.transports.includes("JSONRPC")) return new Response("not found", { status: 404 });
    const who = this.auth(req);
    const denied = this.deny(who);
    if (denied) return denied;

    let body: Record<string, unknown>;
    try { body = (await req.json()) as Record<string, unknown>; }
    catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    try {
      const context = this.context(req, who);
      validateVersion(context.requestedVersion, e.card as never, "JSONRPC");
      const out = await e.rpc.handle(body, context);
      if (out && typeof (out as AsyncGenerator)[Symbol.asyncIterator] === "function") {
        const gen = out as AsyncGenerator<unknown>;
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          async pull(ctrl) {
            try {
              const { value, done } = await gen.next();
              if (done) return ctrl.close();
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify(value)}\n\n`));
            } catch (err) {
              ctrl.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(err) })}\n\n`));
              ctrl.close();
            }
          },
          cancel() { void gen.return?.(undefined); },
        });
        return new Response(stream, { headers: SSE_HEADERS });
      }
      return Response.json(out);
    } catch (err) {
      return Response.json({ jsonrpc: "2.0", id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(err) });
    }
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default definePlugin({
  kind: "transport", name: "a2a", configSchema: a2aConfigSchema,
  create: (ctx, cfg) => new A2ATransport(cfg, ctx.log, ctx.projectDir),
});
