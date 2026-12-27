// Apps in the window (docs/design/apps.md §5.3) against a stand-in node API: the list, the lease, what an input does
// (shown at once, sent with its action, taken back when that fails), events, and the link coming back.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expand } from "@uniqlaw/console/apps-catalog";
import { VEGA_CATALOG_ID, vegaChart } from "@uniqlaw/console/apps-vega";
import type { Component, Json } from "@uniqlaw/console/apps-model";
import type { AppDoc, AppSummary } from "@uniqlaw/console/apps-state";
import { AppsController, type AppRowsCommand, type AppsDeps, type AppsLink } from "../src/apps-controller.ts";
import type { NodeClient } from "../src/client.ts";
import { EN } from "../src/i18n.ts";
import type { RowV } from "../src/view.ts";
import { GALLERY_DATA, GALLERY_UI } from "../../console/test/apps-fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "uq-apps-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const doc = (over: Partial<AppDoc> = {}): AppDoc => ({ id: "g", name: "Gallery", tier: "ui", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:g",
  actions: { press: { type: "agent" }, set: { type: "http" }, pick: { type: "state" }, find: { type: "http" }, row: { type: "http" } }, ui: expand(GALLERY_UI), data: GALLERY_DATA, seq: 1, ...over });
const ui = (...parts: Component[]): Component[] => [{ id: "root", component: "Column", children: parts.map((p) => p.id) }, ...parts];
const tick = (ms = 5) => Bun.sleep(ms);

function setup(app: AppDoc = doc(), more: Partial<AppsDeps> = {}) {
  const x = {
    list: [{ id: "old", name: "Old", tier: "ui", rev: 1, pinned: false }, { id: app.id, name: app.name, tier: "ui", rev: 1, pinned: true, status: "All fine" }] as AppSummary[],
    app,
    calls: [] as string[],
    actions: [] as { name: string; params: Record<string, unknown>; link: string | undefined }[],
    fail: undefined as string | undefined,
    toast: undefined as string | undefined,
    link: "", linked: true,
    /** The main agents, when there are several (else one: `link`, `linked`). */
    links: undefined as AppsLink[] | undefined,
    /** Each agent's apps, by link, when they differ (else `list` for all). */
    lists: undefined as Record<string, AppSummary[]> | undefined,
    rows: [] as AppRowsCommand[],
    renders: 0,
    opened: [] as string[],
    subs: 0,
  };
  const client = {
    apps: async (link?: string) => { x.calls.push(`list ${link}`); return { apps: x.lists?.[link ?? ""] ?? x.list }; },
    appOpen: async (id: string, sub?: string, link?: string) => { x.calls.push(`open ${id} ${sub ?? "-"}${link ? ` @${link}` : ""}`); if (id !== x.app.id) throw new Error(`there is no app "${id}"`); return { sub: sub ?? `s${++x.subs}`, ttlMs: 60_000, app: x.app }; },
    appClose: async (id: string, sub: string) => { x.calls.push(`close ${id} ${sub}`); return {}; },
    appGet: async (id: string) => { x.calls.push(`get ${id}`); return { app: x.app }; },
    appAction: async (_id: string, name: string, params: Record<string, unknown>, link?: string) => {
      x.actions.push({ name, params, link });
      if (x.fail) throw new Error(x.fail);
      return { run: "r1", ...(x.toast ? { toast: x.toast } : {}) };
    },
    appSay: async (id: string, text: string) => { x.calls.push(`say ${id} ${text}`); return {}; },
    appPin: async (id: string, pinned: boolean) => { x.calls.push(`pin ${id} ${pinned}`); x.app = { ...x.app, pinned }; return { pinned }; },
    appDelete: async (id: string) => { x.calls.push(`delete ${id}`); return {}; },
    appImage: async (_id: string, url: string) => { x.calls.push(`image ${url}`); return { type: "image/png", body: new Uint8Array([1, 2, 3]) }; },
    appFile: async (id: string, path: string) => { x.calls.push(`file ${id} ${path}`); await (x as { onFile?: () => Promise<void> }).onFile?.(); return { file: "f1", name: "bill.pdf", size: 3, type: "application/pdf" }; },
  } as unknown as NodeClient;
  const c = new AppsController({
    client: () => client, links: () => x.links ?? [{ id: x.link, name: "Mo", linked: x.linked }], t: () => EN, lang: () => "en",
    send: (cmd) => x.rows.push(cmd), render: () => { x.renders++; }, cacheDir: dir, now: () => new Date(2026, 11, 26, 10, 0),
    openUrl: async (url) => { x.opened.push(url); return true; }, ...more,
  });
  const rows = () => x.rows.at(-1)!.rows;
  const row = (key: string): RowV => rows().find((r) => r.key === key)!;
  let n = 0;
  const say = {
    pick: (key: string, what: string, index = 0, value = "") => c.handle({ t: "appPick", key, what, index, value, n: ++n }),
    press: (key: string) => c.handle({ t: "appPress", key, n: ++n }),
    input: (key: string, value: string | number | boolean, part = "value") => c.handle({ t: "appInput", key, part, value, n: ++n }),
    commit: (key: string) => c.handle({ t: "appCommit", key, n: ++n }),
    point: (key: string, px: number, py: number, phase: string) => c.handle({ t: "appPoint", key, x: px, y: py, phase, n: ++n }),
    canvas: (key: string, px: number, py: number, phase: string, scale = 2) => c.handle({ t: "appCanvas", key, x: px, y: py, scale, phase, n: ++n }),
    n: () => n,
  };
  const open = async () => { c.setMode("apps"); await tick(); await c.select(x.app.id); await tick(); };
  return { c, x, rows, row, say, open };
}

test("Apps: the agent's apps, pinned first; choosing one says this screen shows it, and its rows go to the window", async () => {
  const { c, x, row, open } = setup();
  expect(c.viewState()).toMatchObject({ mode: "chats", apps: [] });
  c.setMode("apps");
  await tick();
  expect(x.calls).toEqual(["list "]);
  expect(c.viewState().apps.map((a) => [a.id, a.pinned, a.status])).toEqual([["g", true, "All fine"], ["old", false, ""]]);
  expect(c.viewState().appsHint).toBe("Choose an app on the left.");
  await open();
  expect(x.calls).toContain("open g -");
  expect(c.viewState().app).toMatchObject({ id: "g", name: "Gallery", agent: "Mo", loading: false, error: "" });
  expect(x.rows.at(-1)!.ack).toBe(0);
  expect(row("heading").text).toBe("Gallery");
  // Back to the chats: the daemon is told this screen no longer shows it; Apps again: shown again.
  c.setMode("chats");
  await tick();
  expect(x.calls.at(-1)).toBe("close g s1");
  c.setMode("apps");
  await tick();
  expect(x.calls.filter((k) => k.startsWith("open"))).toEqual(["open g -", "open g -"]);
  c.stop();
  await tick();
  expect(x.calls.at(-1)).toBe("close g s2");
});

test("a switch: shown at once, sent as its action with {value}, kept when that worked and taken back when it did not", async () => {
  const { c, x, row, say, open } = setup();
  await open();
  expect(row("switch").on).toBe(false);
  // The daemon says no: back to what it was, with what it said.
  x.fail = "the lamp did not answer";
  await say.pick("switch", "switch");
  expect(row("switch").on).toBe(false);
  await tick();
  expect(x.actions).toEqual([{ name: "set", params: { what: "power", value: true }, link: "" }]);
  expect(row("switch").on).toBe(false);
  expect(c.viewState().appToasts).toEqual([{ text: "the lamp did not answer", tone: "error" }]);
  x.fail = undefined;
  await say.pick("switch", "switch");
  await tick();
  expect(x.actions.length).toBe(2);
  expect(row("switch").on).toBe(true);
  // The rows say which of the window's intents they were made after.
  expect(x.rows.at(-1)!.ack).toBe(say.n());
  c.stop();
});

test("a button that asks first; a tile; an agent action says where the reply shows", async () => {
  const { c, x, row, say, open } = setup(doc({ ui: ui(
    { id: "b", component: "Button", child: "bt", confirm: "Really?", action: { event: { name: "set", context: { what: "off" } } } }, { id: "bt", component: "Text", text: "Off" },
    { id: "t", component: "Tile", label: "Air", action: { event: { name: "set", context: { what: "air" } } } },
    { id: "a", component: "Button", child: "at", action: { event: { name: "press" } } }, { id: "at", component: "Text", text: "Ask" }) }));
  await open();
  await say.press("b");
  await tick();
  expect([x.actions.length, row("b").kind, row("b").text]).toEqual([0, "confirm", "Really?"]);
  await say.pick("b", "no");
  await tick();
  expect([x.actions.length, row("b").kind]).toEqual([0, "button"]);
  await say.press("b");
  await say.pick("b", "yes");
  await tick();
  expect(x.actions.map((a) => a.params)).toEqual([{ what: "off" }]);
  await say.press("t");
  await tick();
  expect(x.actions.at(-1)!.params).toEqual({ what: "air" });
  x.toast = "Asked";
  await say.press("a");
  await tick();
  expect(x.actions.at(-1)!.name).toBe("press");
  expect(c.viewState().app.note).toMatch(/^Sent to Mo\. The reply is in this app's conversation/);
  expect(c.viewState().appToasts.at(-1)).toEqual({ text: "Asked", tone: "info" });
  await c.handle({ t: "appAct", action: "dismissNote" });
  expect(c.viewState().app.note).toBe("");
  c.stop();
});

test("text boxes send when left, once; a Search after a pause; a slider when let go; a number box within its range", async () => {
  const { c, x, row, say, open } = setup(doc({ data: { name: "Ada", q: "", level: 40, count: 3 } as Json, ui: ui(
    { id: "f", component: "TextField", value: { "@path": "/name" }, action: { event: { name: "set", context: { what: "name" } } } },
    { id: "s", component: "Search", value: { "@path": "/q" }, delayMs: 30, action: { event: { name: "find" } } },
    { id: "l", component: "Slider", value: { "@path": "/level" }, min: 0, max: 100, action: { event: { name: "set", context: { what: "level" } } } },
    { id: "n", component: "NumberInput", value: { "@path": "/count" }, min: 0, max: 10, action: { event: { name: "set", context: { what: "count" } } } }) }));
  await open();
  await say.input("f", "Ad");
  await say.input("f", "Adele");
  await tick();
  expect(x.actions).toEqual([]);
  await say.commit("f");
  await say.commit("f");
  await tick();
  expect(x.actions.map((a) => a.params)).toEqual([{ what: "name", value: "Adele" }]);
  expect(row("f").text).toBe("Adele");

  await say.input("s", "la");
  await say.input("s", "lamp");
  await tick(10);
  expect(x.actions.length).toBe(1);
  await tick(40);
  expect(x.actions.at(-1)).toMatchObject({ name: "find", params: { value: "lamp" } });
  await say.pick("s", "clear");
  await tick();
  expect([x.actions.at(-1)!.params, row("s").text]).toEqual([{ value: "" }, ""]);

  const before = x.actions.length;
  await say.input("l", 55);
  await say.input("l", 70);
  expect(x.actions.length).toBe(before);
  await say.commit("l");
  await tick();
  expect(x.actions.slice(before).map((a) => a.params)).toEqual([{ what: "level", value: 70 }]);
  expect(row("l").value).toBe(70);

  await say.pick("n", "more");
  await say.input("n", "99");
  await say.commit("n");
  await tick();
  expect(x.actions.slice(before + 1).map((a) => a.params.value)).toEqual([4, 10]);
  expect(row("n").text).toBe("10");
  c.stop();
});

test("what a row keeps on this screen only: tabs, folds, a modal, a table's order, a banner put away, a calendar's month", async () => {
  const { c, x, rows, row, say, open } = setup();
  await open();
  await say.pick("tabs#tabs", "tab", 1);
  await tick();
  expect([!!row("shows"), !!row("inputs")]).toEqual([true, false]);
  await say.pick("table", "sort", 0);
  await say.pick("table", "row", 1);
  await tick();
  expect(x.actions.at(-1)).toMatchObject({ name: "row", params: { index: 1 } });
  await say.pick("acc#0", "fold", 0);
  await tick();
  expect([row("acc#0").on, !!row("later")]).toEqual([false, false]);
  await say.pick("acc#0", "fold", 0);
  await say.pick("cal", "month", 1);
  await tick();
  expect(row("cal").text).toBe("January 2027");
  await say.pick("banner", "dismiss");
  await tick();
  expect(row("banner").kind).toBe("spacer");
  await say.pick("modal", "open");
  await tick();
  expect([rows().some((r) => r.key === "tabs"), rows().some((r) => r.text === "Inside the modal")]).toEqual([false, true]);
  await say.pick(rows().find((r) => r.kind === "close")!.key, "close");
  await tick();
  expect(rows().some((r) => r.key === "tabs")).toBe(true);
  c.stop();
});

test("events: data is patched in, a new definition is fetched, a deleted app goes; another agent's events are not this one's", async () => {
  const { c, x, row, open } = setup();
  await open();
  c.onEvent({ type: "app", link: "", op: "data", app: "g", seq: 2, patch: [{ op: "replace", path: "/title", value: "Changed" }], at: 0 });
  await tick();
  expect(row("heading").text).toBe("Changed");
  c.onEvent({ type: "app", link: "k2", op: "data", app: "g", seq: 3, patch: [{ op: "replace", path: "/title", value: "Elsewhere" }], at: 0 });
  await tick();
  expect(row("heading").text).toBe("Changed");
  x.app = doc({ rev: 2, seq: 5, name: "Gallery 2", data: { ...(GALLERY_DATA as Record<string, Json>), title: "Second" } });
  x.calls.length = 0;
  c.onEvent({ type: "app", link: "", op: "def", app: "g", rev: 2, at: 0 });
  await tick();
  expect(x.calls.sort()).toEqual(["get g", "list "]);
  expect([row("heading").text, c.viewState().app.name]).toEqual(["Second", "Gallery 2"]);
  x.list = x.list.filter((a) => a.id !== "g");
  c.onEvent({ type: "app", link: "", op: "removed", app: "g", rev: 2, at: 0 });
  await tick();
  expect(c.viewState().app.id).toBe("");
  expect(c.viewState().apps.map((a) => a.id)).toEqual(["old"]);
  expect(x.rows.at(-1)!.rows).toEqual([]);
  expect(c.viewState().appToasts.at(-1)!.text).toBe("“Gallery 2” was deleted.");
  c.stop();
});

test("the link came back: the main daemon forgot this screen, so the list and the app are asked for again", async () => {
  const { c, x, open } = setup();
  await open();
  x.calls.length = 0;
  x.linked = false;
  c.sync();
  // Its group stays, with the apps it last listed, and says why they can't be opened.
  expect(c.viewState()).toMatchObject({ appGroups: [{ link: "", name: "Mo", available: false, note: "Not connected to Mo: its apps show when the link is back." }], app: { id: "g" } });
  expect(c.viewState().apps.map((a) => a.id)).toEqual(["g", "old"]);
  x.linked = true;
  c.sync([x.link]);
  await tick();
  expect(x.calls.sort()).toEqual(["list ", "open g -"]);
  // This computer is no longer paired with that agent, but with another: its apps go, and the one of them shown.
  x.calls.length = 0;
  x.link = "k2";
  c.sync();
  await tick();
  expect(x.calls).toEqual(["close g s2", "list k2"]);
  expect(c.viewState().app.id).toBe("");
  c.stop();
});

test("several main agents: a group each in the chats' order, an app is opened through its own agent's link, and a link that is down keeps its group", async () => {
  const { c, x, row } = setup();
  x.links = [{ id: "", name: "Mo", linked: true, avatar: "/tmp/mo.png" }, { id: "k2", name: "Bo", linked: true }, { id: "k3", name: "Cy", linked: false }];
  // Two agents have an app of one id: which one is meant is said by its link.
  x.lists = { "": x.list, k2: [{ id: "g", name: "Gallery of Bo", tier: "ui", rev: 1, pinned: false }] };
  c.setMode("apps");
  await tick();
  // (an agent whose link is down is not asked)
  expect(x.calls.sort()).toEqual(["list ", "list k2"]);
  expect(c.viewState().apps.map((a) => [a.link, a.id, a.name])).toEqual([["", "g", "Gallery"], ["", "old", "Old"], ["k2", "g", "Gallery of Bo"]]);
  expect(c.viewState().appGroups).toEqual([
    { link: "", name: "Mo", avatar: "/tmp/mo.png", available: true, note: "" },
    { link: "k2", name: "Bo", avatar: "", available: true, note: "" },
    { link: "k3", name: "Cy", avatar: "", available: false, note: "Not connected to Cy: its apps show when the link is back." },
  ]);
  await c.handle({ t: "selectApp", id: "g", link: "k2" });
  await tick();
  expect(x.calls.at(-1)).toBe("open g - @k2");
  expect(c.viewState().app).toMatchObject({ id: "g", link: "k2", agent: "Bo" });
  // The other agent's app of that id changes: not this one.
  c.onEvent({ type: "app", link: "", op: "data", app: "g", seq: 2, patch: [{ op: "replace", path: "/title", value: "Mo's" }], at: 0 });
  await tick();
  expect(row("heading").text).toBe("Gallery");
  c.onEvent({ type: "app", link: "k2", op: "data", app: "g", seq: 2, patch: [{ op: "replace", path: "/title", value: "Bo's" }], at: 0 });
  await tick();
  expect(row("heading").text).toBe("Bo's");
  // The first agent's app of that id: the other is let go, this one opened through its link.
  x.calls.length = 0;
  await c.handle({ t: "selectApp", id: "g", link: "" });
  await tick();
  expect(x.calls).toEqual(["close g s1", "open g -"]);
  expect(c.viewState().app).toMatchObject({ id: "g", link: "", agent: "Mo" });
  // The second agent's link drops: its group stays with what it last listed; the first agent's app stays shown.
  x.links = [x.links[0]!, { ...x.links[1]!, linked: false }, x.links[2]!];
  x.calls.length = 0;
  c.sync();
  await tick();
  expect(x.calls).toEqual([]);
  expect(c.viewState().apps.map((a) => [a.link, a.id])).toEqual([["", "g"], ["", "old"], ["k2", "g"]]);
  expect(c.viewState().appGroups[1]).toEqual({ link: "k2", name: "Bo", avatar: "", available: false, note: "Not connected to Bo: its apps show when the link is back." });
  expect(c.viewState().app.id).toBe("g");
  // Back: that agent's list is asked for again, and not the app shown, which is another's.
  x.links = [x.links[0]!, { ...x.links[1]!, linked: true }, x.links[2]!];
  c.sync(["k2"]);
  await tick();
  expect(x.calls).toEqual(["list k2"]);
  c.stop();
});

test("the title bar: refresh, pin, tell the agent, delete", async () => {
  const { c, x, open } = setup();
  await open();
  x.calls.length = 0;
  await c.handle({ t: "appAct", action: "refresh" });
  expect(x.calls.sort()).toEqual(["get g", "list "]);
  await c.handle({ t: "appAct", action: "pin" });
  expect(x.calls).toContain("pin g true");
  expect(c.viewState().app.pinned).toBe(true);
  await c.handle({ t: "appTell", text: "  make the title bigger " });
  expect(x.calls).toContain("say g make the title bigger");
  expect(c.viewState().app.note).toMatch(/^Sent to Mo/);
  await c.handle({ t: "appAct", action: "delete" });
  expect(x.calls).toContain("delete g");
  expect(c.viewState().app.id).toBe("");
  c.stop();
});

test("a file for a FilePicker goes to the main daemon, and the action gets what it was kept as", async () => {
  const { c, x, row, say, open } = setup(doc({ ui: ui({ id: "f", component: "FilePicker", label: "Add a receipt", action: { event: { name: "set", context: { what: "file" } } } }) }),
    { pickFiles: async () => ["/home/me/bill.pdf"] });
  await open();
  await say.pick("f", "file");
  await tick();
  expect(x.calls).toContain("file g /home/me/bill.pdf");
  expect(x.actions).toEqual([{ name: "set", params: { what: "file", value: { file: "f1", name: "bill.pdf", size: 3, type: "application/pdf" } }, link: "" }]);
  expect(row("f").note).toBe("bill.pdf sent");
  c.stop();
});

test("two main agents with an app of one name and one picture address each get their own picture", async () => {
  const { c, x, row, open } = setup(doc({ ui: ui({ id: "p", component: "Image", url: "https://x.test/cam.png" }) }));
  await open();
  await tick(30);
  const first = row("p").image!;
  x.link = "k2";
  c.sync();
  await tick();
  await c.select(x.app.id);
  await tick(30);
  expect(x.calls.filter((k) => k.startsWith("image")).length).toBe(2);
  expect(row("p").image).toBeTruthy();
  expect(row("p").image).not.toBe(first);
  c.stop();
});

test("a file still on its way when the owner opens another app runs no action there", async () => {
  const { c, x, say, open } = setup(doc({ ui: ui({ id: "f", component: "FilePicker", label: "Add a receipt", action: { event: { name: "set" } } }) }),
    { pickFiles: async () => ["/home/me/bill.pdf"] });
  await open();
  // While the file goes up, the owner opens another app, which has an action of the same name.
  (x as { onFile?: () => Promise<void> }).onFile = async () => { x.app = { ...x.app, id: "h" }; await c.select("h"); await tick(); };
  await say.pick("f", "file");
  await tick(30);
  expect(x.calls).toContain("file g /home/me/bill.pdf");
  expect(c.viewState().app.id).toBe("h");
  expect(x.actions).toEqual([]);
  c.stop();
});

test("pictures come through the main daemon and map tiles from their server, as files the window loads", async () => {
  const tiles: string[] = [];
  const { c, x, row, say, open } = setup(doc({ ui: ui({ id: "p", component: "Image", url: "https://x.test/cam.png" },
    { id: "m", component: "Map", center: { lat: 25.03, lon: 121.56 }, zoom: 12, markers: [{ id: "home", lat: 25.03, lon: 121.56, label: "Home" }], action: { event: { name: "set" } } }) }),
    { fetchTile: async (url) => { tiles.push(url); return new Uint8Array([9, 9]); } });
  await open();
  await tick(30);
  expect(x.calls.filter((k) => k.startsWith("image"))).toEqual(["image https://x.test/cam.png"]);
  const file = row("p").image!;
  expect([file.startsWith(join(dir, "pictures")), file.endsWith(".png"), [...readFileSync(file)]]).toEqual([true, true, [1, 2, 3]]);
  expect(tiles.length).toBeGreaterThan(0);
  expect(tiles.every((u) => /^https:\/\/tile\.openstreetmap\.org\/12\/\d+\/\d+\.png$/.test(u))).toBe(true);
  const shown = row("m").items!.filter((i) => i.kind === "tile" && i.image);
  expect(shown.length).toBe(tiles.length);
  expect(existsSync(shown[0]!.image!)).toBe(true);
  // A marker's action; and the map in the system's maps app (a geo: address made here, nothing of the app's).
  await say.pick("m", "marker", 0);
  await tick();
  expect(x.actions.at(-1)!.params).toMatchObject({ id: "home", label: "Home", value: "home", index: 0 });
  await say.pick("m", "openMap");
  expect(x.opened).toEqual(["geo:25.03000,121.56000?z=12"]);
  c.stop();
});

test("only web addresses are handed to the system", async () => {
  const { c, x, say, open } = setup(doc({ ui: ui({ id: "v", component: "Video", url: "https://x.test/clip.mp4" }, { id: "w", component: "Video", url: "file:///etc/passwd" },
    { id: "b", component: "Button", child: "bt", action: { functionCall: { "@call": "openUrl", args: { url: "javascript:alert(1)" } } } }, { id: "bt", component: "Text", text: "Open" },
    { id: "o", component: "Button", child: "ot", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.com/a" } } } }, { id: "ot", component: "Text", text: "Open" }) }));
  await open();
  await say.pick("v", "openMedia");
  await say.pick("w", "openMedia");
  await say.press("b");
  await say.press("o");
  await tick();
  expect(x.opened).toEqual(["https://x.test/clip.mp4", "https://example.com/a"]);
  expect(x.actions).toEqual([]);
  c.stop();
});

test("a dial and a colour ring follow the pointer, and run their action when it lets go", async () => {
  const { c, x, row, say, open } = setup(doc({ data: { dial: 21.5, colour: "#ffb347" } as Json, ui: ui(
    { id: "d", component: "Dial", value: { "@path": "/dial" }, min: 16, max: 30, step: 0.5, action: { event: { name: "set", context: { what: "dial" } } } },
    { id: "k", component: "ColorPicker", value: { "@path": "/colour" }, action: { event: { name: "set", context: { what: "colour" } } } }) }));
  await open();
  // The dial is drawn 180 wide with its gap at the bottom: the top is the middle of its range, the ends are its ends.
  await say.point("d", 90, 4, "down");
  await tick();
  expect([row("d").value, x.actions.length]).toEqual([23, 0]);
  await say.point("d", 20, 150, "move");
  await tick();
  expect(row("d").value).toBe(16);
  await say.point("d", 160, 150, "up");
  await tick();
  expect(row("d").value).toBe(30);
  expect(x.actions).toEqual([{ name: "set", params: { what: "dial", value: 30 }, link: "" }]);
  await say.pick("d", "less");
  await tick();
  expect(x.actions.at(-1)!.params).toEqual({ what: "dial", value: 29.5 });
  // The ring (132 wide): red at the top, and round it the other colours; the action gets the colour as #rrggbb.
  await say.point("k", 66, 2, "down");
  await say.point("k", 66, 2, "up");
  await tick();
  const top = String(x.actions.at(-1)!.params.value);
  expect([x.actions.at(-1)!.params.what, /^#[0-9a-f]{6}$/.test(top), row("k").color]).toEqual(["colour", true, top]);
  await say.point("k", 66, 130, "up");
  await tick();
  const bottom = String(x.actions.at(-1)!.params.value);
  expect(bottom).not.toBe(top);
  // Opposite on the ring: the hues are half a turn apart.
  const hue = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number], mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn || 1;
    return ((mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 + 360) % 360; };
  expect(Math.round(Math.abs(hue(top) - hue(bottom)))).toBe(180);
  c.stop();
});

test("a button held down: every repeat the window reports runs the action again, with no question asked", async () => {
  const { c, x, say, open } = setup(doc({ ui: ui({ id: "up", component: "Button", child: "t", repeat: true, confirm: "Sure?", action: { event: { name: "set", context: { what: "vol" } } } }, { id: "t", component: "Text", text: "+" }) }));
  await open();
  for (let i = 0; i < 3; i++) await say.press("up");
  await tick();
  expect(x.actions.map((a) => a.params)).toEqual([{ what: "vol" }, { what: "vol" }, { what: "vol" }]);
  c.stop();
});

test("an app's own colour, as the window's theme shows it; its cards laid out for the width the window says; back to all apps", async () => {
  let dark = true;
  const two: Component[] = [{ id: "root", component: "Column", children: ["a", "b"] }, { id: "a", component: "Card", child: "at" }, { id: "at", component: "Text", text: "A" },
    { id: "b", component: "Card", child: "bt" }, { id: "bt", component: "Text", text: "B" }];
  const { c, x, row, rows, open } = setup(doc({ ui: expand(two), accent: "#000080" }), { dark: () => dark });
  x.list[1]!.accent = "#000080";
  await open();
  // Navy is too dark to read on the dark theme: lightened there, kept on the light one; white is written on both.
  const inDark = c.viewState();
  expect(inDark.app.accent).not.toBe("#000080");
  expect(inDark.app.accentFg).toMatch(/^#(ffffff|111111)$/);
  expect(inDark.apps.map((a) => a.accent)).toEqual([inDark.app.accent, ""]);
  dark = false;
  expect(c.viewState().app).toMatchObject({ accent: "#000080", accentFg: "#ffffff" });
  // Until the window says how wide it draws an app, a plain column; then a grid of two equal cards.
  expect(row("a").cell).toBeUndefined();
  const before = x.rows.length;
  await c.handle({ t: "appWidth", width: 764.4 });
  await tick();
  expect(x.rows.length).toBe(before + 1);
  expect([row("a").cell, row("b").cell, rows().find((r) => r.key === "root#row0")?.kind]).toEqual([375, 375, "row"]);
  // The same width again: nothing is sent.
  await c.handle({ t: "appWidth", width: 764 });
  await tick();
  expect(x.rows.length).toBe(before + 1);
  // No app: the daemon is told this screen no longer shows it, and the window is back at all of them.
  await c.handle({ t: "selectApp", id: "" });
  await tick();
  expect(c.viewState().app.id).toBe("");
  expect(x.calls.at(-1)).toBe("close g s1");
  expect(rows()).toEqual([]);
  c.stop();
});

// ---- Canvas

const knobAt = (svg: string | undefined) => Number(/<g id="knob" transform="translate\(([-\d.]+) 50\)">/.exec(svg ?? "")?.[1]);

test("a canvas: a tap says what it was on; a drag moves what the app bound to the pointer, on this screen", async () => {
  let clock = new Date(2026, 11, 26, 10, 0).getTime();
  const { c, x, row, say, open } = setup(doc(), { now: () => new Date(clock) });
  await open();
  expect(knobAt(row("canvas").text)).toBe(60);
  // A tap on the triangle (it has an id): the action gets the id, and where.
  await say.canvas("canvas", 30, 25, "down");
  await say.canvas("canvas", 30, 25, "up");
  await tick();
  expect(x.actions).toEqual([{ name: "press", params: { on: "tri", x: 30, y: 25, startX: 30, startY: 25, target: "tri" }, link: "" }]);
  // On nothing with an id: the target is null.
  await say.canvas("canvas", 100, 30, "down");
  await say.canvas("canvas", 100, 30, "up");
  await tick();
  expect(x.actions[1]!.params).toMatchObject({ on: null, target: null });
  x.actions.length = 0;

  // A drag from the knob: a small move is still a tap in the making; past the slop the knob follows (a function of
  // the catalog sets /knob on this screen, clamped), with nothing sent until the pointer is up.
  await say.canvas("canvas", 60, 50, "down");
  await say.canvas("canvas", 62, 50, "move");
  await tick();
  expect(knobAt(row("canvas").text)).toBe(60);
  clock += 1000; // well past the transition: what is drawn is where the knob is
  await say.canvas("canvas", 120, 55, "move");
  clock += 1000;
  await say.canvas("canvas", 250, 55, "move");
  clock += 1000;
  await tick(40);
  expect(knobAt(row("canvas").text)).toBe(190);
  expect(x.actions).toEqual([]);
  await say.canvas("canvas", 150, 55, "up");
  await tick();
  // The drag's end is an action of the manifest: it carries the knob as it is on this screen, and the pointer.
  expect(x.actions).toEqual([{ name: "set", params: { what: "knob", value: 190, x: 150, y: 55, startX: 60, startY: 50, target: "knob" }, link: "" }]);
  c.stop();
});

test("a chart: a click on a mark makes it say what it stands for; another click, or one next to it, puts that away", async () => {
  const spec = { data: { values: { "@path": "/rows" } }, mark: "bar", encoding: { x: { field: "k", type: "nominal" }, y: { field: "v", type: "quantitative" }, tooltip: [{ field: "k" }, { field: "v" }] } };
  const data = { rows: [{ k: "a", v: 3 }, { k: "b", v: 5 }] };
  const { x, row, say, open } = setup(doc({ ui: expand(ui({ id: "board", component: "VegaChart", "@catalogId": VEGA_CATALOG_ID, spec })), data }));
  await open();
  expect(row("board")).toMatchObject({ kind: "canvas", flag: true, w: 360, h: 290 });
  // Where the second bar is, as the shared module lays the chart out.
  const cell = vegaChart({ ...spec, data: { values: data.rows } }).cells[0]!, bar = cell.marks[0]!.items[1]!, bx = cell.plot.x + Number(bar.x) + Number(bar.width) / 2, by = cell.plot.y + Number(bar.y) + Number(bar.height) / 2;
  const tap = async (px: number, py: number) => { await say.canvas("board", px, py, "down"); await say.canvas("board", px, py, "up"); };
  expect(row("board").text).not.toContain(">k: b</text>");
  await tap(bx, by);
  expect(row("board").text).toContain(">k: b</text>");
  expect(row("board").text).toContain(">v: 5</text>");
  await tap(bx, by);
  expect(row("board").text).not.toContain(">k: b</text>");
  await tap(bx, by);
  await tap(2, 2);
  expect(row("board").text).not.toContain(">k: b</text>");
  // A drag over it is not a click, and nothing of a chart goes to the daemon.
  await say.canvas("board", bx, by, "down");
  await say.canvas("board", bx + 40, by, "move");
  await say.canvas("board", bx + 40, by, "up");
  expect(row("board").text).not.toContain(">k: b</text>");
  expect(x.actions).toEqual([]);
});

test("a canvas: a long press, and drags that go to the daemon at a pace", async () => {
  let clock = 1_000_000;
  const board: Component = { id: "board", component: "Canvas", viewBox: [0, 0, 100, 100], nodes: [{ type: "rect", id: "a", width: 50, height: 50 }],
    onLongPress: { event: { name: "press", context: { how: "long" } } }, onTap: { event: { name: "press", context: { how: "tap" } } },
    onDragStart: { event: { name: "set", context: { how: "start" } } }, onDrag: { event: { name: "set", context: { how: "drag" } } }, onDragEnd: { event: { name: "set", context: { how: "end" } } } };
  const { c, x, say, open } = setup(doc({ ui: expand(ui(board)), data: {} }), { now: () => new Date(clock) });
  await open();
  // Held still: a long press, once, and no tap when it is let go.
  await say.canvas("board", 10, 10, "down");
  await tick(560);
  await say.canvas("board", 10, 10, "up");
  await tick();
  expect(x.actions.map((a) => a.params.how)).toEqual(["long"]);
  x.actions.length = 0;
  // A drag: the start, then moves no closer than 50 ms apart, then the end. No pointer is bound, so nothing is
  // written; the parameters carry where it is.
  await say.canvas("board", 10, 10, "down");
  await say.canvas("board", 30, 10, "move"); // past the slop (8 px at scale 2 is 4 units): start, and the first drag
  await tick();
  clock += 20; await say.canvas("board", 40, 10, "move"); await tick(); // too soon
  clock += 40; await say.canvas("board", 50, 10, "move"); await tick();
  clock += 60; await say.canvas("board", 60, 10, "up"); await tick();
  expect(x.actions.map((a) => [a.params.how, a.params.x, a.params.target])).toEqual([["start", 30, "a"], ["drag", 30, "a"], ["drag", 50, "a"], ["end", 60, "a"]]);
  // Leaving the app with the pointer down forgets it: no long press later.
  x.actions.length = 0;
  await say.canvas("board", 10, 10, "down");
  c.setMode("chats");
  await tick(560);
  expect(x.actions).toEqual([]);
  c.stop();
});
