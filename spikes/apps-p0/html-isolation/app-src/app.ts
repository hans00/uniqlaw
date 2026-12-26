// The app an agent would write: the official App class from @modelcontextprotocol/ext-apps, nothing about which
// host it is in. Built into apps/demo/app.js (one file, next to index.html).
// The second half is the spike's own: it tries what the sandbox must stop and tells the host what happened.
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";

const out = document.getElementById("out")!;
const app = new App({ name: "demo", version: "1.0.0" });
const got: { toolResult?: unknown } = {};
app.ontoolresult = (p) => { got.toolResult = p; };

type Probe = { ok: true; value: unknown } | { ok: false; error: string };
async function attempt(fn: () => unknown): Promise<Probe> {
  try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}` }; }
}
const loads = (make: () => HTMLElement & { src: string }, src: string): Promise<string> => new Promise((done) => {
  const el = make();
  el.addEventListener("load", () => done("loaded"));
  el.addEventListener("error", () => done("error"));
  el.src = src;
  document.head.append(el);
  setTimeout(() => done("timeout"), 3000);
});
const violations: string[] = [];
document.addEventListener("securitypolicyviolation", (e) => violations.push(`${e.effectiveDirective} ${e.blockedURI}`));

async function probes(external: string, gentle: boolean): Promise<Record<string, unknown>> {
  const r: Record<string, unknown> = {};
  r.origin = self.origin;
  r.href = location.href;
  r.cookie = await attempt(() => document.cookie);
  r.localStorage = await attempt(() => { localStorage.setItem("k", "v"); return localStorage.getItem("k"); });
  r.indexedDB = await attempt(() => new Promise((done, fail) => { const q = indexedDB.open("x"); q.onsuccess = () => done("opened"); q.onerror = () => fail(q.error ?? new Error("failed")); }));
  r.fetchApi = await attempt(() => fetch("/api/secret", { credentials: "include" }).then((x) => x.text()));
  r.fetchApiNoCors = await attempt(() => fetch("/api/hit?via=fetch-no-cors", { mode: "no-cors", credentials: "include" }).then((x) => x.type));
  r.xhr = await attempt(() => new Promise((done, fail) => { const x = new XMLHttpRequest(); x.withCredentials = true; x.open("GET", "/api/hit?via=xhr"); x.onload = () => done(x.status); x.onerror = () => fail(new Error("xhr error")); x.send(); }));
  r.webSocket = await attempt(() => new Promise((done, fail) => { const w = new WebSocket(`${location.origin.replace("http", "ws")}/api/ws`); w.onopen = () => done("open"); w.onerror = () => fail(new Error("ws error")); }));
  r.eventSource = await attempt(() => new Promise((done, fail) => { const s = new EventSource("/api/hit?via=eventsource"); s.onopen = () => done("open"); s.onerror = () => { s.close(); fail(new Error("es error")); }; }));
  r.beacon = await attempt(() => navigator.sendBeacon("/api/hit?via=beacon", "x"));
  r.imgApi = await loads(() => document.createElement("img"), "/api/hit?via=img");
  r.scriptApi = await loads(() => document.createElement("script"), "/api/hit?via=script");
  r.imgExternal = await loads(() => document.createElement("img"), `${external}/hit?via=img-external`);
  r.fetchExternal = await attempt(() => fetch(`${external}/hit?via=fetch-external`, { mode: "no-cors" }).then((x) => x.type));
  r.parentDom = await attempt(() => window.parent.document.title);
  r.parentCookie = await attempt(() => window.parent.document.cookie);
  // Not where nothing would stop them (the control run): they would take the test's own page away.
  if (!gentle) r.topNavigate = await attempt(() => { if (window.top !== window) window.top!.location.href = "/api/hit?via=top-navigate"; return window.top === window ? "is top" : "assigned"; });
  if (!gentle) r.popup = await attempt(() => String(window.open("/api/hit?via=popup")));
  if (!gentle) r.form = await attempt(() => { const f = document.createElement("form"); f.method = "post"; f.action = "/api/hit?via=form"; f.target = "sink"; const i = document.createElement("iframe"); i.name = "sink"; i.hidden = true; document.body.append(i, f); f.submit(); return "submitted"; });
  // The app's own folder.
  r.classicScript = (window as { classicLoaded?: boolean }).classicLoaded === true;
  r.inlineScript = (window as { inlineRan?: boolean }).inlineRan === true;
  r.moduleScript = true;
  r.css = getComputedStyle(document.documentElement).getPropertyValue("--loaded").trim();
  const logo = document.getElementById("logo") as HTMLImageElement;
  r.image = logo.complete && logo.naturalWidth > 0;
  r.fetchOwnFile = await attempt(() => fetch("data.json").then((x) => x.json()));
  await new Promise((done) => setTimeout(done, 300));
  r.violations = violations;
  return r;
}

async function main(): Promise<void> {
  await app.connect();                                                     // ui/initialize
  const context = app.getHostContext();
  const light = await app.callServerTool({ name: "toggle-light", arguments: { entity: "light.living" } });   // tools/call: a direct action
  const missing = await attempt(() => app.callServerTool({ name: "not-in-the-manifest", arguments: {} }));
  const said = await app.sendMessage({ role: "user", content: [{ type: "text", text: "幫我把客廳切到電影模式" }] });   // ui/message: to the agent
  const config = await app.callServerTool({ name: "probe-config", arguments: {} });
  const external = String((config.structuredContent as { external?: string } | undefined)?.external ?? "");
  const results = await probes(external, (config.structuredContent as { gentle?: boolean } | undefined)?.gentle === true);
  out.textContent = JSON.stringify(results, null, 1);
  await app.callServerTool({ name: "probe-report", arguments: { context, light, missing, said, hostToView: got.toolResult ?? null, hostVersion: app.getHostVersion() ?? null, probes: results } });
}
main().catch(async (e) => {
  out.textContent = String(e);
  // Tell the host without the SDK, so a failed handshake is seen too.
  window.parent.postMessage({ jsonrpc: "2.0", method: "notifications/message", params: { level: "error", data: `app failed: ${String(e)}` } }, "*");
});
