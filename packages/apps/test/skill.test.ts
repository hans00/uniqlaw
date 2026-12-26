// The uniqlaw-apps skill is what agents write apps from: its examples must save as they are, and it must name every
// component and icon the catalog has.
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CATALOG, COMPONENT_NAMES, NOT_DRAWN } from "@uniqlaw/console/apps-catalog";
import { BASIC_ICON_NAMES, EXTRA_ICON_NAMES } from "../../console/src/app/apps-icons.ts";
import type { Json } from "@uniqlaw/console/apps-model";
import { AppStore } from "../src/index.ts";
import { expand } from "@uniqlaw/console/apps-catalog";
import { flowsAsCards } from "@uniqlaw/console/apps-geometry";
import { tempDir } from "./helpers.ts";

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
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "focus.json").sort();
  expect(readdirSync(dir).sort()).toEqual(["bills.json", "focus.json", "living-room.json"]);
  const store = new AppStore({ projectDir: tempDir() });
  for (const f of files) {
    expect(SKILL).toContain(`examples/${f}`);
    const b = JSON.parse(readFileSync(join(dir, f), "utf8")) as { id: string; manifest: { accent?: string; status?: string }; ui: { id: string; component: string; children?: unknown }[]; data: Json };
    const r = store.save(b.id, { manifest: b.manifest, ui: b.ui, data: b.data }, "test");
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
  expect(snippets.map((x) => x.type).sort()).toEqual(["agent", "command", "command", "http", "poll", "state", "tool"]);
  const store = new AppStore({ projectDir: tempDir() });
  const ui = [{ id: "root", component: "Text", text: "x" }];
  for (const [i, x] of snippets.entries()) {
    const source = x.type === "poll" || (x.type === "command" && JSON.stringify(x).includes("listen.sh"));
    const manifest = source ? { name: "x", actions: { read: { type: "http", url: "http://127.0.0.1:1/" } }, sources: { s: x } } : { name: "x", actions: { a: x } };
    expect(store.save(`s${i}`, { manifest, ui, data: {} }, "test")).toMatchObject({ rev: 1 });
  }
});

// The HTML showcase: saved as it is, and its page uses only what the box allows and the bridge has.
test("the skill's HTML example saves, stays inside its folder, and calls the bridge the way the skill says", () => {
  const b = JSON.parse(readFileSync(join(import.meta.dir, "../../../skills/uniqlaw-apps/examples/focus.json"), "utf8")) as { id: string; manifest: { actions: Record<string, unknown> }; html: string; data: Json };
  expect(SKILL).toContain("examples/focus.json");
  const store = new AppStore({ projectDir: tempDir() });
  expect(store.save(b.id, { manifest: b.manifest, html: b.html, data: b.data }, "test")).toMatchObject({ rev: 1, created: true, warnings: [] });
  expect(store.list()[0]).toMatchObject({ id: "focus", tier: "html", status: "25 min" });
  expect([...BASIC_ICON_NAMES, ...EXTRA_ICON_NAMES] as string[]).toContain((b.manifest as { icon?: string }).icon!);
  // Nothing from anywhere else: the policy would refuse it, and the page would be broken.
  expect(b.html).not.toMatch(/(src|href|action)\s*=\s*["']?(https?:)?\/\//i);
  expect(b.html).not.toMatch(/\bfetch\(|localStorage|document\.cookie|XMLHttpRequest|WebSocket/);
  expect(b.html).toContain('import { App } from "./_uniqlaw/ext-apps.js"');
  // Every action it calls is one its manifest has.
  const called = [...b.html.matchAll(/callServerTool\(\{ name: "([\w-]+)"/g)].map((m) => m[1]!);
  expect(called.length).toBeGreaterThan(0);
  for (const name of called) expect(Object.keys(b.manifest.actions)).toContain(name);
  // What the skill shows of the bridge is what the SDK has.
  const sdk = readFileSync(join(import.meta.dir, "../node_modules/@modelcontextprotocol/ext-apps/dist/src/app.d.ts"), "utf8");
  const section = SKILL.slice(SKILL.indexOf("## A page of your own"), SKILL.indexOf("## Making it look good"));
  const used = [...new Set([...section.matchAll(/\bapp\.([a-zA-Z]+)(?= = |\()/g)].map((m) => m[1]!))];
  expect(used.sort()).toEqual(["callServerTool", "connect", "getHostContext", "onhostcontextchanged", "ontoolresult", "openLink", "sendMessage", "setViewState"]);
  for (const name of used) expect(sdk).toMatch(new RegExp(`\\b${name}\\b`));
});

test("the tools the skill says an app can run are the ones the daemon gives it", () => {
  const index = readFileSync(join(import.meta.dir, "../../daemon/src/index.ts"), "utf8");
  for (const name of ["notify", "send_file", "agent_trigger", "cron_run"]) { expect(SKILL).toContain(`\`${name}\``); expect(index).toMatch(new RegExp(`(appOwnTools\\.${name} =|^\\s+${name}: \\()`, "m")); }
  expect(index).toContain("[...TOOL_GROUPS.cron.mcp, ...TOOL_GROUPS.memory.mcp]");
});
