// Local fake Discord (Gateway WS + REST). Never talk to real Discord in tests.
import type { ServerWebSocket } from "bun";
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];

export interface RestCall { method: string; path: string; body: any }

export function startFakeDiscord(opts: { botId?: string; appId?: string } = {}) {
  const botId = opts.botId ?? "900";
  const calls: RestCall[] = [];
  const identifies: any[] = [];
  /** Every gateway frame the client sent (for conformance checks). */
  const frames: any[] = [];
  let socket: ServerWebSocket<unknown> | null = null;
  let seq = 0;
  let nextId = 5000;
  const files = new Map<string, Uint8Array>();
  /** The next N REST calls answer 429 with this retry_after (seconds). */
  let limited = 0, retryAfter = 0.05;
  /** Answers that take this long (ms), by path: `/files/<name>`, `/api/channels/<id>`. */
  const slow: Record<string, number> = {};

  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      if (slow[url.pathname]) await Bun.sleep(slow[url.pathname]!);
      if (url.pathname.startsWith("/files/")) {
        const f = files.get(url.pathname.slice(7));
        return f ? new Response(Buffer.from(f)) : new Response("nope", { status: 404 });
      }
      if (url.pathname.startsWith("/cdn/stickers/")) return new Response(Buffer.from([1, 2, 3]));
      if (url.pathname.startsWith("/cdn/avatars/") || url.pathname.startsWith("/cdn/icons/")) return new Response(Buffer.from(PNG), { headers: { "content-type": "image/png" } });
      const m = url.pathname.match(/^\/api(\/.*)$/);
      if (!m) return new Response("nf", { status: 404 });
      const path = m[1]!;
      if (req.headers.get("authorization") !== "Bot TEST-DC") return Response.json({ message: "401" }, { status: 401 });
      let body: any;
      if (req.headers.get("content-type")?.includes("multipart/form-data")) {
        const form = await req.formData();
        body = JSON.parse(String(form.get("payload_json") ?? "{}"));
        body.files = [...form.entries()].flatMap(([k, v]) => { const f = v as unknown; return f instanceof Blob ? [{ field: k, name: (f as File).name, size: f.size }] : []; });
      } else {
        const text = await req.text();
        body = text ? JSON.parse(text) : undefined;
      }
      calls.push({ method: req.method, path, body });
      if (limited > 0) { limited--; return Response.json({ message: "You are being rate limited.", retry_after: retryAfter, global: false }, { status: 429 }); }
      if (req.method === "POST" && /^\/channels\/\d+\/messages$/.test(path)) return Response.json({ id: String(nextId++), channel_id: path.split("/")[2] });
      if (req.method === "POST" && path === "/users/@me/channels") return Response.json({ id: `77${body.recipient_id}`, type: 1 });
      if (req.method === "GET" && /^\/channels\/\d+$/.test(path)) return Response.json({ id: path.split("/")[2], name: "general", guild_id: "900" });
      if (req.method === "GET" && path === "/guilds/900") return Response.json({ id: "900", name: "Test Server", icon: "iconhash" });
      if (req.method === "GET" && /^\/users\/\d+$/.test(path)) return Response.json({ id: path.split("/")[2], avatar: "avatarhash" });
      return new Response(null, { status: 204 });
    },
    websocket: {
      open(ws) { socket = ws; ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } })); },
      message(ws, raw) {
        const p = JSON.parse(String(raw));
        frames.push(p);
        if (p.op === 6) ws.send(JSON.stringify({ op: 0, t: "RESUMED", s: ++seq, d: {} }));
        if (p.op === 2) {
          identifies.push(p.d);
          ws.send(JSON.stringify({ op: 0, t: "READY", s: ++seq, d: { user: { id: botId, username: "uqbot" }, application: { id: opts.appId ?? "app1" }, session_id: "sess", resume_gateway_url: null } }));
        }
        if (p.op === 1) ws.send(JSON.stringify({ op: 11 }));
      },
      close() { socket = null; },
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    botId, calls, identifies, frames, slow,
    /** Send a raw gateway op (e.g. 1 = heartbeat request, 7 = reconnect). */
    sendOp(op: number, d: unknown = null) { socket?.send(JSON.stringify({ op, d })); },
    apiBase: `${base}/api`, gatewayUrl: `ws://127.0.0.1:${server.port}/gateway`, cdnBase: `${base}/cdn`, fileBase: `${base}/files`,
    addFile(name: string, data: Uint8Array) { files.set(name, data); },
    rateLimitNext(n: number, after = 0.05) { limited = n; retryAfter = after; },
    dispatch(t: string, d: unknown) { socket?.send(JSON.stringify({ op: 0, t, s: ++seq, d })); },
    callsTo: (method: string, re: RegExp) => calls.filter((c) => c.method === method && re.test(c.path)),
    stop: () => server.stop(true),
  };
}
