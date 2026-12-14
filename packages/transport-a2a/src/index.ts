// A2A v1.0 transport (docs §9, §20): serves the instance as one A2A agent (one Agent Card, at the root; each inbound
// conversation is a channel whose profile core picks like a chat's), and reaches other A2A agents as `a2a:<name>`:
// configured ones, and ones found by themselves (this machine, the LAN over mDNS, callers) — docs §20.5.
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
import { DEFAULT_TRUSTED_PROXIES, clientAddress, definePlugin, isLoopbackAddr, resolveSecret, trustedProxiesIssue, trustedProxyMatcher, type A2ACardInfo, type A2APeer, type DiscoveredAgent, type Logger, type RemoteAgent, type RemoteDirectory, type SecretRef, type Transport, type TransportApi } from "@uniqlaw/core";
import { cardKey, keyExtension, loadAgentKey, looksSigned, signCall, verifyCall, type AgentKey, type CallerClaims } from "./agent-key.ts";
import { candidateUrls, startLan, type Lan, type LanService } from "./lan.ts";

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
  /** Removed: a profile whose provider can't enforce A2A's rules answers when those rules aren't `strict`
   *  (.uniqlaw/permissions.json, docs §10.5). */
  unsafeProviders: z.unknown().optional().refine((v) => v === undefined, { message: "a2a.unsafeProviders was removed: drop \"strict\" from the A2A rules in .uniqlaw/permissions.json instead (docs §10.5)" }),
  /** Who may call this agent (docs §20.5). UniQlaw agents sign each call with their own key; other A2A clients don't. */
  auth: z.object({
    /** Callers that sign with an agent key. approve: a caller seen for the first time is recorded and answered "not
     *  accepted" (A2A `rejected`) until the operator allows it (`/a2a allow <id>`, `uniqlaw a2a allow`, the console);
     *  the operators are told once. open: accepted. */
    signed: z.enum(["approve", "open"]).default("approve"),
    /** Callers without a signature. open: accepted as "anonymous" (all of them the same caller) when they are on this
     *  machine, refused otherwise; reject; token: only with one of bearerTokens. Default: token when bearerTokens are
     *  set, else open when serving on loopback, else reject (open is refused beyond loopback). */
    unsigned: z.enum(["open", "reject", "token"]).optional(),
    /** Signed callers on this machine are accepted without asking. Through the hub or a trusted proxy, the caller is
     *  the address it reports (trustedProxies). */
    trustLocal: z.boolean().default(true),
    /** Which accepted callers count as trusted: their conversations match `a2a-trusted` scopes in permissions.json (and
     *  `a2a` ones), so the operator can give them more than a stranger gets. token: a configured bearer token;
     *  local: a caller on this machine (anonymous or an allowed key); operator: a key the operator allowed. `[]`: no
     *  caller is trusted. */
    trustedBy: z.array(z.enum(["token", "local", "operator"])).default(["token", "local", "operator"]),
    /** Bearer tokens for unsigned callers; the caller is identified as `token#<index>` (or the entry's name). Names are
     *  the caller's identity (and the `a2a:<name>` binding key), so they must be unique and must not look like a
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
  /** Finding other A2A agents by themselves: UniQlaw instances on this machine (local), A2A agents on the LAN over
   *  mDNS / DNS-SD `_a2a._tcp` (lan), and announcing this one there (advertise: needs serve on a non-loopback host). */
  discovery: z.object({
    local: z.boolean().default(true),
    lan: z.boolean().default(true),
    advertise: z.boolean().default(false),
  }).prefault({}),
  /** Agents never reached, whoever finds or names them: "local" (instances on this machine), a URL prefix
   *  ("https://agents.example.com/team"), a host ("example.com", "*.example.com"), an agent key fingerprint, or "*". */
  deny: z.array(z.string()).default([]),
  remotes: z.record(z.string(), z.object({
    url: z.string().url(), bearer: secretRef.optional(), description: z.string().optional(),
    /** Transport preference when the remote card offers several (default: the card's own order). */
    preferredTransports: z.array(z.enum(["JSONRPC", "HTTP+JSON", "GRPC"])).optional(),
  })).prefault({}),
  /** Reverse proxies (and `uniqlaw hub`) whose Forwarded / X-Forwarded-For / X-Real-IP headers name the caller:
   *  "loopback", an address or a CIDR. From anyone else those headers are ignored. A trusted proxy that sends none of
   *  them is taken as the caller: one on loopback must send them, or everyone it forwards counts as this machine. */
  trustedProxies: z.array(z.string()).default(["loopback"]).superRefine((l, ctx) => { const m = trustedProxiesIssue(l); if (m) ctx.addIssue({ code: "custom", message: m }); }),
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
      message: "a2a.expose was removed: the instance is one A2A agent now. Set a2a.serve: true; the Agent Card is a2a.card {name, description, skills}; the prompt is a2a.prompt / promptFiles; unsafeProvider is a non-strict A2A rule in .uniqlaw/permissions.json; which profile answers is bindings.channels[\"a2a\"] (else bindings.default)" });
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
    private opts: { prompt?: string }) {}

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    this.contexts.set(taskId, contextId);
    const now = () => new Date().toISOString();
    const status = (state: number, msg?: string) => ({ state, message: msg ? agentMessage(msg, contextId, taskId) : undefined, timestamp: now() });
    // A caller the operator has not allowed (or has blocked): answered, never run (docs §20.5).
    const user = ctx.context?.user as { refused?: string; label?: string; trusted?: boolean } | undefined;
    if (user?.refused) {
      bus.publish({ kind: "task", data: { id: taskId, contextId, status: status(STATE.REJECTED, user.refused), artifacts: [], history: [ctx.userMessage], metadata: {} } as never });
      bus.finished();
      return;
    }
    bus.publish({ kind: "task", data: { id: taskId, contextId, status: status(STATE.SUBMITTED), artifacts: [], history: [ctx.userMessage], metadata: {} } as never });
    bus.publish({ kind: "statusUpdate", data: { taskId, contextId, status: status(STATE.WORKING), metadata: {} } as never });

    const meta = { ...(ctx.request.metadata ?? {}), ...(ctx.userMessage.metadata ?? {}) } as Record<string, unknown>;
    const hop = Number(meta["uniqlaw.hop"] ?? 1) || 1;
    // The session key uses `caller` (authenticated identity only); `uniqlaw.from` is caller-claimed, so it is a label.
    const caller = callerOf(ctx.context);
    const trusted = !!user?.trusted;
    const remote = caller !== ANONYMOUS ? (user?.label ? `${user.label} (${caller})` : caller) : `anonymous${meta["uniqlaw.from"] ? `(${String(meta["uniqlaw.from"])})` : ""}`;
    let r: { ok: boolean; text: string };
    try {
      r = await this.api().runInbound({ caller, remote, trusted, contextId, taskId, text: partsText(ctx.userMessage.parts as AnyPart[]), hop,
        ...(this.opts.prompt ? { prompt: this.opts.prompt } : {}) });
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
/** Signs a call to the agent whose key is `aud` (this instance's key; undefined when it has none yet). */
type Signer = (aud: string) => string | undefined;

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
    ...(cardKey(c) ? { key: cardKey(c)! } : {}),
  };
}
type Binding = "JSONRPC" | "HTTP+JSON" | "GRPC";

// ── client side ────────────────────────────────────────────────────────────

class A2ARemote implements RemoteAgent {
  readonly name: string;
  private client?: Promise<Awaited<ReturnType<ClientFactory["createFromAgentCard"]>>>;
  private contexts = new Map<string, string>(); // calling session → contextId (conversation continuity)
  /** The remote's key (from its card): a signed call is addressed to it. */
  private aud?: string;
  /** `refuse(url, key)`: why this agent is not called (a2a.deny, or its key is known to be served elsewhere), checked
   *  again once the card names the agent's key. */
  constructor(private short: string, private cfg: RemoteConfig, private log: Logger, private signer?: Signer, private refuse?: (url: string, key?: string) => string | undefined) {
    this.name = `a2a:${short}`;
  }
  get description() { return this.cfg.description; }
  /** The agent's key fingerprint, once its card has been read. */
  get key() { return this.aud; }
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
      this.aud = cardKey(card as unknown as Record<string, unknown>);
      const refused = this.refuse?.(this.cfg.url, this.aud);
      if (refused) throw new Error(refused);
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

  /** Per-call options: the configured bearer, else a token signed with this instance's key for an agent that has
   *  one (a fresh one per call), as a service parameter (HTTP header / gRPC metadata). */
  private callOptions(signal?: AbortSignal) {
    const token = this.bearer ?? (this.aud && this.signer ? this.signer(this.aud) : undefined);
    return { signal, ...(token ? { serviceParameters: { authorization: `Bearer ${token}` } } : {}) };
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

/** Who a request is from: refused = recorded, answered "not accepted", never run. */
/** `trusted`: the operator vouches for the caller (a configured token, a caller on this machine, an allowed key): its
 *  conversations get the trusted A2A rules (docs §20.8). */
type Who = { ok: false } | { ok: true; name?: string; label?: string; refused?: string; trusted?: boolean };
/** An agent found or remembered (not from settings). */
interface Found { url: string; name: string; description?: string; key?: string; source: "local" | "lan" | "known"; bearer?: Record<string, string> }

const PEERS_KEY = "a2a-peers";
const KNOWN_KEY = "a2a-known";
const KEY_KEY = "a2a-agent-key";
const LOCAL_TTL_MS = 30_000;
/** Callers waiting at once; beyond it a new key is refused without being recorded (keys cost nothing to make), and the
 *  operators are told (at most hourly). A waiting caller is forgotten a day after it first called (asked again then). */
const MAX_PENDING = 20;
const PENDING_TTL_MS = 24 * 3600_000;
/** Callers accepted by a rule (signed "open", trustLocal) kept at most; the least recently seen go first. The
 *  operator's own answers are never dropped. */
const MAX_AUTO_PEERS = 500;
/** lastSeen of a known caller is written at most this often (not on every call). */
const SEEN_WRITE_MS = 10 * 60_000;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";

export class A2ATransport implements Transport {
  private server?: ReturnType<typeof Bun.serve>;
  private grpc?: { port: number; stop: () => void };
  private lan?: Lan;
  private api?: TransportApi;
  private served?: Served;
  private key?: AgentKey;
  private tokens: { name: string; token: string }[] = [];
  private unsigned: "open" | "reject" | "token" = "open";
  /** a2a.remotes, by name. */
  private remotes: A2ARemote[];
  /** Found on this machine / the LAN, by URL. */
  private local = new Map<string, Found>();
  private lanFound = new Map<string, Found>(); // by service name
  private localAt = 0;
  private localRefresh?: Promise<void>;
  /** One remote object per URL, and the name it got (stable while the process runs). */
  private byUrl = new Map<string, A2ARemote>();
  constructor(private cfg: A2AConfig, private log: Logger, private projectDir = process.cwd(), private fetcher: typeof fetch = fetch) {
    this.remotes = Object.entries(cfg.remotes).map(([n, r]) => new A2ARemote(n, r, log.child(`remote:${n}`), (aud) => this.sign(aud), (url, key) => this.refusal(url, key)));
  }

  get port() { return this.server?.port; }
  get grpcPort() { return this.grpc?.port; }
  /** This instance's key fingerprint (its A2A identity). */
  get keyId() { return this.key?.fp; }
  /** Actual listening ports, published by the daemon in runtime.json. */
  ports(): Record<string, number> {
    const out: Record<string, number> = {};
    if (this.server?.port) out.a2a = this.server.port;
    if (this.grpc?.port) out["a2a-grpc"] = this.grpc.port;
    return out;
  }
  hosts(): Record<string, string> {
    const h = this.cfg.host;
    if (isLoopback(h)) return {};
    return { ...(this.server?.port ? { a2a: h } : {}), ...(this.grpc?.port ? { "a2a-grpc": h } : {}) };
  }
  endpoints(): string[] {
    if (!this.server?.port) return [];
    return [...new Set([this.baseUrl, `http://${this.cfg.host}:${this.server.port}`])];
  }
  get baseUrl() { return this.cfg.publicUrl?.replace(/\/$/, "") ?? `http://${this.cfg.host}:${this.server?.port}`; }
  /** Where others can reach this agent, if that is known (a wildcard host is not an address). */
  private get reachableUrl(): string | undefined {
    if (!this.served) return undefined;
    if (this.cfg.publicUrl) return this.baseUrl;
    return ["0.0.0.0", "::", ""].includes(this.cfg.host) ? undefined : this.baseUrl;
  }

  private sign(aud: string): string | undefined {
    if (!this.key) return undefined;
    const url = this.reachableUrl;
    return signCall(this.key, aud, { name: this.cardIdentity().name, ...(url ? { url } : {}) });
  }

  // ── peers: callers by key ──

  private loadPeers(): Record<string, A2APeer> { try { return JSON.parse(this.api?.kv?.get(PEERS_KEY) ?? "{}") as Record<string, A2APeer>; } catch { return {}; } }
  private savePeers(p: Record<string, A2APeer>) { this.api?.kv?.set(PEERS_KEY, JSON.stringify(p)); }

  private fullToldAt = 0;

  /** A signed caller: recorded; its status says whether it is answered. */
  private peerSeen(c: CallerClaims, local: boolean): A2APeer {
    const all = this.loadPeers();
    const now = Date.now();
    let changed = false;
    for (const [id, x] of Object.entries(all)) {
      if (x.status === "pending" && now - x.firstSeen > PENDING_TTL_MS) { delete all[id]; changed = true; }
    }
    let p = all[c.fp];
    const fresh = !p;
    const autoAllow = this.cfg.auth.signed === "open" || (local && this.cfg.auth.trustLocal);
    if (fresh && !autoAllow && Object.values(all).filter((x) => x.status === "pending").length >= MAX_PENDING) {
      if (changed) this.savePeers(all);
      this.log.warn("a2a: too many callers waiting to be allowed; a new one is refused unrecorded", { id: c.fp, name: c.name });
      if (now - this.fullToldAt > 3600_000) {
        this.fullToldAt = now;
        void this.api?.notify?.(`🔗 A2A: ${MAX_PENDING} callers are waiting to be allowed, so new ones are refused without being listed (each waits a day at most). Review them: /a2a`)
          .catch((e) => this.log.warn("a2a: notify failed", { e: String(e) }));
      }
      return { id: c.fp, name: c.name, status: "pending", firstSeen: now, lastSeen: now };
    }
    p ??= { id: c.fp, name: c.name, status: "pending", firstSeen: now, lastSeen: now };
    if (fresh || p.name !== c.name || (c.url && p.url !== c.url) || now - p.lastSeen > SEEN_WRITE_MS) changed = true;
    p.name = c.name; p.lastSeen = now;
    if (c.url) p.url = c.url;
    if (p.status === "pending") {
      if (this.cfg.auth.signed === "open") { p.status = "allowed"; p.by = "open"; changed = true; }
      else if (local && this.cfg.auth.trustLocal) { p.status = "allowed"; p.by = "local"; changed = true; }
    }
    all[c.fp] = p;
    if (fresh && p.by !== "operator") {
      const auto = Object.values(all).filter((x) => x.status === "allowed" && x.by !== "operator").sort((a, b) => a.lastSeen - b.lastSeen);
      for (const x of auto.slice(0, Math.max(0, auto.length - MAX_AUTO_PEERS))) delete all[x.id];
    }
    if (changed) this.savePeers(all);
    if (fresh && p.status === "pending") {
      this.log.info("a2a: new caller waiting to be allowed", { id: p.id, name: p.name, url: p.url });
      void this.api?.notify?.(`🔗 A2A: "${p.name}" (${p.id}${p.url ? `, ${p.url}` : ""}) wants to talk to this agent. It is told "not accepted" until you answer.\nAllow: /a2a allow ${p.id} · Block: /a2a block ${p.id}`)
        .catch((e) => this.log.warn("a2a: notify failed", { e: String(e) }));
    }
    return p;
  }

  private setPeer(id: string, status: "allowed" | "blocked" | "forget"): A2APeer | undefined {
    const all = this.loadPeers();
    const p = all[id];
    if (!p) return undefined;
    if (status === "forget") delete all[id];
    else { p.status = status; p.by = "operator"; }
    this.savePeers(all);
    return p;
  }

  // ── who calls ──

  /** Is the caller on this machine? `peer` is the connection's address; behind a trusted proxy (the hub too) the
   *  caller is the address it reports. */
  private isLocal(peer: string | undefined, header: (name: string) => string | null | undefined) {
    this.trusted ??= trustedProxyMatcher(this.cfg.trustedProxies ?? DEFAULT_TRUSTED_PROXIES);
    return isLoopbackAddr(clientAddress(peer, header, this.trusted));
  }
  private trusted?: (addr: string | undefined) => boolean;

  private authenticate(authorization: string | null | undefined, local: boolean): Who {
    const tok = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (tok && this.key && looksSigned(tok)) {
      let c: CallerClaims;
      try { c = verifyCall(tok, this.key.fp); } catch (e) {
        this.log.debug?.("a2a: signed call refused", { e: e instanceof Error ? e.message : String(e) });
        return { ok: false };
      }
      const p = this.peerSeen(c, local);
      const name = `key.${c.fp}`;
      if (p.status === "allowed") return { ok: true, name, label: c.name, ...((p.by === "local" || p.by === "operator") && this.cfg.auth.trustedBy.includes(p.by) ? { trusted: true } : {}) };
      if (p.status === "blocked") return { ok: true, name, label: c.name, refused: "This agent does not accept calls from you." };
      return { ok: true, name, label: c.name, refused: `Not accepted yet: the operator of this agent has not allowed "${c.name}" (${c.fp}) to talk to it. Try again later.` };
    }
    // Unsigned: `reject` refuses every one, static tokens included; `token` needs one of them; `open` takes anyone
    // (a token, if presented, must still be right: it names the caller).
    if (this.unsigned === "reject") return { ok: false };
    if (tok && this.tokens.length) {
      const hit = this.tokens.find((t) => timingSafeEqual(t.token, tok));
      return hit ? { ok: true, name: hit.name, ...(this.cfg.auth.trustedBy.includes("token") ? { trusted: true } : {}) } : { ok: false };
    }
    // open: callers on this machine only, whatever host is bound (a proxy or the hub may front a loopback one).
    return this.unsigned === "open" && local ? { ok: true, ...(this.cfg.auth.trustedBy.includes("local") ? { trusted: true } : {}) } : { ok: false };
  }

  // ── agents reachable from here ──

  /** Why an agent is not called: a2a.deny names it, or its card claims a key known to be served elsewhere. */
  private refusal(url: string, key?: string): string | undefined {
    if (this.denied(url, key)) return `a2a.deny names this agent (${key ?? url})`;
    const elsewhere = this.pinnedElsewhere(key, url);
    return elsewhere ? `the Agent Card at ${baseOf(url)} claims the key of the agent at ${elsewhere} (${key}): not called` : undefined;
  }

  /** a2a.deny for an agent. */
  private denied(url: string, key?: string): boolean {
    const base = baseOf(url);
    let host = "";
    try { host = new URL(base).hostname.toLowerCase(); } catch { return true; }
    const here = originOf(base);
    const local = (this.api?.localA2A?.() ?? []).some((p) => originOf(p.url) === here);
    return this.cfg.deny.some((e) => {
      if (e === "*") return true;
      if (e === "local") return local;
      if (/^[0-9a-f]{16}$/i.test(e)) return key === e.toLowerCase();
      if (/^https?:\/\//i.test(e)) { const n = originOf(e); return here === n || here.startsWith(`${n}/`); }
      const h = e.toLowerCase();
      return h.startsWith("*.") ? host.endsWith(h.slice(1)) : host === h;
    });
  }

  private loadKnown(): Found[] { try { return JSON.parse(this.api?.kv?.get(KNOWN_KEY) ?? "[]") as Found[]; } catch { return []; } }
  private saveKnown(list: Found[]) { this.api?.kv?.set(KNOWN_KEY, JSON.stringify(list.map(({ url, name, description, key, bearer }) => ({ url, name, description, key, bearer, source: "known" })))); }

  /** Instances on this machine: their cards, read again when older than LOCAL_TTL_MS (in the background). */
  private refreshLocal(force = false): Promise<void> {
    if (!this.cfg.discovery.local) return Promise.resolve();
    if (!force && Date.now() - this.localAt < LOCAL_TTL_MS) return Promise.resolve();
    this.localRefresh ??= (async () => {
      const peers = this.api?.localA2A?.() ?? [];
      const next = new Map<string, Found>();
      await Promise.all(peers.map(async (p) => {
        try {
          const c = await readAgentCard(p.url, this.fetcher);
          if (c.key && c.key === this.key?.fp) return;
          next.set(originOf(p.url), { url: p.url, name: c.name, description: c.description, ...(c.key ? { key: c.key } : {}), source: "local" });
        } catch { /* not answering: not listed */ }
      }));
      this.local = next;
      this.localAt = Date.now();
    })().finally(() => { this.localRefresh = undefined; });
    return this.localRefresh;
  }

  private async onLanFound(s: LanService) {
    if (s.fp && s.fp === this.key?.fp) return;
    for (const url of candidateUrls(s)) {
      try {
        const c = await readAgentCard(url, this.fetcher);
        if (s.fp && c.key !== s.fp) continue; // another agent answers there
        if (c.key && c.key === this.key?.fp) return;
        this.lanFound.set(s.name, { url, name: c.name, description: c.description, ...(c.key ? { key: c.key } : {}), source: "lan" });
        this.log.info("a2a: found on the LAN", { name: c.name, url });
        return;
      } catch { /* try the next address */ }
    }
  }

  /** Where each key is known to be served, from sources other than the LAN: settings remotes (once their card was
   *  read), agents remembered with a2a_connect, and allowed callers (who proved the key and said where they are). A
   *  card proves nothing about its key (anyone can copy a public key into theirs): an agent found on the LAN whose
   *  key is pinned to another address is not that agent. */
  private pins(known: Found[], callers: Found[]): Map<string, Set<string>> {
    const pins = new Map<string, Set<string>>();
    const pin = (key: string | undefined, url: string) => { if (key) (pins.get(key) ?? pins.set(key, new Set()).get(key)!).add(originOf(url)); };
    for (const r of this.remotes) pin(r.key, r.endpoint);
    for (const f of [...known, ...callers]) pin(f.key, f.url);
    return pins;
  }

  /** Some other address is where this key is known to be served (see pins). */
  private pinnedElsewhere(key: string | undefined, url: string): string | undefined {
    if (!key) return undefined;
    const known = this.loadKnown();
    const at = this.pins(known, this.callersFound()).get(key);
    return at && !at.has(originOf(url)) ? [...at][0] : undefined;
  }

  private callersFound(): Found[] {
    // Allowed callers that said where they are served can be asked back.
    return Object.values(this.loadPeers()).filter((p) => p.status === "allowed" && p.url)
      .map((p): Found => ({ url: p.url!, name: p.name, key: p.id, source: "known" }));
  }

  private toldConflict = new Set<string>();

  /** Everything found or remembered, one entry per agent (by key, else URL), this machine first; denied ones out. */
  private found(): Found[] {
    void this.refreshLocal();
    const known = this.loadKnown();
    const callers = this.callersFound();
    const pins = this.pins(known, callers);
    // On the LAN, a key that is pinned elsewhere, or claimed at two addresses, names no one we can tell apart.
    const lanAt = new Map<string, Set<string>>();
    for (const f of this.lanFound.values()) if (f.key) (lanAt.get(f.key) ?? lanAt.set(f.key, new Set()).get(f.key)!).add(originOf(f.url));
    const lan = [...this.lanFound.values()].filter((f) => {
      if (!f.key) return true;
      const pinned = pins.get(f.key);
      const clash = pinned ? !pinned.has(originOf(f.url)) : lanAt.get(f.key)!.size > 1;
      if (clash && !this.toldConflict.has(`${f.key} ${f.url}`)) {
        this.toldConflict.add(`${f.key} ${f.url}`);
        this.log.warn("a2a: an agent on the LAN claims a key that is served elsewhere: not listed", { key: f.key, url: f.url, ...(pinned ? { knownAt: [...pinned] } : {}) });
      }
      return !clash;
    });
    const out: Found[] = [];
    const seen = new Set<string>();
    for (const f of [...this.local.values(), ...known, ...callers, ...lan]) {
      const id = f.key ?? originOf(f.url);
      if (seen.has(id) || seen.has(originOf(f.url)) || this.denied(f.url, f.key)) continue;
      seen.add(id); seen.add(originOf(f.url));
      // Found again at the address a2a_connect remembered it at, with a token: keep that token (never for a match
      // by key alone: the key in a card proves nothing).
      const saved = f.bearer ? undefined : known.find((k) => k.bearer && originOf(k.url) === originOf(f.url));
      out.push(saved ? { ...f, bearer: saved.bearer } : f);
    }
    return out;
  }

  /** The remote object for a found agent: one per URL, named from its card (`-2`… on a clash). */
  private remoteFor(f: Found): A2ARemote {
    const at = originOf(f.url);
    let r = this.byUrl.get(at);
    if (r) return r;
    const taken = new Set([...this.remotes.map((x) => x.name), ...[...this.byUrl.values()].map((x) => x.name)]);
    let n = slug(f.name);
    for (let i = 2; taken.has(`a2a:${n}`); i++) n = `${slug(f.name)}-${i}`;
    r = new A2ARemote(n, { url: f.url, ...(f.description ? { description: f.description } : {}), ...(f.bearer ? { bearer: f.bearer as RemoteConfig["bearer"] } : {}) },
      this.log.child(`remote:${n}`), (aud) => this.sign(aud), (url, key) => this.refusal(url, key));
    this.byUrl.set(at, r);
    return r;
  }

  remoteAgents(): RemoteAgent[] {
    const configured = this.remotes.filter((r) => !this.denied(r.endpoint, r.key));
    const urls = new Set(configured.map((r) => originOf(r.endpoint)));
    return [...configured, ...this.found().filter((f) => !urls.has(originOf(f.url))).map((f) => this.remoteFor(f))];
  }

  directory(): RemoteDirectory {
    const self = this;
    const describe = (): DiscoveredAgent[] => {
      const configured = this.remotes.filter((r) => !this.denied(r.endpoint, r.key));
      const urls = new Set(configured.map((r) => originOf(r.endpoint)));
      return [
        ...configured.map((r): DiscoveredAgent => ({ name: r.name, url: r.endpoint, ...(r.description ? { description: r.description } : {}), source: "settings" })),
        ...this.found().filter((f) => !urls.has(originOf(f.url))).map((f): DiscoveredAgent => ({ name: this.remoteFor(f).name, url: f.url,
          ...(f.description ? { description: f.description } : {}), source: f.source, ...(f.key ? { key: f.key } : {}) })),
      ];
    };
    return {
      agents: () => this.remoteAgents(),
      async list(refresh) { if (refresh) await self.refreshLocal(true); return describe(); },
      card: (url) => readAgentCard(url, this.fetcher),
      async connect({ url, name, bearer }) {
        const base = baseOf(url);
        const card = await readAgentCard(base, self.fetcher);
        if (self.denied(base, card.key)) throw new Error(`a2a.deny names ${base}`);
        if (card.key && card.key === self.key?.fp) throw new Error("that is this agent");
        const elsewhere = self.pinnedElsewhere(card.key, base);
        if (elsewhere) throw new Error(`the Agent Card at ${base} claims the key of the agent at ${elsewhere} (${card.key}): not connected`);
        const known = self.loadKnown().filter((k) => originOf(k.url) !== originOf(base));
        const f: Found = { url: base, name: name ?? card.name, description: card.description, ...(card.key ? { key: card.key } : {}), source: "known", ...(bearer ? { bearer } : {}) };
        self.saveKnown([...known, f]);
        self.byUrl.delete(originOf(base)); // a new bearer or name takes effect
        const configured = self.remotes.find((r) => originOf(r.endpoint) === originOf(base));
        return configured ?? self.remoteFor(f);
      },
      disconnect(full) {
        const r = [...self.byUrl.values()].find((x) => x.name === full);
        if (!r) return false;
        const at = originOf(r.endpoint);
        const known = self.loadKnown();
        if (!known.some((k) => originOf(k.url) === at)) return false;
        self.saveKnown(known.filter((k) => originOf(k.url) !== at));
        self.byUrl.delete(at);
        return true;
      },
      peers: () => Object.values(this.loadPeers()).sort((a, b) => b.lastSeen - a.lastSeen),
      setPeer: (id, status) => this.setPeer(id, status),
    };
  }

  async start(api: TransportApi) {
    this.api = api;
    this.key = loadAgentKey(() => api.kv?.get(KEY_KEY), (v) => api.kv?.set(KEY_KEY, v));
    this.tokens = await Promise.all(this.cfg.auth.bearerTokens.map(async (t, i) =>
      "token" in t ? { name: t.name, token: await resolveSecret(t.token as SecretRef) }
        : { name: `token#${i}`, token: await resolveSecret(t as SecretRef) }));
    this.unsigned = this.cfg.auth.unsigned ?? (this.tokens.length ? "token" : isLoopback(this.cfg.host) ? "open" : "reject");
    if (this.cfg.discovery.lan) {
      this.lan = await startLan({ browse: true, onFound: (s) => void this.onLanFound(s), onLost: (s) => this.lanFound.delete(s.name), log: this.log });
    }
    void this.refreshLocal(true);
    if (!this.cfg.serve) {
      this.log.info("a2a: not serving (a2a.serve is off)", { remotes: this.remotes.map((r) => r.name) });
      return;
    }
    if (this.unsigned === "open" && !isLoopback(this.cfg.host)) {
      throw new Error("a2a: auth.unsigned \"open\" is refused on a non-loopback host (anyone on the network could call): use \"reject\" or \"token\"");
    }
    if (this.unsigned === "token" && !this.tokens.length) throw new Error("a2a: auth.unsigned \"token\" needs auth.bearerTokens");
    const known = new Map(api.profiles().map((p) => [p.name, p]));
    // The profiles a new conversation starts on (bindings): refuse to start on one that would fail every request.
    for (const caller of [...new Set(["anonymous", ...this.tokens.map((t) => t.name)])]) {
      const name = api.inboundProfile(caller);
      const p = known.get(name);
      if (!p) throw new Error(`a2a: inbound conversations${caller === "anonymous" ? "" : ` from "${caller}"`} are bound to unknown profile "${name}"`);
      const gaps = api.inboundStrictGaps?.(caller) ?? [];
      if (gaps.length) {
        throw new Error(`a2a: inbound conversations${caller === "anonymous" ? "" : ` from "${caller}"`} are bound to profile "${name}", whose provider "${p.provider}" can't enforce their strict permission rules (${gaps.join(", ")}); bind them to another profile with bindings.channels["a2a"], or drop "strict" from those rules in .uniqlaw/permissions.json to accept the risk`);
      }
    }
    if (this.unsigned === "open") {
      this.log.warn("a2a: unsigned callers on this machine are accepted (auth.unsigned \"open\"): every local process without a key is the same caller \"anonymous\"", { host: this.cfg.host });
    }

    this.server = Bun.serve({ hostname: this.cfg.host, port: this.cfg.port, idleTimeout: 255, fetch: (req, server) => this.handle(req, server.requestIP(req)?.address) });
    let grpcHandler: DefaultRequestHandler | undefined;
    if (this.cfg.transports.includes("GRPC")) {
      this.grpc = await startGrpcServer({ host: this.cfg.host, port: this.cfg.grpcPort, handler: () => grpcHandler!,
        auth: { check: (a, peer, header) => this.authenticate(a, this.isLocal(peer, header)) } });
    }
    // A token is asked for unless unsigned callers are let in: a UniQlaw agent's own signed one, or a configured one.
    const asks = this.unsigned !== "open";
    const card: Record<string, unknown> = {
      ...this.cardIdentity(), version: "1.0.0", provider: { organization: "UniQlaw", url: "" },
      supportedInterfaces: this.cfg.transports.map((b) => this.interfaceFor(b)),
      capabilities: { streaming: true, pushNotifications: false, extensions: [keyExtension(this.key)], extendedAgentCard: false },
      securitySchemes: asks ? { bearer: { scheme: { $case: "httpAuthSecurityScheme", value: { description: "A UniQlaw agent's signed token (agent-key extension), or a token from the operator", scheme: "Bearer", bearerFormat: "" } } } } : {},
      securityRequirements: asks ? [{ schemes: { bearer: { list: [] } } }] : [],
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
      skills: this.cfg.card.skills.map((s) => ({ ...s, inputModes: ["text/plain"], outputModes: ["text/plain"], securityRequirements: [] })),
      signatures: [],
    };
    // Tasks are stored per caller: GetTask / CancelTask / SubscribeToTask (and continuing a task by id) from another
    // caller find nothing, so they answer "task not found" and task ids don't leak.
    const prompt = [this.cfg.prompt ?? "", ...this.cfg.promptFiles.map((f) => readFileSync(resolve(this.projectDir, f), "utf8"))].map((t) => t.trim()).filter(Boolean).join("\n\n");
    const handler = new DefaultRequestHandler(card as never, new InMemoryTaskStore(callerOf), new UniqlawExecutor(() => this.api!, this.log.child("inbound"),
      { ...(prompt ? { prompt } : {}) }));
    this.served = { card, handler, rpc: new JsonRpcTransportHandler(handler) };
    grpcHandler = handler;
    if (this.cfg.discovery.advertise) {
      if (isLoopback(this.cfg.host)) this.log.warn("a2a: discovery.advertise is on but a2a.host is loopback: nothing on the LAN could reach it; not advertised");
      else {
        this.lan?.stop();
        this.lan = await startLan({ browse: this.cfg.discovery.lan, advertise: { name: this.cardIdentity().name, port: this.server.port!, fp: this.key.fp },
          onFound: (s) => void this.onLanFound(s), onLost: (s) => this.lanFound.delete(s.name), log: this.log });
      }
    }
    this.log.info("a2a listening", { url: this.baseUrl, key: this.key.fp, grpcPort: this.grpc?.port, transports: this.cfg.transports, unsigned: this.unsigned, signed: this.cfg.auth.signed });
  }

  stop() { this.server?.stop(true); this.grpc?.stop(); this.lan?.stop(); }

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

  private auth(req: Request, addr: string | undefined): Who {
    return this.authenticate(req.headers.get("authorization"), this.isLocal(addr, (h) => req.headers.get(h)));
  }

  /** 401 for missing or invalid credentials; undefined = allowed (or answered as refused by the executor). */
  private deny(who: Who): Response | undefined {
    return who.ok ? undefined : new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }

  private context(req: Request, who: Who) {
    const user = who.ok && who.name ? { isAuthenticated: true, userName: who.name, ...(who.label ? { label: who.label } : {}), ...(who.refused ? { refused: who.refused } : {}), ...(who.trusted ? { trusted: true } : {}) } : who.ok && who.trusted ? { isAuthenticated: false, userName: "", trusted: true } : undefined;
    return defaultServerCallContextBuilder({
      extensions: undefined,
      user: user as never,
      headers: Object.fromEntries(req.headers),
      requestedVersion: req.headers.get(A2A_VERSION_HEADER) ?? undefined,
    });
  }

  private async handle(req: Request, addr?: string): Promise<Response> {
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
      const who = this.auth(req, addr);
      const denied = this.deny(who);
      if (denied) return denied;
      return handleRest(e.handler, e.card, url.pathname.slice("/rest".length) || "/", req, this.context(req, who));
    }
    if (url.pathname !== "/" || req.method !== "POST" || !this.cfg.transports.includes("JSONRPC")) return new Response("not found", { status: 404 });
    const who = this.auth(req, addr);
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
