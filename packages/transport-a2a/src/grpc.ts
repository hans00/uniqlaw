// A2A v1.0 gRPC binding: one grpc-js server for the instance's one agent (docs §20). The card's GRPC interface has
// an empty tenant; a request's `tenant` is ignored (it names no profile: core picks the profile like a chat's).
// @grpc/grpc-js runs under Bun (verified: unary + server streaming).
import type { DefaultRequestHandler } from "@a2a-js/sdk/server";

export interface GrpcAuth {
  /** Who calls: ok false = unauthenticated; refused = answered "not accepted" (docs §20.5). `peer` is the remote
   *  address; `header` reads the call's metadata (`forwarded` from the hub, believed from a trusted proxy). */
  check(authorization: string | undefined, peer: string | undefined, header: (name: string) => string | undefined): { ok: boolean; name?: string; label?: string; refused?: string; trusted?: boolean };
}

import { peerAddress } from "./grpc-hub.ts";

export async function startGrpcServer(o: { host: string; port: number; handler: () => DefaultRequestHandler; auth: GrpcAuth }): Promise<{ port: number; stop: () => void }> {
  const grpc = await import("@grpc/grpc-js");
  const { grpcService, A2AService } = await import("@a2a-js/sdk/server/grpc");
  const server = new grpc.Server();
  server.addService(A2AService, grpcService({
    // The handler is built after the server, since the card names the port it got: look it up per call.
    requestHandler: new Proxy({}, { get: (_, k) => k === "then" ? undefined : (...a: unknown[]) => (o.handler() as unknown as Record<string | symbol, (...x: unknown[]) => unknown>)[k]!(...a) }) as never,
    userBuilder: async (call) => {
      const raw = call.metadata.get("authorization")[0];
      const header = (name: string) => { const v = call.metadata.get(name); return v.length ? v.map(String).join(", ") : undefined; };
      const r = o.auth.check(raw === undefined ? undefined : String(raw), peerAddress(call.getPeer?.()), header);
      if (!r.ok) {
        const err = new Error("unauthorized") as Error & { code: number };
        err.code = grpc.status.UNAUTHENTICATED;
        throw err;
      }
      return r.name
        ? { isAuthenticated: true, userName: r.name, ...(r.label ? { label: r.label } : {}), ...(r.refused ? { refused: r.refused } : {}), ...(r.trusted ? { trusted: true } : {}) }
        : { isAuthenticated: false, userName: "", ...(r.trusted ? { trusted: true } : {}) };
    },
  }) as never);
  const port = await new Promise<number>((res, rej) =>
    server.bindAsync(`${o.host.includes(":") ? `[${o.host}]` : o.host}:${o.port}`, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
  return { port, stop: () => server.forceShutdown() };
}
