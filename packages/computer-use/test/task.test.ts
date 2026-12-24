// desktop_task over the stand-in driver, with a scripted decision model: what is asked, what is done, when it hands back.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { cuaTask } from "../src/cua-screen.ts";
import { agentDesktop, windowInWords, Guard, HaltSwitch, parseTask, type ActionRecord, type PermissionAnswer, type PermissionRequest } from "../src/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

interface State { current_step: string; step_is_done_when: string; actions_already_taken: string[]; screen: { text: string[]; fields: { field: string; value: string }[] }; controls_on_screen: string[] }
/** What the model would say: the control to use by a part of its text (undefined: none), and whether the step is done. */
type Script = (s: State) => { use?: string; p?: number; done?: number; enough?: number; blocked?: number; value?: string; /** Takes this long to say so. */ ms?: number };

async function setup(script: Script, answer: (r: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer> = () => ({ behavior: "allow" }), env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-task-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "calls.jsonl"), halt = new HaltSwitch(join(dir, "control.json"));
  const asked: PermissionRequest[] = [], records: ActionRecord[] = [], sent: State[] = [];
  const g = new Guard({ descriptor: agentDesktop, log: silentLogger, halt, settings: { command: [process.execPath, join(import.meta.dir, "fake-driver.ts")], env: { FAKE_LOG: file, FAKE_ORDER: "1", ...env } },
    ask: async (_c, r) => { asked.push(r); return answer(r); }, record: (r) => records.push(r),
    decider: { name: "Jev", ask: async (state, questions) => {
      const s = state as State, r = script(s);
      sent.push(structuredClone(s));
      if (r.ms) await Bun.sleep(r.ms);
      const options = (questions.next as { criteria: Record<string, string> }).criteria;
      const k = r.use ? Object.keys(options).find((o) => options[o]!.includes(r.use!)) ?? "none" : "none", p = r.p ?? 0.9;
      return { done: { type: "noul", noul: r.done ?? 0.1 }, fits: { noul: k === "none" ? 0.1 : 0.9 }, enough: { noul: r.enough ?? 0.1 }, blocked: { noul: r.blocked ?? 0.05 },
        next: { choice: k, probabilities: k === "none" ? { none: 0.9, a0: 0.1 } : { [k]: p, none: 1 - p } },
        ...Object.fromEntries(Object.keys(questions).filter((q) => /^v\d+$/.test(q)).map((q) => [q, { choice: r.value ?? "none", probabilities: { [r.value ?? "none"]: 0.95 } }])) };
    } } });
  cleanups.push(() => g.close());
  await g.start(() => undefined);
  const acts = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> }) : []).filter((c) => /click|set_value|press|scroll/.test(c.tool));
  const run = async (args: Record<string, unknown> = {}) => {
    const r = await g.call("tg:1", "desktop_task", { goal: "Send the order", app: "order", steps: [{ do: "Enter the mail address", done: "Mail shows it" }, { do: "Save", done: "It says that the order is saved" }], values: { mail: "ana@example.com" }, ...args }, { exposed: "mcp__uniqlaw__agent-desktop__desktop_task" });
    const text = (r.content[0] as { text: string }).text;
    let json: any; try { json = JSON.parse(text); } catch { /* a refusal */ }
    return { r, text, json };
  };
  return { g, halt, asked, records, sent, acts, run };
}
/** A model that does the order right. */
const right: Script = (s) => (s.current_step === "Save" ? (s.screen.text.includes("Order saved") ? { done: 0.97 } : { use: '"Save"' })
  : s.screen.fields.some((f) => f.value === "ana@example.com") ? { done: 0.95, use: '"Save"' } : { use: '"Mail"', value: "mail" });

test("the screen can't be read after an action: it is reported as sent, and nothing invites a second time", async () => {
  const { run, acts } = await setup(() => ({ use: '"Freeze"' }));
  const { json } = await run();
  expect(json).toMatchObject({ status: "stuck", why: expect.stringContaining("check what it did"), actions: [expect.stringMatching(/"Freeze".*wasn't seen/)] });
  expect(json.best_candidates).toBeUndefined();
  expect(json.screen).toBeUndefined();
  expect(acts()).toHaveLength(1);
}, 20_000);

test("an answer that comes when the time is over starts nothing", async () => {
  const { run, acts } = await setup(() => ({ use: '"Save"', ms: 5100 }));
  expect((await run({ max_seconds: 5 })).json).toMatchObject({ status: "limit", actions: [] });
  expect(acts()).toEqual([]);
}, 15_000);

test("a task runs through the driver's own tools; the reading is asked once, every action by itself", async () => {
  const { run, acts, asked, records, sent, g } = await setup(right);
  expect(g.tools.map((t) => t.name)).toContain("desktop_task");
  expect(g.prompt).toContain("desktop_task");
  const { json, r } = await run();
  expect(r.isError).toBeUndefined();
  expect(json).toMatchObject({ status: "done", step: "2 of 2", actions: ['fill in the text field "Mail" (now empty) with "ana@example.com"', 'click the button "Save"'], screen: { window: "Order", text: ["Order saved"] } });
  expect(acts().map((c) => [c.tool, c.args.value])).toEqual([["desktop_set_value", "ana@example.com"], ["desktop_click", undefined]]);
  expect(asked.map((a) => a.tool.replace("mcp__agent-desktop__", ""))).toEqual(["desktop_task", "desktop_list_windows", "desktop_list_surfaces", "desktop_snapshot", "desktop_set_value", "desktop_click"]);
  expect(asked[0]!.input).toMatchObject({ kind: "read", target: { app: "order" }, args: { sends_window_text_to: "Jev", values: { mail: "ana@example.com" } } });
  // A person or the judge sees what the action is about; to the provider it is part of the one call it made.
  expect(asked[5]).toMatchObject({ input: { kind: "input", target: { role: "button", element: "Save", app: "Order", window: "Order" } }, call: { tool: "mcp__uniqlaw__agent-desktop__desktop_task" } });
  const task = records.at(-1)!;
  expect(task).toMatchObject({ tool: "desktop_task", decision: "allow", outcome: { ok: true, code: "done" } });
  expect(records.slice(0, -1).map((x) => [x.tool, x.task])).toEqual([["desktop_set_value", task.id], ["desktop_click", task.id]]);
  expect(JSON.stringify(records)).not.toContain("ana@example.com");
  // What a password field holds stays here; a disabled button isn't offered.
  expect(JSON.stringify(sent)).not.toContain("4711");
  expect(sent[0]!.controls_on_screen.join()).not.toContain("Gone");
});

test("a refused action ends the task, with the screen to go on from", async () => {
  const { run, acts } = await setup(right, (r) => (r.tool.endsWith("desktop_click") ? { behavior: "deny", message: "denied by operator" } : { behavior: "allow" }));
  const { json } = await run();
  expect(json).toMatchObject({ status: "denied", why: 'click the button "Save": denied by operator. Nothing was done.', step: "2 of 2" });
  expect(json.screen.controls.find((c: string) => c.includes("Save"))).toMatch(/^@o\d+:save click the button "Save"$/);
  expect(acts().map((c) => c.tool)).toEqual(["desktop_set_value"]);
});

test("a rule against a tool that reads holds for a task too", async () => {
  const { run, acts, sent } = await setup(right, (r) => (r.tool.endsWith("desktop_snapshot") ? { behavior: "deny", message: "denied by rule" } : { behavior: "allow" }));
  const { r, text } = await run();
  expect(r.isError).toBe(true);
  expect(text).toBe("desktop_snapshot: denied by rule. Nothing was done.");
  expect([acts(), sent]).toEqual([[], []]);
});

test("it hands back rather than guess: nothing fits, no value given, nothing changes, going round, something in the way", async () => {
  const one = { steps: [{ do: "x", done: "y" }] };
  const none = await (await setup(() => ({}))).run(one);
  expect(none.json).toMatchObject({ status: "stuck", why: "no control on the screen clearly helps with this step", actions: [], best_candidates: [{ p: 0.1 }] });
  expect((await (await setup(() => ({ use: '"Save"', p: 0.4 }))).run(one)).json.status).toBe("stuck");
  expect((await (await setup(() => ({ use: '"Mail"' }))).run(one)).json.why).toStartWith("none of the values clearly belongs here");
  const idle = await (await setup(() => ({ use: '"Idle"' }))).run(one);
  expect(idle.json).toMatchObject({ why: "the last actions changed nothing", actions: ['click the button "Idle" (nothing changed)', 'click the button "Idle" (nothing changed)'] });
  const round = await (await setup(() => ({ use: '"Panel"' }))).run(one);
  expect(round.json.why).toStartWith("it goes round in circles");
  expect(round.json.actions).toHaveLength(4);
  // The driver can't say whether it clicked: not a second time.
  for (const delivery of ["unknown", "delivery_uncertain"]) {
    const vague = await setup(() => ({ use: '"Vague"', enough: 0.9 }), undefined, { FAKE_DELIVERY: delivery });
    expect((await vague.run(one)).json).toMatchObject({ status: "stuck", why: expect.stringContaining("not known whether the last action happened"), actions: [expect.any(String)] });
    expect(vague.acts()).toHaveLength(1);
  }
  // An action that failed doesn't complete a step, however sure the model is of what it would have done.
  expect((await (await setup((s) => (s.actions_already_taken[0] === "none" ? { use: '"Broken"' } : { enough: 0.95 }))).run(one)).json).toMatchObject({ status: "stuck" });
  // A box it has set isn't offered again in the same step.
  const box = await (await setup(() => ({ use: '"Urgent"' }))).run(one);
  expect(box.json).toMatchObject({ why: "no control on the screen clearly helps with this step", actions: ['click the checkbox "Urgent" (off)'] });
  expect((await (await setup(() => ({ use: '"Save"', blocked: 0.8 }))).run(one)).json.why).toContain("unexpected dialog");
  const { json } = await (await setup(() => ({ use: '"Save"' }))).run({ ...one, app: "nothere" });
  expect(json.why).toBe('no window of an app "nothere" that can be read; apps with a window: Order');
}, 20_000);

test("the decision service fails after an action: no advice about controls it was never asked about", async () => {
  const { run } = await setup((s) => { if (s.actions_already_taken[0] !== "none") throw Object.assign(new Error("HTTP 401"), { status: 401 }); return right(s); });
  const { json } = await run();
  expect(json).toMatchObject({ status: "stuck", why: "HTTP 401", actions: [expect.stringContaining('"Mail"')], screen: expect.anything() });
  expect(json.best_candidates).toBeUndefined();
});

test("limits, a result that can't be seen, and a decision service that is down", async () => {
  const one = { steps: [{ do: "x", done: "y" }] };
  expect((await (await setup(() => ({ use: '"Panel"' }))).run({ ...one, max_actions: 1 })).json).toMatchObject({ status: "limit", why: "1 actions are used up" });
  const unseen = await (await setup((s) => (s.actions_already_taken[0] === "none" ? { use: '"Panel"' } : { enough: 0.9 }))).run(one);
  expect(unseen.json).toMatchObject({ status: "done", unverified_steps: [1] });
  const down = await (await setup(() => { throw Object.assign(new Error("HTTP 401"), { status: 401 }); })).run(one);
  expect(down.json).toMatchObject({ status: "stuck", why: "HTTP 401", actions: [] });
});

test("the stop switch ends a task between and during its actions", async () => {
  const s = await setup(right, (r) => { if (r.tool.endsWith("desktop_click")) s.halt.halt("ana"); return { behavior: "allow" }; });
  const { json } = await s.run();
  expect(json.status).toBe("stopped");
  expect(json.why).toStartWith("The user stopped computer use");
  expect(s.acts().map((c) => c.tool)).toEqual(["desktop_set_value"]);
  expect((await s.run()).text).toContain("The user stopped computer use");
});

test("stopped while an action is under way: it is reported, as not known to have happened, without the screen from before", async () => {
  const s = await setup(() => ({ use: '"Hang"' }));
  const run = s.run();
  for (let i = 0; i < 400 && !s.acts().length; i++) await Bun.sleep(10);
  s.halt.halt("ana");
  const { json } = await run;
  expect(json.status).toBe("stopped");
  expect(json.why).toStartWith("The user stopped computer use");
  expect(json.actions).toEqual([expect.stringMatching(/"Hang".*may or may not have happened/)]);
  expect(json.screen).toBeUndefined();
  expect(json.best_candidates).toBeUndefined();
});

test("arguments that don't fit are named", () => {
  const ok = { goal: "g", app: "a", steps: [{ do: "x", done: "y" }] };
  expect(parseTask(ok)).toMatchObject({ actions: 30, seconds: 60, values: {} });
  expect(() => parseTask({ ...ok, steps: [{ do: "x" }] })).toThrow("step 1: done");
  expect(() => parseTask({ ...ok, max_actions: 1000 })).toThrow("max_actions must be 1 to 100");
  expect(() => parseTask({ ...ok, value: {} })).toThrow("no argument value");
  expect(() => parseTask({ ...ok, values: { a: 1 } })).toThrow("values must be");
});

test("a window in words: twins, lists, switches, menus", () => {
  const n = (role: string, name: string, x: Record<string, unknown> = {}) => ({ role, name, ref_id: `@s:${role}-${name}-${String(x.i ?? 0)}`, ...x });
  const s = windowInWords({ role: "window", name: "W", children: [
    n("button", "Add", { i: 1 }), n("button", "Add", { i: 2 }), // two pages of a stack: the last is in front
    n("combobox", "Repeat", { value: "Never" }), n("menuitem", "Daily", { states: ["offscreen"] }),
    n("menuitem", "Stray", { states: ["hidden"] }), n("switch", "On", { i: 1, states: ["checked"] }), n("switch", "On", { i: 2 }),
    { role: "dialog", name: "Prefs", children: [n("menuitem", "Dark")] }, n("textfield", "", { value: "a\nb" }), { role: "heading", name: "Title" }] }, { window: "W", menu: false, calls: { click: (ref_id) => ({ tool: "c", args: { ref_id } }), set: (ref_id) => ({ tool: "s", args: { ref_id } }), select: (ref_id, value) => ({ tool: "l", args: { ref_id, value } }), press: (combo) => ({ tool: "p", args: { combo } }) } });
  expect(s.controls.map((c) => c.text)).toEqual(['click the button "Add"', 'choose "Daily" in the list "Repeat" (now "Never")', 'click the switch "On" (1 of 2) (on)', 'click the switch "On" (2 of 2) (off)', 'click the menuitem "Dark" in "Prefs"',
    'fill in the text field without a name (now "a b")', "press Enter (confirms the focused or highlighted item)", "press Escape (closes a menu or dialog)"]);
  expect(s.controls[0]!.handle).toEndWith("-2");
  expect(s.text).toEqual(["Title"]);
});

const choose = (row: number): Script => (s) => (s.screen.text.includes(`Chosen: row${row}`) ? { done: 0.97 } : s.controls_on_screen.some((c) => c.includes(`"Row ${row}"`)) ? { use: `"Row ${row}"` } : { use: s.controls_on_screen.some((c) => c.startsWith("scroll down")) ? "scroll down" : undefined });
const one = (what: string) => ({ app: "long", values: {}, steps: [{ do: what, done: "It says so" }] });

test("a box that doesn't tell its state: the step passes as unverified when the actions complete it, and nothing more is pressed", async () => {
  const urgent = { values: {}, steps: [{ do: "Mark it urgent", done: "Urgent is on" }] };
  const used = (s: State) => s.actions_already_taken.some((a) => a.includes("Urgent"));
  // Like Jev: once the box was used it would rather press Save than nothing.
  const one = await setup((s) => (used(s) ? { use: '"Save"', enough: 0.76 } : { use: '"Urgent"' }), undefined, { FAKE_UNSEEN: "1" });
  expect((await one.run(urgent)).json).toMatchObject({ status: "done", unverified_steps: [1], actions: [expect.stringContaining("doesn't show whether it is on")] });
  expect(one.acts()).toHaveLength(1);
  // Something is left to do in the step: it goes on.
  const two = await setup((s) => (s.screen.text.includes("Order saved") ? { done: 0.97 } : used(s) ? { use: '"Save"', enough: 0.01 } : { use: '"Urgent"' }), undefined, { FAKE_UNSEEN: "1" });
  const { json } = await two.run(urgent);
  expect(json).toMatchObject({ status: "done", actions: [expect.stringContaining("Urgent"), 'click the button "Save"'] });
  expect(json.unverified_steps).toBeUndefined();
}, 20_000);

test("a long list is scrolled until the row is there; every scroll is asked for", async () => {
  const { run, acts, asked, g } = await setup(choose(13));
  expect(g.tools.find((t) => t.name === "desktop_task")!.description).toContain("and scroll");
  expect((await run(one("Choose row 13"))).json).toMatchObject({ status: "done" });
  expect(acts().map((c) => c.tool)).toEqual(["desktop_scroll", "desktop_scroll", "desktop_scroll", "desktop_click"]);
  expect(asked.filter((a) => a.tool.endsWith("desktop_scroll"))).toHaveLength(3);
});

test("rows that read the same after scrolling aren't taken for the end of the list", async () => {
  const { run, acts } = await setup(choose(13), undefined, { FAKE_SAME_ROWS: "1" });
  expect((await run(one("Choose row 13"))).json).toMatchObject({ status: "done" });
  expect(acts().map((c) => c.tool)).toEqual(["desktop_scroll", "desktop_scroll", "desktop_scroll", "desktop_click"]);
});

test("at the end of a list scrolling isn't offered again, and having only scrolled is not the step", async () => {
  const { run, acts, sent } = await setup((s) => ({ ...choose(99)(s), done: 0.85, enough: 0.9 }));
  const { json } = await run(one("Choose row 99"));
  expect(json).toMatchObject({ status: "stuck", why: expect.stringContaining("no control") });
  expect(json.unverified_steps).toBeUndefined();
  expect(acts()).toHaveLength(9); // eight move it, the ninth shows that it is the end
  expect(sent.at(-1)!.controls_on_screen.filter((c) => c.startsWith("scroll "))).toEqual(['scroll to the button "Finish", which is out of view', "scroll up to look for something that isn't listed here"]);
}, 20_000);

test("what is known to be out of view is brought into it at once, also where the wheel is refused", async () => {
  const finish: Script = (s) => (s.screen.text.includes("Chosen: finish") ? { done: 0.97 } : { use: s.controls_on_screen.some((c) => c.startsWith("scroll down")) ? "scroll down" : '"Finish"' });
  const { run, acts, sent } = await setup(finish, undefined, { FAKE_NO_WHEEL: "1" });
  expect((await run(one("Finish"))).json).toMatchObject({ status: "done", actions: [expect.stringContaining("failed"), expect.stringMatching(/^scroll to the button "Finish"/), 'click the button "Finish"'] });
  expect(acts().map((c) => c.tool)).toEqual(["desktop_scroll", "desktop_scroll_to", "desktop_click"]);
  // Refused once, it isn't offered again in the step, though the screen has changed since.
  expect(sent.at(-2)!.controls_on_screen.some((c) => c.startsWith("scroll down"))).toBe(false);
});

test("a closed list out of view is offered to scroll to, its entries are not", () => {
  const call = (tool: string) => (ref_id: string) => ({ tool, args: { ref_id } });
  const s = windowInWords({ role: "window", children: [{ role: "scrollarea", ref_id: "area", children: [{ role: "button", ref_id: "b", name: "Top" },
    { role: "combobox", ref_id: "c", name: "Country", value: "", states: ["offscreen"], children: [{ role: "menuitem", ref_id: "m", name: "Peru", states: ["offscreen"] }] }] }] },
    { window: "W", menu: false, calls: { click: call("click"), set: call("set"), press: () => ({ tool: "press", args: {} }), show: call("show") } });
  expect(s.controls.filter((c) => c.op === "scroll").map((c) => [c.text, c.call])).toEqual([['scroll to the combobox "Country", which is out of view', { tool: "show", args: { ref_id: "c" } }]]);
});

test("Cua Driver's rows: frames aren't controls, an unknown state isn't called off, an open popup is read", async () => {
  const sent: [string, Record<string, unknown>][] = [];
  const row = (element_index: number, role: string, label: string, x = {}) => ({ element_index, element_token: `s1:${element_index}`, role, label, depth: 2, enabled: true, actions: ["click"], ...x });
  const windows = [{ app_name: "Form.py", pid: 7, window_id: 1, title: "Under", z_index: 0 }, { app_name: "Form.py", pid: 7, window_id: 2, title: "Order desk", z_index: 3 }, { app_name: "Other", pid: 8, window_id: 3, title: "x", z_index: 9 }];
  let popups: unknown[] = [];
  const read = async (tool: string, args: Record<string, unknown>) => {
    sent.push([tool, args]);
    // As 0.85.0 on Linux: no `checked`, texts as observations.
    const structuredContent = tool === "list_windows" ? { windows } : args.window_id === 5 ? { snapshot_id: "s2", elements: [row(0, "menu item", "Express")] } : { snapshot_id: "s1", window_title: "Order desk", popups,
      elements: [row(0, "window", "Order desk"), row(1, "check box", "Newsletter", { parent_index: 0 }), row(2, "check box", "Invoice", { checked: false }), row(3, "text", "Email", { value: "a@b.c" }), row(4, "text box", "typed", { value: "typed" }), row(5, "button", "Off", { enabled: false }),
        row(6, "text", "Code", { is_password: true, value: "4711" }), row(7, "button", "Wrapper", { actions: [] })], observations: [{ role: "label", label: "Draft", depth: 2 }] };
    return { content: [], structuredContent };
  };
  const s = (await cuaTask.screen("form.py", read))!;
  expect(s.window).toBe("Order desk");
  expect(s.text).toEqual(["Draft"]);
  expect(s.controls.map((c) => c.text)).toEqual(['click the checkbox "Newsletter"', 'click the checkbox "Invoice" (off)', 'fill in the text field "Email" (now "a@b.c")', 'fill in the text field without a name (now "typed")', 'fill in the text field "Code" (now "(hidden)")',
    "press Enter (confirms the focused or highlighted item)", "press Escape (closes a menu or dialog)"]);
  expect(s.controls.at(-1)!.call).toEqual({ tool: "press_key", args: { key: "escape", pid: 7, window_id: 2 } });
  expect(sent[1]).toEqual(["get_window_state", { pid: 7, window_id: 2, include_screenshot: false, tree_format: "elements", max_elements: 1000 }]);
  popups = [{ window_id: 5 }];
  expect((await cuaTask.screen("form.py", read))).toMatchObject({ menu: true, controls: [{ text: 'click the menuitem "Express"' }, {}, {}] });
  expect(await cuaTask.screen("nothere", async () => ({ content: [], structuredContent: { windows: [] } }))).toBeUndefined();
});
