// The node's own control API (docs §18.6d), as the desktop app uses it: status, Connect / Disconnect, the kill
// switch, approvals asked at this computer, and the chat with the main agent (relayed over the node link). The app
// is a non-browser loopback caller, like the CLI, so it is trusted without a token unless web.token is set.
import { resolveSecret, type SecretRef } from "@uniqlaw/core";
import { isAlive, loadSettings, readRuntime } from "@uniqlaw/daemon";

export interface NodeWorker { name: string; profile: string; cwd: string; state: string; heldBy?: string }
export interface NodeApproval { id: string; title: string; body?: string; options: string[]; createdAt: number }
/** Pairing this computer from the app (first run). */
export type PairingState =
  | { state: "idle" } | { state: "waiting"; main: string; name: string; code: string; expiresAt?: number }
  | { state: "failed"; error: string } | { state: "paired"; computer: string };
export interface NodeStatus {
  main: string; computer?: string; linked: boolean; access: "connected" | "disconnected";
  workers: NodeWorker[]; approvals: NodeApproval[];
  /** The main agent (once the link has been up): name, emoji, and the avatar's hash when it has one. */
  identity?: { name: string; emoji?: string; avatar?: string };
  /** false: not paired yet (`pairing` says how far); the rest is empty then. */
  paired?: boolean; pairing?: PairingState;
}
export interface ChatEntry { id: number; kind: string; text: string; at: number; meta?: Record<string, unknown> }
export interface ChatChoice { id: string; title: string; body?: string; options: string[]; expiresAt?: number }
/** A live event from the node's /api/events (only the chat session's are used). */
export type LiveEvent = { type: string; channelKey?: string; [k: string]: unknown };

export class NodeClient {
  constructor(readonly base: string, private readonly token?: string, private readonly fetchImpl: typeof fetch = fetch) {}

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = this.token ? { authorization: `Bearer ${this.token}` } : {};
    const res = await this.fetchImpl(`${this.base}${path}`, body === undefined ? { headers } : {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as { ok?: boolean; error?: string };
    if (!j.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    return j as T;
  }

  async status(): Promise<NodeStatus> {
    const s = await this.call<NodeStatus>("/api/node");
    return s.paired === false ? { main: "", linked: false, access: "connected", workers: [], approvals: [], paired: false, pairing: s.pairing ?? { state: "idle" } } : s;
  }
  pair(main: string, name?: string) { return this.call<{ pairing: PairingState }>("/api/node", { action: "pair", main, ...(name ? { name } : {}) }); }
  cancelPair() { return this.call<{ pairing: PairingState }>("/api/node", { action: "cancel-pair" }); }
  setAccess(action: "connect" | "disconnect") { return this.call<NodeStatus>("/api/node", { action }); }
  kill() { return this.call<NodeStatus>("/api/node", { action: "kill" }); }
  answer(id: string, choice: number) { return this.call<{ ok: true }>("/api/node", { action: "answer", id, choice }); }
  /** The main agent's avatar, or undefined when it has none. */
  async avatar(): Promise<{ type: string; body: Uint8Array } | undefined> {
    const res = await this.fetchImpl(`${this.base}/api/node/identity/avatar`, this.token ? { headers: { authorization: `Bearer ${this.token}` } } : {});
    if (!res.ok) return undefined;
    return { type: res.headers.get("content-type") ?? "image/png", body: new Uint8Array(await res.arrayBuffer()) };
  }
  chatHistory(after = 0) { return this.call<{ key: string; entries: ChatEntry[]; choices: ChatChoice[] }>(`/api/node/chat?after=${after}`); }
  chatSend(text: string) { return this.call<{ key: string }>("/api/node/chat", { text }); }
  chatChoice(id: string, index: number) { return this.call<{ ok: boolean }>("/api/node/chat/choice", { id, index }); }

  /** Follow /api/events until the signal aborts; reconnects after a drop. */
  async events(on: (ev: LiveEvent) => void, signal: AbortSignal, retryMs = 2000): Promise<void> {
    while (!signal.aborted) {
      try {
        const res = await this.fetchImpl(`${this.base}/api/events`, { headers: { accept: "text/event-stream", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let cut: number;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, cut); buf = buf.slice(cut + 2);
            const data = frame.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
            if (!data) continue;
            try { const ev = JSON.parse(data) as LiveEvent; if (ev && typeof ev.type === "string") on(ev); } catch { /* not JSON */ }
          }
        }
      } catch { /* dropped: retry */ }
      if (signal.aborted) return;
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}

/** The node daemon of a project: its loopback API and, when web.token is set, the token (like the CLI). */
export async function locateNode(projectDir: string): Promise<NodeClient> {
  const rt = readRuntime(projectDir);
  if (!rt || !isAlive(rt.pid)) throw new Error(`no UniQlaw daemon is running for ${projectDir} (start it: \`uniqlaw start\`)`);
  if (!rt.webPort) throw new Error("the daemon has its HTTP API off (web.enabled=false); the desktop app needs it");
  const ref = loadSettings(projectDir).web.token;
  return new NodeClient(`http://127.0.0.1:${rt.webPort}`, ref ? await resolveSecret(ref as SecretRef) : undefined);
}
