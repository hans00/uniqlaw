// An HTML app's files as a screen gets them (docs/design/apps.md §4.4): every answer carries a policy the host
// writes, whose `sandbox` gives the page an origin of its own, so the console's cookie and API are out of reach
// even though the address is the console's. The sources are the app's own folder by its full address, never
// 'self': 'self' would let a picture or a script ask the API (without the cookie, but the request would arrive).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { NATIVE_OUT, topDocumentShim } from "@uniqlaw/console/apps-bridge";

/** The policy for every file of an app. `folder`: the app's own folder as the browser names it, ending in "/". */
export function viewCsp(at: string | string[]): string {
  const folder = (Array.isArray(at) ? at : [at]).join(" ");
  return ["sandbox allow-scripts", "default-src 'none'", `script-src ${folder} 'unsafe-inline'`, `style-src ${folder} 'unsafe-inline'`, `img-src ${folder} data: blob:`, `font-src ${folder}`,
    `media-src ${folder}`, `connect-src ${folder}`, "form-action 'none'", "base-uri 'none'", "frame-src 'none'"].join("; ");
}

/** The headers of every answer of the view route. `allow-origin: *`: the page's origin is `null`, and module
 *  scripts, fonts and fetch are asked for with CORS; the ticket in the address is the right to read. */
export function viewHeaders(folder: string | string[], type: string): Record<string, string> {
  return { "content-type": type, "content-security-policy": viewCsp(folder), "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "access-control-allow-origin": "*" };
}
/** The headers a proxy in front of the daemon must pass back for this route, or the sandbox is gone. */
export const VIEW_HEADERS = ["content-security-policy", "x-content-type-options", "referrer-policy", "access-control-allow-origin"];

/** `/api/apps/<id>/view/<ticket>/<path>`: its parts, or undefined when the path is not one. */
export function viewPath(path: string): { id: string; ticket: string; rel: string } | undefined {
  const m = /^\/api\/apps\/([a-z0-9-]+)\/view\/([A-Za-z0-9_-]{16,})\/(.*)$/.exec(path);
  if (!m) return undefined;
  let rel: string;
  try { rel = decodeURIComponent(m[3]!); } catch { return undefined; }
  return { id: m[1]!, ticket: m[2]!, rel };
}
/** The folder of a view address: where the policy lets the page load from. `origin`: scheme and host as the
 *  browser used them; `prefix`: what a hub puts before the path (`/i/<instance>`). */
export const viewFolder = (origin: string, id: string, ticket: string, prefix = ""): string => `${origin}${prefix}/api/apps/${id}/view/${ticket}/`;
/** The same for a daemon that only knows the host the browser asked (`host[:port]`, with a hub's `/i/<instance>`
 *  after it): whether the browser came by http or https is decided in front of it, so both are named. Same host,
 *  same folder: nothing more is let in. Undefined when the host is not one. */
export function viewFolders(base: string, id: string, ticket: string): string[] | undefined {
  const m = /^(\[[0-9A-Fa-f:.]+\](?::\d{1,5})?|[A-Za-z0-9.-]{1,255}(?::\d{1,5})?)(\/i\/[\w-]{1,64})?$/.exec(base);
  return m ? ["http", "https"].map((scheme) => viewFolder(`${scheme}://${m[1]}`, id, ticket, m[2] ?? "")) : undefined;
}
/** A hub tells the daemon the host (and its own prefix) the browser used, for the policy. */
export const VIEW_BASE_HEADER = "x-uniqlaw-view-base";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json", map: "application/json", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm",
};
export const viewType = (path: string): string => TYPES[/\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** The official MCP Apps library, one copy for every app: `./_uniqlaw/ext-apps.js` under each app's address. */
export const SDK_PATH = "_uniqlaw/ext-apps.js";
export function sdkFile(): string { return createRequire(import.meta.url).resolve("@modelcontextprotocol/ext-apps/app-with-deps"); }
/** What is served there: the library, after the few lines that make it work where the page is the top document
 *  (a phone's WebView, the desktop app's window). In the file a page imports, so they have run before it can say
 *  anything, whenever the app around it gets to add its own. Written once into `dir`, and again when it differs. */
export function sdkServed(dir: string): string {
  const text = `${topDocumentShim(NATIVE_OUT)}\n${readFileSync(sdkFile(), "utf8")}`;
  const file = join(dir, "ext-apps.js");
  let has: string | undefined;
  try { has = readFileSync(file, "utf8"); } catch { /* not written yet */ }
  if (has !== text) { mkdirSync(dir, { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, file); }
  return file;
}
