// One GUI driver's MCP server, kept open between calls (docs §18.5a): started on the first call, closed after a while
// without any, started again when it died. A call is sent at most once: when the driver goes away in the middle, what
// it did is unknown, and only the agent can tell by looking at the screen.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "@uniqlaw/core";

/** The driver went away, or never answered, after it was given an action. */
export class OutcomeUnknown extends Error {}
/** Stopped by a person before it was sent. */
export class NotSent extends Error {}

/** What a driver needs from the daemon's environment to reach the desktop; nothing else is passed on (it may hold secrets). */
const DESKTOP_ENV = ["LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

export const IDLE_CLOSE_MS = 10 * 60_000;
const START_TIMEOUT_MS = 20_000;

export interface ConnectionOptions {
  name: string;
  command: () => Promise<string[]>;
  env?: Record<string, string>;
  log: Logger;
  idleMs?: number;
  /** Has the place the driver runs in ready, before each start of it. */
  before?: (signal: AbortSignal) => Promise<void>;
}

export class DriverConnection {
  private client?: Client;
  private starting?: Promise<Client>;
  private idle?: ReturnType<typeof setTimeout>;
  private active = 0;
  private closed = false;
  private quit = new AbortController();
  /** The process that is being started. */
  private pending?: StdioClientTransport;

  constructor(private o: ConnectionOptions) {}

  /** The running server's process id (undefined: not running). */
  get pid(): number | undefined { return (this.client?.transport as StdioClientTransport | undefined)?.pid ?? undefined; }

  private open(): Promise<Client> {
    if (this.closed) return Promise.reject(new Error(`${this.o.name} is shut down`));
    if (this.client) return Promise.resolve(this.client);
    return this.starting ??= this.start().finally(() => { this.starting = undefined; });
  }

  private async start(): Promise<Client> {
    await this.o.before?.(this.quit.signal);
    const env: Record<string, string> = getDefaultEnvironment();
    for (const k of DESKTOP_ENV) if (process.env[k]) env[k] = process.env[k]!;
    const line = await this.o.command();
    const [command, ...args] = line;
    const transport = this.pending = new StdioClientTransport({ command: command!, args, env: { ...env, ...this.o.env }, stderr: "pipe" });
    let tail = "";
    transport.stderr?.on("data", (d: Buffer) => { tail = (tail + d.toString()).slice(-1000); });
    const client = new Client({ name: "uniqlaw", version: "0.1.0" });
    client.onclose = () => {
      if (this.client !== client) return;
      this.client = undefined;
      clearTimeout(this.idle);
      if (!this.closed) this.o.log.warn("driver stopped; it is started again for the next call", { driver: this.o.name, stderr: tail.trim().slice(-300) });
    };
    try { await client.connect(transport, { timeout: START_TIMEOUT_MS }); } catch (e) {
      await client.close().catch(() => undefined);
      throw new Error(`${this.o.name} could not be started (${line.join(" ")}): ${e instanceof Error ? e.message : String(e)}${tail.trim() ? `: ${tail.trim().slice(-300)}` : ""}`);
    } finally { this.pending = undefined; }
    if (this.closed) { await client.close().catch(() => undefined); throw new Error(`${this.o.name} is shut down`); }
    this.client = client;
    this.o.log.info("driver started", { driver: this.o.name, version: client.getServerVersion()?.version, pid: transport.pid });
    return client;
  }

  /** Run one request on the open connection; the idle clock stands still meanwhile. */
  private async use<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    this.active++;
    clearTimeout(this.idle);
    try { return await fn(await this.open()); } finally {
      if (--this.active === 0 && this.client) {
        this.idle = setTimeout(() => void this.drop(), this.o.idleMs ?? IDLE_CLOSE_MS);
        this.idle.unref?.();
      }
    }
  }

  private async drop() {
    const c = this.client;
    this.client = undefined;
    clearTimeout(this.idle);
    await c?.close().catch(() => undefined);
  }

  /** Stop at once, whatever it is doing. */
  interrupt() {
    void this.pending?.close().catch(() => undefined);
    const pid = this.pid;
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    void this.drop();
  }

  listTools(): Promise<Tool[]> {
    return this.use(async (c) => {
      const out: Tool[] = [];
      let cursor: string | undefined;
      do {
        const r = await c.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ListToolsResultSchema, { timeout: START_TIMEOUT_MS });
        out.push(...r.tools);
        cursor = r.nextCursor;
      } while (cursor);
      return out;
    });
  }

  /** (A plain request, not Client.callTool: that one throws when a result doesn't fit the tool's output schema, after
   *  the action was done.) Starting the driver can take a while: once `signal` is aborted, nothing is sent. */
  call(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<CallToolResult> {
    const notSent = () => new NotSent(`${this.o.name} was stopped before ${name} was sent`);
    return this.use(async (c) => {
      if (signal?.aborted) throw notSent();
      try {
        return await c.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { timeout: timeoutMs });
      } catch (e) {
        const code = e instanceof McpError ? e.code : undefined;
        // A server that still works on this call must not get the next one on top of it.
        if (code === ErrorCode.RequestTimeout) await this.drop();
        if (code === ErrorCode.RequestTimeout || code === ErrorCode.ConnectionClosed || !(e instanceof McpError)) {
          throw new OutcomeUnknown(`${this.o.name} ${code === ErrorCode.RequestTimeout ? "did not answer" : "stopped"} during ${name}: it may or may not have happened. It was not repeated; read the screen before going on.`);
        }
        throw e;
      }
    }).catch((e) => { throw signal?.aborted && !(e instanceof OutcomeUnknown) ? notSent() : e; });
  }

  async close() { this.closed = true; this.quit.abort(); await this.starting?.catch(() => undefined); await this.drop(); }
}
