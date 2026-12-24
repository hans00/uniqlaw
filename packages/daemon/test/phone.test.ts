import { generateKeyPairSync, createVerify } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger, type RuntimeEvent } from "@uniqlaw/core";
import { startDaemon, startHubServer, type Daemon } from "../src/index.ts";
import { FcmSender, PhoneUploads, fcmApp, phonePush, plainText } from "../src/phone.ts";

const FIX = join(import.meta.dir, "fixtures");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
process.env.XDG_STATE_HOME ??= mkdtempSync(join(tmpdir(), "uq-xdg-"));
const until = async <T>(c: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> => { const e = Date.now() + ms; for (;;) { const v = await c(); if (v) return v as NonNullable<T>; if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(20); } };

async function daemon(): Promise<{ d: Daemon; base: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "uq-phone-"));
  mkdirSync(join(dir, ".uniqlaw"), { recursive: true });
  writeFileSync(join(dir, ".uniqlaw", "settings.json"), JSON.stringify({ identity: { name: "Kiki" }, profiles: { main: { provider: "fake" } }, queue: { debounceMs: 0 }, plugins: { fake: { module: join(FIX, "fake-provider.ts") } } }));
  const d = await startDaemon(dir);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => d.stop());
  return { d, base: `http://127.0.0.1:${d.webPort}`, dir };
}
type Json = Record<string, any>;
const caller = (base: string, token: string) => async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Json> => {
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, ...(await r.json() as Json) };
};
/** Pairs as the app does; `approve` is what an operator runs. */
async function pair(base: string, approve: (code: string) => unknown): Promise<string> {
  const post = async (p: string, b: unknown) => await (await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json() as Json;
  const q = await post("/api/console/pair", { name: "Pixel", phone: true });
  await approve(q.code);
  return (await post("/api/console/pair/poll", { requestId: q.requestId, pollToken: q.pollToken })).token;
}

test("a phone pairs, registers, chats with a file, and its alert is there afterwards", async () => {
  const { d, base } = await daemon();
  const token = await pair(base, (c) => d.manager.consoleDevices.approve(c, "test"));
  const api = caller(base, token);
  expect((await api("/api/phone", { os: "beos" }, "PUT")).status).toBe(400);
  const me = await api("/api/phone", { os: "android", name: "Pixel 7", pushToken: "tok" }, "PUT");
  expect(me).toMatchObject({ status: 200, chat: `phone:${me.id}`, delivery: { kind: "direct" }, pushing: false }); // no push key: the token isn't kept
  expect(d.manager.phones.get(me.id)!.push).toBeUndefined();
  const up = await (await fetch(`${base}/api/sessions/${encodeURIComponent(me.chat)}/files?name=${encodeURIComponent("../圖 1.png")}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: new Uint8Array([1, 2, 3]) })).json() as Json;
  expect(up.ok).toBe(true);
  expect((await api(`/api/sessions/${encodeURIComponent(me.chat)}/send`, { text: "", files: ["nope"] })).status).toBe(400);
  expect((await api(`/api/sessions/${encodeURIComponent(me.chat)}/send`, { text: "look", files: [up.id] })).status).toBe(200);
  const alerts = await until(async () => { const a = (await api("/api/alerts")).alerts as Json[]; return a.length ? a : undefined; });
  expect(alerts).toMatchObject([{ kind: "message", phone: me.id, channelKey: me.chat, title: "Kiki" }]);
  expect(alerts[0]!.text).toContain("echo:");
  expect((await api(`/api/alerts?after=${alerts[0]!.at}`)).alerts).toEqual([]);
  const entries = (await api(`/api/sessions/${encodeURIComponent(me.chat)}/transcript`)).entries as Json[];
  expect(entries[0]!.meta.msgs[0]).toMatchObject({ text: "look", files: [{ kind: "image" }] });
  expect(((await api("/api/agents")).agents as Json[]).find((a) => a.name === me.chat)).toMatchObject({ role: "channel", chat: { platform: "phone", sender: { name: "Pixel 7" } } });
  // Signed out: no longer a phone.
  await api("/api/console/logout", {});
  expect(d.manager.phones.list()).toEqual([]);
});

test("a question reaches the alert stream alone, and is withdrawn there when answered", async () => {
  const { d, base } = await daemon();
  const token = await pair(base, (c) => d.manager.consoleDevices.approve(c, "test"));
  const api = caller(base, token);
  const me = await api("/api/phone", { os: "android" }, "PUT");
  const ctl = new AbortController();
  cleanups.push(() => ctl.abort());
  const res = await fetch(`${base}/api/events?only=alert`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  let got = "";
  void (async () => { try { for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) got += new TextDecoder().decode(c); } catch { /* closed */ } })();
  await until(() => got.includes("event: hello"));
  d.manager.events.emit("event", { type: "state", channelKey: "x", state: "idle", at: 1 } satisfies RuntimeEvent);
  const asked = d.manager.console.askChoice({ platform: "console", chatId: "phones", threadId: "tg:1" }, { title: "Bash", body: "**main** wants\n```\nrm x\n```", options: ["Allow", "Deny"], approverIds: [], timeoutMs: 0 });
  await until(() => got.includes("event: alert"));
  expect(got).not.toContain("event: state");
  expect(got).toContain('"text":"main wants\\nrm x"');
  const open = (await api("/api/console/choices")).choices as Json[];
  expect(open).toMatchObject([{ channelKey: "tg:1", options: ["Allow", "Deny"] }]);
  expect((await api("/api/alerts")).alerts).toMatchObject([{ kind: "choice", choice: open[0]!.id }]);
  expect((await api("/api/console/choice", { id: open[0]!.id, index: 1 })).ok).toBe(true);
  expect(await asked).toBe(1);
  await until(() => got.includes('"kind":"done"'));
  expect((await api("/api/alerts")).alerts).toEqual([]);
  expect(me.id).toBeTruthy();
});

test("through the hub: each phone is itself, and signing out there ends it at the instance", async () => {
  const { d, base } = await daemon();
  const stateDir = mkdtempSync(join(tmpdir(), "uq-hubd-"));
  const id = (await (await fetch(`${base}/api/console/me`)).json() as Json).instanceId as string;
  const hub = await startHubServer({ port: 0, version: "t", log: silentLogger, stateDir, list: () => [{ pid: process.pid, instanceId: id, projectDir: "/x/kiki", startedAt: 0, webPort: d.webPort, webHost: "127.0.0.1", version: "t" } as never] });
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }), () => hub.stop());
  const cli = caller(hub.url, (JSON.parse(readFileSync(join(stateDir, "runtime.json"), "utf8")) as { token: string }).token);
  const token = await pair(hub.url, (code) => cli("/api/console/devices", { action: "approve", code }));
  const api = caller(hub.url, token);
  const mine = (await api("/api/console/me")).device.id as string;
  const me = await api(`/i/${id}/api/phone`, { os: "android", name: "Pixel" }, "PUT");
  expect(me).toMatchObject({ ok: true, id: mine });
  expect((await api(`/i/${id}/api/sessions/${encodeURIComponent(me.chat)}/send`, { text: "hi" })).ok).toBe(true);
  await until(async () => ((await api(`/i/${id}/api/alerts`)).alerts as Json[]).length);
  await api("/api/console/logout", {});
  await until(() => d.manager.phones.list().length === 0);
});

/** What an alert stream has sent so far. */
async function listen(url: string, token: string): Promise<() => string> {
  const ctl = new AbortController();
  cleanups.push(() => ctl.abort());
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  let got = "";
  void (async () => { try { for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) got += new TextDecoder().decode(c); } catch { /* closed */ } })();
  return () => got;
}

test("two phones: each stream gets its own messages only, on the daemon and through the hub", async () => {
  const { d, base } = await daemon();
  const id = (await (await fetch(`${base}/api/console/me`)).json() as Json).instanceId as string;
  const stateDir = mkdtempSync(join(tmpdir(), "uq-hubd-"));
  const hub = await startHubServer({ port: 0, version: "t", log: silentLogger, stateDir, list: () => [{ pid: process.pid, instanceId: id, projectDir: "/x/kiki", startedAt: 0, webPort: d.webPort, webHost: "127.0.0.1", version: "t" } as never] });
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }), () => hub.stop());
  const cli = caller(hub.url, (JSON.parse(readFileSync(join(stateDir, "runtime.json"), "utf8")) as { token: string }).token);
  for (const o of [
    { at: base, prefix: "", stream: `${base}/api/events?only=alert`, ready: "event: hello", approve: (c: string) => d.manager.consoleDevices.approve(c, "test") },
    { at: hub.url, prefix: `/i/${id}`, stream: `${hub.url}/api/hub/events?ids=${id}&only=alert`, ready: '"live":true', approve: (code: string) => cli("/api/console/devices", { action: "approve", code }) },
  ]) {
    const [ta, tb] = [await pair(o.at, o.approve), await pair(o.at, o.approve)];
    const a = await caller(o.at, ta)(`${o.prefix}/api/phone`, { os: "android" }, "PUT");
    await caller(o.at, tb)(`${o.prefix}/api/phone`, { os: "android" }, "PUT");
    const [ga, gb] = [await listen(o.stream, ta), await listen(o.stream, tb)];
    await until(() => ga().includes(o.ready) && gb().includes(o.ready));
    await caller(o.at, ta)(`${o.prefix}/api/sessions/${encodeURIComponent(a.chat)}/send`, { text: "private" });
    await until(() => ga().includes("private"));
    // A question is for both; it comes after the message, so the message would have been there.
    void d.manager.console.askChoice({ platform: "console", chatId: "phones", threadId: "tg:1" }, { title: "Both", options: ["Allow", "Deny"], approverIds: [], timeoutMs: 0 });
    await until(() => ga().includes("Both") && gb().includes("Both"));
    expect(gb()).not.toContain("private");
  }
});

// ── push ──
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const services = JSON.stringify({ project_info: { project_id: "proj", project_number: "42" }, client: [{ client_info: { mobilesdk_app_id: "1:42:android:ab", android_client_info: { package_name: "me.hans00.uniqlaw" } }, api_key: [{ current_key: "K" }] }] });
const account = (project = "proj") => JSON.stringify({ client_email: "a@proj.iam", private_key: privateKey, project_id: project });

test("FCM: signs in once, sends data only, retries a refused sign-in, reports a dead token", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const answers: Response[] = [];
  const f = new FcmSender(account(), fcmApp(services), async (url, init) => {
    calls.push({ url, init });
    return url.includes("oauth2") ? Response.json({ access_token: `A${calls.length}`, expires_in: 3600 }) : answers.shift() ?? Response.json({ name: "x" });
  });
  expect(await f.send("tok", { instance: "i", at: "5" }, true)).toBe("sent");
  expect(await f.send("tok", { instance: "i", at: "6" }, false)).toBe("sent");
  expect(calls.filter((c) => c.url.includes("oauth2"))).toHaveLength(1);
  const jwt = new URLSearchParams(String(calls[0]!.init.body)).get("assertion")!.split(".");
  expect(createVerify("RSA-SHA256").update(`${jwt[0]}.${jwt[1]}`).verify(publicKey, jwt[2]!, "base64url")).toBe(true);
  expect(calls[1]!.url).toBe("https://fcm.googleapis.com/v1/projects/proj/messages:send");
  expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ message: { token: "tok", data: { instance: "i", at: "5" }, android: { priority: "HIGH", ttl: "3600s" } } });
  answers.push(new Response("{}", { status: 401 }));
  expect(await f.send("tok", {}, true)).toBe("sent");
  expect(calls.filter((c) => c.url.includes("oauth2"))).toHaveLength(2);
  answers.push(new Response('{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}', { status: 404 }));
  expect(await f.send("tok", {}, true)).toBe("gone");
  answers.push(new Response("bad", { status: 400 }));
  await expect(f.send("tok", {}, true)).rejects.toThrow(/HTTP 400 bad/);
});

test("push settings that can't be used fall back to the phone's own connection", async () => {
  expect(() => fcmApp(services.replace("me.hans00.uniqlaw", "com.other"))).toThrow(/no Android app/);
  expect(() => new FcmSender(account("else"), fcmApp(services))).toThrow(/project "else"/);
  expect(await phonePush({ fcm: { serviceAccount: { file: "/nope" }, googleServices: { file: "/nope" } } }, silentLogger)).toBeUndefined();
  expect(await phonePush({}, silentLogger)).toBeUndefined();
});

test("uploads: size limit, only the uploader's, once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-up-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const u = new PhoneUploads(dir, 4);
  const body = (n: number) => new Response(new Uint8Array(n)).body;
  await expect(u.keep("a", "x", body(5))).rejects.toThrow(/larger/);
  await expect(u.keep("a", "x", null)).rejects.toThrow(/empty/);
  const id = await u.keep("a", "x.png", body(3));
  expect(() => u.take("b", [id])).toThrow(/no longer here/);
  const [f] = u.take("a", [id]);
  expect(f).toMatchObject({ kind: "image", name: "x.png" });
  expect(existsSync(f!.path!)).toBe(true);
  expect(() => u.take("a", [id])).toThrow();
  const left = await u.keep("a", "y", body(1));
  u.stop();
  expect(() => u.take("a", [left])).toThrow();
});

test("notification text", () => {
  expect(plainText("# Hi\n\n**bold** `code` [link](https://x.y)\n```sh\nls\n```")).toBe("Hi\nbold code link\nls");
});

test("the app's web view gets the device's own token as the browser cookie; nobody else gets one", async () => {
  const { d, base } = await daemon();
  const token = await pair(base, (c) => d.manager.consoleDevices.approve(c, "test"));
  const post = (headers: Record<string, string>) => fetch(`${base}/api/console/cookie`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
  const r = await post({ authorization: `Bearer ${token}` });
  const cookie = r.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly; SameSite=Strict");
  expect((await fetch(`${base}/api/console/me`, { headers: { cookie: cookie.split(";")[0]! } })).status).toBe(200);
  const local = await post({}); // trusted as local, but no device
  expect(local.status).toBe(403);
  expect(local.headers.get("set-cookie")).toBeNull();
});
