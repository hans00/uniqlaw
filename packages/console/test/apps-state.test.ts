// What a screen keeps of an app (docs/design/apps.md §4.3, §4.6): events applied in order, what was typed kept on
// top of what the daemon sends, and what an action carries.
import { expect, test } from "bun:test";
import { buildTree, type Json, type Obj, type TreeNode } from "../src/app/apps-model.ts";
import { appSchemas, expand } from "../src/app/apps-catalog.ts";
import { AppState, renewEvery, type AppDoc, type AppEvent } from "../src/app/apps-state.ts";
import { GALLERY_DATA, GALLERY_UI } from "./apps-fixtures.ts";

const doc = (over: Partial<AppDoc> = {}): AppDoc => ({ id: "g", name: "Gallery", tier: "ui", rev: 1, pinned: false, catalog: "uniqlaw:apps/v1", session: "app:g",
  actions: { press: { type: "agent" }, set: { type: "http" }, pick: { type: "state" } }, ui: expand(GALLERY_UI), data: GALLERY_DATA, seq: 1, ...over });
const data = (seq: number, patch: AppEvent & { op: "data" } extends { patch: infer P } ? P : never): AppEvent => ({ type: "app", op: "data", app: "g", seq, patch, at: 0 });
function node(s: AppState, id: string): TreeNode {
  const find = (n: TreeNode): TreeNode | undefined => (n.id === id ? n : n.children.map(find).find(Boolean));
  return find(buildTree(s.surface, appSchemas()).root!)!;
}

test("events are applied in order; a gap, a patch that does not fit and a new definition ask for the app again", () => {
  const s = new AppState(doc());
  expect(s.apply(data(2, [{ op: "replace", path: "/load", value: 10 }]))).toBe("data");
  expect(s.at("/load")).toBe(10);
  expect(s.apply(data(2, [{ op: "replace", path: "/load", value: 99 }]))).toBe("none"); // seen already
  expect(s.at("/load")).toBe(10);
  expect(s.apply(data(4, [{ op: "replace", path: "/load", value: 1 }]))).toBe("reload");  // 3 was missed
  expect(s.apply(data(3, [{ op: "replace", path: "/nowhere/deep", value: 1 }]))).toBe("reload");
  expect(s.doc.seq).toBe(2);
  expect(s.apply({ type: "app", op: "def", app: "g", rev: 2, at: 0 })).toBe("reload");
  expect(s.apply({ type: "app", op: "removed", app: "g", rev: 2, at: 0 })).toBe("removed");
  expect(s.apply({ type: "app", op: "removed", app: "other", rev: 1, at: 0 })).toBe("none");
});

test("what was typed stays on top of a fresh copy, until the daemon says something about that place", () => {
  const s = new AppState(doc());
  expect(s.write(node(s, "field"), "value", "Grace")).toBe("/name");
  expect(s.write(node(s, "heading"), "variant", "x")).toBeUndefined(); // not bound to the data
  s.load(doc({ seq: 5, data: { ...(GALLERY_DATA as Record<string, Json>), load: 5 } }));
  expect(s.at("/name")).toBe("Grace");
  expect(s.at("/load")).toBe(5);
  expect(s.doc.data).toMatchObject({ name: "Ada" }); // the daemon's copy is not touched
  expect(s.apply(data(6, [{ op: "replace", path: "/load", value: 6 }]))).toBe("data");
  expect(s.at("/name")).toBe("Grace");
  expect(s.apply(data(7, [{ op: "replace", path: "/name", value: "Linus" }]))).toBe("data");
  expect(s.at("/name")).toBe("Linus");
  // A replaced parent drops what was typed under it, too.
  s.write(node(s, "switch"), "value", true);
  expect(s.apply(data(8, [{ op: "replace", path: "", value: { on: false, name: "Z" } }]))).toBe("data");
  expect(s.at("/on")).toBe(false);
});

test("a fresh copy wins over what the daemon was already told, and over a field it has changed since", () => {
  const G = GALLERY_DATA as Record<string, Json>;
  const s = new AppState(doc({ data: { ...G, on: false } }));
  // A switch whose action worked: it shows until the daemon sends a fresh copy, which may know better (the device
  // went on and off again while this screen was not listening).
  const at = s.write(node(s, "switch"), "value", true)!;
  s.sent(at);
  expect(s.at("/on")).toBe(true);
  // A form's field, and a change still on its way: only here, so they stay.
  s.write(node(s, "field"), "value", "Grace");
  s.load(doc({ seq: 4, data: { ...G, on: false } }));
  expect(s.at("/on")).toBe(false);
  expect(s.at("/name")).toBe("Grace");
  s.write(node(s, "switch"), "value", true); // not answered yet
  s.load(doc({ seq: 5, data: { ...G, on: false, load: 9 } }));
  expect(s.at("/on")).toBe(true);
  expect(s.at("/name")).toBe("Grace");
  // The daemon changed the field's place in the meantime: its value shows.
  s.load(doc({ seq: 9, data: { ...G, on: false, name: "Linus" } }));
  expect(s.at("/name")).toBe("Linus");
  expect(s.at("/on")).toBe(true);
});

test("a failed action's value is taken back", () => {
  const s = new AppState(doc());
  const at = s.write(node(s, "switch"), "value", true)!;
  expect(s.at("/on")).toBe(true);
  s.revert(at);
  expect(s.at("/on")).toBe(false);
});

test("an action is sent as its name and parameters, resolved against what the screen shows", () => {
  const s = new AppState(doc());
  s.write(node(s, "field"), "value", "Grace");
  expect(s.request(node(s, "button"), node(s, "button").component.action)).toEqual({ name: "press", params: { who: "Grace" }, agent: true });
  expect(s.request(node(s, "slider"), node(s, "slider").component.action, { value: 55 })).toEqual({ name: "set", params: { what: "level", value: 55 }, agent: false });
  expect(s.request(node(s, "button"), { functionCall: { "@call": "openUrl", args: { url: "https://example.com/a" } } })).toEqual({ openUrl: "https://example.com/a" });
  expect(s.request(node(s, "button"), { functionCall: { "@call": "openUrl", args: { url: "javascript:alert(1)" } } })).toBeUndefined();
  expect(s.request(node(s, "button"), undefined)).toBeUndefined();
});

test("checks and values read the screen's data; the open is said again well before it runs out", () => {
  const s = new AppState(doc());
  expect(s.checks(node(s, "field"))).toEqual([]);
  s.write(node(s, "field"), "value", "");
  expect(s.checks(node(s, "field"))).toEqual(["Name is needed"]);
  expect(s.value(node(s, "heading"), "text")).toBe("Gallery");
  expect(renewEvery(30_000)).toBe(15_000);
  expect(renewEvery(1000)).toBe(2000);
});

test("the functions that write the data model change this screen, and nothing is sent", () => {
  const s = new AppState(doc({ data: { ...(GALLERY_DATA as Obj), count: 4, deep: { on: false }, rows: [{ n: 1 }, { n: 2 }] } }));
  const b = node(s, "button"), run = (name: string, args: Obj) => s.request(b, { functionCall: { "@call": name, args } });
  expect(run("setValue", { path: "/deep/label", value: { "@call": "add", args: { a: { "@path": "/count" }, b: 1 } } })).toEqual({ local: "/deep/label" });
  expect(s.at("/deep/label")).toBe(5);
  expect(run("toggleValue", { path: "/deep/on" })).toEqual({ local: "/deep/on" });
  expect(run("toggleValue", { path: "/deep/missing" })).toEqual({ local: "/deep/missing" }); // nothing there: true
  expect([s.at("/deep/on"), s.at("/deep/missing")]).toEqual([true, true]);
  run("toggleValue", { path: "/deep/on" });
  expect(s.at("/deep/on")).toBe(false);
  run("adjustValue", { path: "/count", delta: 5, max: 8 });
  expect(s.at("/count")).toBe(8);
  run("adjustValue", { path: "/count", delta: -20, min: 0 });
  expect(s.at("/count")).toBe(0);
  run("adjustValue", { path: "/fresh", delta: 2 });
  expect(s.at("/fresh")).toBe(2);
  // What the daemon has is as it was: these are this screen's until an action sends them.
  expect((s.doc.data as Obj).count).toBe(4);
  // Not enough to go on: nothing happens.
  for (const bad of [run("setValue", { path: "/x" }), run("setValue", { value: 1 }), run("adjustValue", { path: "/count" }), run("launchMissiles", { path: "/x", value: 1 })]) expect(bad).toBeUndefined();
});

test("a function in a list's row writes that row; the newest of two places that overlap wins", () => {
  const s = new AppState(doc({ data: { ...(GALLERY_DATA as Obj) } }));
  const row = buildTree(s.surface, appSchemas()).root!.children.find((c) => c.id === "list")!.children[1]!;
  expect(s.request(row, { functionCall: { "@call": "setValue", args: { path: "name", value: "Renamed" } } })).toEqual({ local: "/items/1/name" });
  expect(s.at("/items/1/name")).toBe("Renamed");
  expect(s.at("/items/0/name")).toBe("Desk");
  const b = node(s, "button");
  s.request(b, { functionCall: { "@call": "setValue", args: { path: "/p", value: { x: 1, y: 1 } } } });
  s.request(b, { functionCall: { "@call": "setValue", args: { path: "/p/x", value: 5 } } });
  expect(s.at("/p")).toEqual({ x: 5, y: 1 });
  s.request(b, { functionCall: { "@call": "setValue", args: { path: "/p", value: { x: 9, y: 9 } } } });
  expect(s.at("/p")).toEqual({ x: 9, y: 9 }); // the whole object again: the older write inside it is gone
});

test("who answers with the data can wait for what an action changed: its answer may come before the change does", async () => {
  const s = new AppState(doc());
  // Already there: at once.
  await s.reached(1);
  // The answer said 3; the stream brings 2, then 3.
  let done = false;
  const wait = s.reached(3, 5000).then(() => { done = true; });
  s.apply(data(2, [{ op: "replace", path: "/load", value: 10 }]));
  await Promise.resolve();
  expect(done).toBe(false);
  s.apply(data(3, [{ op: "replace", path: "/load", value: 11 }]));
  await wait;
  expect(s.at("/load")).toBe(11);
  // A fresh copy counts too (a number was missed and the app fetched again).
  const later = s.reached(9, 5000);
  s.load(doc({ seq: 9 }));
  await later;
  // It never comes (the stream is down): the wait ends by itself.
  const started = Date.now();
  await s.reached(50, 30);
  expect(Date.now() - started).toBeLessThan(1000);
});
