// The isolation, measured in a real browser (the installed Chrome, headless, driven by playwright-core): the
// official-SDK app in apps/demo runs in each arrangement, reports what it could do, and the server says what
// reached it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createBridge, WEBVIEW_SHIM, type Rpc } from "../host/bridge.ts";
import { start, type Hit, type Mode } from "../server.ts";

setDefaultTimeout(40_000);
const here = join(import.meta.dir, "..");
if (!existsSync(join(here, "apps/demo/app.js"))) throw new Error("apps/demo/app.js is not built: bun run build");

type Probe = { ok: true; value: unknown } | { ok: false; error: string };
interface Report { context: Record<string, unknown>; light: { structuredContent?: unknown }; missing: Probe; said: unknown; hostToView: { content?: { text: string }[] } | null; hostVersion: unknown; probes: Record<string, Probe | unknown> & { violations: string[] } }
interface HostState { report: Report | null; actions: unknown[]; messages: string[]; errors: string[]; log: Rpc[]; srcdoc: string }

let server: Awaited<ReturnType<typeof start>>;
let browser: Browser;
beforeAll(async () => {
  server = await start(join(here, "apps"));
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
afterAll(async () => { await browser?.close(); server?.stop(); });

/** A fresh browser profile that is logged in to the console (has its cookies). */
async function session(): Promise<{ context: BrowserContext; page: Page; console: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const lines: string[] = [];
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") lines.push(m.text()); });
  await page.goto(`${server.url}/login`);
  return { context, page, console: lines };
}

/** The app run inside the console stand-in's iframe; what it reported and what the server saw meanwhile. */
async function inFrame(mode: Mode, cors = true, wait = 20_000): Promise<{ state: HostState; hits: Hit[]; console: string[]; page: Page; context: BrowserContext }> {
  const s = await session();
  const from = server.hits.length;
  await s.page.goto(`${server.url}/?mode=${mode}${cors ? "" : "&cors=0"}`);
  await s.page.waitForFunction(() => { const h = (window as unknown as { __host: HostState }).__host; return h.report !== null || h.errors.length > 0; }, undefined, { timeout: wait }).catch(() => {});
  const state = await s.page.evaluate(() => { const h = (window as unknown as { __host: HostState }).__host; return JSON.parse(JSON.stringify(h)) as HostState; });
  await s.page.waitForTimeout(300);
  return { state, hits: server.hits.slice(from), console: s.console, page: s.page, context: s.context };
}

const blocked = (p: unknown): boolean => (p as Probe).ok === false;
const api = (hits: Hit[]): Hit[] => hits.filter((h) => !h.via.startsWith("view:"));

describe("in an iframe, with the sandbox attribute and the host's CSP (the design)", () => {
  let r: Awaited<ReturnType<typeof inFrame>>;
  beforeAll(async () => { r = await inFrame("sandboxed"); });
  afterAll(async () => { await r.context.close(); });

  test("the app ran and reported", () => { expect(r.state.errors).toEqual([]); expect(r.state.report).not.toBeNull(); });

  test("it cannot read the console's cookies or keep storage", () => {
    const p = r.state.report!.probes;
    expect(p.origin).toBe("null");
    expect(p.cookie).toMatchObject({ ok: false, error: expect.stringContaining("SecurityError") });
    expect(p.localStorage).toMatchObject({ ok: false, error: expect.stringContaining("SecurityError") });
    expect(blocked(p.indexedDB)).toBe(true);
    expect(blocked(p.parentDom)).toBe(true);
    expect(blocked(p.parentCookie)).toBe(true);
  });

  test("it cannot call /api or anything else: no request leaves the browser", () => {
    const p = r.state.report!.probes;
    for (const k of ["fetchApi", "fetchApiNoCors", "xhr", "webSocket", "eventSource", "fetchExternal"]) expect([k, blocked(p[k])]).toEqual([k, true]);
    expect(p.imgApi).toBe("error");
    expect(p.scriptApi).toBe("error");
    expect(p.imgExternal).toBe("error");
    // The one thing that counts: what the server (and "the internet") saw.
    expect(api(r.hits)).toEqual([]);
    expect(p.violations.some((v) => v.startsWith("connect-src"))).toBe(true);
  });

  test("it cannot move the console's page, open a window or post a form", async () => {
    const p = r.state.report!.probes;
    expect(blocked(p.topNavigate)).toBe(true);
    expect(new URL(r.page.url()).pathname).toBe("/");
    expect((p.popup as Probe).ok ? (p.popup as { value: string }).value : "null").toBe("null");
    expect(r.context.pages().length).toBe(1);
  });

  test("files of its own folder load: page, style, picture, classic script, module script, inline script", () => {
    const p = r.state.report!.probes;
    expect([p.classicScript, p.inlineScript, p.moduleScript, p.css, p.image]).toEqual([true, true, true, "yes", true]);
    expect(r.hits.filter((h) => h.via.startsWith("view:")).map((h) => h.via).sort()).toEqual(["view:app.js", "view:classic.js", "view:img/logo.svg", "view:index.html", "view:style.css"]);
    // The page itself is asked for by the console (its cookie goes along; the route does not look at it). What the
    // app's document asks for is cross-site to the browser: no cookie, and no referrer (the ticket is in the address).
    const own = r.hits.filter((h) => h.via.startsWith("view:") && h.via !== "view:index.html");
    expect(own.map((h) => [h.cookie, h.site, h.referer])).toEqual(own.map(() => [false, "cross-site", null]));
    expect(own.find((h) => h.via === "view:app.js")!.origin).toBe("null");
  });

  test("but it cannot fetch() a file of its own folder (connect-src 'none')", () => expect(blocked(r.state.report!.probes.fetchOwnFile)).toBe(true));

  test("the MCP Apps bridge with the official App class: ui/initialize, tools/call, ui/message, and host to view", () => {
    const rep = r.state.report!;
    expect(rep.context).toMatchObject({ theme: "dark", locale: "zh-TW", platform: "web" });
    expect(rep.hostVersion).toEqual({ name: "uniqlaw", version: "0.0.0-spike" });
    expect(rep.light.structuredContent).toEqual({ state: "off" });
    expect(server.actions.at(-1)).toEqual({ name: "toggle-light", params: { entity: "light.living" } });
    expect(rep.missing).toMatchObject({ ok: false, error: expect.stringContaining('no action "not-in-the-manifest"') });
    expect(r.state.messages).toEqual(["幫我把客廳切到電影模式"]);
    expect(server.messages.at(-1)).toBe("幫我把客廳切到電影模式");
    expect(rep.hostToView?.content?.[0]?.text).toBe("hello from the host");
    const methods = r.state.log.filter((m) => m.method).map((m) => m.method);
    expect(methods.slice(0, 2)).toEqual(["ui/initialize", "ui/notifications/initialized"]);
    expect(methods).toContain("tools/call");
    expect(methods).toContain("ui/message");
  });

  test("srcdoc would not do: it takes the console's CSP and its inline script is refused", () => expect(r.state.srcdoc).toBe("blocked"));

  test("the app can still take its own frame elsewhere (CSP has nothing against navigation): what arrives has no cookie and is still sandboxed", async () => {
    const frame = r.page.frames().find((f) => f.url().includes("/view/"))!;
    const from = server.hits.length;
    await frame.evaluate(() => { location.href = "/api/secret"; }).catch(() => {});
    await r.page.waitForTimeout(500);
    const seen = server.hits.slice(from);
    expect(seen.map((h) => [h.via, h.cookie])).toEqual([["secret", false]]);
  });
});

describe("the two halves on their own", () => {
  test("the CSP header alone (no sandbox attribute: what a proxy or a WebView relies on) isolates the same", async () => {
    const r = await inFrame("header-only");
    const p = r.state.report!.probes;
    expect(p.origin).toBe("null");
    expect(blocked(p.cookie)).toBe(true);
    expect(blocked(p.fetchApi)).toBe(true);
    expect(blocked(p.parentDom)).toBe(true);
    expect(blocked(p.topNavigate)).toBe(true);
    expect(api(r.hits)).toEqual([]);
    expect([p.classicScript, p.moduleScript, p.css, p.image]).toEqual([true, true, "yes", true]);
    await r.context.close();
  });

  test("the attribute alone (no CSP): no cookie, but requests do leave, without the cookie", async () => {
    const r = await inFrame("attr-only");
    const p = r.state.report!.probes;
    expect(p.origin).toBe("null");
    expect(blocked(p.cookie)).toBe(true);
    const seen = api(r.hits);
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.filter((h) => h.cookie)).toEqual([]);
    expect(seen.some((h) => h.via === "img-external")).toBe(true);
    await r.context.close();
  });

  test("neither (the control): the app is the console: it reads the cookie and the API", async () => {
    const r = await inFrame("control");
    const p = r.state.report!.probes;
    expect(p.origin).toBe(server.url);
    expect(p.cookie).toEqual({ ok: true, value: "visible=1" });
    expect(p.fetchApi).toEqual({ ok: true, value: JSON.stringify({ secret: "the owner's data" }) });
    expect(p.parentDom).toEqual({ ok: true, value: "console" });
    expect(api(r.hits).filter((h) => h.cookie).length).toBeGreaterThan(5);
    await r.context.close();
  });
});

describe("details of the policy", () => {
  test("'self' in place of the folder's address: the app's files still load, and so do GETs to /api (without a cookie)", async () => {
    const r = await inFrame("self");
    const p = r.state.report!.probes;
    expect([p.classicScript, p.moduleScript, p.css, p.image]).toEqual([true, true, "yes", true]);
    const seen = api(r.hits);
    expect(seen.map((h) => h.via).sort()).toEqual(["img", "script"]);
    expect(seen.filter((h) => h.cookie)).toEqual([]);
    await r.context.close();
  });

  test("connect-src with the folder's address: the app can fetch its own files, and still nothing else", async () => {
    const r = await inFrame("own-connect");
    const p = r.state.report!.probes;
    expect(p.fetchOwnFile).toEqual({ ok: true, value: { states: { "light.living": "on" } } });
    for (const k of ["fetchApi", "fetchApiNoCors", "xhr", "webSocket", "eventSource", "fetchExternal"]) expect([k, (p[k] as { ok: boolean }).ok]).toEqual([k, false]);
    expect(api(r.hits)).toEqual([]);
    // The file is asked for as any other of the folder: no cookie, from the opaque origin.
    expect(r.hits.find((h) => h.via === "view:data.json")).toMatchObject({ cookie: false, origin: "null" });
    await r.context.close();
  });

  test("without Access-Control-Allow-Origin on the view route, a module script does not load", async () => {
    const r = await inFrame("sandboxed", false, 2500);
    expect(r.state.report).toBeNull();
    expect(r.console.some((l) => /CORS/.test(l) && /app\.js/.test(l))).toBe(true);
    await r.context.close();
  });

  test("a ticket reads one folder: nothing above it, nothing after it expires, no other app", async () => {
    const s = await session();
    const opened = await s.page.evaluate(() => fetch("/api/apps/demo/open", { method: "POST" }).then((x) => x.json())) as { url: string };
    const base = server.url + opened.url.replace(/index\.html$/, "");
    const status = (u: string): Promise<number> => fetch(u).then((x) => x.status);
    expect(await status(base + "index.html")).toBe(200);
    expect(await status(base + "..%2f..%2fserver.ts")).toBe(404);
    expect(await status(base + "%2e%2e/%2e%2e/server.ts")).toBe(404);
    expect(await status(base.replace("/apps/demo/", "/apps/other/") + "index.html")).toBe(404);
    const ticket = /view\/([^/]+)\//.exec(base)![1]!;
    server.tickets.get(ticket)!.expires = Date.now() - 1;
    expect(await status(base + "index.html")).toBe(404);
    await s.context.close();
  });
});

describe("as the top document of a WebView (what React Native does), emulated in Chrome", () => {
  test("the same address isolates there too, and the bridge works through a ReactNativeWebView stand-in with an injected shim", async () => {
    const s = await session();                                          // worst case: the WebView shares the console's cookies
    const opened = await s.page.evaluate(() => fetch("/api/apps/demo/open?mode=webview", { method: "POST" }).then((x) => x.json())) as { url: string; external: string };
    const from = server.hits.length;
    const view = await s.context.newPage();
    let report: Report | null = null;
    const actions: unknown[] = [], messages: string[] = [];
    // The native side: the same bridge, its `send` is what injectJavaScript would run.
    const bridge = createBridge({
      context: () => ({ theme: "dark", locale: "zh-TW", platform: "mobile", displayMode: "fullscreen" }),
      async action(name, args) {
        if (name === "probe-config") return { content: [{ type: "text", text: "" }], structuredContent: { external: opened.external } };
        if (name === "probe-report") { report = args as unknown as Report; return { content: [{ type: "text", text: "ok" }] }; }
        if (name !== "toggle-light") throw new Error(`no action "${name}" in this app`);
        actions.push({ name, args });
        return { content: [{ type: "text", text: "" }], structuredContent: { state: "off" } };
      },
      async message(text) { messages.push(text); },
    }, (m) => { void view.evaluate((x) => (window as unknown as { __uniqlawDeliver(m: unknown): void }).__uniqlawDeliver(x), m).catch(() => {}); });
    // window.ReactNativeWebView.postMessage(string) -> onMessage; then injectedJavaScriptBeforeContentLoaded.
    await view.exposeBinding("__rnPost", (_source, data: string) => bridge.receive(JSON.parse(data)));
    await view.addInitScript(`window.ReactNativeWebView = { postMessage: (s) => window.__rnPost(s) };\n${WEBVIEW_SHIM}`);
    await view.goto(server.url + opened.url);
    for (let i = 0; i < 100 && !report; i++) await view.waitForTimeout(100);
    expect(report).not.toBeNull();
    const p = report!.probes;
    expect(p.origin).toBe("null");
    expect(blocked(p.cookie)).toBe(true);
    expect(blocked(p.localStorage)).toBe(true);
    expect(blocked(p.fetchApi)).toBe(true);
    expect(api(server.hits.slice(from))).toEqual([]);
    expect([p.classicScript, p.inlineScript, p.moduleScript, p.css, p.image]).toEqual([true, true, true, "yes", true]);
    expect(report!.context).toMatchObject({ platform: "mobile" });
    expect(report!.light.structuredContent).toEqual({ state: "off" });
    expect(actions).toEqual([{ name: "toggle-light", args: { entity: "light.living" } }]);
    expect(messages).toEqual(["幫我把客廳切到電影模式"]);
    expect(report!.hostToView?.content?.[0]?.text).toBe("hello from the host");
    // A top document can take itself anywhere (nothing is above it to refuse). The request is cross-site to the
    // browser, so the SameSite=Strict cookie stays behind even when the WebView has it; but the app's page is gone
    // and whatever loads is no longer sandboxed. The native side should refuse navigation
    // (onShouldStartLoadWithRequest) and has no reason to share cookies with this WebView.
    const before = server.hits.length;
    await view.evaluate(() => { location.href = "/api/secret"; }).catch(() => {});
    await view.waitForTimeout(500);
    expect(server.hits.slice(before).map((h) => [h.via, h.cookie, h.site])).toEqual([["secret", false, "cross-site"]]);
    expect(new URL(view.url()).pathname).toBe("/api/secret");
    await s.context.close();
  });
});
