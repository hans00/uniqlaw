// Pairing (docs §22): the phone asks, shows a code, an operator approves it, and the phone collects its token.
import type { Server } from "./api.ts";
import { request } from "./http.ts";

export interface PairRequest { base: string; requestId: string; pollToken: string; code: string; expiresAt: number }
export type PairResult = { status: "pending" | "denied" | "expired" } | { status: "approved"; server: Server };

export async function startPairing(base: string, name: string): Promise<PairRequest> {
  const r = await request<{ requestId: string; pollToken: string; code: string; expiresAt: number }>(base, "/api/console/pair", { body: { name, phone: true }, timeoutMs: 10_000 });
  if (!r.requestId || !r.pollToken || !r.code) throw new Error("not a UniQlaw server");
  return { base, requestId: r.requestId, pollToken: r.pollToken, code: r.code, expiresAt: r.expiresAt };
}

export async function pollPairing(p: PairRequest): Promise<PairResult> {
  const r = await request<{ status: "pending" | "denied" | "expired" | "approved"; token?: string; device?: { id: string; name: string } }>(p.base, "/api/console/pair/poll", { body: { requestId: p.requestId, pollToken: p.pollToken } });
  if (r.status !== "approved") return { status: r.status };
  if (!r.token || !r.device) throw new Error("approved, but the server sent no token");
  const me = await request<{ hub?: boolean }>(p.base, "/api/console/me", { token: r.token });
  return { status: "approved", server: { base: p.base, token: r.token, hub: !!me.hub, device: { id: r.device.id, name: r.device.name } } };
}

export const prettyCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
