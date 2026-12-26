// The A2UI v1.0 specification's own material run through apps-model.ts: its 183 schema test cases, the contact form
// stream, and the basic catalog's 43 example surfaces. They are in test/a2ui/, copied from
// github.com/a2ui-project/a2ui at commit dcc9f1820f6daacb2b8cd78ef2aa630c7f517651 (Apache-2.0, THIRD_PARTY_NOTICES.md).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  a2uiSchemas, absolute, actionMessage, applyMessage, applyPatch, buildTree, ctxOf, depthOf, failedChecks, flatten, formatString, getAt,
  PatchError, resolve, Schemas, setAt, writeBinding, type Catalog, type Json, type Obj, type Surface, type Surfaces, type TreeNode,
} from "../src/app/apps-model.ts";

const SPEC = join(import.meta.dir, "a2ui");
const json = (path: string): Obj => JSON.parse(readFileSync(join(SPEC, path), "utf8")) as Obj;
const spec = {
  common: json("common_types.json"),
  agentToRenderer: json("agent_to_renderer.json"),
  rendererToAgent: json("renderer_to_agent.json"),
  catalogDefinition: json("catalog_definition.json"),
};
const basic = json("basic_catalog.json") as Catalog;
const schemasFor = (catalog: Catalog): Schemas => a2uiSchemas(spec, catalog).add("agent_capabilities.json", json("agent_capabilities.json"));
const basicSchemas = schemasFor(basic);

function find(n: TreeNode | undefined, id: string): TreeNode[] { return !n ? [] : [...(n.id === id ? [n] : []), ...n.children.flatMap((c) => find(c, id))]; }

describe("the spec's own test cases", () => {
  const dir = join(SPEC, "cases");
  let total = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const suite = JSON.parse(readFileSync(join(dir, file), "utf8")) as { schema?: string; catalog?: string; tests: { description: string; valid: boolean; data: Json }[] };
    const schemas = suite.catalog ? schemasFor(json(suite.catalog) as Catalog) : basicSchemas;
    test(`${file} (${suite.tests.length})`, () => {
      const wrong: string[] = [];
      for (const t of suite.tests) {
        const issues = schemas.validate(suite.schema ?? "agent_to_renderer.json", t.data);
        if ((issues.length === 0) !== t.valid) wrong.push(`${t.description}: expected ${t.valid ? "valid" : "invalid"}${issues.length ? `, got ${JSON.stringify(issues.slice(0, 3))}` : ""}`);
      }
      total += suite.tests.length;
      expect(wrong).toEqual([]);
    });
  }
  test("all 183 were run", () => expect(total).toBe(183));
});

describe("the spec's example stream (contact form)", () => {
  const lines = readFileSync(join(SPEC, "cases/contact_form_example.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Json);
  test("each message is valid, and the surface it builds can be drawn and used", () => {
    const surfaces: Surfaces = new Map();
    for (const m of lines.slice(0, 3)) expect(applyMessage(surfaces, m, basicSchemas)).toEqual([]);
    const s = surfaces.get("contact_form_1")!;
    const { root, issues, unused } = buildTree(s, basicSchemas);
    expect(issues).toEqual([]);
    expect(unused).toEqual([]);
    expect(root!.type).toBe("Card");
    expect(depthOf(root!)).toBe(4);
    const email = find(root, "email_field")[0]!;
    expect(resolve(email.component.value, ctxOf(s, email))).toBe("john.doe@example.com");
    expect(failedChecks(s, email)).toEqual([]);
    // The person clears the field: the write goes to the local data, the check now fails.
    expect(writeBinding(s, email, "value", "")).toBe(true);
    expect(getAt(s.data, "/contact/email")).toBe("");
    expect(failedChecks(s, email)).toEqual(["Email is required.", "Please enter a valid email address."]);
    // The button's action: its context is resolved from the data at that moment.
    const button = find(root, "submit_button")[0]!;
    const sent = actionMessage(s, button, button.component.action, new Date("2026-12-26T00:00:00Z"))!;
    expect((sent.action as Obj).context).toMatchObject({ formId: "contact_form_1", isNewsletterSubscribed: true });
    expect(String(((sent.action as Obj).context as Obj).clientTime)).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d+, \d{4} \d+:\d\d [AP]M$/);
    expect(basicSchemas.validate("renderer_to_agent.json", sent)).toEqual([]);
    expect(applyMessage(surfaces, lines[3]!, basicSchemas)).toEqual([]);
    expect(surfaces.size).toBe(0);
  });
});

describe("the basic catalog's examples", () => {
  const dir = join(SPEC, "examples");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  test("there are 43", () => expect(files.length).toBe(43));
  const stats: { file: string; nodes: number; depth: number }[] = [];
  for (const file of files) {
    test(file, () => {
      const example = JSON.parse(readFileSync(join(dir, file), "utf8")) as { messages: Json[] };
      const surfaces: Surfaces = new Map();
      for (const m of example.messages) expect(applyMessage(surfaces, m, basicSchemas)).toEqual([]);
      for (const s of surfaces.values()) {
        const { root, issues } = buildTree(s, basicSchemas);
        expect(issues).toEqual([]);
        expect(root).toBeDefined();
        // Every bound property of every node resolves without throwing.
        const walk = (n: TreeNode): void => { for (const v of Object.values(n.component)) resolve(v, ctxOf(s, n)); n.children.forEach(walk); };
        walk(root!);
        stats.push({ file, nodes: flatten(root!).length, depth: depthOf(root!) });
      }
    });
  }
  test("how deep they are (for the Slint depth limit)", () => {
    const deepest = stats.slice().sort((a, b) => b.depth - a.depth)[0]!;
    expect(deepest.depth).toBeLessThan(12);
  });
});

describe("bindings and scopes", () => {
  test("the spec's scope example: relative paths are from the template's item, absolute from the root", () => {
    const surfaces: Surfaces = new Map();
    expect(applyMessage(surfaces, { version: "1.0", createSurface: { surfaceId: "s", catalogId: basic.catalogId,
      dataModel: { company: "Acme Corp", employees: [{ name: "Alice", role: "Engineer" }, { name: "Bob", role: "Designer" }] },
      components: [
        { id: "root", component: "List", children: { path: "/employees", componentId: "card" } },
        { id: "card", component: "Column", children: ["name_text", "company_text", "nr"] },
        { id: "name_text", component: "Text", text: { "@path": "name" } },
        { id: "company_text", component: "Text", text: { "@path": "/company" } },
        { id: "nr", component: "Text", text: { "@call": "formatString", args: { value: "#${@index(offset: 1)} ${name} \\${x}" } } },
      ] } }, basicSchemas)).toEqual([]);
    const s = surfaces.get("s")!;
    const { root } = buildTree(s, basicSchemas);
    const names = find(root, "name_text");
    expect(names.map((n) => n.key)).toEqual(["name_text@[0]", "name_text@[1]"]);
    expect(names.map((n) => resolve(n.component.text, ctxOf(s, n)))).toEqual(["Alice", "Bob"]);
    expect(find(root, "company_text").map((n) => resolve(n.component.text, ctxOf(s, n)))).toEqual(["Acme Corp", "Acme Corp"]);
    expect(find(root, "nr").map((n) => resolve(n.component.text, ctxOf(s, n)))).toEqual(["#1 Alice ${x}", "#2 Bob ${x}"]);
    // An input inside a template writes to its own item.
    writeBinding(s, { ...names[1]!, component: { id: "f", component: "TextField", value: { "@path": "name" } } }, "value", "Robert");
    expect(getAt(s.data, "/employees/1/name")).toBe("Robert");
    // The list grows: the tree has a third card, with no change to the components.
    applyMessage(surfaces, { version: "1.0", updateDataModel: { surfaceId: "s", path: "/employees/2", value: { name: "Carol" } } }, basicSchemas);
    expect(find(buildTree(s, basicSchemas).root, "name_text").length).toBe(3);
  });

  test("path normalization", () => {
    expect(absolute("//user//name/")).toBe("/user/name");
    expect(absolute("name", "/users/0")).toBe("/users/0/name");
    expect(absolute("", "/users/0")).toBe("/users/0");
    expect(absolute(".", "/")).toBe("/");
    expect(getAt({ "a/b": { "~": 1 } }, "/a~1b/~0")).toBe(1);
  });

  test("updateDataModel: upsert, null removes, no path replaces all", () => {
    let d: Json = { user: { first: "A", temp: 1 } };
    d = setAt(d, "/user/first", "Alice");
    d = setAt(d, "/user/temp", null);
    d = setAt(d, "/prefs/theme", "dark");
    expect(d).toEqual({ user: { first: "Alice" }, prefs: { theme: "dark" } });
    expect(setAt(d, "/", [1])).toEqual([1]);
    expect(setAt({ list: [1] }, "/list/2", 3)).toEqual({ list: [1, null, 3] });
  });

  test("@@ is a literal @, a plain object with path / call keys is data", () => {
    const ctx = { data: { x: 1 }, scope: "/" };
    expect(resolve({ "@@type": "Person", path: "/x", inner: { "@path": "/x" } }, ctx)).toEqual({ "@type": "Person", path: "/x", inner: 1 });
    expect(formatString("a ${/x} b", ctx)).toBe("a 1 b");
  });
});

describe("the tree", () => {
  const surface = (components: Obj[], data: Json = {}): Surface => ({ id: "s", components: new Map(components.map((c) => [c.id as string, c as never])), data, sendDataModel: false });

  test("components may come in any order and late: what is missing is left out and named", () => {
    const s = surface([{ id: "a", component: "Text", text: "a" }, { id: "root", component: "Column", children: ["a", "later"] }]);
    let t = buildTree(s, basicSchemas);
    expect(t.root!.children.map((c) => c.id)).toEqual(["a"]);
    expect(t.issues).toEqual([{ path: "/components/later", message: '"later" is not defined' }]);
    s.components.set("later", { id: "later", component: "Text", text: "b" });
    t = buildTree(s, basicSchemas);
    expect(t.root!.children.map((c) => c.id)).toEqual(["a", "later"]);
    expect(t.issues).toEqual([]);
  });

  test("no root: nothing is drawn", () => expect(buildTree(surface([{ id: "a", component: "Text", text: "a" }])).root).toBeUndefined());

  test("a loop is cut and named", () => {
    const t = buildTree(surface([{ id: "root", component: "Card", child: "a" }, { id: "a", component: "Card", child: "root" }]), basicSchemas);
    expect(t.root!.children[0]!.children).toEqual([]);
    expect(t.issues[0]!.message).toContain("inside itself");
  });

  test("children named by other properties are found from the catalog (Tabs, Modal)", () => {
    const t = buildTree(surface([
      { id: "root", component: "Tabs", tabs: [{ title: "A", child: "m" }, { title: "B", child: "t" }] },
      { id: "m", component: "Modal", trigger: "t", content: "t2" }, { id: "t", component: "Text", text: "x" }, { id: "t2", component: "Text", text: "y" },
    ]), basicSchemas);
    expect(t.root!.children.map((c) => [c.id, c.slot])).toEqual([["m", "tabs/0/child"], ["t", "tabs/1/child"]]);
    expect(t.root!.children[0]!.children.map((c) => [c.id, c.slot])).toEqual([["t", "trigger"], ["t2", "content"]]);
  });

  test("allowedParents / allowedChildren of a catalog of ours", () => {
    const ours = { catalogId: "uniqlaw:apps/test", components: {
      Menu: { type: "object", allowedChildren: ["MenuItem"], properties: { component: { const: "Menu" }, children: { $ref: "common_types.json#/$defs/ChildList" } }, required: ["component"] },
      MenuItem: { type: "object", allowedParents: ["Menu"], properties: { component: { const: "MenuItem" } }, required: ["component"] },
      Box: { type: "object", properties: { component: { const: "Box" }, child: { $ref: "common_types.json#/$defs/Child" } }, required: ["component"] },
    }, $defs: { anyComponent: { oneOf: [{ $ref: "#/components/Menu" }, { $ref: "#/components/MenuItem" }, { $ref: "#/components/Box" }], discriminator: { propertyName: "component" } }, anyFunction: { oneOf: [] } } } as unknown as Catalog;
    const schemas = schemasFor(ours);
    expect(schemas.validate("catalog_definition.json", ours)).toEqual([]);
    const t = buildTree(surface([{ id: "root", component: "Menu", children: ["i", "b"] }, { id: "i", component: "MenuItem" }, { id: "b", component: "Box", child: "i2" }, { id: "i2", component: "MenuItem" }]), schemas);
    expect(t.issues.map((i) => i.code)).toEqual(["UNALLOWED_CHILD", "UNALLOWED_PARENT"]);
  });

  test("rows to a depth, for an end that draws a flat list", () => {
    const chain: Obj[] = [{ id: "root", component: "Card", child: "c1" }];
    for (let i = 1; i < 10; i++) chain.push({ id: `c${i}`, component: "Card", child: `c${i + 1}` });
    chain.push({ id: "c10", component: "Text", text: "bottom" });
    const root = buildTree(surface(chain), basicSchemas).root!;
    expect(flatten(root).length).toBe(11);
    const rows = flatten(root, 7);
    expect(rows.length).toBe(8);
    expect(rows[7]).toMatchObject({ id: "c7", depth: 7, cut: true, children: [] });
    expect(rows[0]).toMatchObject({ parent: -1, children: [1] });
  });
});

describe("errors an agent can act on", () => {
  test("a component with a missing property is named by path, in that component's own words", () => {
    const issues = basicSchemas.validate("agent_to_renderer.json", { version: "1.0", updateComponents: { surfaceId: "s", components: [
      { id: "root", component: "Column", children: ["sl"] }, { id: "sl", component: "Slider", value: { "@path": "/v" } }, { id: "x", component: "Gauge" }, { id: "t", component: "Text", text: 5 },
    ] } });
    expect(issues).toEqual([
      { path: "/updateComponents/components/1", message: '"max" is missing' },
      { path: "/updateComponents/components/2/component", message: '"Gauge" is not a known component' },
      { path: "/updateComponents/components/3/text", message: "must be string" },
    ]);
  });
});

describe("JSON Patch (RFC 6902)", () => {
  test("the RFC's examples", () => {
    expect(applyPatch({ foo: "bar" }, [{ op: "add", path: "/baz", value: "qux" }])).toEqual({ baz: "qux", foo: "bar" });
    expect(applyPatch({ foo: ["bar", "baz"] }, [{ op: "add", path: "/foo/1", value: "qux" }])).toEqual({ foo: ["bar", "qux", "baz"] });
    expect(applyPatch({ baz: "qux", foo: "bar" }, [{ op: "remove", path: "/baz" }])).toEqual({ foo: "bar" });
    expect(applyPatch({ foo: ["bar", "qux", "baz"] }, [{ op: "remove", path: "/foo/1" }])).toEqual({ foo: ["bar", "baz"] });
    expect(applyPatch({ baz: "qux", foo: "bar" }, [{ op: "replace", path: "/baz", value: "boo" }])).toEqual({ baz: "boo", foo: "bar" });
    expect(applyPatch({ foo: { bar: "baz", waldo: "fred" }, qux: { corge: "grault" } }, [{ op: "move", from: "/foo/waldo", path: "/qux/thud" }])).toEqual({ foo: { bar: "baz" }, qux: { corge: "grault", thud: "fred" } });
    expect(applyPatch({ foo: ["all", "grass", "cows", "eat"] }, [{ op: "move", from: "/foo/1", path: "/foo/3" }])).toEqual({ foo: ["all", "cows", "eat", "grass"] });
    expect(applyPatch({ baz: "qux", foo: ["a", 2, "c"] }, [{ op: "test", path: "/baz", value: "qux" }, { op: "test", path: "/foo/1", value: 2 }])).toEqual({ baz: "qux", foo: ["a", 2, "c"] });
    expect(() => applyPatch({ baz: "qux" }, [{ op: "test", path: "/baz", value: "bar" }])).toThrow(PatchError);
    expect(applyPatch({ foo: "bar" }, [{ op: "add", path: "/child", value: { grandchild: {} } }])).toEqual({ foo: "bar", child: { grandchild: {} } });
    expect(() => applyPatch({ foo: "bar" }, [{ op: "add", path: "/baz/bat", value: "qux" }])).toThrow(PatchError);
    expect(applyPatch({ "/": 9, "~1": 10 }, [{ op: "test", path: "/~01", value: 10 }])).toEqual({ "/": 9, "~1": 10 });
    expect(() => applyPatch({ "/": 9, "~1": 10 }, [{ op: "test", path: "/~01", value: "10" }])).toThrow(PatchError);
    expect(applyPatch({ foo: ["bar"] }, [{ op: "add", path: "/foo/-", value: ["abc", "def"] }])).toEqual({ foo: ["bar", ["abc", "def"]] });
    expect(applyPatch({ a: 1 }, [{ op: "copy", from: "/a", path: "/b" }, { op: "replace", path: "", value: [] }])).toEqual([]);
  });
  test("all or nothing, and the original is not touched", () => {
    const doc = { list: [1, 2], n: 1 };
    expect(() => applyPatch(doc, [{ op: "replace", path: "/n", value: 2 }, { op: "remove", path: "/nope" }])).toThrow("op 1");
    expect(doc).toEqual({ list: [1, 2], n: 1 });
    expect(() => applyPatch(doc, [{ op: "add", path: "/list/5", value: 0 }])).toThrow(PatchError);
    expect(() => applyPatch(doc, [{ op: "replace", path: "/missing", value: 0 }])).toThrow(PatchError);
  });
});

test("the shared modules import no package: relative paths only, and the base one nothing at all", () => {
  const app = join(import.meta.dir, "../src/app");
  expect(/^\s*import\s|require\(|await import\(/m.test(readFileSync(join(app, "apps-model.ts"), "utf8"))).toBe(false);
  for (const f of ["apps-catalog.ts", "apps-geometry.ts", "apps-a2ui.ts"]) {
    const source = readFileSync(join(app, f), "utf8");
    expect([f, [...source.matchAll(/^import .* from\s+"([^"]+)";$/gm)].map((m) => m[1]).filter((p) => !p!.startsWith("./"))]).toEqual([f, []]);
    expect([f, /require\(|await import\(|\b(document|window|process|Bun)\./.test(source)]).toEqual([f, false]);
  }
});

describe("the Foundation catalog's functions that work a value out", () => {
  const call = (name: string, args: Obj): Json | undefined => resolve({ "@call": name, args }, { data: { items: [{ n: 2, w: 3, done: true }, { n: 4, w: 1, done: false }, { n: 6, w: 0, done: true }], x: 7 }, scope: "/", now: new Date(0) } as never);
  test("arithmetic; a division by nothing is 0", () => {
    expect(call("add", { a: 2, b: { "@path": "/x" } })).toBe(9);
    expect(call("subtract", { a: 2, b: 5 })).toBe(-3);
    expect(call("multiply", { a: 2.5, b: 4 })).toBe(10);
    expect(call("divide", { a: 9, b: 2 })).toBe(4.5);
    expect(call("divide", { a: 9, b: 0 })).toBe(0);
    expect(call("add", { a: "3", b: true })).toBe(4);      // a text that is a number, true as 1
    expect(call("add", { a: "three", b: null })).toBe(0);
  });
  test("round and clamp", () => {
    expect(call("round", { value: 3.14159 })).toBe(3);
    expect(call("round", { value: 3.14159, decimals: 2 })).toBe(3.14);
    expect(call("clamp", { value: 12, min: 0, max: 10 })).toBe(10);
    expect(call("clamp", { value: -2, min: 0 })).toBe(0);
    expect(call("clamp", { value: 5, max: 10 })).toBe(5);
  });
  test("aggregate over a list in the data", () => {
    const items = { "@path": "/items" };
    expect(call("aggregate", { items, op: "sum", field: "n" })).toBe(12);
    expect(call("aggregate", { items, op: "avg", field: "n" })).toBe(4);
    expect(call("aggregate", { items, op: "min", field: "n" })).toBe(2);
    expect(call("aggregate", { items, op: "max", field: "n" })).toBe(6);
    expect(call("aggregate", { items, op: "count" })).toBe(3);
    expect(call("aggregate", { items, op: "count", field: "done" })).toBe(2);
    expect(call("aggregate", { items, op: "sum", field: "n", weightField: "w" })).toBe(10);
    expect(call("aggregate", { items, op: "sum", field: "done" })).toBe(2);          // true counts 1
    expect(call("aggregate", { items: [1, 2, 3], op: "sum" })).toBe(6);              // plain numbers
    expect(call("aggregate", { items: "none", op: "avg", field: "n" })).toBe(0);
  });
  test("comparing and choosing", () => {
    expect(call("equals", { a: { k: [1, 2] }, b: { k: [1, 2] } })).toBe(true);
    expect(call("equals", { a: 1, b: "1" })).toBe(false);
    expect(["gt", "gte", "lt", "lte", "eq", "neq"].map((op) => call("compare", { a: 3, b: 3, op }))).toEqual([false, true, false, true, true, false]);
    expect(call("select", { condition: { "@call": "compare", args: { a: { "@path": "/x" }, b: 5, op: "gt" } }, then: "big", else: "small" })).toBe("big");
    expect(call("select", { condition: false, then: "big", else: "small" })).toBe("small");
  });
});
