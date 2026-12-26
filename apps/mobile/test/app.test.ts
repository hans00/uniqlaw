import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseAddress } from "../src/address.ts";
import { appPage, appRow, changesApps } from "../src/apps.ts";
import { EMPTY, addEntries, onLive } from "../src/chat-state.ts";
import { desktopsIn, desktopsOf } from "../src/desktops.ts";
import { DICTS, pickLang } from "../src/i18n.ts";
import zhTW from "../src/i18n/zh-TW.ts";
import { pollPairing, startPairing } from "../src/pairing.ts";
import type { Entry } from "../src/shared.ts";
import { sseParser, type Frame } from "../src/sse.ts";

describe("parseAddress", () => {
  test.each([
    ["agent.example.com", "https://agent.example.com", false],
    ["https://x.example/", "https://x.example", false],
    ["https://x.example/uq/", "https://x.example/uq", false],
    ["192.168.1.5:4180", "http://192.168.1.5:4180", true],
    ["desk:4180", "http://desk:4180", true],
    ["http://127.0.0.1:4180", "http://127.0.0.1:4180", false],
  ])("%s", (raw, base, insecure) => { expect(parseAddress(raw)).toEqual({ base, insecure }); });
  test.each(["", "two words", "ftp://x", "https://user:pw@x.example", "javascript:alert(1)"])("refuses %p", (raw) => { expect(parseAddress(raw)).toBeUndefined(); });
});

test("sseParser: events cut anywhere, pings ignored", () => {
  const got: Frame[] = [];
  const feed = sseParser((f) => got.push(f));
  const all = `event: hello\ndata: {}\n\n: ping\n\nevent: tool\ndata: {"a":"é"}\n\n`;
  for (const ch of all) feed(ch);
  expect(got).toEqual([{ type: "hello", data: "{}" }, { type: "tool", data: `{"a":"é"}` }]);
});

describe("chat state", () => {
  const e = (id: number, kind = "assistant", meta = {}): Entry => ({ id, at: id, kind, text: `t${id}`, meta }) as unknown as Entry;
  test("adds new rows, replaces changed ones", () => {
    let s = addEntries(EMPTY, [e(1), e(2, "tool")]);
    s = addEntries(s, [e(2, "tool", { ok: true }), e(3)]);
    expect(s.entries.map((x) => x.id)).toEqual([1, 2, 3]);
    expect(s.entries[1]!.meta).toEqual({ ok: true });
  });
  test("a draft lives until its reply is in the transcript", () => {
    let r = onLive(EMPTY, { type: "console", op: "send", id: "m1", text: "Hel" });
    r = onLive(r.state, { type: "console", op: "edit", id: "m1", text: "Hello" });
    expect(r).toEqual({ state: { ...EMPTY, drafts: { m1: "Hello" } }, reload: false });
    r = onLive(r.state, { type: "transcript", entry: { kind: "assistant" } });
    expect(r.state.drafts).toEqual({});
    expect(r.reload).toBe(true);
  });
  test("questions come and go", () => {
    let r = onLive(EMPTY, { type: "console", op: "choice", id: "q", channelKey: "phone:x", title: "Run?", options: ["Yes", "No"], at: 5 });
    expect(r.state.choices).toEqual([{ id: "q", channelKey: "phone:x", title: "Run?", options: ["Yes", "No"], createdAt: 5 }]);
    r = onLive(r.state, { type: "console", op: "choice_done", id: "q" });
    expect(r.state.choices).toEqual([]);
  });
});

test("pairing: ask, wait, collect the token", async () => {
  let approved = false;
  const seen: unknown[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/api/console/pair") { seen.push(await req.json()); return Response.json({ ok: true, requestId: "r", pollToken: "p", code: "ABCD2345", expiresAt: 9 }); }
    if (path === "/api/console/pair/poll") return Response.json(approved ? { ok: true, status: "approved", token: "uqd_t", device: { id: "d1", name: "Pixel" } } : { ok: true, status: "pending" });
    if (path === "/api/console/me") return req.headers.get("authorization") === "Bearer uqd_t" ? Response.json({ ok: true, hub: true }) : new Response("{}", { status: 401 });
    return new Response("{}", { status: 404 });
  } });
  try {
    const p = await startPairing(`http://127.0.0.1:${srv.port}`, "Pixel");
    expect(seen).toEqual([{ name: "Pixel", phone: true }]);
    expect(await pollPairing(p)).toEqual({ status: "pending" });
    approved = true;
    expect(await pollPairing(p)).toEqual({ status: "approved", server: { base: p.base, token: "uqd_t", hub: true, device: { id: "d1", name: "Pixel" } } });
  } finally { srv.stop(true); }
});

describe("translations", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? (f === "i18n" ? [] : walk(p)) : /\.tsx?$/.test(f) ? [p] : []; });
  const used = new Set<string>();
  for (const f of walk(join(import.meta.dir, "../src"))) for (const m of readFileSync(f, "utf8").matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)) used.add(JSON.parse(`"${m[1]}"`) as string);
  const holes = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(",");
  test.each(["zh-TW", "zh-CN", "ja"] as const)("%s covers every text, with its placeholders", (l) => {
    expect([...used].filter((k) => !(k in DICTS[l]))).toEqual([]);
    expect([...used].filter((k) => holes(k) !== holes(DICTS[l][k]!))).toEqual([]);
  });
  test("no stale texts", () => { expect(Object.keys(zhTW).filter((k) => !used.has(k))).toEqual([]); });
  test("pickLang", () => { expect(["zh-Hant-TW", "zh-HK", "zh-CN", "ja-JP", "fr-FR"].map(pickLang)).toEqual(["zh-TW", "zh-TW", "zh-CN", "ja", "en"]); });
});

test("desktopsOf: paired computers too; one that doesn't answer takes nothing from the others", async () => {
  const get = async (path: string): Promise<any> => {
    if (path === "/i/a/api/nodes") return { computers: [{ computer: "pc", online: true }, { computer: "slow", online: true }, { computer: "off", online: false }] };
    if (path.endsWith("computer=slow")) throw new Error("no answer");
    return { desktop: { state: "stopped" } };
  };
  expect((await desktopsOf(get, { id: "a", name: "A", prefix: "/i/a", online: true })).map((d) => d.page)).toEqual(["screen?", "screen?computer=pc"]);
});
test("desktopsIn: what there is to watch, with the page that shows it", () => {
  const i = { id: "a", name: "A", prefix: "", online: true };
  const s = { live: ["cua"], desktop: { state: "running" }, workers: [{ worker: "fix", desktop: "agent-desktop/fix", state: "stopped" }] };
  expect(desktopsIn(i, s).map((d) => [d.page, d.state])).toEqual([["screen?", "running"], ["screen?desktop=agent-desktop%2Ffix", "stopped"], ["screen?driver=cua", undefined]]);
  expect(desktopsIn(i, s, "my pc").map((d) => d.page)).toEqual(["screen?computer=my%20pc", "screen?desktop=agent-desktop%2Ffix&computer=my%20pc"]);
  expect(desktopsIn(i, { desktop: null })).toEqual([]);
});

test("apps: what a row shows, the page that opens one, and the events that change the list", () => {
  const app = { id: "living-room", name: "living room", tier: "ui" as const, rev: 3, pinned: true };
  expect(appRow({ ...app, icon: "💡", description: "Lights and air" })).toEqual({ glyph: "💡", title: "living room", sub: "Lights and air", broken: false });
  // A name of the icon set is drawn only where there is SVG: the first letter stands in.
  expect(appRow({ ...app, icon: "light" })).toMatchObject({ glyph: "L", sub: "" });
  expect(appRow({ ...app, name: "廚房", error: "ui.json: not JSON", description: "x" })).toEqual({ glyph: "廚", title: "廚房", sub: "ui.json: not JSON", broken: true });
  expect(appPage("living-room")).toBe("apps/living-room");
  expect(changesApps({ type: "app", op: "def", app: "x" })).toBe(true);
  expect(changesApps({ type: "app", op: "removed", app: "x" })).toBe(true);
  expect(changesApps({ type: "app", op: "data", app: "x" })).toBe(false);
  expect(changesApps({ type: "state", channelKey: "a" })).toBe(false);
});
