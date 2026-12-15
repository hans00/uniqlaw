// Pairing this instance as a computer node (docs §18.1): ask the main daemon for a code, wait until an operator
// approves it there, add it to .uniqlaw/node.json. A computer may be paired with several main daemons (§18.8). Used by `uniqlaw node pair` and by the daemon itself (the desktop
// app's first run: `/api/node` action "pair"), which then starts the link without a restart.
import { hostname } from "node:os";
import { addNodeLink, linkTo, linkUrl, type NodeLinkConfig } from "./node-uplink.ts";

export const prettyCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

export interface PairingRequest { main: string; name: string; allowInsecure: boolean; requestId: string; code: string; pollToken: string; expiresAt?: number }

/** Ask the main daemon at `url` for a pairing code (with `stateDir`: refused when this computer is paired with it already). */
export async function requestPairing(url: string, o: { name?: string; allowInsecure?: boolean; stateDir?: string } = {}): Promise<PairingRequest> {
  const main = url.trim().replace(/\/+$/, "");
  linkUrl(main, o.allowInsecure); // refuse plain http to another host before any token exists
  if (o.stateDir && linkTo(o.stateDir, main)) throw new Error(`this computer is already paired with ${main}`);
  const name = (o.name?.trim() || hostname()).slice(0, 64);
  let r: Response;
  try { r = await fetch(`${main}/api/nodes/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }); }
  catch (e) { throw new Error(`can't reach ${main}: ${e instanceof Error ? e.message : String(e)}`); }
  const req = await r.json().catch(() => ({})) as { ok?: boolean; error?: string; hub?: boolean; requestId?: string; code?: string; pollToken?: string; expiresAt?: number };
  if (req.hub) throw new Error(`${main} is a UniQlaw hub, not an instance. Open it in a browser, pick the instance on the Computers page, and pair with the address shown there (${main}/i/<instance>)`);
  if (!req.ok || !req.requestId || !req.code || !req.pollToken) throw new Error(`pairing request refused by ${main}: ${req.error ?? r.status}`);
  return { main, name, allowInsecure: !!o.allowInsecure, requestId: req.requestId, code: req.code, pollToken: req.pollToken, ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}) };
}

/** Wait for the operator's answer; on approval add the link to node.json and return it. */
export async function awaitPairing(stateDir: string, p: PairingRequest, o: { pollMs?: number; signal?: AbortSignal } = {}): Promise<NodeLinkConfig & { computer: string }> {
  for (;;) {
    await Bun.sleep(o.pollMs ?? 2000);
    if (o.signal?.aborted) throw new Error("pairing canceled");
    const res = await (await fetch(`${p.main}/api/nodes/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: p.requestId, pollToken: p.pollToken }) })).json() as
      { status?: string; token?: string; computer?: string; error?: string };
    if (res.status === "pending") continue;
    if (o.signal?.aborted) throw new Error("pairing canceled");
    if (res.status !== "approved" || !res.token) throw new Error(res.status === "denied" ? "the operator denied this computer" : `pairing ${res.status ?? res.error ?? "failed"}`);
    const computer = res.computer ?? p.name;
    return { ...addNodeLink(stateDir, { main: p.main, token: res.token, computer, ...(p.allowInsecure ? { allowInsecure: true } : {}) }), computer };
  }
}

export type PairingState =
  | { state: "idle" }
  | { state: "waiting"; main: string; name: string; code: string; expiresAt?: number }
  | { state: "failed"; error: string }
  | { state: "paired"; computer: string };

/** A pairing run by the daemon (one at a time; one more main daemon each); `onPaired` starts the link. */
export class NodePairing {
  private st: PairingState = { state: "idle" };
  private ac?: AbortController;
  constructor(private readonly o: { stateDir: string; onPaired(cfg: NodeLinkConfig): void; pollMs?: number }) {}

  status(): PairingState { return this.st; }

  async start(url: string, o: { name?: string; allowInsecure?: boolean } = {}): Promise<PairingState> {
    this.ac?.abort();
    const ac = new AbortController();
    this.ac = ac;
    try {
      const p = await requestPairing(url, { ...o, stateDir: this.o.stateDir });
      if (ac.signal.aborted) return this.st;
      this.st = { state: "waiting", main: p.main, name: p.name, code: prettyCode(p.code), ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}) };
      void awaitPairing(this.o.stateDir, p, { ...(this.o.pollMs ? { pollMs: this.o.pollMs } : {}), signal: ac.signal })
        .then((cfg) => { this.st = { state: "paired", computer: cfg.computer }; this.o.onPaired(cfg); })
        .catch((e) => { if (!ac.signal.aborted) this.st = { state: "failed", error: e instanceof Error ? e.message : String(e) }; });
    } catch (e) {
      this.st = { state: "failed", error: e instanceof Error ? e.message : String(e) };
    }
    return this.st;
  }

  cancel() { this.ac?.abort(); if (this.st.state !== "paired") this.st = { state: "idle" }; }
  close() { this.ac?.abort(); }
}
