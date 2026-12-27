// The uniqlaw-apps skill is what agents write apps from: its examples must save as they are, and it must name every
// component and icon the catalog has.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CANVAS_NODE_TYPES, CATALOG, COMPONENT_NAMES, NOT_DRAWN } from "@uniqlaw/console/apps-catalog";
import { MAX_CANVAS_NODES } from "@uniqlaw/console/apps-canvas";
import { VEGA_CATALOG_ID, VEGA_CHANNELS, VEGA_MARKS, VEGA_SCHEMES, VEGA_TYPES, checkVega, vegaChart } from "@uniqlaw/console/apps-vega";
import { AGGREGATES, TIME_PARTS } from "../../console/src/app/apps-vega-data.ts";
import { BASIC_ICON_NAMES, EXTRA_ICON_NAMES } from "../../console/src/app/apps-icons.ts";
import { A2UI_FOUNDATION_FUNCTIONS } from "../../console/src/app/apps-a2ui.ts";
import type { Json } from "@uniqlaw/console/apps-model";
import { AppStore, MIN_TICK_MS, SCRIPT_MAX_MS, SCRIPT_MS } from "../src/index.ts";
import { SCRIPT_ACTIONS_MAX } from "../src/scripts.ts";
import { expand } from "@uniqlaw/console/apps-catalog";
import { flowsAsCards } from "@uniqlaw/console/apps-geometry";
import { rig, tempDir } from "./helpers.ts";

const SKILL = readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/SKILL.md"), "utf8");

test("the skill's examples are apps that save without a problem or a warning", () => {
  const blocks = [...SKILL.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>).filter((b) => "ui" in b);
  expect(blocks.length).toBe(2);
  const store = new AppStore({ projectDir: tempDir() });
  for (const b of blocks) {
    const r = store.save(String(b.id), { manifest: b.manifest, ui: b.ui, data: b.data as Json }, "test");
    expect(r).toMatchObject({ rev: 1, created: true, warnings: [] });
  }
  expect(store.list().map((a) => a.id)).toEqual(["desk-light", "spending"]);
});

// The showcases the skill points at: whole apps, laid out the way the skill says looks good.
test("the skill's showcase apps save, use the layout the skill teaches, and the skill names each of them", () => {
  const dir = join(import.meta.dir, "../../../skills/uniqlaw-apps/examples");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  expect(files).toEqual(["bills.json", "board.json", "life.json", "living-room.json"]);
  const store = new AppStore({ projectDir: tempDir() });
  for (const f of files) {
    expect(SKILL).toContain(`examples/${f}`);
    const b = JSON.parse(readFileSync(join(dir, f), "utf8")) as { id: string; manifest: { accent?: string; status?: string }; ui: { id: string; component: string; children?: unknown }[]; data: Json };
    // An app with logic has it beside it, as <name>.logic.js: it is saved as the app's logic.js.
    const logic = join(dir, f.replace(/\.json$/, ".logic.js"));
    if (existsSync(logic)) expect(SKILL).toContain(`examples/${f.replace(/\.json$/, ".logic.js")}`);
    const r = store.save(b.id, { manifest: b.manifest, ui: b.ui, data: b.data, ...(existsSync(logic) ? { files: { "logic.js": readFileSync(logic, "utf8") } } : {}) }, "test");
    // Only "this end shows a placeholder" may be said about them.
    expect(r.warnings.filter((w) => !w.message.startsWith("shown as a placeholder"))).toEqual([]);
    expect(b.manifest.accent).toMatch(/^#[0-9a-f]{6}$/);
    // Its status line reads from the data it ships with.
    expect(store.list().find((a) => a.id === b.id)!.status).toBeTruthy();
    expect(store.list().find((a) => a.id === b.id)!.status).not.toContain("{{");
    // The top is a column that holds two cards or more, so it is a grid of cards on every screen.
    const kinds = expand(b.ui as never).reduce((m, c) => m.set(c.id, c.component), new Map<string, string>());
    const root = b.ui.find((c) => c.id === "root")!;
    expect(root.component).toBe("Column");
    expect(flowsAsCards((root.children as string[]).map((id) => kinds.get(id)!), true)).toBe(true);
  }
});

test("the skill names every component and every icon, and says which are not drawn everywhere", () => {
  for (const name of COMPONENT_NAMES) expect(SKILL).toContain(`\`${name}\``);
  const notAll = SKILL.slice(SKILL.indexOf("### Not everywhere"), SKILL.indexOf("## Manifest"));
  expect(notAll.length).toBeGreaterThan(0);
  for (const name of new Set(Object.values(NOT_DRAWN).flat())) expect(notAll).toContain(`\`${name}\``);
  const icons = SKILL.slice(SKILL.indexOf("### Icons"), SKILL.indexOf("### Media, people"));
  for (const name of [...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES]) expect(icons).toMatch(new RegExp(`[\`\\s]${name}[\`\\s]`));
});

test("the skill teaches VegaChart: its catalog, the subset as the code has it, and an example that saves", () => {
  const part = SKILL.slice(SKILL.indexOf("## Charts from rows"), SKILL.indexOf("## Making it look good"));
  expect(part.length).toBeGreaterThan(0);
  expect(part).toContain(`"${VEGA_CATALOG_ID}"`);
  const named = (line: string): string => part.split("\n").find((l) => l.startsWith(`- **${line}`)) ?? "";
  for (const mark of VEGA_MARKS) expect(named("Marks")).toContain(`\`${mark}\``);
  for (const channel of VEGA_CHANNELS) expect(named("Channels")).toContain(`\`${channel}\``);
  for (const word of [...VEGA_TYPES, ...AGGREGATES, ...TIME_PARTS.filter((p) => p !== "milliseconds")]) expect(named("A channel")).toContain(`\`${word}\``);
  for (const word of ["filter", "aggregate", "bin", "timeUnit", "stack", "fold"]) expect(named("Transforms")).toContain(`\`${word}\``);
  for (const scheme of VEGA_SCHEMES.filter((x) => !/^(category|tableau|set|dark|accent|paired|pastel)/.test(x))) expect(named("Colours")).toContain(`\`${scheme}\``);
  // What it says is not there is refused by the check, each by its name.
  for (const [word, spec] of [["calculate", { transform: [{ calculate: "1", as: "a" }] }], ["params", { params: [] }], ["projection", { projection: {} }], ["repeat", { repeat: [] }], ["resolve", { resolve: {} }], ["window", { transform: [{ window: [] }] }]] as const) {
    expect(part).toContain(`\`${word}\``);
    expect(checkVega({ mark: "bar", ...spec } as Json).errors.length).toBeGreaterThan(0);
  }
  // Its example, as one component of an app with rows to read.
  const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(part)![1]!) as Record<string, unknown>;
  expect(example).toMatchObject({ component: "VegaChart", "@catalogId": VEGA_CATALOG_ID });
  const store = new AppStore({ projectDir: tempDir() });
  const r = store.save("chart", { manifest: { name: "Chart" }, ui: [{ id: "root", component: "Card", child: "by_kind" }, example], data: { bills: [{ what: "Rent", amount: 12000, state: "due" }, { what: "Water", amount: 412, state: "paid" }] } }, "test");
  expect(r).toMatchObject({ rev: 1, warnings: [] });
  // And the showcase that has one draws it from its own rows.
  const bills = JSON.parse(readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/examples/bills.json"), "utf8")) as { ui: { id: string; spec?: Json }[]; data: { bills: Json } };
  const chart = vegaChart({ ...(bills.ui.find((c) => c.id === "kinds")!.spec as Record<string, Json>), data: { values: bills.data.bills } });
  expect(chart.error).toBeUndefined();
  expect(chart.cells[0]!.marks[0]!.items.length).toBeGreaterThan(3);
  expect(Object.keys(chart.tips).length).toBe(chart.cells[0]!.marks[0]!.items.length);
});

// The tables: `| \`Name\` | \`prop\`*, \`prop\` (words), … |`. A name in backticks in the second cell is a property; a star
// says it must be given.
test("every property the skill's tables name is one the component has, and the starred ones are the required ones", () => {
  type Def = { properties?: Record<string, unknown>; required?: string[]; allOf?: Def[] };
  const shape = (d: Def, props = new Set<string>(), required = new Set<string>()) => {
    for (const k of Object.keys(d.properties ?? {})) props.add(k);
    for (const k of d.required ?? []) required.add(k);
    for (const x of d.allOf ?? []) shape(x, props, required);
    return { props, required };
  };
  let rows = 0;
  for (const line of SKILL.split("\n")) {
    const m = /^\| ((?:`[A-Z][A-Za-z]+`(?:, )?)+) \| (.+) \|$/.exec(line);
    if (!m) continue;
    const names = [...m[1]!.matchAll(/`([A-Za-z]+)`/g)].map((x) => x[1]!).filter((n) => COMPONENT_NAMES.includes(n));
    if (!names.length) continue;
    rows++;
    const named = [...m[2]!.matchAll(/`([A-Za-z]+)`(\*?)/g)].map((x) => ({ name: x[1]!, star: x[2] === "*" }));
    for (const name of names) {
      const { props, required } = shape(CATALOG.components[name] as Def);
      required.delete("component");
      for (const p of named) expect(`${name}.${p.name}: ${props.has(p.name)}`).toBe(`${name}.${p.name}: true`);
      expect(`${name}: ${named.filter((p) => p.star).map((p) => p.name).sort()}`).toBe(`${name}: ${[...required].sort()}`);
    }
  }
  expect(rows).toBeGreaterThan(35);
});

test("the actions and sources the skill writes out in a line are ones a manifest takes", () => {
  const snippets = [...SKILL.matchAll(/`(\{"type": "[a-z]+",.*?\})`/g)].map((m) => JSON.parse(m[1]!) as { type: string });
  expect(snippets.map((x) => x.type).sort()).toEqual(["agent", "command", "command", "http", "poll", "script", "state", "tick", "tool"]);
  const store = new AppStore({ projectDir: tempDir() });
  const ui = [{ id: "root", component: "Text", text: "x" }];
  for (const [i, x] of snippets.entries()) {
    const source = x.type === "poll" || x.type === "tick" || (x.type === "command" && JSON.stringify(x).includes("listen.sh"));
    const logic = { files: { "logic.js": "function play() {}\nfunction step() {}" } };
    const manifest = x.type === "tick" ? { name: "x", actions: { step: { type: "script", function: "step" } }, sources: { s: x } }
      : source ? { name: "x", actions: { read: { type: "http", url: "http://127.0.0.1:1/" } }, sources: { s: x } } : { name: "x", actions: { a: x } };
    expect(store.save(`s${i}`, { manifest, ui, data: {}, ...(x.type === "tick" || x.type === "script" ? logic : {}) }, "test")).toMatchObject({ rev: 1 });
  }
});

// Drawing is taught with Canvas; a page of one's own (an HTML app) is no longer taught (docs/design/apps.md §4.4).
test("the skill teaches Canvas and the functions, with a snippet that saves, and no longer HTML apps", () => {
  // It says once that a page of HTML is not a way to make one (the tools refuse it), and nothing of how one was made.
  expect(SKILL).not.toMatch(/"tier": "html"|ext-apps|index\.html/);
  expect(SKILL.match(/HTML/g)!.length).toBe(2);
  expect(SKILL).toContain("`app_save` refuses a new HTML app");
  expect(SKILL).not.toContain('"call":');
  const section = SKILL.slice(SKILL.indexOf("## Drawing (`Canvas`)"), SKILL.indexOf("## Making it look good"));
  // Every node type and every function of the Foundation catalog is named.
  for (const type of CANVAS_NODE_TYPES) expect(section).toContain(`\`${type}\``);
  for (const name of Object.keys(A2UI_FOUNDATION_FUNCTIONS)) expect(SKILL).toMatch(new RegExp(`\`${name}[\` ]`));
  expect(section).toContain(String(MAX_CANVAS_NODES));
  const snippet = JSON.parse(/```json\n(\{"id": "level"[\s\S]*?)```/.exec(section)![1]!) as Record<string, unknown>;
  const set = JSON.parse(/`"set": (\{.*?\})` in the manifest/.exec(section)![1]!) as Json;
  const store = new AppStore({ projectDir: tempDir() });
  const r = store.save("level", { manifest: { name: "Level", actions: { set } }, ui: [{ ...snippet, id: "root" }] as never, data: { level: 50 } }, "test");
  expect(r).toMatchObject({ rev: 1, warnings: [] });
  // The showcase does what the skill says of it: a level changed on the screen while dragged and kept at the end,
  // pieces drawn at the pointer while dragged.
  const b = JSON.parse(readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/examples/board.json"), "utf8")) as { manifest: { icon: string; actions: Record<string, unknown> }; ui: Record<string, any>[] };
  expect([...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES] as string[]).toContain(b.manifest.icon);
  const canvases = b.ui.filter((c) => c.component === "Canvas");
  expect(canvases.map((c) => c.id)).toEqual(["level", "board"]);
  expect(canvases[0]!.onDrag.functionCall["@call"]).toBe("setValue");
  for (const c of canvases) expect(Object.keys(b.manifest.actions)).toContain(c.onDragEnd.event.name);
  expect(JSON.stringify(canvases[1]!.nodes)).toContain('"/pointer/target"');
});

test("the tools the skill says an app can run are the ones the daemon gives it", () => {
  const index = readFileSync(join(import.meta.dir, "../../daemon/src/index.ts"), "utf8");
  for (const name of ["notify", "send_file", "agent_trigger", "cron_run"]) { expect(SKILL).toContain(`\`${name}\``); expect(index).toMatch(new RegExp(`(appOwnTools\\.${name} =|^\\s+${name}: \\()`, "m")); }
  expect(index).toContain("[...TOOL_GROUPS.cron.mcp, ...TOOL_GROUPS.memory.mcp]");
});

// The showcase with logic is played here: every function its actions name is there, and the game goes as it says.
test("the skill's game runs: its rules are in logic.js, and a tick moves it on", async () => {
  const dir = join(import.meta.dir, "../../../skills/uniqlaw-apps/examples");
  const b = JSON.parse(readFileSync(join(dir, "life.json"), "utf8")) as { id: string; manifest: { actions: Record<string, { type: string; function: string }>; sources: Record<string, Json> }; ui: Json; data: Json };
  const logic = readFileSync(join(dir, "life.logic.js"), "utf8");
  const r = rig();
  r.store.save("life", { manifest: b.manifest, ui: b.ui, data: b.data, files: { "logic.js": logic } });
  expect(await r.apps.scripts.check(logic, Object.values(b.manifest.actions).map((a) => a.function))).toEqual({ ok: true, missing: [] });
  type Life = { gen: number; alive: number; running: boolean; cells: number[]; scene: { fill: string }[] };
  const data = (): Life => r.store.load("life")!.data as unknown as Life;
  const me = { device: { id: "d", name: "Phone" } };
  // What the file ships with is what its own rules draw.
  expect(data()).toMatchObject({ gen: 0, alive: 8, running: false });
  expect(data().scene.filter((n) => n.fill === "success").length).toBe(8);
  // A tap on the cell at column 5, row 6 (20 units a cell).
  expect(await r.apps.run("life", "toggle", { x: 110, y: 125 }, me)).toMatchObject({ ok: true });
  expect(data().cells[6 * 14 + 5]).toBe(1);
  expect(data().alive).toBe(9);
  expect(await r.apps.run("life", "toggle", { x: 110, y: 125 }, me)).toMatchObject({ ok: true });
  expect(await r.apps.run("life", "toggle", { x: 999, y: -5 }, me)).toMatchObject({ ok: true });
  expect(data().alive).toBe(8);
  // The clock does nothing until it runs; then each beat is a generation, sent as the few squares that turned.
  expect(await r.apps.run("life", "tick", {}, { source: "clock" })).toMatchObject({ ok: true });
  expect(data().gen).toBe(0);
  await r.apps.run("life", "run", {}, me);
  r.events.length = 0;
  await r.apps.run("life", "tick", {}, { source: "clock" });
  expect(data()).toMatchObject({ gen: 1, running: true });
  const sent = r.events.filter((e) => e.op === "data").flatMap((e) => (e.op === "data" ? e.patch : []));
  expect(sent.length).toBeLessThan(40);
  expect(sent.every((o) => o.path === "/gen" || o.path === "/alive" || /^\/cells(\/\d+)?$/.test(o.path) || /^\/scene\/\d+\/fill(-opacity)?$/.test(o.path))).toBe(true);
  // Random is the dice the daemon gives; clear stops and says so.
  await r.apps.run("life", "random", {}, me);
  expect(data().alive).toBeGreaterThan(20);
  expect(await r.apps.run("life", "clear", {}, me)).toMatchObject({ ok: true, toast: "Cleared" });
  expect(data()).toMatchObject({ gen: 0, alive: 0, running: false });
  // An empty board does not move: the clock stops by itself.
  await r.apps.run("life", "run", {}, me);
  await r.apps.run("life", "tick", {}, { source: "clock" });
  expect(data().running).toBe(false);
  r.apps.stop();
});

test("the skill's logic section: its snippet is JavaScript the sandbox takes, and its numbers are the code's", async () => {
  const section = SKILL.slice(SKILL.indexOf("## Logic (`logic.js`)"), SKILL.indexOf("## Making it look good"));
  expect(section.length).toBeGreaterThan(1000);
  const js = /```js\n([\s\S]*?)```/.exec(section)![1]!;
  const r = rig();
  r.store.save("counter", { manifest: { name: "Counter", actions: { play: { type: "script", function: "play" }, step: { type: "script", function: "step" } }, sources: { clock: { type: "tick", every: 200, action: "step" } } },
    ui: [{ id: "root", component: "Text", text: "x" }], data: { score: 8, over: false, t: 0 }, files: { "logic.js": js } });
  const me = { device: { id: "d", name: "Phone" } };
  expect(await r.apps.run("counter", "play", { points: 1 }, me)).toMatchObject({ ok: true });
  expect(await r.apps.run("counter", "play", { points: 1 }, me)).toMatchObject({ ok: true, toast: "You win" });
  expect(await r.apps.run("counter", "play", { points: 1 }, me)).toMatchObject({ ok: true });
  expect(await r.apps.run("counter", "step", {}, { source: "clock" })).toMatchObject({ ok: true });
  expect(r.store.load("counter")!.data).toEqual({ score: 10, over: true, t: 1 });
  r.apps.stop();
  expect(section).toContain(`${SCRIPT_MS} ms a call`);
  expect(section).toContain(`\`timeoutMs\` (${SCRIPT_MAX_MS} at most)`);
  expect(section).toContain(`(${SCRIPT_ACTIONS_MAX} at most)`);
  expect(SKILL).toContain(`(${MIN_TICK_MS} at least)`);
});
