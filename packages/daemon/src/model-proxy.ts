// A computer's model proxy (docs §18.5, API keys only): a worker on a computer that has no model login of its own
// uses a profile with `credential: "main:anthropic"` / `"main:openai"`. Its provider is pointed at the node's local
// gateway (`/model/<api>/…`, a random local token as its key); the node forwards to the main daemon
// (`/api/nodes/model/<api>/…`, with its node token), which adds its own API key (settings.computers.modelProxy) and
// calls the provider's API. The key never leaves the main daemon; responses (SSE included) stream through.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LINK_DOWN, resolveSecret, type Credential, type Logger, type Settings } from "@uniqlaw/core";

export type ModelApi = "anthropic" | "openai";
export const MODEL_APIS: readonly ModelApi[] = ["anthropic", "openai"];
/** A profile's credential name that means "the main daemon's key for this API" (on a computer only). */
export const MAIN_CREDENTIAL_PREFIX = "main:";

/** Endpoints a worker's agent needs; nothing else of the provider's API is reachable through the proxy. */
const PATHS: Record<ModelApi, RegExp> = {
  anthropic: /^v1\/(messages(\/count_tokens)?|models(\/[\w.:-]+)?)$/,
  openai: /^(responses|chat\/completions|models(\/[\w.:-]+)?)$/,
};
/** Request headers passed on (never auth, cookies or hop-by-hop ones). */
const PASS = /^(content-type|accept|user-agent|anthropic-[\w-]+|openai-[\w-]+|x-stainless-[\w-]+|originator|session_id|version|x-client-request-id)$/i;
const DROP_BACK = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie", "keep-alive"]);

function passHeaders(from: Headers): Headers {
  const h = new Headers();
  from.forEach((v, k) => { if (PASS.test(k)) h.set(k, v); });
  return h;
}
function backHeaders(from: Headers): Headers {
  const h = new Headers();
  from.forEach((v, k) => { if (!DROP_BACK.has(k.toLowerCase())) h.set(k, v); });
  return h;
}
const apiError = (status: number, type: string, message: string) =>
  Response.json({ type: "error", error: { type, message } }, { status });

function splitRest(rest: string): { api: ModelApi; path: string } | undefined {
  const i = rest.indexOf("/");
  const api = (i < 0 ? rest : rest.slice(0, i)) as ModelApi;
  return MODEL_APIS.includes(api) ? { api, path: i < 0 ? "" : rest.slice(i + 1) } : undefined;
}

// ── on the computer ──

/** The local token the node's workers present to its proxy (kept in a 0600 file their credential points at). */
export function localProxyToken(stateDir: string): { file: string; token: string } {
  const file = join(stateDir, "model-proxy.token");
  if (!existsSync(file)) { writeFileSync(file, randomBytes(24).toString("hex"), { mode: 0o600 }); chmodSync(file, 0o600); }
  return { file, token: readFileSync(file, "utf8").trim() };
}

/** The credential a `main:<api>` profile gets on a computer: its provider talks to the local proxy. A worker of a
 *  link other than "" (docs §18.8) goes through `/model/@<link>/…`, so its main daemon's key pays for it. */
export function proxyCredential(api: ModelApi, gatewayBase: string, tokenFile: string, link = ""): Credential {
  const baseUrl = `${gatewayBase}/model/${link ? `@${link}/` : ""}${api}`;
  return api === "anthropic" ? { kind: "anthropic-api-key", key: { file: tokenFile }, baseUrl } : { kind: "openai-compatible", baseUrl, key: { file: tokenFile } };
}

/** The node's gateway route `/model/[@<link>/]…`: checks the local token, forwards to that link's main daemon with
 *  its node token. */
export function nodeModelRoute(o: { link(id: string): { main: string; token: string } | undefined; localToken: string; log: Logger }) {
  const want = Buffer.from(o.localToken);
  const ok = (got: string | null | undefined) => { const b = Buffer.from(got ?? ""); return b.length === want.length && timingSafeEqual(b, want); };
  return async (req: Request, rest: string): Promise<Response> => {
    const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!ok(req.headers.get("x-api-key")) && !ok(bearer)) return apiError(401, "authentication_error", "unknown local proxy token");
    const m = /^@([a-z0-9]{1,16})\/(.*)$/s.exec(rest);
    const id = m ? m[1]! : "";
    if (m) rest = m[2]!;
    if (!splitRest(rest)) return apiError(404, "not_found_error", "unknown model API");
    const link = o.link(id);
    if (!link) return apiError(502, "link_down", "this computer is no longer paired with that main daemon");
    // Appended, not resolved: the main daemon may sit under a path (a hub's `/i/<instance>`).
    const url = new URL(`${link.main.replace(/\/+$/, "")}/api/nodes/model/${rest}`);
    url.search = new URL(req.url).search;
    const h = passHeaders(req.headers);
    h.set("authorization", `Bearer ${link.token}`);
    try {
      const res = await fetch(url, { method: req.method, headers: h, body: req.body, signal: req.signal, ...(req.body ? { duplex: "half" } : {}) } as RequestInit);
      return new Response(res.body, { status: res.status, headers: backHeaders(res.headers) });
    } catch (e) {
      if (req.signal.aborted) return apiError(499, "canceled", "canceled");
      o.log.warn("model proxy: the main daemon can't be reached", { e: String(e) });
      return apiError(502, "link_down", LINK_DOWN);
    }
  };
}

// ── on the main daemon ──

/** `/api/nodes/model/<api>/…` for an authenticated computer: adds this daemon's API key and calls the provider. */
export async function mainModelProxy(req: Request, rest: string, o: { settings: Settings; computer: string; log: Logger }): Promise<Response> {
  const r = splitRest(rest);
  if (!r) return apiError(404, "not_found_error", "unknown model API");
  if (!PATHS[r.api].test(r.path)) return apiError(404, "not_found_error", `the model proxy doesn't forward "${r.path}"`);
  const name = o.settings.computers.modelProxy[r.api];
  if (!name) return apiError(403, "permission_error", `the main daemon offers no ${r.api} key to computers (settings: computers.modelProxy.${r.api})`);
  const cred = o.settings.credentials[name] as Credential | undefined;
  let base: string; const h = passHeaders(req.headers);
  try {
    if (r.api === "anthropic" && cred?.kind === "anthropic-api-key") {
      base = cred.baseUrl ?? "https://api.anthropic.com";
      h.set("x-api-key", await resolveSecret(cred.key));
    } else if (r.api === "openai" && (cred?.kind === "openai-api-key" || (cred?.kind === "openai-compatible" && cred.key))) {
      base = cred.baseUrl ?? "https://api.openai.com/v1";
      h.set("authorization", `Bearer ${await resolveSecret(cred.key!)}`);
      if (cred.kind === "openai-api-key" && cred.org) h.set("openai-organization", cred.org);
    } else {
      return apiError(403, "permission_error", `computers.modelProxy.${r.api} must name an API-key credential (${r.api === "anthropic" ? "anthropic-api-key" : "openai-api-key or openai-compatible with a key"}); logins are never shared`);
    }
  } catch (e) {
    o.log.warn("model proxy: the credential can't be read", { credential: name, e: String(e) });
    return apiError(500, "api_error", "the main daemon couldn't read its API key");
  }
  const url = new URL(`${base.replace(/\/+$/, "")}/${r.path}`);
  url.search = new URL(req.url).search;
  try {
    const res = await fetch(url, { method: req.method, headers: h, body: req.body, signal: req.signal, ...(req.body ? { duplex: "half" } : {}) } as RequestInit);
    o.log.info("model proxy", { computer: o.computer, api: r.api, path: r.path, status: res.status });
    return new Response(res.body, { status: res.status, headers: backHeaders(res.headers) });
  } catch (e) {
    o.log.warn("model proxy: the provider can't be reached", { computer: o.computer, api: r.api, e: String(e) });
    return apiError(502, "api_error", `the main daemon can't reach the ${r.api} API`);
  }
}
