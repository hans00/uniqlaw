// How the task runner (docs §18.5a) reads a window through Cua Driver: its structured rows, put into the tree shape
// screen.ts knows. Its role names differ by system (AT-SPI's, AX…, UI Automation's).
import { obj, str, textOf, type Send } from "./descriptor.ts";
import { list, windowInWords, type Calls, type Node, type Screen, type TaskSupport } from "./screen.ts";

const ROLES: Record<string, string> = { textbox: "textfield", entry: "textfield", text: "textfield", edit: "textfield", textarea: "textfield", passwordtext: "passwordfield", securetextfield: "passwordfield", spinbutton: "incrementor", spinner: "incrementor",
  pushbutton: "button", label: "statictext", list: "listbox", popupbutton: "combobox", checkmenuitem: "menuitem", radiomenuitem: "menuitem", menubaritem: "menuitem", listitem: "option", tabpanel: "group", application: "window", frame: "window" };
const role = (r: unknown) => { const k = (str(r) ?? "").replace(/^AX/, "").replace(/[\s_-]/g, "").toLowerCase(); return ROLES[k] ?? k; };
const FRAMES = ["window", "dialog", "group", "generic", "panel", "pane"];
const SETTABLE = ["textfield", "passwordfield", "incrementor"];

/** Rows and the plain texts between them as one tree. */
export function cuaTree(d: Node, snapshot: string): Node {
  const root: Node & { children: Node[] } = { role: "window", children: [] };
  const nodes = new Map<number, Node & { children: Node[] }>();
  const under = (n: Node) => nodes.get(n.parent_index as number) ?? root;
  for (const e of list(d.elements)) {
    const r = e.is_password === true ? "passwordfield" : role(e.role), i = e.element_index as number;
    const actions = Array.isArray(e.actions) ? e.actions : undefined;
    const states = [...(e.enabled === false ? ["disabled"] : []), ...(e.checked === true ? ["checked"] : []), ...(e.selected === true ? ["selected"] : []), ...(typeof e.checked !== "boolean" ? ["state_unknown"] : [])];
    // A row that nothing can be done to is there for its place in the tree.
    const usable = SETTABLE.includes(r) || (!FRAMES.includes(r) && (!actions || actions.length > 0));
    // A field without a label is labelled with what is in it.
    const label = str(e.label) ?? "";
    const n = { role: r, name: SETTABLE.includes(r) && label === e.value ? "" : label, value: e.value ?? undefined, states, ...(usable ? { ref_id: str(e.element_token) ?? `${snapshot}:${i}` } : {}), children: [] as Node[] };
    under(e).children.push(n);
    nodes.set(i, n);
  }
  for (const o of list(d.observations)) under(o).children.push({ role: role(o.role) === "textfield" ? "statictext" : role(o.role), name: str(o.label) ?? str(o.value) ?? "" });
  return root;
}

async function data(read: Send, tool: string, args: Record<string, unknown>): Promise<Node> {
  const r = await read(tool, args);
  const d = obj(r.structuredContent);
  if (r.isError || !d || d.refusal) throw new Error(str(obj(d?.refusal)?.message) ?? (textOf(r).slice(0, 200) || `${tool} failed`));
  return d;
}

const ROWS = 1000;

// No scrolling (0.85.0, Linux): elements out of view can be used as they are, and in the background it only moves the bar
// a little (GTK 4: 1 px a unit). Turning the wheel takes the focus, which is not the runner's to decide.
export const cuaTask: TaskSupport = {
  reads: ["list_windows", "get_window_state"],
  apps: async (read) => list((await data(read, "list_windows", { on_screen_only: true })).windows).flatMap((w) => str(w.app_name) ?? []),
  async screen(app, read): Promise<Screen | undefined> {
    const named = list((await data(read, "list_windows", { app })).windows).filter((w) => w.is_on_screen !== false && w.minimized !== true);
    const exact = named.filter((w) => str(w.app_name)?.toLowerCase() === app.toLowerCase());
    const front = (exact.length ? exact : named).sort((a, b) => Number(b.z_index ?? -1) - Number(a.z_index ?? -1))[0];
    if (!front) return undefined;
    const pid = front.pid as number;
    const of = async (window_id: unknown) => data(read, "get_window_state", { pid, window_id, include_screenshot: false, tree_format: "elements", max_elements: ROWS });
    let d = await of(front.window_id), id = front.window_id;
    const popup = list(d.popups).at(-1);
    if (popup) { d = await of(popup.window_id); id = popup.window_id; }
    const snapshot = str(d.snapshot_id);
    if (!snapshot) return undefined;
    const calls: Calls = {
      click: (element_token) => ({ tool: "click", args: { element_token } }),
      set: (element_token) => ({ tool: "set_value", args: { element_token } }),
      press: (key) => ({ tool: "press_key", args: { key, pid, window_id: id } }),
    };
    return windowInWords(cuaTree(d, snapshot), { window: str(front.title) ?? str(d.window_title) ?? app, menu: !!popup, calls });
  },
};
