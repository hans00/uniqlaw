// gRPC through the A2A hub (docs §20.3). One grpc-js server for every instance behind the hub; a request's `tenant`
// names the instance (the hub's rewritten card gives each one's GRPC interface `tenant = <name>`, and SDK clients put
// it on every request). The call is forwarded with the caller's own `authorization` to that instance's gRPC port,
// where its tokens are checked as for a direct call. The hub adds no identity.
// @grpc/grpc-js runs under Bun (verified: unary + server streaming).
import type { A2ARequestHandler } from "@a2a-js/sdk/server";

/** Where a hub name goes now, for a caller at `peer`: the instance's gRPC `host:port`, or undefined (unknown, or not
 *  served to that caller). */
export type GrpcRoute = (name: string, peer: string | undefined) => Promise<string | undefined>;

type Ctx = { user?: { authorization?: string; peer?: string } };
/** grpc-js peer ("ipv4:127.0.0.1:5555", "ipv6:[::1]:5555") → address. */
export const peerAddress = (peer: string | undefined) => peer?.replace(/^ipv[46]:/, "").replace(/^\[(.*)\]:\d+$/, "$1").replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1");
type AnyClient = Record<string, (params: unknown, opts?: unknown) => unknown>;

/** A minimal card for an instance's gRPC endpoint: what the SDK client needs to talk to it. */
const directCard = (url: string) => ({ name: "instance", description: "", version: "1", provider: undefined,
  capabilities: { streaming: true, pushNotifications: false, extensions: [] },
  supportedInterfaces: [{ url, protocolBinding: "GRPC", tenant: "", protocolVersion: "1.0" }],
  securitySchemes: {}, securityRequirements: [], defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [], signatures: [] });

export async function startGrpcHub(o: { host: string; port: number; route: GrpcRoute }): Promise<{ port: number; stop: () => void }> {
  const grpc = await import("@grpc/grpc-js");
  const { grpcService, A2AService } = await import("@a2a-js/sdk/server/grpc");
  const { GrpcTransportFactory } = await import("@a2a-js/sdk/client/grpc");
  const { ClientFactory } = await import("@a2a-js/sdk/client");
  const factory = new ClientFactory({ transports: [new GrpcTransportFactory()] } as never);
  const clients = new Map<string, Promise<AnyClient>>(); // instance gRPC url → client
  const notFound = (tenant: string) => Object.assign(new Error(`unknown A2A agent "${tenant}" on this hub`), { code: grpc.status.NOT_FOUND });

  const pick = async (params: { tenant?: string } | undefined, ctx: Ctx) => {
    const tenant = params?.tenant ?? "";
    const peer = peerAddress(ctx?.user?.peer);
    const url = tenant ? await o.route(tenant, peer) : undefined;
    if (!url) throw notFound(tenant);
    let c = clients.get(url);
    if (!c) { c = factory.createFromAgentCard(directCard(url) as never) as unknown as Promise<AnyClient>; clients.set(url, c); c.catch(() => clients.delete(url)); }
    const auth = ctx?.user?.authorization;
    // The instance ignores the tenant: it names the hub's route, not a profile. `forwarded` names the caller, which
    // the instance believes from the hub on loopback (docs §20.5: trustLocal).
    const fwd = peer ? (peer.includes(":") ? `[${peer}]` : peer) : "unknown";
    return { client: await c, params: { ...params, tenant: "" }, opts: { serviceParameters: { forwarded: `for="${fwd}"`, ...(auth ? { authorization: auth } : {}) } } };
  };
  const unary = (server: string, client = server) => (async (params: { tenant?: string }, ctx: Ctx) => {
    const p = await pick(params, ctx);
    return p.client[client]!(p.params, p.opts);
  }) as never;
  const stream = (client: string) => (async function* (params: { tenant?: string }, ctx: Ctx) {
    const p = await pick(params, ctx);
    yield* p.client[client]!(p.params, p.opts) as AsyncGenerator<unknown>;
  }) as never;

  const handler: A2ARequestHandler = {
    // Takes no request: the SDK calls it only to check the A2A-Version header; every instance speaks 1.0.
    getAgentCard: async () => directCard("") as never,
    // Straight to the instance's transport: Client.getAgentCard would answer from the stub card this hub made. The
    // Client adds the protocol version to its calls; here it is added by hand.
    getAuthenticatedExtendedAgentCard: (async (params: { tenant?: string }, ctx: Ctx) => {
      const p = await pick(params, ctx);
      const opts = { ...p.opts, serviceParameters: { ...p.opts.serviceParameters, "A2A-Version": "1.0" } };
      return (p.client as unknown as { transport: AnyClient }).transport.getExtendedAgentCard!(p.params, opts);
    }) as never,
    sendMessage: unary("sendMessage"),
    sendMessageStream: stream("sendMessageStream"),
    getTask: unary("getTask"),
    cancelTask: unary("cancelTask"),
    createTaskPushNotificationConfig: unary("createTaskPushNotificationConfig"),
    getTaskPushNotificationConfig: unary("getTaskPushNotificationConfig"),
    listTaskPushNotificationConfigs: unary("listTaskPushNotificationConfig"),
    deleteTaskPushNotificationConfig: unary("deleteTaskPushNotificationConfig"),
    resubscribe: stream("resubscribeTask"),
    listTasks: unary("listTasks"),
  };

  const server = new grpc.Server();
  server.addService(A2AService, grpcService({
    requestHandler: handler,
    // Not an identity: the caller's header, carried to the instance that checks it.
    userBuilder: async (call) => {
      const raw = call.metadata.get("authorization")[0];
      return { isAuthenticated: false, userName: "", peer: call.getPeer?.() ?? "unknown", ...(raw === undefined ? {} : { authorization: String(raw) }) } as never;
    },
  }) as never);
  const port = await new Promise<number>((res, rej) =>
    server.bindAsync(`${o.host.includes(":") ? `[${o.host}]` : o.host}:${o.port}`, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
  return { port, stop: () => server.forceShutdown() };
}
