// The daemon's stand-in. What is under test is the view route: GET /api/apps/<id>/view/<ticket>/<path>, files of
// one app folder only, with a host-made Content-Security-Policy whose `sandbox` gives the document an opaque
// origin. Everything else is here so the test can tell what an app reached: a console page with the console's
// real CSP and cookies (HttpOnly, SameSite=Strict), an API that needs the cookie, and a second server that plays
// "the internet".
import { join, normalize, sep } from "node:path";

export type Mode = "sandboxed" | "self" | "own-connect" | "header-only" | "attr-only" | "control" | "webview";
export interface Hit { via: string; cookie: boolean; origin: string | null; referer: string | null; site: string | null }

const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", json: "application/json", png: "image/png" };
// packages/daemon/src/api.ts PAGE_HEADERS, as it is today.
const CONSOLE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** The policy the host puts on every file of an app. `base` is the app's own folder as the browser names it. */
export function viewCsp(base: string, self = false, ownConnect = false): string {
  const own = self ? "'self'" : base;
  return [
    "sandbox allow-scripts",                 // an opaque origin: no cookies, no storage, not same-origin with anything
    "default-src 'none'",
    `script-src ${own} 'unsafe-inline'`,     // the app's own files and its inline scripts
    `style-src ${own} 'unsafe-inline'`,
    `img-src ${own} data: blob:`,
    `font-src ${own}`,
    `media-src ${own}`,
    // no fetch / XHR / WebSocket / EventSource / beacon anywhere; `ownConnect`: but to the app's own files
    `connect-src ${ownConnect ? base : "'none'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
  ].join("; ");
}

/** `ports`: fixed ports instead of free ones (a phone reaches them through `adb reverse`). */
export async function start(appsDir: string, ports: { main?: number; external?: number } = {}): Promise<{ url: string; external: string; hits: Hit[]; actions: { name: string; params: unknown }[]; messages: string[]; tickets: Map<string, { app: string; mode: Mode; cors: boolean; expires: number }>; stop(): void }> {
  const hits: Hit[] = [], actions: { name: string; params: unknown }[] = [], messages: string[] = [];
  const tickets = new Map<string, { app: string; mode: Mode; cors: boolean; expires: number }>();
  const hostJs = await Bun.build({ entrypoints: [join(import.meta.dir, "host/host.ts")], target: "browser", format: "esm" }).then((b) => b.outputs[0]!.text());
  const authed = (req: Request): boolean => /(?:^|;\s*)uq_dev=secret(?:;|$)/.test(req.headers.get("cookie") ?? "");
  const hit = (req: Request, via: string): void => { hits.push({ via, cookie: authed(req), origin: req.headers.get("origin"), referer: req.headers.get("referer"), site: req.headers.get("sec-fetch-site") }); };
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const external = Bun.serve({ port: ports.external ?? 0, hostname: "127.0.0.1", fetch(req) { hit(req, new URL(req.url).searchParams.get("via") ?? "external"); return new Response("ok", { headers: { "access-control-allow-origin": "*" } }); } });

  const server = Bun.serve({
    port: ports.main ?? 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url), path = url.pathname;
      if (path === "/login") return new Response(null, { status: 302, headers: [["location", "/blank"], ["set-cookie", "uq_dev=secret; HttpOnly; SameSite=Strict; Path=/"], ["set-cookie", "visible=1; SameSite=Strict; Path=/"]] });
      if (path === "/") return new Response(`<!doctype html><meta charset="utf-8"><title>console</title><script type="module" src="/host.js"></script>`, { headers: { "content-type": TYPES.html!, "content-security-policy": CONSOLE_CSP } });
      if (path === "/blank") return new Response("<!doctype html><title>console</title>", { headers: { "content-type": TYPES.html!, "content-security-policy": CONSOLE_CSP } });
      if (path === "/host.js") return new Response(hostJs, { headers: { "content-type": TYPES.js! } });
      if (path === "/api/secret") { hit(req, "secret"); return authed(req) ? json({ secret: "the owner's data" }) : json({ error: "unauthorized" }, 401); }
      if (path === "/api/hit" || path === "/api/ws") { hit(req, url.searchParams.get("via") ?? "ws"); return new Response("ok"); }

      const open = /^\/api\/apps\/([a-z0-9-]+)\/open$/.exec(path);
      if (open && req.method === "POST") {
        if (!authed(req)) return json({ error: "unauthorized" }, 401);
        const ticket = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
        tickets.set(ticket, { app: open[1]!, mode: (url.searchParams.get("mode") ?? "sandboxed") as Mode, cors: url.searchParams.get("cors") !== "0", expires: Date.now() + 60_000 });
        return json({ url: `/api/apps/${open[1]}/view/${ticket}/index.html`, external: `http://127.0.0.1:${external.port}` });
      }
      const action = /^\/api\/apps\/([a-z0-9-]+)\/actions\/([^/]+)$/.exec(path);
      if (action && req.method === "POST") {
        if (!authed(req)) return json({ error: "unauthorized" }, 401);
        const name = decodeURIComponent(action[2]!);
        if (name !== "toggle-light") return json({ ok: false, error: `no action "${name}" in this app` });
        const body = await req.json() as { params: unknown };
        actions.push({ name, params: body.params });
        return json({ ok: true, result: { state: "off" } });
      }
      if (/^\/api\/apps\/[a-z0-9-]+\/message$/.test(path) && req.method === "POST") {
        if (!authed(req)) return json({ error: "unauthorized" }, 401);
        messages.push(((await req.json()) as { text: string }).text);
        return json({ ok: true });
      }

      const view = /^\/api\/apps\/([a-z0-9-]+)\/view\/([A-Za-z0-9_-]+)\/(.*)$/.exec(path);
      if (view) {
        const t = tickets.get(view[2]!);
        // No cookie is looked at: the ticket in the address is the whole right to read, and only this folder.
        if (!t || t.app !== view[1] || t.expires < Date.now()) return new Response("not found", { status: 404 });
        const root = join(appsDir, t.app) + sep;
        let rel: string;
        try { rel = decodeURIComponent(view[3] || "index.html"); } catch { return new Response("not found", { status: 404 }); }
        const file = normalize(join(root, rel));
        if (!file.startsWith(root) || rel.split("/").some((p) => p.startsWith("."))) return new Response("not found", { status: 404 });
        const f = Bun.file(file);
        if (!(await f.exists())) return new Response("not found", { status: 404 });
        hit(req, `view:${rel}`);
        const headers: Record<string, string> = { "content-type": TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer" };
        // The folder as the browser asked for it (behind a proxy this must be the address the browser used).
        const base = `${url.protocol}//${req.headers.get("host")}/api/apps/${t.app}/view/${view[2]}/`;
        if (t.mode !== "control" && t.mode !== "attr-only") headers["content-security-policy"] = viewCsp(base, t.mode === "self", t.mode === "own-connect");
        // A document with an opaque origin asks for module scripts and fonts "with CORS": they need this to load.
        if (t.cors) headers["access-control-allow-origin"] = "*";
        return new Response(f, { headers });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, external: `http://127.0.0.1:${external.port}`, hits, actions, messages, tickets, stop() { void server.stop(true); void external.stop(true); } };
}

if (import.meta.main) {
  const s = await start(join(import.meta.dir, "apps"));
  console.log(`console stand-in: ${s.url}/login  (then ${s.url}/?mode=sandboxed)`);
}
