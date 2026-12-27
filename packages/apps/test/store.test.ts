// Apps on disk: what is saved, what is refused, revisions, files changed by hand.
import { expect, test } from "bun:test";
import { notDrawnNote } from "@uniqlaw/console/apps-catalog";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, AppStore, HISTORY_KEEP, type AppChange } from "../src/index.ts";
import { BUTTON, TEXT, tempDir } from "./helpers.ts";

function fresh() {
  const dir = tempDir();
  let t = Date.parse("2026-12-26T08:00:00Z");
  const store = new AppStore({ projectDir: dir, now: () => new Date((t += 1000)) });
  const changes: AppChange[] = [];
  store.onChange((c) => changes.push(c));
  return { dir, store, changes };
}
const ROOT = [{ id: "root", component: "Column", children: ["title"] }, TEXT("title", { "@path": "/title" })];
const failure = (f: () => unknown): string => { try { f(); } catch (e) { expect(e).toBeInstanceOf(AppError); return (e as Error).message; } throw new Error("did not throw"); };

test("a saved app is three files, listed, and read back", () => {
  const { dir, store, changes } = fresh();
  const r = store.save("bills", { manifest: { name: "Bills", icon: "🧾", description: "What is due" }, ui: ROOT, data: { title: "Due" } }, "telegram:1");
  expect(r).toEqual({ rev: 1, created: true, warnings: [] });
  expect(readdirSync(join(dir, "apps", "bills")).sort()).toEqual(["app.json", "data.json", "ui.json"]);
  expect(JSON.parse(readFileSync(join(dir, "apps", "bills", "app.json"), "utf8"))).toEqual({ id: "bills", name: "Bills", icon: "🧾", description: "What is due", tier: "ui", catalog: "uniqlaw:apps/v1",
    session: "app", actions: {}, sources: {}, createdBy: "telegram:1", rev: 1 });
  expect(store.list()).toEqual([{ id: "bills", name: "Bills", icon: "🧾", description: "What is due", tier: "ui", rev: 1, pinned: false }]);
  expect(store.load("bills")).toMatchObject({ ui: ROOT, data: { title: "Due" }, seq: 1 });
  expect(changes).toEqual([{ op: "def", app: "bills", rev: 1 }]);
});

test("nothing is saved when anything is wrong, and every problem is said", () => {
  const { dir, store } = fresh();
  const text = failure(() => store.save("remote", { manifest: { name: "", colour: "red", actions: { "1st": { type: "http", url: "x" }, go: { type: "launch" }, run: { type: "command", argv: ["ls"] } },
    sources: { tick: { type: "poll", every: 1, action: "gone" } } }, ui: [{ id: "root", component: "Gauge" }] }));
  expect(text).toStartWith('The app "remote" was not saved:');
  expect(text).toContain("/manifest/name");
  expect(text).toContain('Unrecognized key: "colour"');
  expect(existsSync(join(dir, "apps", "remote"))).toBe(false);

  const two = failure(() => store.save("remote", { manifest: { name: "Remote", actions: { go: { type: "launch" }, run: { type: "command", argv: ["ls"] }, ask: { type: "agent", prompt: "hi" } },
    sources: { tick: { type: "poll", every: 1, action: "gone" }, think: { type: "poll", every: 5, action: "ask" }, live: { type: "ws", url: "ws://x" } } }, ui: [{ id: "root", component: "Gauge" }, ...BUTTON("b", "nope")] }));
  expect(two.split("\n").slice(1)).toEqual([
    '- /manifest/actions/go/type: must be "state", "http", "command", "tool", "script" or "agent"',
    "- /manifest/sources/tick/every: Too small: expected number to be >=2",
    '- /manifest/sources/think/action: a source can\'t run an "agent" action: use a cron job, whose agent calls app_data',
    '- /manifest/sources/live: "ws" sources are not available yet: use "poll"',
    '- /ui/root: "value" is missing',
    '- /ui: the action "nope" is not defined in the manifest\'s "actions" (defined: go, run, ask)',
  ]);
  expect(failure(() => store.save("Bad_Id", { manifest: { name: "x" }, ui: ROOT }))).toContain("is not an app id");
  expect(failure(() => store.save("../etc", { manifest: { name: "x" }, ui: ROOT }))).toContain("is not an app id");
  expect(failure(() => store.save("web", { manifest: { name: "x", tier: "html" }, ui: ROOT }))).toContain("an HTML app has no components");
  expect(failure(() => store.save("big", { manifest: { name: "x" }, ui: ROOT, data: { blob: "x".repeat(1024 * 1024) } }))).toContain("the most is 1048576");
});

// A function call's arguments are function calls: checking one must not check every function's form at every level
// (it took 20 s for calls five deep).
test("function calls inside function calls are checked in no time, and a wrong one inside is still found", () => {
  const { store } = fresh();
  const nest = (depth: number, inner: unknown): unknown => (depth ? { "@call": depth % 2 ? "round" : "clamp", args: { value: nest(depth - 1, inner), ...(depth % 2 ? {} : { min: 0 }) } } : inner);
  const ui = (inner: unknown) => [{ id: "root", component: "Text", text: { "@call": "formatNumber", args: { value: nest(12, inner) } } }];
  const t0 = performance.now();
  expect(store.save("deep", { manifest: { name: "Deep" }, ui: ui({ "@path": "/n" }) as never, data: { n: 1 } }, "test")).toMatchObject({ rev: 1, warnings: [] });
  let error: unknown;
  try { store.save("deep2", { manifest: { name: "Deep" }, ui: ui({ "@call": "add", args: { a: 1 } }) as never, data: {} }, "test"); } catch (e) { error = e; }
  expect(performance.now() - t0).toBeLessThan(2000);
  expect((error as AppError).issues.map((i) => `${i.path}: ${i.message}`)).toEqual([`/ui/root/text/args/value${"/args/value".repeat(12)}/args: "b" is missing`]);
});

test("warnings come back with a save that went through", () => {
  const { store } = fresh();
  const r = store.save("map", { manifest: { name: "Map" }, ui: [{ id: "root", component: "Column", children: ["m", "t"] }, { id: "m", component: "Map" }, TEXT("t", { "@path": "/missing" })] });
  expect(r.warnings.map((w) => w.message)).toEqual(["bound, but not in the data yet: /missing", ...(notDrawnNote(["Map"]) ? [notDrawnNote(["Map"])!] : [])]);
});

test("each save keeps what was there; a revision can be brought back, and that can be undone too", () => {
  const { dir, store } = fresh();
  store.save("a", { manifest: { name: "One" }, ui: ROOT, data: { title: "kept" } });
  store.save("a", { manifest: { name: "Two" }, ui: [TEXT("root", "second")] });
  store.data("a", [{ op: "add", path: "/later", value: 1 }]);
  store.save("a", { manifest: { name: "Three" }, ui: [TEXT("root", "third")] });
  expect(store.history("a")).toEqual([{ rev: 2, at: "2026-12-26T08:00:02.000Z", name: "Two", components: 1 }, { rev: 1, at: "2026-12-26T08:00:01.000Z", name: "One", components: 2 }]);
  expect(store.rollback("a", 1)).toMatchObject({ rev: 4, from: 1 });
  const now = store.load("a")!;
  expect(now.manifest).toMatchObject({ name: "One", rev: 4 });
  expect(now.ui).toEqual(ROOT);
  expect(now.data).toEqual({ title: "kept", later: 1 }); // the data is not rolled back
  expect(store.rollback("a", 3)).toMatchObject({ rev: 5 });
  expect(store.load("a")!.manifest.name).toBe("Three");
  expect(failure(() => store.rollback("a", 9))).toContain("no kept revision 9 (kept: 1, 2, 3, 4)");
  // The data as it was is kept beside each revision, for the agent to recover from.
  expect(JSON.parse(readFileSync(join(dir, "apps", "a", ".history", readdirSync(join(dir, "apps", "a", ".history")).sort()[0]!, "data.json"), "utf8"))).toEqual({ title: "kept" });
});

test(`only the last ${HISTORY_KEEP} revisions are kept`, () => {
  const { dir, store } = fresh();
  for (let i = 0; i < HISTORY_KEEP + 5; i++) store.save("a", { manifest: { name: `v${i}` }, ui: ROOT });
  expect(readdirSync(join(dir, "apps", "a", ".history")).length).toBe(HISTORY_KEEP);
  expect(store.history("a")[0]!.rev).toBe(HISTORY_KEEP + 4);
});

test("a patch changes one thing: a component by its id, an action by its name", () => {
  const { store } = fresh();
  store.save("a", { manifest: { name: "A", actions: { go: { type: "state", patch: [{ op: "add", path: "/n", value: 1 }] } } }, ui: [...ROOT, ...BUTTON("b", "go")], data: { title: "t" } });
  expect(store.patch("a", "ui.json", [{ op: "replace", path: "/title/text", value: "Fixed" }, { op: "add", path: "/extra", value: { component: "Divider" } },
    { op: "add", path: "/root/children/-", value: "extra" }, { op: "add", path: "/root/children/-", value: "b" }])).toEqual({ rev: 2, warnings: [] });
  const ui = store.load("a")!.ui;
  expect(ui.find((c) => c.id === "title")!.text).toBe("Fixed");
  expect(ui.at(-1)).toEqual({ id: "extra", component: "Divider" });
  store.patch("a", "ui.json", [{ op: "remove", path: "/extra" }, { op: "remove", path: "/root/children/1" }]);
  expect(store.load("a")!.ui.map((c) => c.id)).toEqual(["root", "title", "b", "b_t"]);
  store.patch("a", "app.json", [{ op: "replace", path: "/name", value: "B" }, { op: "add", path: "/actions/more", value: { type: "agent", prompt: "Tell me more" } }]);
  expect(store.load("a")!.manifest).toMatchObject({ name: "B", rev: 4, actions: { more: { type: "agent", prompt: "Tell me more" } } });
  // A patch that breaks the app is refused whole, and what is there stays.
  expect(failure(() => store.patch("a", "app.json", [{ op: "remove", path: "/actions/go" }]))).toContain('the action "go" is not defined');
  expect(failure(() => store.patch("a", "ui.json", [{ op: "replace", path: "/nobody/text", value: "x" }]))).toContain('there is no component "nobody"');
  expect(failure(() => store.patch("a", "app.json", [{ op: "replace", path: "/rev", value: 99 }]))).toContain("did not apply");
  expect(store.load("a")!.manifest.rev).toBe(4);
});

test("the data model is patched, written, and told with a number that goes up by one", () => {
  const { dir, store, changes } = fresh();
  store.save("a", { manifest: { name: "A" }, ui: ROOT, data: { title: "t", items: [] } });
  changes.length = 0;
  expect(store.data("a", [{ op: "add", path: "/items/-", value: { n: 1 } }])).toMatchObject({ seq: 2, changed: true });
  expect(store.data("a", [{ op: "add", path: "/title", value: "t" }])).toMatchObject({ seq: 2, changed: false });
  expect(changes).toEqual([{ op: "data", app: "a", seq: 2, patch: [{ op: "add", path: "/items/-", value: { n: 1 } }] }]);
  expect(JSON.parse(readFileSync(join(dir, "apps", "a", "data.json"), "utf8"))).toEqual({ title: "t", items: [{ n: 1 }] });
  expect(failure(() => store.data("a", [{ op: "remove", path: "/nothing" }]))).toContain("did not apply");
  expect(failure(() => store.data("a", [{ op: "add", path: "/blob", value: "x".repeat(1024 * 1024) }]))).toContain("the most is 1048576");
  expect(failure(() => store.data("gone", [{ op: "add", path: "/x", value: 1 }]))).toContain('There is no app "gone" (there are: a)');
});

test("files changed by hand count like any other change, and are announced when next read", () => {
  const { dir, store, changes } = fresh();
  store.save("a", { manifest: { name: "A" }, ui: ROOT, data: { title: "t" } });
  changes.length = 0;
  const later = new Date(Date.now() + 5000);
  writeFileSync(join(dir, "apps", "a", "data.json"), JSON.stringify({ title: "by hand" }));
  utimesSync(join(dir, "apps", "a", "data.json"), later, later);
  expect(store.load("a")!.data).toEqual({ title: "by hand" });
  expect(changes).toEqual([{ op: "data", app: "a", seq: 2, patch: [{ op: "replace", path: "", value: { title: "by hand" } }] }]);
  writeFileSync(join(dir, "apps", "a", "ui.json"), JSON.stringify([TEXT("root", "new")]));
  utimesSync(join(dir, "apps", "a", "ui.json"), later, later);
  expect(store.load("a")!.ui).toEqual([TEXT("root", "new")]);
  expect(changes.at(-1)).toEqual({ op: "def", app: "a", rev: 1 });
});

test("an app that can't be read as it is stays listed, with what is wrong", () => {
  const { dir, store } = fresh();
  mkdirSync(join(dir, "apps", "broken"), { recursive: true });
  writeFileSync(join(dir, "apps", "broken", "app.json"), JSON.stringify({ name: "Broken", actions: { go: { type: "nope" } } }));
  writeFileSync(join(dir, "apps", "broken", "ui.json"), "{ not json");
  mkdirSync(join(dir, "apps", ".history", "x"), { recursive: true });
  mkdirSync(join(dir, "apps", "Not An App"), { recursive: true });
  writeFileSync(join(dir, "apps", "Not An App", "app.json"), "{}");
  expect(store.list()).toEqual([{ id: "broken", name: "Broken", tier: "ui", rev: 0, pinned: false, error: expect.stringContaining("app.json: /manifest/actions/go/type") }]);
  expect(store.load("broken")!.error).toContain("ui.json must be a list of components");
  expect(failure(() => store.patch("broken", "ui.json", [{ op: "add", path: "/x", value: {} }]))).toContain("save it whole with app_save");
  // Saving it whole repairs it.
  store.save("broken", { manifest: { name: "Mended" }, ui: ROOT });
  expect(store.load("broken")!.error).toBeUndefined();
});

test("pinned apps come first; pinning is not a revision", () => {
  const { store } = fresh();
  for (const id of ["b", "a", "c"]) store.save(id, { manifest: { name: id.toUpperCase() }, ui: ROOT });
  store.pin("c", { pinned: true });
  expect(store.list().map((a) => [a.id, a.pinned, a.rev])).toEqual([["c", true, 1], ["a", false, 1], ["b", false, 1]]);
  store.pin("b", { pinned: true, order: 0 });
  expect(store.list().map((a) => a.id)).toEqual(["b", "c", "a"]);
  // A later save keeps the owner's marks.
  store.save("b", { manifest: { name: "B2" }, ui: ROOT });
  expect(store.load("b")!.manifest).toMatchObject({ pinned: true, order: 0, rev: 2 });
});

test("a deleted app is moved away, not destroyed", () => {
  const { dir, store, changes } = fresh();
  store.save("a", { manifest: { name: "A" }, ui: ROOT, data: { title: "precious" } });
  const { movedTo } = store.delete("a");
  expect(store.list()).toEqual([]);
  expect(movedTo.startsWith(join(dir, "apps", ".history"))).toBe(true);
  expect(JSON.parse(readFileSync(join(movedTo, "data.json"), "utf8"))).toEqual({ title: "precious" });
  expect(changes.at(-1)).toEqual({ op: "removed", app: "a", rev: 1 });
  // The id is free again, and starts over.
  expect(store.save("a", { manifest: { name: "A again" }, ui: ROOT })).toMatchObject({ rev: 1, created: true });
});

test("an app's own colour and its status line: checked at save, filled from the data for the list", () => {
  const { store } = fresh();
  store.save("room", { manifest: { name: "Room", accent: "#F59E0B", status: "{{data.temp}} °C · light {{data.light}}" }, ui: ROOT, data: { title: "", temp: 24.5, light: "on" } });
  expect(store.list()[0]).toMatchObject({ id: "room", accent: "#f59e0b", status: "24.5 °C · light on" });
  store.data("room", [{ op: "replace", path: "/temp", value: 21 }]);
  expect(store.list()[0]!.status).toBe("21 °C · light on");
  expect(failure(() => store.save("bad", { manifest: { name: "x", accent: "red" }, ui: ROOT }))).toContain("a colour as #rrggbb");
  // A status line goes to every screen, so the settings' env is not for it.
  expect(failure(() => store.save("bad", { manifest: { name: "x", status: "{{env.TOKEN}}" }, ui: ROOT }))).toContain("/manifest/status");
});
