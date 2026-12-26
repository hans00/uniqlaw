// Apps over HTTP (docs/design/apps.md §4.7): what the console, the phone app and (through a hub) other instances
// call. A client names an app, an action and its parameters; the definition and everything it reaches stay here.
//
//   GET    /api/apps                       the list
//   POST   /api/apps                       the owner asks for a new app  { text }  (to the session app:new)
//   GET    /api/apps/<id>                  what a screen draws: the components, the data, each action's kind
//   POST   /api/apps/<id>/open | close     a screen shows it / no longer does (sources run while one does)
//   POST   /api/apps/<id>/actions/<name>   run an action  { params }
//   POST   /api/apps/<id>/say              the owner's words about the app, to the session that looks after it
//   GET    /api/apps/<id>/image?url=       a picture the app shows, fetched by the daemon
//   GET    /api/apps/<id>/media?url=       a video or a sound it plays, passed through (Range too)
//   POST   /api/apps/<id>/files?name=      a file picked in the app, its bytes as the body: { file: { file, name, size, type } },
//                                          which an action then takes as a parameter
//   GET    /api/apps/<id>/view/<ticket>/…  an HTML app's files, for whoever holds the ticket `open` gave (no cookie)
//   POST   /api/apps/<id>/message          what an HTML app's page says to the agent  { text }
//   POST   /api/apps/<id>/state            an HTML app's page keeps its state  { data }
//   GET    /api/apps/<id>/history          revisions that can be brought back
//   POST   /api/apps/<id>/rollback         { rev }
//   PUT    /api/apps/<id>/pin              { pinned?, order? }
//   DELETE /api/apps/<id>                  moved to apps/.history/
import { APP_ID, ACTION_NAME, ActionError, AppError, MESSAGE_MAX, VIEW_BASE_HEADER, viewFolders, viewHeaders, viewPath, type AppStore, type Apps } from "@uniqlaw/apps";

export const APP_PARAMS_MAX = 64 * 1024;
type Json = (v: unknown, status?: number) => Response;

export interface AppsApi { apps: Apps; store: AppStore; /** The settings' map tile source, for the page's CSP. */ tiles?: { url: string; credit: string } }

const NOT_FOUND = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });

/** `GET /api/apps/<id>/view/<ticket>/<path>`: a file of an HTML app, with the policy that keeps its page in a box
 *  of its own. Undefined when the path is not one of these. `fromHub`: whether the request is a hub's, which then
 *  names the host the browser used (and its own prefix). */
export function viewRoute(o: AppsApi, req: Request, path: string, fromHub: () => boolean): Response | undefined {
  const v = viewPath(path);
  if (!v) return /^\/api\/apps\/[^/]+\/view(\/|$)/.test(path) ? NOT_FOUND() : undefined;
  if (req.method !== "GET" && req.method !== "HEAD") return NOT_FOUND();
  const f = o.apps.viewFile(v.id, v.ticket, v.rel);
  const said = req.headers.get(VIEW_BASE_HEADER);
  const folders = viewFolders((said && fromHub() ? said : req.headers.get("host")) ?? "", v.id, v.ticket);
  if (!f || !folders) return NOT_FOUND();
  return new Response(req.method === "HEAD" ? null : Bun.file(f.file), { headers: viewHeaders(folders, f.type) });
}

/** The answer to an apps request, or undefined when the path is not one of these. */
export async function appsRoute(o: AppsApi, req: Request, path: string, caller: { id: string; name: string }, json: Json): Promise<Response | undefined> {
  if (path !== "/api/apps" && !path.startsWith("/api/apps/")) return undefined;
  const { apps, store } = o;
  if (path === "/api/apps") {
    if (req.method === "GET") return json({ ok: true, apps: apps.list() });
    if (req.method !== "POST") return json({ ok: false, error: "not found" }, 404);
    let text = "";
    try { const b = JSON.parse((await req.text()).slice(0, APP_PARAMS_MAX)) as { text?: unknown }; if (typeof b.text === "string") text = b.text.trim().slice(0, 20_000); } catch { /* no text */ }
    if (!text) return json({ ok: false, error: "text is required" }, 400);
    try { return json({ ok: true, ...await apps.ask(text, caller) }); } catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 409); }
  }
  const m = /^\/api\/apps\/([^/]+)(?:\/([a-z]+)(?:\/([^/]+))?)?$/.exec(path);
  if (!m || !APP_ID.test(m[1]!)) return json({ ok: false, error: "not found" }, 404);
  const id = m[1]!, verb = m[2], rest = m[3];
  const missing = () => json({ ok: false, error: `there is no app "${id}"` }, 404);
  const body = async (): Promise<Record<string, unknown> | undefined> => {
    const text = await req.text();
    if (text.length > APP_PARAMS_MAX) return undefined;
    if (!text.trim()) return {};
    try { const v = JSON.parse(text) as unknown; return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined; } catch { return undefined; }
  };
  try {
    if (!verb) {
      if (req.method === "GET") { const app = apps.view(id); return app ? json({ ok: true, app }) : missing(); }
      if (req.method === "DELETE") { if (!store.has(id)) return missing(); store.delete(id); return json({ ok: true }); }
      return json({ ok: false, error: "not found" }, 404);
    }
    if (rest !== undefined && verb !== "actions") return json({ ok: false, error: "not found" }, 404);
    if (req.method === "GET" && verb === "history") {
      const app = store.load(id);
      return app ? json({ ok: true, rev: app.manifest.rev, kept: store.history(id) }) : missing();
    }
    if (req.method === "GET" && verb === "image") {
      if (!store.has(id)) return missing();
      const r = await apps.image(id, new URL(req.url).searchParams.get("url") ?? "");
      return new Response(r.body, { headers: { "content-type": r.type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
    }
    if (req.method === "GET" && verb === "media") {
      if (!store.has(id)) return missing();
      const r = await apps.media(id, new URL(req.url).searchParams.get("url") ?? "", req.headers.get("range"));
      return new Response(r.body, { status: r.status, headers: { ...r.headers, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
    }
    if (req.method === "POST" && verb === "files") {
      if (!store.has(id)) return missing();
      return json({ ok: true, file: await apps.keepFile(id, caller, new URL(req.url).searchParams.get("name") ?? "file", req.body) });
    }
    if (req.method !== "POST" && !(req.method === "PUT" && verb === "pin")) return json({ ok: false, error: "not found" }, 404);
    const b = await body();
    if (!b) return json({ ok: false, error: `the body must be a JSON object of at most ${APP_PARAMS_MAX} bytes` }, 400);
    if (!store.has(id)) return missing();
    switch (verb) {
      case "open": { const r = apps.open(id, typeof b.sub === "string" ? b.sub : undefined, typeof b.ticket === "string" ? b.ticket : undefined); return r ? json({ ok: true, ...r }) : missing(); }
      case "close": if (typeof b.sub === "string") apps.close(id, b.sub); return json({ ok: true });
      case "actions": {
        if (!rest || !ACTION_NAME.test(rest)) return json({ ok: false, error: "not found" }, 404);
        const params = b.params === undefined ? {} : b.params;
        if (typeof params !== "object" || params === null || Array.isArray(params)) return json({ ok: false, error: "params must be an object" }, 400);
        const r = await apps.run(id, rest, params as Parameters<Apps["run"]>[2], { device: caller });
        return json(r, r.ok ? 200 : /^the app .* has no action /.test(r.error) ? 404 : 422);
      }
      case "message": {
        // What an HTML app's page says to the agent: all of it is the page's, so all of it is data.
        const text = typeof b.text === "string" ? b.text.trim().slice(0, MESSAGE_MAX) : "";
        if (!text) return json({ ok: false, error: "text is required" }, 400);
        return json({ ok: true, ...await apps.message(id, text, caller) });
      }
      case "state": {
        if (!("data" in b)) return json({ ok: false, error: "data is required" }, 400);
        return json({ ok: true, ...apps.setState(id, b.data as Parameters<Apps["setState"]>[1]) });
      }
      case "say": {
        const text = typeof b.text === "string" ? b.text.trim().slice(0, 20_000) : "";
        if (!text) return json({ ok: false, error: "text is required" }, 400);
        return json({ ok: true, ...await apps.say(id, text, caller) });
      }
      case "rollback": {
        if (typeof b.rev !== "number" || !Number.isInteger(b.rev)) return json({ ok: false, error: "rev is required" }, 400);
        const r = store.rollback(id, b.rev, `console:${caller.id}`);
        return json({ ok: true, rev: r.rev, restored: r.from });
      }
      case "pin": {
        const pinned = typeof b.pinned === "boolean" ? b.pinned : undefined;
        const order = b.order === null ? null : typeof b.order === "number" && Number.isFinite(b.order) ? b.order : undefined;
        if (pinned === undefined && order === undefined) return json({ ok: false, error: "pinned or order is required" }, 400);
        const mf = store.pin(id, { ...(pinned !== undefined ? { pinned } : {}), ...(order !== undefined ? { order } : {}) });
        return json({ ok: true, pinned: !!mf.pinned, ...(mf.order !== undefined ? { order: mf.order } : {}) });
      }
    }
    return json({ ok: false, error: "not found" }, 404);
  } catch (e) {
    if (e instanceof AppError) return json({ ok: false, error: e.message }, 409);
    if (e instanceof ActionError) return json({ ok: false, error: e.message }, 422);
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 409);
  }
}
