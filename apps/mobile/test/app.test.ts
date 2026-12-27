import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseAddress } from "../src/address.ts";
import { agentRows, canSwitch, identityOf } from "../src/agents.ts";
import { saysCopied, appIcon, blend, buttonShape, cardGridColumns, clock, columnWeight, dateKind, dateOf, dateShown, dateText, fetched, fileName, fillsRow, flowRows, gridColumns, listColumns, mapsLink, nextSort, ownColors, pick, rangeReady, seriesColor, sliderAt, sliderShare, sliderStep, slides, sortRows, surfaces, tileAgent, toneColor, toneOf, uploadPath, zoomBy } from "../src/app-logic.ts";
import { PAGE_SHIM, PageLink, deliverScript, mayLoad, pageHost, ticketGone, viewAddress, type BridgeJson, type Rpc } from "../src/app-web.ts";
import { appPage, appRow, changesApps, drawnHere } from "../src/apps.ts";
import { COMPONENT_NAMES, COMPOSITES, NOT_DRAWN, OTHER_COMPONENT_NAMES } from "../../../packages/console/src/app/apps-catalog.ts";
import { ICONS } from "../../../packages/console/src/app/apps-icons.ts";
import { EMPTY, addEntries, onLive } from "../src/chat-state.ts";
import { desktopsIn, desktopsOf } from "../src/desktops.ts";
import { DICTS, pickLang } from "../src/i18n.ts";
import zhTW from "../src/i18n/zh-TW.ts";
import { pollPairing, startPairing } from "../src/pairing.ts";
import { AppState, type AppDoc, type Entry } from "../src/shared.ts";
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
  // A name of the icon set is drawn; one the set doesn't have leaves the first letter.
  expect(appRow({ ...app, icon: "light" })).toMatchObject({ glyph: "L", path: ICONS.light, sub: "" });
  expect(appRow({ ...app, icon: "noSuchIcon" })).toEqual({ glyph: "L", title: "living room", sub: "", broken: false });
  // The phone shows an app itself, of components or of a page of its own; one that can't be read is the console's.
  expect([drawnHere(app), drawnHere({ ...app, tier: "html" }), drawnHere({ ...app, error: "x" })]).toEqual([true, true, false]);
  expect(appRow({ ...app, name: "廚房", error: "ui.json: not JSON", description: "x" })).toEqual({ glyph: "廚", title: "廚房", sub: "ui.json: not JSON", broken: true });
  // The one line: what is wrong, else how things are, else what the app is.
  expect(appRow({ ...app, description: "Lights and air", status: "26.1 °C · 2 lights on" }).sub).toBe("26.1 °C · 2 lights on");
  expect(appRow({ ...app, description: "Lights and air", status: "26.1 °C", error: "ui.json: not JSON" })).toMatchObject({ sub: "ui.json: not JSON", broken: true });
  expect(appPage("living-room")).toBe("apps/living-room");
  expect(changesApps({ type: "app", op: "def", app: "x" })).toBe(true);
  expect(changesApps({ type: "app", op: "removed", app: "x" })).toBe(true);
  expect(changesApps({ type: "app", op: "data", app: "x" })).toBe(false);
  expect(changesApps({ type: "state", channelKey: "a" })).toBe(false);
});

describe("the phone's own renderer of apps", () => {
  interface K { type: string; children: K[] }
  const k = (type: string, ...children: K[]): K => ({ type, children });
  test("a column of cards at the top is a grid of cards: one side by side on a phone, more where there is room", () => {
    const kids = [k("Row"), k("Card", k("Stat")), k("Card", k("Column", k("Chart"))), k("Card"), k("Button")];
    // A phone held upright (380 points of room): every card a row of its own, as wide as the screen.
    expect(flowRows(kids, true, 380)).toEqual([0, 1, 2, 3, 4].map((index) => [{ index, width: 380 }]));
    // Lying down (two places): the card with a chart in it takes both, the narrow ones share a row; what is not a
    // card keeps a row of its own.
    expect(flowRows(kids, true, 800)).toEqual([[{ index: 0, width: 800 }], [{ index: 1, width: 393 }, { index: 3, width: 393 }], [{ index: 2, width: 800 }], [{ index: 4, width: 800 }]]);
    // A tablet: three places.
    expect(flowRows(kids, true, 1000)).toEqual([[{ index: 0, width: 1000 }], [{ index: 1, width: 324 }, { index: 2, width: 662 }], [{ index: 3, width: 324 }], [{ index: 4, width: 1000 }]]);
    // Not at the top, fewer than two cards, or not laid out yet: a plain column.
    expect([flowRows(kids, false, 800), flowRows([k("Card"), k("Text")], true, 800), flowRows(kids, true, 0)]).toEqual([undefined, undefined, undefined]);
  });
  test("a grid of cards folds on a narrow screen, except numbers alone in their cards", () => {
    const stats = [k("Card", k("Stat")), k("Card", k("Stat")), k("Card", k("Stat")), k("Card", k("Stat"))];
    const panels = [k("Card", k("Switch"), k("Slider")), k("Card", k("Tile"))];
    expect([cardGridColumns(stats, 380), cardGridColumns(stats, 700), cardGridColumns(stats, 1000)]).toEqual([2, 2, undefined]);
    expect([cardGridColumns(panels, 380), cardGridColumns(panels, 700), cardGridColumns(panels, 1000)]).toEqual([1, 2, undefined]);
    // A grid of anything else is as it says; so is any grid before the app has a width.
    expect([cardGridColumns([k("Button"), k("Button")], 380), cardGridColumns(stats, 0)]).toEqual([undefined, undefined]);
    expect(gridColumns(380, cardGridColumns(stats, 380)!, 0, 10)).toEqual({ count: 2, width: 185 });
    // Three numbers in two columns: the last one takes the row it would be alone on.
    expect([0, 1, 2].map((i) => fillsRow(i, 3, 2))).toEqual([false, false, true]);
    expect([fillsRow(3, 4, 2), fillsRow(0, 1, 1), fillsRow(3, 4, 3)]).toEqual([false, false, true]);
  });
  test("a table's columns: words get more of the width than numbers and marks", () => {
    expect(["text", undefined, "number", "progress", "badge"].map(columnWeight)).toEqual([1.3, 1.3, 1, 1, 0.8]);
  });
  test("what a button is drawn as", () => {
    expect([buttonShape(["Icon"], false), buttonShape(["Column"], false), buttonShape(["Text"], false), buttonShape(["Icon", "Text"], false), buttonShape([], true), buttonShape(["Icon"], true)])
      .toEqual(["icon", "tile", "plain", "plain", "swatch", "swatch"]);
  });
  test("a slider's bar: where it is filled to, the value under a finger, and a finger that scrolls instead", () => {
    expect([sliderShare(60, 0, 100), sliderShare(3200, 2700, 6500), sliderShare(5, 0, 0), sliderShare(120, 0, 100)]).toEqual([0.6, 500 / 3800, 0, 1]);
    expect([sliderAt(150, 300, 0, 100, 1), sliderAt(-20, 300, 0, 100, 1), sliderAt(400, 300, 0, 100, 1), sliderAt(100, 300, 16, 30, 0.5), sliderAt(10, 0, 0, 100, 1)]).toEqual([50, 0, 100, 20.5, 0]);
    expect([slides(12, 3), slides(-12, 3), slides(6, 0), slides(12, 30)]).toEqual([true, true, false, false]);
  });
  test("the look's colours: mixed as the console mixes them, and an app's own accent", () => {
    expect([blend("#000000", "#ffffff", 0.05), blend("#f00", "#0000ff", 0.5), blend("red", "#123456", 0.5)]).toEqual(["#f2f2f2", "#800080", "#123456"]);
    const c = { fg: "#1c1917", card: "#ffffff", accent: "#0f766e", accentFg: "#ffffff", dark: false };
    expect(surfaces(c)).toEqual({ tile: blend(c.fg, c.card, 0.05), tint: blend(c.accent, c.card, 0.14) });
    // An amber app: darkened to be read on a light page, kept bright on a dark one; what is written on it follows.
    expect(ownColors(c, "#f59e0b").accent).not.toBe("#f59e0b");
    expect(ownColors({ ...c, dark: true }, "#f59e0b")).toMatchObject({ accent: "#f59e0b", accentFg: "#111111" });
    expect([ownColors(c, undefined), ownColors(c, "amber")]).toEqual([c, c]);
  });
  test("the list of apps: two tiles side by side on a phone, more on a wide screen", () => {
    expect([listColumns(380), listColumns(300), listColumns(860), listColumns(1200).count]).toEqual([{ count: 2, width: 184 }, { count: 2, width: 144 }, { count: 4, width: 206 }, 6]);
  });
  test("draws every component of the catalog it doesn't list as a placeholder", () => {
    const src = readFileSync(join(import.meta.dir, "../src/app-render.tsx"), "utf8");
    const drawn = new Set([...src.matchAll(/^\s*case "(\w+)":/gm)].map((m) => m[1]!));
    // The catalog's own, and A2UI's VegaChart, which is of another catalog.
    const due = [...COMPONENT_NAMES.filter((n) => !COMPOSITES.includes(n) && !NOT_DRAWN.phone.includes(n)), ...OTHER_COMPONENT_NAMES];
    expect(due.filter((n) => !drawn.has(n))).toEqual([]);
    // And no case for a name the catalogs don't have (a typo would hide a component).
    expect([...drawn].filter((n) => !COMPONENT_NAMES.includes(n) && !OTHER_COMPONENT_NAMES.includes(n))).toEqual([]);
    expect(NOT_DRAWN.phone).toEqual([]);
  });
  test("an app's icon: an emoji, a drawing of the set, or the first letter", () => {
    expect(appIcon({ icon: "💡", name: "living room" })).toEqual({ emoji: "💡", letter: "L" });
    expect(appIcon({ icon: "tv", name: "living room" })).toEqual({ path: ICONS.tv!, letter: "L" });
    expect(appIcon({ icon: "toString", name: " 廚房" })).toEqual({ letter: "廚" });
    expect(appIcon({ name: "" })).toEqual({ letter: "?" });
  });
  test("tones and series colours", () => {
    const c = { muted: "#m", accent: "#a", warn: "#w", danger: "#d", dark: false };
    expect(["success", "warning", "error", "neutral", "info"].map((x) => toneColor(toneOf(x), c))).toEqual(["#15803d", "#w", "#d", "#m", "#1d4ed8"]);
    expect(toneColor("success", { ...c, dark: true })).toBe("#4ade80");
    expect([toneOf("loud"), toneOf(3)]).toEqual(["neutral", "neutral"]);
    expect([seriesColor(0, "#a"), seriesColor(8, "#a"), seriesColor(1, "#a")]).toEqual(["#a", "#a", "#3b82f6"]);
  });
  test("a grid's columns fit the room", () => {
    expect(gridColumns(330, 3, 0, 10)).toEqual({ count: 3, width: 103 });
    expect(gridColumns(330, 4, 150, 10)).toEqual({ count: 2, width: 160 });
    expect(gridColumns(100, 4, 150, 10)).toEqual({ count: 1, width: 100 });
    expect(gridColumns(0, 2, 0, 10).width).toBe(0);
  });
  test("a slider's step, a picker's value, a table's order", () => {
    expect([sliderStep(0, 100, undefined), sliderStep(0, 1, undefined), sliderStep(0, 100, 4), sliderStep(0.5, 20.5, undefined)]).toEqual([1, 0.01, 25, 0.2]);
    expect([pick(["a"], "b", false), pick(["a"], "b", true), pick(["a", "b"], "a", true)]).toEqual([["b"], ["a", "b"], ["b"]]);
    const rows = [{ n: "b", v: 10 }, { n: "a", v: 9 }, { n: "c" }];
    expect(sortRows(rows, undefined).map((r) => r.index)).toEqual([0, 1, 2]);
    expect(sortRows(rows, { key: "v", down: false }).map((r) => r.index)).toEqual([2, 1, 0]);
    expect(sortRows(rows, { key: "n", down: true }).map((r) => r.row.n)).toEqual(["c", "b", "a"]);
    expect(sortRows(["x", 3], { key: "n", down: false }).length).toBe(2);
    const up = nextSort(undefined, "v"), down = nextSort(up, "v");
    expect([up, down, nextSort(down, "v"), nextSort(down, "n")]).toEqual([{ key: "v", down: false }, { key: "v", down: true }, undefined, { key: "n", down: false }]);
  });
  test("dates as the console's inputs write them", () => {
    expect([dateKind(undefined, undefined), dateKind(true, true), dateKind(false, true), dateKind(false, false)]).toEqual(["date", "datetime", "time", "date"]);
    const d = new Date(2026, 11, 26, 8, 5, 40);
    expect([dateText("date", d), dateText("time", d), dateText("datetime", d)]).toEqual(["2026-12-26", "08:05", "2026-12-26T08:05"]);
    for (const kind of ["date", "time", "datetime"] as const) expect(dateText(kind, dateOf(kind, dateText(kind, d), new Date(2000, 0, 1, 23, 59)))).toBe(dateText(kind, d));
    // What can't be read starts the picker at now.
    expect(dateText("datetime", dateOf("datetime", "soon", d))).toBe("2026-12-26T08:05");
    expect([dateShown("date", "2026-12-26T08:05"), dateShown("time", "2026-12-26T08:05"), dateShown("time", "08:05"), dateShown("datetime", "2026-12-26T08:05"), dateShown("date", "")]).toEqual(["2026-12-26", "08:05", "08:05", "2026-12-26 08:05", ""]);
    expect([rangeReady({ start: "2026-12-01", end: "2026-12-26" }), rangeReady({ start: "2026-12-27", end: "2026-12-26" }), rangeReady({ start: "", end: "2026-12-26" })]).toEqual([true, false, false]);
  });
  test("pictures and media come through the daemon, with this phone's token; files go to it", () => {
    const o = { base: "https://h.example", prefix: "/i/a", app: "living-room", token: "uqd_t" };
    expect(fetched("image", "https://cam.example/now.jpg?a=1&b=2", { ...o, tick: 3 })).toEqual({ uri: "https://h.example/i/a/api/apps/living-room/image?url=https%3A%2F%2Fcam.example%2Fnow.jpg%3Fa%3D1%26b%3D2&t=3", headers: { authorization: "Bearer uqd_t" } });
    expect(fetched("media", "http://nas.example/a.mp4", { ...o, prefix: "" })?.uri).toBe("https://h.example/api/apps/living-room/media?url=http%3A%2F%2Fnas.example%2Fa.mp4");
    expect(fetched("image", "data:image/png;base64,AAAA", o)).toEqual({ uri: "data:image/png;base64,AAAA" });
    // Nothing else is fetched: not a file of the phone, not a script, not a picture that could carry one.
    expect(["file:///sdcard/x.png", "javascript:alert(1)", "data:image/svg+xml,<svg/>", "/api/sessions"].map((u) => fetched("image", u, o))).toEqual([undefined, undefined, undefined, undefined]);
    expect(fetched("media", "data:image/png;base64,AAAA", o)).toBeUndefined();
    expect(uploadPath("/i/a", "living-room", "my photo #1.jpg")).toBe("/i/a/api/apps/living-room/files?name=my%20photo%20%231.jpg");
    expect([fileName("a/b\\c.png", "file:///x"), fileName(null, "file:///cache/IMG%201.jpg"), fileName(" ", "")]).toEqual(["a_b_c.png", "IMG 1.jpg", "file"]);
  });
  test("a map: the maps app's address, zoom within what tiles there are, and who asks for the tiles", () => {
    expect(mapsLink({ lat: 25.033, lon: 121.5654 })).toBe("geo:25.033,121.5654?q=25.033,121.5654");
    expect(mapsLink({ lat: 25.033, lon: 121.5654 }, "Taipei 101 (tower)")).toBe("geo:25.033,121.5654?q=25.033,121.5654(Taipei%20101%20(tower))");
    expect([zoomBy(13, 1), zoomBy(1, -1), zoomBy(99, 1) === zoomBy(99, 0), zoomBy(12.4, 1)]).toEqual([14, 1, true, 13]);
    expect(tileAgent("0.1.0")).toBe("UniQlaw/0.1.0 (phone app)");
  });
  test("a player's clock", () => {
    expect([clock(0), clock(65.9), clock(3725), clock(NaN), clock(-3)]).toEqual(["0:00", "1:05", "1:02:05", "0:00", "0:00"]);
  });
});

describe("an app made of a page of its own", () => {
  const view = "http://127.0.0.1:4180/api/apps/probe/view/TICKET/index.html";
  test("the page's address: after the phone's own, a hub's instance included", () => {
    const url = "/api/apps/probe/view/TICKET/index.html";
    expect(viewAddress("http://127.0.0.1:4180", "", url)).toBe(view);
    expect(viewAddress("https://hub.example/uq/", "/i/home", url)).toBe("https://hub.example/uq/i/home/api/apps/probe/view/TICKET/index.html");
  });
  test("the web view loads the page's own folder and nothing else", () => {
    const folder = "http://127.0.0.1:4180/api/apps/probe/view/TICKET/";
    for (const ok of [view, `${folder}js/app.js`, `${folder}_uniqlaw/ext-apps.js`, `${folder}index.html?x=1#top`, "about:blank"]) expect([ok, mayLoad(ok, view)]).toEqual([ok, true]);
    for (const no of ["http://127.0.0.1:4180/api/apps", "http://127.0.0.1:4180/api/apps/probe", "http://127.0.0.1:4180/api/apps/probe/view/OTHER/index.html", `${folder}../../../../apps`, `${folder}%2e%2e/%2e%2e/x`, `${folder}..%2f..%2fx`,
      "http://127.0.0.1:4180/", "https://example.com/", "http://127.0.0.1:4180.evil.example/api/apps/probe/view/TICKET/index.html", "file:///data/x", "javascript:alert(1)", "intent://x#Intent;end", "data:text/html,x", ""]) expect([no, mayLoad(no, view)]).toEqual([no, false]);
    // No address yet: nothing is let through, not even a blank page's neighbours.
    expect(mayLoad("http://127.0.0.1:4180/api/apps", "")).toBe(false);
    expect(PAGE_SHIM).toContain("window.ReactNativeWebView.postMessage(text)");
    expect(PAGE_SHIM.trimEnd().endsWith("true;")).toBe(true);
  });
  test("a message for the page is a script that cannot be broken out of", () => {
    const s = deliverScript({ jsonrpc: "2.0", method: "x", params: { a: "</script>\u2028\u2029\"'\\" } });
    expect(s.startsWith("window.__uniqlawDeliver && window.__uniqlawDeliver({")).toBe(true);
    expect(/[\u2028\u2029]/.test(s)).toBe(false);
    let got: unknown;
    new Function("window", s)({ __uniqlawDeliver: (m: unknown) => { got = m; } });
    expect(got).toEqual({ jsonrpc: "2.0", method: "x", params: { a: "</script>\u2028\u2029\"'\\" } });
  });
  test("which answers mean the ticket is no longer good", () => {
    expect([404, 403, 410, 500, 200].map(ticketGone)).toEqual([true, true, true, false, false]);
  });

  const world = (answers: Record<string, unknown> = {}) => {
    const posts: [string, unknown][] = [], toasts: [string, string?][] = [], opened: string[] = [], sent: Rpc[] = [];
    let data: BridgeJson = { n: 1 }, dark = false;
    const host = pageHost({
      post: async (path, body) => { posts.push([path, body]); const a = answers[path]; if (a instanceof Error) throw a; return a ?? { ok: true }; },
      data: () => data, dark: () => dark, locale: "zh-TW", open: (u) => { opened.push(u); }, toast: (text, tone) => { toasts.push(tone ? [text, tone] : [text]); }, words: (e) => (e as Error).message });
    let at = view;
    const link = new PageLink({ host, view: () => view, at: () => at, inject: (js) => { new Function("window", js)({ __uniqlawDeliver: (m: Rpc) => { sent.push(m); } }); } });
    const say = (m: Rpc, from = view) => { at = from; return link.heard(JSON.stringify(m)); };
    const ask = async (id: number, method: string, params: Record<string, unknown> = {}) => { say({ jsonrpc: "2.0", id, method, params }); for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); return sent.find((m) => m.id === id)!; };
    return { posts, toasts, opened, sent, link, say, ask, set: (d: BridgeJson) => { data = d; }, night: () => { dark = true; } };
  };

  test("an action's answer waits for the change it made, which comes by the stream and may come later", async () => {
    let data: BridgeJson = { n: 1 }, arrive = (): void => {};
    const waited: number[] = [];
    const host = pageHost({ post: async () => ({ ok: true, run: "r1", seq: 7 }), data: () => data, dark: () => false, locale: "en", open: () => {}, toast: () => {}, words: String,
      reached: (seq) => { waited.push(seq); return new Promise((ok) => { arrive = () => { data = { n: 2 }; ok(); }; }); } });
    const sent: Rpc[] = [];
    const link = new PageLink({ host, view: () => view, at: () => view, inject: (js) => { new Function("window", js)({ __uniqlawDeliver: (m: Rpc) => { sent.push(m); } }); } });
    link.heard(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bump", arguments: {} } }));
    await new Promise((r) => setTimeout(r, 5));
    expect(waited).toEqual([7]);
    expect(sent).toEqual([]);
    arrive();
    await new Promise((r) => setTimeout(r, 5));
    expect(sent).toMatchObject([{ id: 1, result: { structuredContent: { data: { n: 2 } } } }]);
  });

  test("what the page asks for becomes the daemon's calls", async () => {
    const w = world({ "actions/lamp%2Fon": { ok: true, run: "r1", toast: "On" }, "actions/broken": new Error("no such action") });
    const init = await w.ask(1, "ui/initialize") as { result: { hostContext: Record<string, unknown> } };
    expect(init.result.hostContext).toMatchObject({ theme: "light", locale: "zh-TW", platform: "mobile", viewState: { n: 1 } });
    expect(w.link.ready).toBe(false);
    w.say({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(w.link.ready).toBe(true);
    expect(w.sent.at(-1)).toMatchObject({ method: "ui/notifications/tool-result", params: { structuredContent: { data: { n: 1 } } } });

    expect(await w.ask(2, "tools/call", { name: "lamp/on", arguments: { level: 3 } })).toMatchObject({ result: { content: [{ type: "text", text: "On" }] } });
    expect(w.posts.at(-1)).toEqual(["actions/lamp%2Fon", { params: { level: 3 } }]);
    expect(w.toasts).toEqual([["On"]]);
    // An action that fails is an answer the page reads, and the person is told.
    expect(await w.ask(3, "tools/call", { name: "broken" })).toMatchObject({ result: { isError: true, content: [{ type: "text", text: "no such action" }] } });
    expect(w.toasts.at(-1)).toEqual(["no such action", "error"]);

    await w.ask(4, "ui/message", { role: "user", content: [{ type: "text", text: "water the plants" }] });
    expect(w.posts.at(-1)).toEqual(["message", { text: "water the plants" }]);
    await w.ask(5, "ui/set-view-state", { state: { tab: 2 } });
    expect(w.posts.at(-1)).toEqual(["state", { data: { tab: 2 } }]);

    expect(await w.ask(6, "ui/open-link", { url: "https://example.com/a" })).toMatchObject({ result: {} });
    expect(await w.ask(7, "ui/open-link", { url: "intent://x#Intent;end" })).toMatchObject({ result: { isError: true } });
    expect(await w.ask(8, "ui/open-link", { url: "file:///data/x" })).toMatchObject({ result: { isError: true } });
    expect(w.opened).toEqual(["https://example.com/a"]);
  });

  test("the page hears of new data and of the theme once it is ready, and a page loaded again starts over", async () => {
    const w = world();
    w.set({ n: 2 });
    w.link.data();
    expect(w.sent).toEqual([]);
    w.say({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    w.sent.length = 0;
    // A data event: AppState takes the patch, the page is told what the data is now.
    const doc = { id: "probe", name: "Probe", tier: "html", rev: 1, pinned: false, catalog: "", session: "app:probe", actions: {}, ui: [], data: { n: 2 }, seq: 4 } as unknown as AppDoc;
    const state = new AppState(doc);
    expect(state.apply({ type: "app", op: "data", app: "probe", seq: 5, patch: [{ op: "replace", path: "/n", value: 3 }], at: 0 })).toBe("data");
    w.set(state.doc.data as BridgeJson);
    w.link.data();
    expect(w.sent.map((m) => m.method)).toEqual(["ui/notifications/host-context-changed", "ui/notifications/tool-result"]);
    expect(w.sent[1]).toMatchObject({ params: { structuredContent: { data: { n: 3 } } } });
    w.night();
    w.link.theme();
    expect(w.sent.at(-1)).toMatchObject({ method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
    // A new definition: the screen fetches the app and loads the page again; the new page is told nothing until
    // it says it is ready.
    expect(state.apply({ type: "app", op: "def", app: "probe", rev: 2, at: 0 })).toBe("reload");
    w.link.started();
    w.sent.length = 0;
    expect(w.link.ready).toBe(false);
    w.link.data();
    expect(w.sent).toEqual([]);
  });

  test("only the app's own page is heard", async () => {
    const w = world();
    const m: Rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } };
    expect(w.say(m, "https://example.com/")).toBe(false);
    expect(w.say(m, "http://127.0.0.1:4180/api/apps/other/view/T/index.html")).toBe(false);
    expect(w.say(m, "about:blank")).toBe(false);
    expect(w.say(m, "")).toBe(false);
    expect(w.link.heard("not json")).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect([w.posts, w.sent]).toEqual([[], []]);
    expect(w.say(m)).toBe(true);
  });
});

test("a tap on inline code: the app says Copied where the phone does not say so itself", () => {
  expect([saysCopied("ios", "18.2"), saysCopied("android", 32), saysCopied("android", 33), saysCopied("android", "35")]).toEqual([false, false, true, true]);
});

describe("the agents under the title", () => {
  const inst = (id: string, online = true) => ({ id, name: id, prefix: `/i/${id}`, online });
  const three = [inst("claw-1"), inst("claw-3", false), inst("bench")];
  const known = { "claw-1": { name: "小默 (Xiao Mo)", avatar: "a1" }, bench: { name: "bench", emoji: "🧪" } };

  test("one agent: nothing to switch to; several: a list", () => {
    expect(canSwitch([])).toBe(false);
    expect(canSwitch([inst("main")])).toBe(false);
    expect(canSwitch(three)).toBe(true);
  });
  test("every instance is a row: who it is, its instance's name where that says more, and its connection", () => {
    const rows = agentRows(three, "claw-1", known, true);
    expect(rows.map((r) => [r.identity.name, r.sub, r.state, r.picked, r.disabled])).toEqual([
      ["小默 (Xiao Mo)", "claw-1 · online", "online", true, false],
      ["claw-3", "offline", "offline", false, true],   // never answered who it is: its instance's name, said once
      ["bench", "online", "online", false, false],
    ]);
    expect(rows[0]!.identity.avatar).toBe("a1");
    expect(rows.map((r) => r.instance.id)).toEqual(["claw-1", "claw-3", "bench"]);
  });
  test("exactly the one on screen is marked; while its events don't arrive it is connecting, the others are not", () => {
    const rows = agentRows(three, "bench", known, false);
    expect(rows.map((r) => r.picked)).toEqual([false, false, true]);
    expect(rows.map((r) => r.state)).toEqual(["online", "offline", "connecting"]);
    expect(rows[2]!.sub).toBe("Connecting…");
  });
  test("the one on screen can be tapped even when it went away; no row is marked for an id nobody has", () => {
    expect(agentRows(three, "claw-3", known, false).map((r) => [r.state, r.disabled])).toEqual([["online", false], ["offline", false], ["online", false]]);
    expect(agentRows(three, "gone", known, true).some((r) => r.picked)).toBe(false);
  });
  test("who an instance is before it answered: its name, and on a daemon without one, UniQlaw", () => {
    expect(identityOf(inst("claw-3"), known)).toEqual({ name: "claw-3" });
    expect(identityOf({ id: "main", name: "", prefix: "", online: true }, {})).toEqual({ name: "UniQlaw" });
    expect(identityOf(inst("claw-1"), known).name).toBe("小默 (Xiao Mo)");
  });
});
