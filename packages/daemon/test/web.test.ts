import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { startDaemon, startHubServer, type Daemon } from "../src/index.ts";
import { tailFile } from "../src/api.ts";
import { instances } from "./fixtures/fake-platform.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));

function project(extra: Record<string, unknown> = {}, token = `web-${Math.random()}`) {
  const dir = mkdtempSync(join(tmpdir(), "uq-web-"));
  mkdirSync(join(dir, ".uniqlaw", "jobs"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "jobs", "standup.md"), "---\nschedule: \"0 9 * * 1-5\"\nreplyTo: tg:100\n---\nSummarise yesterday.\n");
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({
    profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 },
    plugins: { fake: { module: join(FIX, "fake-provider.ts") }, tg: { module: join(FIX, "fake-platform.ts"), token } },
    ...extra,
  }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function start(dir: string, opts: Parameters<typeof startDaemon>[1] = {}): Promise<Daemon> {
  const d = await startDaemon(dir, opts);
  cleanups.push(() => d.stop());
  // Platforms connect in the background (channel supervisor).
  for (let i = 0; i < 200 && d.channels.health().some((c) => c.state !== "connected"); i++) await Bun.sleep(5);
  return d;
}
const sendHi = (text = "hello") => instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" },
  ref: { platform: "tg", chatId: "100", messageId: "1" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
const until = async (c: () => boolean | Promise<boolean>, ms = 3000) => { const e = Date.now() + ms; while (!(await c())) { if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(20); } };

test("console page + bundled assets are served (public shell, CSP, immutable chunks)", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  const page = await fetch(`${base}/`, { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" } });
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const html = await page.text();
  expect(html).toContain("<title>UniQlaw</title>");
  // The theme boot script is inline; the CSP allows exactly it, by hash.
  const boot = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const hash = createHash("sha256").update(boot).digest("base64");
  expect(page.headers.get("content-security-policy")).toContain(`script-src 'self' 'sha256-${hash}'`);
  const js = html.match(/src="\.?\/?(chunk-[\w-]+\.js)"/)?.[1];
  const css = html.match(/href="\.?\/?(chunk-[\w-]+\.css)"/)?.[1];
  expect(js && css).toBeTruthy();
  const jsRes = await fetch(`${base}/${js}`);
  expect(jsRes.headers.get("content-type")).toContain("javascript");
  expect(jsRes.headers.get("cache-control")).toContain("immutable");
  expect(await jsRes.text()).toContain("/api/console/pair");
  expect((await fetch(`${base}/${css}`)).status).toBe(200);
  expect((await fetch(`${base}/nope.js`)).status).toBe(404);
});

test("agents, transcript, jobs, logs, stop/reset; v2 endpoints still work", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  sendHi("what's up");
  let entries: { kind: string; text: string }[] = [];
  await until(async () => {
    entries = ((await (await fetch(`${base}/api/sessions/tg%3A100/transcript`)).json()) as { entries: typeof entries }).entries;
    return entries.some((e) => e.kind === "turn_end");
  });
  expect(entries.map((e) => e.kind)).toEqual(["prompt", "assistant", "turn_end"]);
  expect(entries[0]!.text).toContain("Message: what's up");
  expect(entries[1]!.text).toBe("echo: Message: what's up");

  const agents = (await (await fetch(`${base}/api/agents`)).json()) as { agents: { name: string; providerSessionId: string; lastTarget: { chatId: string }; pending: number }[] };
  expect(agents.agents.find((a) => a.name === "tg:100")).toMatchObject({ providerSessionId: "p-tg:100", lastTarget: { chatId: "100" }, pending: 0 });

  const jobs = (await (await fetch(`${base}/api/jobs`)).json()) as { jobs: { name: string; replyTo: string; next: string }[] };
  expect(jobs.jobs[0]).toMatchObject({ name: "standup", replyTo: "tg:100" });
  expect(Date.parse(jobs.jobs[0]!.next)).toBeGreaterThan(Date.now());

  const logs = (await (await fetch(`${base}/api/logs?lines=5`)).json()) as { lines: string[] };
  expect(logs.lines.length).toBeGreaterThan(0);
  expect(logs.lines.length).toBeLessThanOrEqual(5);

  expect(await (await fetch(`${base}/api/sessions/tg%3A100/stop`, { method: "POST" })).json()).toMatchObject({ ok: true, stopped: false });
  expect(await (await fetch(`${base}/api/sessions/tg%3A100/reset`, { method: "POST" })).json()).toMatchObject({ ok: true });
  expect((await fetch(`${base}/api/sessions/nope/reset`, { method: "POST" })).status).toBe(404);

  expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({ ok: true });
  expect(await (await fetch(`${base}/api/send`, { method: "POST", body: JSON.stringify({ target: "tg:100", text: "x" }) })).json()).toMatchObject({ ok: true, inboxOwner: "tg:100" });
});

test("SSE stream emits state, turn and transcript events", async () => {
  const d = await start(project());
  const res = await fetch(`http://127.0.0.1:${d.webPort}/api/events`);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const seen = new Set<string>();
  const pump = (async () => {
    while (!(seen.has("turn_start") && seen.has("turn_end") && seen.has("transcript") && seen.has("state"))) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
      for (const m of buf.matchAll(/^event: (\w+)$/gm)) seen.add(m[1]!);
    }
  })();
  await until(() => seen.has("hello"));
  sendHi();
  await Promise.race([pump, Bun.sleep(3000)]);
  await reader.cancel();
  expect([...seen].filter((e) => e !== "message").sort()).toEqual(["hello", "state", "transcript", "turn_end", "turn_start"]);
  expect(seen.has("message")).toBe(true);                                             // the chat message that came in
});

test("web.token: required when set (no local trust); cookie login; the app shell stays public", async () => {
  process.env.UQ_TEST_WEB_TOKEN = "s3cret";
  const d = await start(project({ web: { token: { env: "UQ_TEST_WEB_TOKEN" } } }));
  const base = `http://127.0.0.1:${d.webPort}`;
  expect((await fetch(`${base}/api/agents`)).status).toBe(401);
  expect((await fetch(`${base}/`)).status).toBe(200);
  expect((await fetch(`${base}/api/agents`, { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
  const login = await fetch(`${base}/?token=s3cret`, { redirect: "manual" });
  expect(login.status).toBe(302);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await fetch(`${base}/api/agents`, { headers: { cookie } })).status).toBe(200);
  expect((await fetch(`${base}/api/agents`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await fetch(`${base}/?token=wrong`, { redirect: "manual" })).status).toBe(200); // no cookie for a wrong token
});

// What a browser adds to every same-origin fetch.
const browser = (base: string, extra: Record<string, string> = {}) => ({ origin: base, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", ...extra });

test("CSRF / rebinding: browsers and proxied requests are never local-trusted; cross-site writes are refused", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  const post = (headers: Record<string, string>, body = JSON.stringify({ target: "tg:100", text: "x" })) => fetch(`${base}/api/send`, { method: "POST", headers, body });
  // The CLI / curl from this machine: trusted (v2 compatible, no content-type needed).
  expect((await post({})).status).toBe(200);
  // A page on another site.
  expect((await post({ origin: "https://evil.example", "content-type": "application/json" })).status).toBe(403);
  expect((await post({ "sec-fetch-site": "cross-site", "content-type": "application/json" })).status).toBe(403);
  // Same origin but a form post (no preflight).
  expect((await post({ ...browser(base), "content-type": "text/plain" })).status).toBe(403);
  // Same-origin browser without a paired device: not trusted even on loopback.
  expect((await post({ ...browser(base), "content-type": "application/json" })).status).toBe(401);
  expect((await fetch(`${base}/api/agents`, { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" } })).status).toBe(401);
  // DNS rebinding: a non-loopback Host name.
  expect((await fetch(`${base}/api/agents`, { headers: { host: "rebind.example:80" } })).status).toBe(401);
  // Through a reverse proxy on this machine (web.trustedProxies: loopback by default): the caller is the one it names.
  expect((await fetch(`${base}/api/agents`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(401);
  expect((await fetch(`${base}/api/agents`, { headers: { forwarded: "for=203.0.113.9" } })).status).toBe(401);
  expect((await fetch(`${base}/api/agents`, { headers: { "x-real-ip": "203.0.113.9" } })).status).toBe(401);
  expect((await fetch(`${base}/api/agents`, { headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" } })).status).toBe(401);
  expect((await fetch(`${base}/api/agents`, { headers: { "x-forwarded-for": "127.0.0.1" } })).status).toBe(200);
});

test("web.trustedProxies: headers from a connection that is not a trusted proxy are ignored", async () => {
  const d = await start(project({ web: { trustedProxies: [] } }));
  // Nothing is trusted: the loopback connection is the caller, whatever it says (an unlisted proxy there is the
  // operator's to answer for).
  expect((await fetch(`http://127.0.0.1:${d.webPort}/api/agents`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(200);
  await expect(start(project({ web: { trustedProxies: ["nope"] } }))).rejects.toThrow(/trustedProxies/);
});

test("web.localTrust: false — even the CLI needs a credential", async () => {
  const d = await start(project({ web: { localTrust: false } }));
  expect((await fetch(`http://127.0.0.1:${d.webPort}/api/agents`)).status).toBe(401);
});

test("console pairing over HTTP: request → approve (CLI) → cookie → use → logout revokes", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  const jpost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  const req = await (await jpost("/api/console/pair", { name: "Test browser" }, browser(base))).json() as { requestId: string; pollToken: string; code: string };
  expect(req.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  expect(await (await jpost("/api/console/pair/poll", req, browser(base))).json()).toMatchObject({ status: "pending" });

  // The pending list is visible to the CLI (local), not to the unpaired browser.
  expect((await fetch(`${base}/api/console/devices`, { headers: browser(base) })).status).toBe(401);
  const list = await (await fetch(`${base}/api/console/devices`)).json() as { pending: { code: string }[] };
  expect(list.pending.map((p) => p.code)).toEqual([req.code]);
  const ok = await (await jpost("/api/console/devices", { action: "approve", code: req.code, fromLabel: "cli" })).json() as { device: { id: string; approvedBy: string } };
  expect(ok.device.approvedBy).toBe("cli");

  const done = await jpost("/api/console/pair/poll", req, browser(base));
  const body = await done.json() as { status: string; token?: string };
  expect(body.status).toBe("approved");
  expect(body.token).toBeUndefined();                                   // browsers only get the HttpOnly cookie
  const setCookie = done.headers.get("set-cookie")!;
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  const cookie = setCookie.split(";")[0]!;

  const me = await (await fetch(`${base}/api/console/me`, { headers: { ...browser(base), cookie } })).json() as { auth: string; device: { id: string; name: string } };
  expect(me).toMatchObject({ auth: "device", device: { id: ok.device.id, name: "Test browser" } });
  expect((await jpost("/api/send", { target: "tg:100", text: "from console" }, { ...browser(base), cookie })).status).toBe(200);
  // The cookie does not help a cross-site request.
  expect((await jpost("/api/send", { target: "tg:100", text: "x" }, { origin: "https://evil.example", cookie })).status).toBe(403);

  const out = await jpost("/api/console/logout", {}, { ...browser(base), cookie });
  expect(out.headers.getSetCookie().some((c) => c.startsWith("uq_dev=;"))).toBe(true);
  expect((await fetch(`${base}/api/console/me`, { headers: { ...browser(base), cookie } })).status).toBe(401);
});

test("console pairing for a non-browser client returns the token in the body; Bearer uqd_ works", async () => {
  const d = await start(project({ web: { localTrust: false } }));
  const base = `http://127.0.0.1:${d.webPort}`;
  const r = await (await fetch(`${base}/api/console/pair`, { method: "POST", body: "{}" })).json() as { requestId: string; pollToken: string; code: string };
  d.manager.consoleDevices.approve(r.code, "test");
  const p = await (await fetch(`${base}/api/console/pair/poll`, { method: "POST", body: JSON.stringify(r) })).json() as { token: string };
  expect(p.token).toMatch(/^uqd_/);
  expect((await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${p.token}` } })).status).toBe(200);
});

test("transcript is bounded per session", async () => {
  const { StateStore, TranscriptStore } = await import("@uniqlaw/core");
  const dir = mkdtempSync(join(tmpdir(), "uq-tr-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore(join(dir, "s.db"));
  cleanups.push(() => store.close());
  const t = new TranscriptStore(store, 10);
  for (let i = 0; i < 25; i++) t.append("a", "assistant", `m${i}`);
  t.append("b", "prompt", "other");
  const a = t.list("a");
  expect(a.map((e) => e.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 15}`));
  expect(t.list("a", 100, a[7]!.id).map((e) => e.text)).toEqual(["m23", "m24"]);
  expect(t.list("b")).toHaveLength(1);
});

test("tailFile reads only the end", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-tail-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "x.log");
  writeFileSync(f, Array.from({ length: 50000 }, (_, i) => `line ${i}`).join("\n") + "\n");
  expect(tailFile(f, 3)).toEqual(["line 49997", "line 49998", "line 49999"]);
  expect(tailFile(join(dir, "missing"), 3)).toEqual([]);
});

test("restart API: a session is only trusted as the requester with proof (its gateway token, or web.token)", async () => {
  const dir = project();
  const d = await start(dir, { onRestart: () => false });
  const base = `http://127.0.0.1:${d.webPort}`;
  await sendHi();
  await until(() => !!d.manager.runtimes.get("tg:100") && d.manager.runtimes.get("tg:100")!.state !== "opening");
  const { readFileSync } = await import("node:fs");
  const tok = (JSON.parse(readFileSync(join(dir, ".uniqlaw", "gateway.json"), "utf8")) as { tokens: Record<string, string> }).tokens["tg:100"]!;
  const ask = async (body: Record<string, unknown>) => {
    const r = await (await fetch(`${base}/api/restart`, { method: "POST", body: JSON.stringify({ in: "10m", ...body }) })).json() as { requestedBy: string[] };
    await fetch(`${base}/api/restart`, { method: "POST", body: JSON.stringify({ cancel: true }) });
    return r.requestedBy;
  };
  expect(await ask({ from: "tg:100" })).toEqual(["api"]);                         // a claim alone: ignored
  expect(await ask({ from: "tg:100", fromToken: "nope" })).toEqual(["api"]);
  expect(await ask({ fromLabel: "tg:100" })).toEqual(["api"]);
  expect(await ask({ from: "tg:100", fromToken: tok })).toEqual(["tg:100"]);       // proven
  expect(await ask({ from: "cli" })).toEqual(["cli"]);                             // not a session: a plain label
});

test("a start takes nothing over from the previous process before runtime.json is written and beforeResume agrees", async () => {
  const dir = project();
  const { StateStore, RECORD_KEY } = await import("@uniqlaw/core");
  const { existsSync, readFileSync } = await import("node:fs");
  const seed = new StateStore(join(dir, ".uniqlaw", "state.db"));
  seed.set(RECORD_KEY, JSON.stringify({ id: "r", kind: "restart", requestedBy: ["cli"], reasons: [], requestedAt: 0, stoppedAt: 0, targets: {},
    interrupted: [], deferred: 1, openTasks: [] }));
  seed.pushDeferred("tg:100", { origin: { kind: "human", platform: "tg", channelKey: "tg:100", sender: { id: "7", name: "Hans" }, replyTarget: { platform: "tg", chatId: "100" },
    ref: { platform: "tg", chatId: "100", messageId: "1" }, trusted: true }, item: { text: "held", receivedAt: 0, sourceLine: "[x]" }, attachments: [] });
  seed.close();
  let release!: (go: boolean) => void;
  const gate = new Promise<boolean>((r) => { release = r; });
  const starting = startDaemon(dir, { onRestart: () => false, beforeResume: () => gate });
  await until(() => existsSync(join(dir, ".uniqlaw", "runtime.json")), 5000);
  const peek = () => { const st = new StateStore(join(dir, ".uniqlaw", "state.db")); try { return { record: !!st.get(RECORD_KEY), deferred: st.listDeferred().length }; } finally { st.close(); } };
  expect(peek()).toEqual({ record: true, deferred: 1 });   // up, but nothing consumed yet
  release(false);                                            // abandoned (the parent gave up on us)
  const d = await starting;
  cleanups.push(() => d.stop());
  expect(peek()).toEqual({ record: true, deferred: 1 });   // still there for the process that takes over
  expect(JSON.parse(readFileSync(join(dir, ".uniqlaw", "runtime.json"), "utf8")).pid).toBe(process.pid);
});

test("settings editor: secrets masked, validated (core + plugin schema), etag, lockout confirm, atomic write with history", async () => {
  const dir = project({ env: { API_KEY: "sk-plain", FROM_ENV: { env: "HOME" } } }, "bot-secret");
  const d = await start(dir);
  const base = `http://127.0.0.1:${d.webPort}`;
  const put = (body: unknown, method = "PUT", path = "/api/settings") => fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  type Got = { settings: Record<string, any>; masked: string[]; mask: string; etag: string };
  const got = await (await fetch(`${base}/api/settings`)).json() as Got;
  expect(got.settings.env).toEqual({ API_KEY: got.mask, FROM_ENV: { env: "HOME" } });   // refs stay visible
  expect(got.settings.plugins.tg.token).toBe(got.mask);
  expect(got.masked.sort()).toEqual(["env.API_KEY", "plugins.tg.token"]);
  expect(JSON.stringify(got)).not.toContain("bot-secret");

  // Invalid: core schema, then a plugin's own schema.
  const bad = await (await put({ settings: { ...got.settings, queue: { mode: "nope" } }, etag: got.etag })).json() as { errors: string[] };
  expect(bad.errors.join()).toContain("queue.mode");
  const badPlugin = await (await put({ settings: { ...got.settings, plugins: { ...got.settings.plugins, tg: { ...got.settings.plugins.tg, token: 5 } } } }, "POST", "/api/settings/validate")).json() as { ok: boolean; errors: string[] };
  expect(badPlugin.ok).toBe(false);
  expect(badPlugin.errors.join()).toContain("plugins.tg: token");

  // Stale etag → 409; web.* change → needs confirm.
  const edit = { ...got.settings, timezone: "Asia/Taipei" };
  expect((await put({ settings: edit, etag: "stale" })).status).toBe(409);
  const risky = await (await put({ settings: { ...edit, web: { localTrust: false } }, etag: got.etag })).json() as { needsConfirm?: string[] };
  expect(risky.needsConfirm).toEqual(["web.localTrust"]);
  const saved = await (await put({ settings: edit, etag: got.etag })).json() as { ok: boolean; etag: string };
  expect(saved.ok).toBe(true);

  const onDisk = JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8"));
  expect(onDisk).toMatchObject({ timezone: "Asia/Taipei", env: { API_KEY: "sk-plain" }, plugins: { tg: { token: "bot-secret" } } });   // masked values kept
  expect(statSync(join(dir, ".uniqlaw", "settings.json")).mode & 0o777).toBe(0o600);
  const hist = await (await fetch(`${base}/api/settings/history`)).json() as { entries: { name: string }[] };
  expect(hist.entries).toHaveLength(1);
  const old = await (await fetch(`${base}/api/settings/history/${hist.entries[0]!.name}`)).json() as { settings: Record<string, any> };
  expect(old.settings.timezone).toBeUndefined();
  expect(JSON.stringify(old)).not.toContain("bot-secret");
  expect((await fetch(`${base}/api/settings/history/..%2Fsettings.json`)).status).toBe(400);
  // A masked value with nothing behind it is refused.
  const ghost = await (await put({ settings: { ...edit, env: { NEW: got.mask } }, etag: saved.etag })).json() as { errors: string[] };
  expect(ghost.errors[0]).toContain("env.NEW");
});

test("console chat over HTTP and the dreams view", async () => {
  const dir = project({ memory: { enabled: true } });
  mkdirSync(join(dir, "memory", ".history"), { recursive: true });
  writeFileSync(join(dir, "memory", "DREAMS.md"), "# Dream diary\n\n## 2026-11-30\n\nI dreamt of tests.\n");
  writeFileSync(join(dir, "memory", "MEMORY.md"), "- likes tea\n");
  writeFileSync(join(dir, "memory", ".history", "MEMORY-2026-11-30T00-00-00-000Z.md"), "- likes coffee\n");
  const d = await start(dir);
  const base = `http://127.0.0.1:${d.webPort}`;
  const events: { type: string; op?: string; text?: string }[] = [];
  d.manager.events.on("event", (e) => events.push(e));
  sendHi("first");
  await until(() => events.some((e) => e.type === "turn_end"));
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await post("/api/sessions/tg%3A100/send", { text: "" })).status).toBe(400);
  expect((await post("/api/sessions/tg%3A100/send", { text: "from the console" })).status).toBe(200);
  await until(() => events.some((e) => e.type === "console" && !!e.text?.includes("from the console")));
  expect(instances.at(-1)!.sent.some((m) => m.text.includes("from the console"))).toBe(false);
  expect((await post("/api/console/choice", { id: "nope", index: 0 })).status).toBe(404);

  const dr = await (await fetch(`${base}/api/dreams`)).json() as { diary: string; memory: string; history: string[] };
  expect(dr.diary).toContain("I dreamt of tests.");
  // The daemon's start ran the one-time provenance migration; its backup (premigration-MEMORY-…) is not a dream version.
  expect(dr.memory).toBe("- likes tea <!-- by:unknown -->\n");
  expect(dr.history).toEqual(["MEMORY-2026-11-30T00-00-00-000Z.md"]);
  expect(readdirSync(join(dir, "memory", ".history")).some((f) => f.startsWith("premigration-MEMORY-"))).toBe(true);
  const h = await (await fetch(`${base}/api/dreams/history/${dr.history[0]}`)).json() as { text: string };
  expect(h.text).toBe("- likes coffee\n");
  // What the next sweep will look at; dreaming has no manual trigger.
  expect((dr as unknown as { stats: Record<string, number> }).stats).toMatchObject({ shortTerm: expect.any(Number), ready: expect.any(Number) });
  expect((await post("/api/dream", {})).status).toBe(404);
});

test("console theme: the server default comes with /me; PUT writes only web.theme and needs no confirm", async () => {
  const dir = project({ web: { theme: { preset: "slate" } } });
  const d = await start(dir);
  const base = `http://127.0.0.1:${d.webPort}`;
  const me = await (await fetch(`${base}/api/console/me`)).json() as { theme: unknown };
  expect(me.theme).toEqual({ mode: "system", preset: "slate" });
  const put = (theme: unknown) => fetch(`${base}/api/console/theme`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) });
  expect((await put({ preset: "nope" })).status).toBe(400);
  expect((await put({ accent: "red" })).status).toBe(400);
  const ok = await (await put({ mode: "dark", preset: "plum", accent: "#ff8800" })).json() as { ok: boolean; theme: unknown };
  expect(ok).toEqual({ ok: true, theme: { mode: "dark", preset: "plum", accent: "#ff8800" } });
  const onDisk = JSON.parse(readFileSync(join(dir, ".uniqlaw", "settings.json"), "utf8"));
  expect(onDisk.web.theme).toEqual({ mode: "dark", preset: "plum", accent: "#ff8800" });
  expect(onDisk.plugins.tg).toBeTruthy();                                                      // the rest is untouched
  expect(((await (await fetch(`${base}/api/console/me`)).json()) as { theme: unknown }).theme).toMatchObject({ preset: "plum" });
  // In the settings editor a web.theme edit is not a lockout risk.
  const got = await (await fetch(`${base}/api/settings`)).json() as { settings: Record<string, any> };
  const v = await (await fetch(`${base}/api/settings/validate`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings: { ...got.settings, web: { ...got.settings.web, theme: { preset: "mono" } } } }) })).json() as { ok: boolean; risky: string[] };
  expect(v).toMatchObject({ ok: true, risky: [] });
});

test("hub (docs §21): its own sign-in; local instances via the machine secret, SSE through the proxy, remote instances paired by URL; a daemon's console shows itself only", async () => {
  const aDir = project({}, `hub-${Math.random()}`);
  const a = await start(aDir);
  const bDir = project({ web: { localTrust: false } }, `b-${Math.random()}`);
  const b = await start(bDir);
  const hubDir = mkdtempSync(join(tmpdir(), "uq-hub-"));
  const hub = await startHubServer({ port: 0, version: "test", log: silentLogger, stateDir: hubDir });
  cleanups.push(() => { hub.stop(); rmSync(hubDir, { recursive: true, force: true }); });
  const H = hub.url, A = `http://127.0.0.1:${a.webPort}`, B = `http://127.0.0.1:${b.webPort}`;
  const meOf = async (base: string, headers: Record<string, string> = {}) => (await fetch(`${base}/api/console/me`, { headers })).json() as Promise<{ instanceId: string }>;
  const aId = (await meOf(A)).instanceId;
  // A daemon's console no longer proxies other instances.
  expect((await fetch(`${A}/api/hub/instances`)).status).toBe(404);
  expect((await fetch(`${A}/i/x/api/agents`)).status).toBe(404);

  // The hub's own sign-in: a browser pairs, the CLI approves; the cookie is the hub's own.
  const browser = { origin: H, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  expect((await fetch(`${H}/api/hub/instances`, { headers: browser })).status).toBe(401);
  const req = await (await fetch(`${H}/api/console/pair`, { method: "POST", headers: browser, body: JSON.stringify({ name: "Laptop" }) })).json() as { requestId: string; pollToken: string; code: string };
  // Being on this machine is not enough (other users' processes are too): the CLI shows the token in the hub's
  // runtime.json, which only this user can read.
  expect((await fetch(`${H}/api/console/devices`)).status).toBe(401);
  expect((await fetch(`${H}/i/${aId}/api/agents`)).status).toBe(401);
  const rtFile = join(hubDir, "runtime.json");
  expect(statSync(rtFile).mode & 0o777).toBe(0o600);
  const cli = { authorization: `Bearer ${(JSON.parse(readFileSync(rtFile, "utf8")) as { token: string }).token}` };
  expect((await fetch(`${H}/api/console/devices`, { headers: { authorization: "Bearer uqh_nope" } })).status).toBe(401);
  expect((await (await fetch(`${H}/api/console/devices`, { headers: cli })).json() as { pending: { code: string }[] }).pending[0]!.code).toBe(req.code);
  expect((await fetch(`${H}/api/console/devices`, { method: "POST", headers: { ...cli, "content-type": "application/json" }, body: JSON.stringify({ action: "approve", code: req.code }) })).status).toBe(200);
  const polled = await fetch(`${H}/api/console/pair/poll`, { method: "POST", headers: browser, body: JSON.stringify({ requestId: req.requestId, pollToken: req.pollToken }) });
  const cookie = polled.headers.get("set-cookie")!;
  expect(cookie).toStartWith("uq_hub=");
  const signedIn = { ...browser, cookie: cookie.split(";")[0]! };
  expect(await (await fetch(`${H}/api/console/me`, { headers: signedIn })).json()).toMatchObject({ auth: "device", hub: true });
  // A device of the hub is nothing to an instance.
  expect((await fetch(`${A}/api/agents`, { headers: { ...signedIn, origin: A, cookie: `uq_dev=${decodeURIComponent(cookie.split(";")[0]!.slice(7))}` } })).status).toBe(401);

  const list = (await (await fetch(`${H}/api/hub/instances`, { headers: signedIn })).json() as { instances: { id: string; kind: string; online: boolean }[] }).instances;
  expect(list.find((i) => i.id === aId)).toMatchObject({ kind: "local", online: true });
  const bId = list.find((i) => i.id !== aId)!.id;
  expect(list.find((i) => i.id === bId)).toMatchObject({ kind: "local", online: true });

  // B trusts nobody locally (localTrust: false), but takes the hub's secret.
  expect((await fetch(`${B}/api/agents`)).status).toBe(401);
  expect((await fetch(`${B}/api/agents`, { headers: { "x-uniqlaw-hub": "f".repeat(64) } })).status).toBe(401);
  const agents = await fetch(`${H}/i/${bId}/api/agents`, { headers: signedIn });
  expect(agents.status).toBe(200);
  expect(((await agents.json()) as { agents: unknown[] }).agents).toBeArray();
  expect((await fetch(`${H}/i/nope/api/agents`, { headers: signedIn })).status).toBe(404);
  // Browser rules apply at the hub: cross-site is refused before anything is forwarded.
  expect((await fetch(`${H}/i/${bId}/api/send`, { method: "POST", headers: { ...signedIn, origin: "https://evil.example" }, body: "{}" })).status).toBe(403);

  // SSE through the proxy.
  const ctl = new AbortController();
  const es = await fetch(`${H}/i/${bId}/api/events`, { signal: ctl.signal, headers: signedIn });
  expect(es.headers.get("content-type")).toContain("text/event-stream");
  const reader = es.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain("hello");
  ctl.abort();

  // Every instance's events in one stream, tagged with where they came from.
  const fctl = new AbortController();
  const fleet = await fetch(`${H}/api/hub/events?ids=${aId},${bId}`, { signal: fctl.signal, headers: signedIn });
  const freader = fleet.body!.pipeThrough(new TextDecoderStream()).getReader();
  let fbuf = "";
  const fleetUntil = async (pred: (s: string) => boolean) => { const end = Date.now() + 3000; while (!pred(fbuf)) { if (Date.now() > end) throw new Error(`timeout: ${fbuf.slice(-400)}`); const r = await freader.read(); fbuf += r.value ?? ""; } };
  await fleetUntil((x) => x.includes(`"instance":"${bId}","live":true`) && x.includes(`"instance":"${aId}","live":true`));
  b.manager.events.emit("event", { type: "state", channelKey: "tg:555", state: "idle", at: Date.now() });
  a.manager.events.emit("event", { type: "state", channelKey: "tg:777", state: "idle", at: Date.now() });
  await fleetUntil((x) => /"channelKey":"tg:555"[^\n]*"instance":"/.test(x) && /"channelKey":"tg:777"[^\n]*"instance":"/.test(x));
  expect(fbuf).toMatch(new RegExp(`"channelKey":"tg:555"[^\\n]*"instance":"${bId}"`));
  expect(fbuf).toMatch(new RegExp(`"channelKey":"tg:777"[^\\n]*"instance":"${aId}"`));
  fctl.abort();

  // Console chat through the hub names who sent it.
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" }, ref: { platform: "tg", chatId: "100", messageId: "1" },
    sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text: "hello", attachments: [], receivedAt: Date.now() });
  await until(() => b.manager.runtimes.get("tg:100")?.state === "idle");
  const sent = await fetch(`${H}/i/${bId}/api/sessions/tg%3A100/send`, { method: "POST", headers: signedIn, body: JSON.stringify({ text: "via hub" }) });
  expect(sent.status).toBe(200);

  // Remote: the hub pairs with B by URL (as a non-browser client); B's operator approves.
  const start1 = await (await fetch(`${H}/api/hub/remotes`, { method: "POST", headers: signedIn, body: JSON.stringify({ url: `${B}/`, name: "Bee" }) })).json() as { requestId: string; code: string };
  expect(start1.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  const poll = async () => (await fetch(`${H}/api/hub/remotes/poll`, { method: "POST", headers: signedIn, body: JSON.stringify({ requestId: start1.requestId }) })).json() as Promise<{ status: string; instance?: { id: string } }>;
  expect((await poll()).status).toBe("pending");
  b.manager.consoleDevices.approve(start1.code, "test");
  expect(await poll()).toMatchObject({ status: "approved", instance: { id: bId } });
  const saved = JSON.parse(readFileSync(join(hubDir, "hub-remotes.json"), "utf8")) as { url: string; token: string }[];
  expect(saved[0]!.url).toBe(B);
  expect(saved[0]!.token).toMatch(/^uqd_/);
  expect(statSync(join(hubDir, "hub-remotes.json")).mode & 0o777).toBe(0o600);
  const listed = await (await fetch(`${H}/api/hub/instances`, { headers: signedIn })).json() as { instances: unknown[] };
  expect(JSON.stringify(listed)).not.toContain(saved[0]!.token);                     // the token never leaves the hub
  expect((await fetch(`${H}/api/hub/remotes/${bId}`, { method: "DELETE", headers: signedIn })).status).toBe(200);
  expect(b.manager.consoleDevices.list()).toHaveLength(0);                            // signed out there too

  // Signing out revokes the hub device.
  await fetch(`${H}/api/console/logout`, { method: "POST", headers: signedIn, body: "{}" });
  expect((await fetch(`${H}/api/console/me`, { headers: signedIn })).status).toBe(401);
});

test("sessions carry a role and the chat's display name; the dream session is hidden and takes no messages", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:100", replyTarget: { platform: "tg", chatId: "100" },
    ref: { platform: "tg", chatId: "100", messageId: "1" }, sender: { id: "7", name: "Hans", username: "HansX" }, trusted: true, multiparty: false,
    text: "hi", attachments: [], receivedAt: Date.now() });
  instances.at(-1)!.sink!.message({ platform: "tg", channelKey: "tg:-5", replyTarget: { platform: "tg", chatId: "-5" }, chatTitle: "Ops room",
    ref: { platform: "tg", chatId: "-5", messageId: "2" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: true,
    text: "hi all", attachments: [], receivedAt: Date.now() });
  d.manager.runtime("dream");
  await until(async () => ((await (await fetch(`${base}/api/chats`)).json()) as { chats: unknown[] }).chats.length === 2);
  const chats = ((await (await fetch(`${base}/api/chats`)).json()) as { chats: { channelKey: string; dm: boolean; title?: string; sender?: { username?: string } }[] }).chats;
  expect(chats.find((c) => c.channelKey === "tg:100")).toMatchObject({ dm: true, sender: { username: "HansX" } });
  expect(chats.find((c) => c.channelKey === "tg:-5")).toMatchObject({ dm: false, title: "Ops room" });
  const agents = ((await (await fetch(`${base}/api/agents`)).json()) as { agents: { name: string; role: string; chat?: { channelKey: string } }[] }).agents;
  expect(agents.find((a) => a.name === "tg:100")).toMatchObject({ role: "channel", chat: { channelKey: "tg:100" } });
  expect(agents.some((a) => a.name === "dream")).toBe(false);
  const send = await fetch(`${base}/api/sessions/dream/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "wake up" }) });
  expect(send.status).toBe(404);
});

test("identity API: name and emoji for the console, the avatar served as a sandboxed image", async () => {
  const dir = project({ identity: { emoji: "🦞", avatar: "me.svg" } });
  mkdirSync(join(dir, "prompts"), { recursive: true });
  writeFileSync(join(dir, "prompts", "IDENTITY.md"), "- **Name:** Clawd\n");
  writeFileSync(join(dir, "me.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const d = await start(dir);
  const base = `http://127.0.0.1:${d.webPort}`;
  const id = ((await (await fetch(`${base}/api/identity`)).json()) as { identity: Record<string, unknown> }).identity;
  expect(id).toMatchObject({ name: "Clawd", emoji: "🦞", avatar: expect.stringMatching(/^v=/), source: { name: "file", emoji: "settings", avatar: "settings" } });
  const img = await fetch(`${base}/api/identity/avatar`);
  expect(img.headers.get("content-type")).toBe("image/svg+xml");
  expect(img.headers.get("content-security-policy")).toContain("sandbox");
});

test("jobs API: create, preview, edit with rename, pause, run now, delete", async () => {
  const dir = project();
  const d = await start(dir);
  const base = `http://127.0.0.1:${d.webPort}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  const pv = await call("POST", "/api/jobs/preview", { schedule: "0 9 * * 1-5", timezone: "UTC" });
  expect((pv.body.runs as string[]).length).toBe(3);
  expect((await call("POST", "/api/jobs/preview", { schedule: "nope" })).status).toBe(400);

  const made = await call("PUT", "/api/jobs/digest", { schedule: "30 8 * * *", prompt: "Summarise the news.", target: "own", replyTo: "tg:100", create: true });
  expect(made.body.job).toMatchObject({ name: "digest", ownSession: true, replyTo: "tg:100", paused: false });
  expect((await call("PUT", "/api/jobs/digest", { schedule: "30 8 * * *", prompt: "x", create: true })).status).toBe(409);
  expect((await call("PUT", "/api/jobs/bad", { schedule: "every day", prompt: "x" })).status).toBe(400);
  expect((await call("PUT", "/api/jobs/..%2Fescape", { schedule: "0 9 * * *", prompt: "x" })).status).toBe(400);

  const renamed = await call("PUT", "/api/jobs/morning", { schedule: "0 7 * * *", prompt: "Summarise the news.", target: "tg:100", paused: true, renameFrom: "digest" });
  expect(renamed.body.job).toMatchObject({ name: "morning", target: "tg:100", ownSession: false, paused: true, next: null });
  const list = (await call("GET", "/api/jobs")).body as { jobs: { name: string }[]; canRun: boolean };
  expect(list.jobs.map((j) => j.name)).toEqual(["morning", "standup"]);
  expect(readFileSync(join(dir, ".uniqlaw", "jobs", "morning.md"), "utf8")).toContain("paused: true");

  expect(list.canRun).toBe(true);
  expect((await call("POST", "/api/jobs/morning/run")).body).toMatchObject({ started: true });
  await until(() => d.manager.transcript!.list("tg:100").some((e) => e.kind === "prompt" && e.text.includes("Summarise the news.")));
  expect((await call("POST", "/api/jobs/nope/run")).status).toBe(404);

  // From a browser a write must be JSON, a DELETE included (the console sends "{}"); past that check it needs a device.
  const browser = { origin: base, "sec-fetch-site": "same-origin" };
  const bare = await (await fetch(`${base}/api/jobs/morning`, { method: "DELETE", headers: browser })).json() as { error: string };
  expect(bare.error).toBe("browser writes must be application/json");
  const json = await (await fetch(`${base}/api/jobs/morning`, { method: "DELETE", headers: { ...browser, "content-type": "application/json" }, body: "{}" })).json() as { error?: string };
  expect(json.error).not.toBe("browser writes must be application/json");
  expect((await call("DELETE", "/api/jobs/morning")).status).toBe(200);
  expect((await call("DELETE", "/api/jobs/morning")).status).toBe(404);
});

test("settings schema for the form: core settings described from config.ts, plugin schemas on demand", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  const r = await (await fetch(`${base}/api/settings/schema`)).json() as { schema: { properties: Record<string, { properties?: Record<string, { description?: string; default?: unknown }> }> }; builtinPlugins: string[] };
  expect(r.schema.properties.queue!.properties!.debounceMs!.default).toBe(1500);
  expect(r.schema.properties.turn!.properties!.stallTimeoutSec!.description).toContain("no provider events");
  expect(r.builtinPlugins).toContain("telegram");
  const p = await (await fetch(`${base}/api/settings/schema/plugin/dreaming`)).json() as { schema: { properties: Record<string, { default?: unknown }> } };
  expect(p.schema.properties.schedule!.default).toBe("0 3 * * *");
  expect((await fetch(`${base}/api/settings/schema/plugin/nope`)).status).toBe(404);
});

test("chat pictures come from the platform through the daemon, cached; none is a 404", async () => {
  const d = await start(project());
  const base = `http://127.0.0.1:${d.webPort}`;
  const r = await fetch(`${base}/api/pictures/tg/user/7`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("image/png");
  expect(r.headers.get("content-security-policy")).toContain("sandbox");
  expect((await fetch(`${base}/api/pictures/tg/user/8`)).status).toBe(404);
  expect((await fetch(`${base}/api/pictures/nope/user/7`)).status).toBe(404);
});
