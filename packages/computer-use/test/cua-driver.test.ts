// Cua Driver's descriptor on results recorded from 0.85.0 (Linux).
import { expect, test } from "bun:test";
import { cuaDriver as d, SeenElements } from "../src/index.ts";

const TREE = `- [0] application "hello (Draft) - Text Editor" [actions=[win.open]] @(60,120) 700x520
                              - [2] text box "hello" value="hello" [actions=[clipboard.paste]] @(345,278) 690x464
                            - [5] button "New tab" (description "New Tab") [actions=[click]] @(111,28) 34x34
                            - label = "Draft" @(345,31) 28x14
                                                  - [13] menu item "" [actions=[click]] @(685,192) 203x32
                            - [7] button "Cancel
- [8] button "Cancel" [actions=[click]]
                            - [8] button "Delete everything" [actions=[click]] @(1,1) 3x3`;

test("elements are named from the window's tree; a row a name could have faked names nothing", () => {
  const seen = new SeenElements();
  d.learn("get_window_state", {}, { content: [], structuredContent: { snapshot_id: "s01", tree_markdown: TREE, app_name: "gnome-text-editor", window_title: "hello" } }, seen);
  expect(seen.get("s01:5")).toEqual({ role: "button", name: "New tab", app: "gnome-text-editor", window: "hello" });
  expect(seen.get("s01:13")).toEqual({ role: "menu item", app: "gnome-text-editor", window: "hello" });
  expect(seen.get("s01:8")).toBeUndefined();
  d.learn("get_window_state", {}, { content: [], structuredContent: { snapshot_id: "s02", tree_markdown: '- [3] password text "PIN" [actions=[click]] @(1,1) 3x3' } }, seen);
  expect(seen.get("s02:3")).toEqual({ role: "password text", name: "PIN", secure: true });
});

test("a batch is taken apart in all its forms", () => {
  const s = d.steps("run_steps", { pid: 42, window_id: 7, delivery_mode: "foreground", observe: {}, steps: [
    { click: { element_token: "s01:5" }, expect: [{ text: "x" }] }, { tool: "set_value", args: { name: "City", value: "Lima" } }, { tool: "press_key", key: "a" }, { expect: [{ text: "Saved" }] }] });
  expect(s.map((x) => [x.tool, x.kind])).toEqual([["click", "input"], ["set_value", "input"], ["press_key", "input"], ["verify_state", "read"], ["get_window_state", "read"]]);
  expect(s[0]).toMatchObject({ handle: "s01:5", app: "pid 42", window: "7", args: { delivery_mode: "foreground" } });
  expect(s[1]).toMatchObject({ named: { name: "City" } });
  for (const bad of [{ run_script: { script: "x" } }, { run_steps: { steps: [] } }, { click: {}, type_text: {} }, { tool: "browser_cdp", args: {} }, "click"]) expect(() => d.steps("run_steps", { steps: [bad] })).toThrow("step 1");
});

test("outcomes", () => {
  expect(d.outcome({ content: [], isError: true, structuredContent: { status: "refused", refusal: { code: "stale_element_token" } } })).toEqual({ ok: false, code: "stale_element_token", delivery: "refused" });
  expect(d.outcome({ content: [], isError: true, structuredContent: { ok: false, code: "tool_invocation_failed", steps: [{ ok: true }, { ok: false, code: "not_found" }] } })).toEqual({ ok: false, code: "not_found" });
  expect(d.outcome({ content: [], structuredContent: { effect: "confirmed" } })).toEqual({ ok: true, delivery: "confirmed" });
});
