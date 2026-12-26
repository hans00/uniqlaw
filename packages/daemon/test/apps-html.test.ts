// HTML apps end to end (docs/design/apps.md §4.4): the daemon serves an app's page to whoever holds its ticket, in
// a box made of headers; a real browser then shows the console with that page in a frame and tries to get out.
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { AppStore, VIEW_BASE_HEADER } from "@uniqlaw/apps";
import { Hub } from "../src/hub.ts";
import { startDaemon, startHubServer, type Daemon } from "../src/index.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));
const until = async (c: () => boolean | Promise<boolean>, ms = 8000) => { const e = Date.now() + ms; while (!(await c())) { if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(25); } };

/** Somewhere else on the network: remembers who came. */
function elsewhere() {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { seen.push(new URL(req.url).pathname); return new Response("leaked", { headers: { "access-control-allow-origin": "*" } }); } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

/** The page of the app: says hello over the bridge, then tries everything it must not be able to do, and hands
 *  what happened to the action `report`. */
const page = (out: string) => `<!doctype html><meta charset="utf-8"><title>Probe</title>
<h1 id="h">Probe</h1><p id="count"></p><button id="bump">Bump</button>
<script type="module">
import { App } from "./_uniqlaw/ext-apps.js";
import { label } from "./lib/label.js";
const app = new App({ name: "probe", version: "1" });
const seen = [];
app.ontoolresult = (r) => { seen.push(r.structuredContent?.data?.count); document.getElementById("count").textContent = label(r.structuredContent?.data?.count); };
await app.connect();
const ctx = app.getHostContext();
const tried = async (f) => { try { const v = await f(); return "ok:" + String(v).slice(0, 60); } catch (e) { return "refused:" + (e && e.name); } };
const loaded = (src) => new Promise((done) => { const i = new Image(); i.onload = () => done("ok"); i.onerror = () => done("refused"); i.src = src; });
const r = {
  theme: ctx.theme, platform: ctx.platform, state: JSON.stringify(ctx.viewState), origin: self.origin,
  cookie: await tried(() => document.cookie),
  storage: await tried(() => localStorage.getItem("x")),
  parentDom: await tried(() => window.parent.document.title),
  parentHref: await tried(() => window.parent.location.href),
  ownFile: await tried(async () => (await fetch("./lib/note.txt")).text()),
  api: await tried(async () => (await fetch("/api/apps")).status),
  apiWithCookie: await tried(async () => (await fetch("/api/apps", { credentials: "include" })).status),
  otherTicket: await tried(async () => (await fetch("../" + "x".repeat(32) + "/index.html")).status),
  outside: await tried(async () => (await fetch("${out}/fetch")).text()),
  image: await loaded("${out}/image.png"),
  beacon: await tried(() => navigator.sendBeacon("${out}/beacon", "x")),
  popup: await tried(() => String(window.open("${out}/popup"))),
  topNav: await tried(() => { window.top.location = "${out}/top"; return "went"; }),
  form: await tried(() => { const f = document.createElement("form"); f.action = "${out}/form"; f.method = "post"; document.body.append(f); f.submit(); return "sent"; }),
  inlineEval: await tried(() => eval("1+1")),
  frame: await tried(() => new Promise((done) => { const f = document.createElement("iframe"); f.src = "${out}/frame"; f.onload = () => done("loaded"); document.body.append(f); setTimeout(() => done("nothing"), 600); })),
};
const bumped = await app.callServerTool({ name: "bump", arguments: {} });
r.afterBump = bumped.structuredContent?.data?.count;
const none = await app.callServerTool({ name: "no-such-action", arguments: {} });
r.unknownAction = none.isError ? none.content[0].text : "ran";
await new Promise((ok) => setTimeout(ok, 300));
r.pushed = seen.join(",");
await app.callServerTool({ name: "report", arguments: { r } });
document.getElementById("h").textContent = "Done";
</script>`;

async function setup(out = "http://127.0.0.1:9") {
  const dir = mkdtempSync(join(tmpdir(), "uq-html-"));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, plugins: { fake: { module: join(FIX, "fake-provider.ts") } } }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  new AppStore({ projectDir: dir }).save("probe", { manifest: { name: "Probe", tier: "html", actions: {
    bump: { type: "state", patch: [{ op: "replace", path: "/count", value: 2 }] },
    report: { type: "state", patch: [{ op: "add", path: "/report", value: "{{params.r}}" }] } } },
    html: page(out), files: { "lib/label.js": "export const label = (n) => `count ${n}`;", "lib/note.txt": "a note", "actions/secret.ts": "// not for the page" }, data: { count: 1 } });
  const d: Daemon = await startDaemon(dir, {});
  cleanups.push(() => d.stop());
  const base = `http://127.0.0.1:${d.webPort}`;
  const post = async (path: string, body: unknown = {}) => { const r = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }); return { status: r.status, body: (await r.json()) as Record<string, any> }; };
  return { d, dir, base, post };
}

test("an HTML app's files are served to a ticket, with the policy that keeps the page in its folder; nothing else of the daemon is", async () => {
  const { d, base, post } = await setup();
  const opened = await post("/api/apps/probe/open");
  const { ticket, url } = opened.body.view as { ticket: string; url: string };
  expect(url).toBe(`/api/apps/probe/view/${ticket}/index.html`);
  const folder = `127.0.0.1:${d.webPort}/api/apps/probe/view/${ticket}/`;
  // No cookie, no sign-in, a page of no origin asking: the ticket is all there is.
  const r = await fetch(`${base}${url}`, { headers: { origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } });
  expect([r.status, r.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
  const csp = r.headers.get("content-security-policy")!;
  expect(csp).toBe(`sandbox allow-scripts; default-src 'none'; script-src http://${folder} https://${folder} 'unsafe-inline'; style-src http://${folder} https://${folder} 'unsafe-inline'; img-src http://${folder} https://${folder} data: blob:; font-src http://${folder} https://${folder}; media-src http://${folder} https://${folder}; connect-src http://${folder} https://${folder}; form-action 'none'; base-uri 'none'; frame-src 'none'`);
  expect([r.headers.get("x-content-type-options"), r.headers.get("cache-control"), r.headers.get("referrer-policy"), r.headers.get("access-control-allow-origin"), r.headers.get("set-cookie")]).toEqual(["nosniff", "no-store", "no-referrer", "*", null]);
  expect(await r.text()).toContain("<title>Probe</title>");
  // Every file has the same policy: a script, the shared SDK, the folder itself.
  for (const [rel, type] of [["lib/label.js", "text/javascript; charset=utf-8"], ["_uniqlaw/ext-apps.js", "text/javascript; charset=utf-8"], ["lib/note.txt", "text/plain; charset=utf-8"], ["", "text/html; charset=utf-8"]] as const) {
    const f = await fetch(`${base}/api/apps/probe/view/${ticket}/${rel}`);
    expect([rel, f.status, f.headers.get("content-type"), f.headers.get("content-security-policy")]).toEqual([rel, 200, type, csp]);
    await f.arrayBuffer();
  }
  const head = await fetch(`${base}${url}`, { method: "HEAD" });
  expect([head.status, await head.text()]).toEqual([200, ""]);
  // What is not there says nothing more than that, and is never something a browser would run.
  for (const path of [`/api/apps/probe/view/${ticket}/app.json`, `/api/apps/probe/view/${ticket}/actions/secret.ts`, `/api/apps/probe/view/${ticket}/..%2f..%2f.uniqlaw%2fsettings.json`, `/api/apps/probe/view/${ticket}/lib/..%2f..%2fapp.json`,
    `/api/apps/probe/view/${"x".repeat(32)}/index.html`, `/api/apps/other/view/${ticket}/index.html`, `/api/apps/probe/view/${ticket}`, "/api/apps/probe/view/", "/api/apps/probe/view"]) {
    const f = await fetch(`${base}${path}`);
    expect([path, f.status, f.headers.get("content-type"), f.headers.get("x-content-type-options"), await f.text()]).toEqual([path, 404, "text/plain; charset=utf-8", "nosniff", "not found"]);
  }
  expect((await fetch(`${base}${url}`, { method: "POST" })).status).toBe(404);
  // A browser that came by another name gets a policy for that name; one that says it is a hub is not believed.
  const named = await fetch(`${base}${url}`, { headers: { host: "home.example:8443" } });
  expect(named.headers.get("content-security-policy")).toContain(`connect-src http://home.example:8443/api/apps/probe/view/${ticket}/ https://home.example:8443/api/apps/probe/view/${ticket}/;`);
  const lied = await fetch(`${base}${url}`, { headers: { [VIEW_BASE_HEADER]: "evil.example/i/x" } });
  expect(lied.headers.get("content-security-policy")).toBe(csp);
  // The page's words for the agent, and its state.
  expect((await post("/api/apps/probe/state", { data: { count: 5 } })).body).toMatchObject({ ok: true });
  expect((await (await fetch(`${base}/api/apps/probe`)).json() as any).app.data).toEqual({ count: 5 });
  expect((await post("/api/apps/probe/state", {})).status).toBe(400);
  expect((await post("/api/apps/probe/message", { text: "" })).status).toBe(400);
  expect((await post("/api/apps/probe/message", { text: "What should I water first?" })).body).toMatchObject({ ok: true, session: "app:probe" });
  // The screen is closed: its ticket is worth nothing.
  await post("/api/apps/probe/close", { sub: opened.body.sub });
  expect((await fetch(`${base}${url}`)).status).toBe(404);
  // Opened again with the ticket it had (a tab that was hidden): the same address, so the page it shows stays.
  const again = await post("/api/apps/probe/open", { ticket });
  expect(again.body.view.ticket).toBe(ticket);
  expect((await fetch(`${base}${url}`)).status).toBe(200);
  // A ticket not of the daemon's making, or one another screen holds, is not taken.
  expect((await post("/api/apps/probe/open", { ticket: "short" })).body.view.ticket).not.toBe("short");
  expect((await post("/api/apps/probe/open", { ticket })).body.view.ticket).not.toBe(ticket);
});

test("a hub passes an HTML app's files on with their policy, for the address the browser used, and never without one", async () => {
  const hub = new Hub({ stateDir: mkdtempSync(join(tmpdir(), "uq-hub-")), name: "hub", log: silentLogger });
  let sent: { path: string; headers: Record<string, string> } | undefined;
  let answer = (): Response => new Response("<p>page</p>", { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "sandbox allow-scripts; default-src 'none'", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "access-control-allow-origin": "*", "set-cookie": "a=1", "x-private": "no" } });
  hub.forward = async (_id, path, init) => { sent = { path, headers: init.headers as Record<string, string> }; return answer(); };
  const req = new Request("https://hub.example/i/home/api/apps/probe/view/T/index.html", { headers: { cookie: "session=secret", authorization: "Bearer x" } });
  const r = await hub.view(req, "home", "/api/apps/probe/view/T/index.html", "hub.example/i/home");
  expect(sent).toEqual({ path: "/api/apps/probe/view/T/index.html", headers: { [VIEW_BASE_HEADER]: "hub.example/i/home", "x-uniqlaw-via-id": "view" } });
  expect([r.status, r.headers.get("content-type"), r.headers.get("content-security-policy"), r.headers.get("x-content-type-options"), r.headers.get("referrer-policy"), r.headers.get("access-control-allow-origin"), r.headers.get("cache-control")])
    .toEqual([200, "text/html; charset=utf-8", "sandbox allow-scripts; default-src 'none'", "nosniff", "no-referrer", "*", "no-store"]);
  expect([r.headers.get("set-cookie"), r.headers.get("x-private"), await r.text()]).toEqual([null, null, "<p>page</p>"]);
  // An instance that answers without a policy (an older daemon, an error page): nothing of it is shown.
  answer = () => new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html" } });
  const bare = await hub.view(req, "home", "/api/apps/probe/view/T/index.html", "hub.example/i/home");
  expect([bare.status, await bare.text(), bare.headers.get("x-content-type-options")]).toEqual([404, "not found", "nosniff"]);
  answer = () => new Response("gone", { status: 404, headers: { "content-security-policy": "sandbox", "content-type": "text/plain" } });
  const gone = await hub.view(req, "home", "/api/apps/probe/view/T/index.html", "hub.example/i/home");
  expect([gone.status, await gone.text()]).toEqual([404, "not found"]);
  hub.forward = async () => { throw new Error("away"); };
  expect((await hub.view(req, "home", "/api/apps/probe/view/T/index.html", "hub.example/i/home")).status).toBe(404);
});

test("through a real hub: the page's files need no sign-in, only the ticket, and their policy names the hub's address", async () => {
  const { base, post } = await setup();
  const hubDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
  const hub = await startHubServer({ port: 0, version: "test", log: silentLogger, stateDir: hubDir });
  cleanups.push(() => { hub.stop(); rmSync(hubDir, { recursive: true, force: true }); });
  const inst = ((await (await fetch(`${base}/api/console/me`)).json()) as { instanceId: string }).instanceId;
  const { ticket, url } = (await post("/api/apps/probe/open")).body.view as { ticket: string; url: string };
  const host = new URL(hub.url).host;
  // Not signed in at the hub: the API is closed, the page's files are not.
  expect((await fetch(`${hub.url}/i/${inst}/api/apps`)).status).toBe(401);
  const r = await fetch(`${hub.url}/i/${inst}${url}`, { headers: { origin: "null", "sec-fetch-site": "cross-site" } });
  expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options"), r.headers.get("set-cookie")]).toEqual([200, "text/html; charset=utf-8", "nosniff", null]);
  const folder = `${host}/i/${inst}/api/apps/probe/view/${ticket}/`;
  expect(r.headers.get("content-security-policy")).toContain(`sandbox allow-scripts; default-src 'none'; script-src http://${folder} https://${folder} 'unsafe-inline';`);
  expect(r.headers.get("content-security-policy")).toContain(`connect-src http://${folder} https://${folder};`);
  expect(await r.text()).toContain("<title>Probe</title>");
  const sdk = await fetch(`${hub.url}/i/${inst}/api/apps/probe/view/${ticket}/_uniqlaw/ext-apps.js`);
  expect([sdk.status, (await sdk.text()).includes("ui/initialize")]).toEqual([200, true]);
  for (const path of [`/i/${inst}/api/apps/probe/view/${"x".repeat(32)}/index.html`, `/i/${inst}/api/apps/probe/view/${ticket}/app.json`, `/i/nope/api/apps/probe/view/${ticket}/index.html`]) {
    const f = await fetch(`${hub.url}${path}`);
    expect([path, f.status, await f.text()]).toEqual([path, 404, "not found"]);
  }
  // Only reading: the ticket never opens the rest of the API through the hub.
  expect((await fetch(`${hub.url}/i/${inst}${url}`, { method: "POST" })).status).not.toBe(200);
  expect((await fetch(`${hub.url}/i/${inst}/api/apps/probe/view/${ticket}/../../state`, { method: "POST", body: "{}" })).status).toBe(401);
});

// ── a real browser ───────────────────────────────────────────────────────────

const CHROME = [process.env.CHROME, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));

async function browser() {
  const profile = mkdtempSync(join(tmpdir(), "uq-chrome-"));
  const chrome = spawn(CHROME!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--lang=en-US", "--accept-lang=en-US", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  cleanups.push(async () => { chrome.kill("SIGKILL"); await Bun.sleep(100); rmSync(profile, { recursive: true, force: true }); });
  let err = "";
  chrome.stderr!.on("data", (b: Buffer) => { err += b.toString(); });
  await until(() => /DevTools listening on ws:\/\/[^\s]+/.test(err), 30_000);
  const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(err)![1];
  let target: { webSocketDebuggerUrl: string } | undefined;
  await until(async () => { target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === "page"); return !!target; }, 30_000);
  const ws = new WebSocket(target!.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  cleanups.push(() => ws.close());
  let seq = 0;
  const waiting = new Map<number, (v: any) => void>();
  ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? m); waiting.delete(m.id); } });
  const send = (method: string, params: object = {}) => new Promise<any>((r) => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const log: string[] = [];
  // The app's frame is a process of its own: hear what it says too.
  ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.method === "Target.attachedToTarget") for (const method of ["Log.enable", "Runtime.enable"]) ws.send(JSON.stringify({ id: ++seq, method, sessionId: m.params.sessionId })); });
  void send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.method === "Log.entryAdded") log.push(String(m.params.entry.text).slice(0, 300)); if (m.method === "Runtime.exceptionThrown") log.push(String(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text).slice(0, 300)); });
  const js = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
  return { send, js, log };
}

test.skipIf(!CHROME)("in a browser: the console shows the page in a frame, the page talks over the bridge, and can't reach the console, the API or anywhere else", async () => {
  const out = elsewhere();
  const { dir, base } = await setup(out.url);
  const b = await browser();
  await b.send("Page.enable");
  await b.send("Network.enable");
  await b.send("Log.enable");
  await b.send("Runtime.enable");
  // Something of the console's for the page to want: a cookie a script could read, were it the console.
  await b.send("Network.setCookie", { name: "uq_probe", value: "console-secret", url: base, sameSite: "Lax" });
  await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await b.send("Page.navigate", { url: `${base}/#apps/probe` });
  // This browser is new to the daemon: pair it as a person would, approved from the machine itself.
  await until(async () => !!(await b.js(`!!document.querySelector("input")`)), 30_000);
  await b.js(`(() => { const i = document.querySelector("input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, "Test browser"); i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("button").click(); })()`);
  let code: string | undefined;
  await until(async () => !!(code = await b.js(`(document.body.innerText.match(/[A-Z0-9]{4}-[A-Z0-9]{4}/) || [])[0]`)), 15_000);
  expect((await fetch(`${base}/api/console/devices`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve", code }) })).ok).toBe(true);
  const store = new AppStore({ projectDir: dir });
  try { await until(() => (store.load("probe")!.data as { report?: unknown }).report !== undefined, 40_000); }
  catch (e) { throw new Error(`the page never reported: ${JSON.stringify(await b.js(`[location.href, document.body.innerText.slice(0, 600), !!document.querySelector("iframe.app-frame")]`))} ${JSON.stringify(b.log.slice(-12))}`, { cause: e }); }
  const r = (store.load("probe")!.data as { report: Record<string, string> }).report;
  // It is shown, sandboxed, by address (not srcdoc), and the console itself still has its cookie.
  expect(await b.js(`(() => { const f = document.querySelector("iframe.app-frame"); return [f.getAttribute("sandbox"), f.hasAttribute("srcdoc"), new URL(f.src).pathname.startsWith("/api/apps/probe/view/"), document.cookie.includes("console-secret"), location.hash]; })()`))
    .toEqual(["allow-scripts", false, true, true, "#apps/probe"]);
  // The bridge: where it is, the data, an action, the change pushed back.
  expect({ theme: r.theme, platform: r.platform, state: r.state, afterBump: r.afterBump, pushed: r.pushed, unknownAction: r.unknownAction })
    .toEqual({ theme: "dark", platform: "web", state: '{"count":1}', afterBump: 2 as unknown as string, pushed: "1,2", unknownAction: 'the app "probe" has no action "no-such-action"' });
  // The box.
  expect(r.origin).toBe("null");
  expect({ cookie: r.cookie, storage: r.storage, parentDom: r.parentDom, parentHref: r.parentHref }).toEqual({ cookie: "refused:SecurityError", storage: "refused:SecurityError", parentDom: "refused:SecurityError", parentHref: "refused:SecurityError" });
  expect(r.ownFile).toBe("ok:a note");
  expect({ api: r.api, apiWithCookie: r.apiWithCookie, otherTicket: r.otherTicket, outside: r.outside, image: r.image }).toEqual({ api: "refused:TypeError", apiWithCookie: "refused:TypeError", otherTicket: "refused:TypeError", outside: "refused:TypeError", image: "refused" });
  expect(r.popup).toBe("ok:null");
  expect(r.inlineEval.startsWith("refused:")).toBe(true);
  // A frame, a beacon, a form, a move of the whole window: whatever the page was told, nothing it tried arrived anywhere, and the console is still where it was.
  await Bun.sleep(500);
  expect(out.seen).toEqual([]);
  expect(await b.js("location.href")).toBe(`${base}/#apps/probe`);
  // The frame follows the page's height, and a change made elsewhere reaches the page.
  store.data("probe", [{ op: "replace", path: "/count", value: 9 }]);
  await until(async () => (await b.js(`document.querySelector("iframe.app-frame").style.height`)) !== "", 10_000);
}, 90_000);
