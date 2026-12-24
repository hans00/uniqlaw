// What the task runner (docs §18.5a, B) needs of a driver: an app's front window as words, and what can be done there
// as ready calls of the driver's own tools. It chooses among them and never makes up one.
import { obj, str, type Args, type Send } from "./descriptor.ts";

export interface Control {
  /** What a person would call it: `click the button "Save"`. */
  text: string;
  role: string;
  name: string;
  op: "click" | "set" | "select" | "press" | "scroll";
  /** A switch or box whose state the driver doesn't tell: using it changes nothing that can be seen. */
  unseen?: boolean;
  /** The driver's handle, for the agent to go on with. */
  handle?: string;
  call: { tool: string; args: Args };
  /** The argument of `call` that a text goes in (op "set"). */
  takes?: string;
}

export interface Field { field: string; value: string }

export interface Screen {
  window: string;
  /** A menu is open, and the controls are its. */
  menu: boolean;
  text: string[];
  fields: Field[];
  controls: Control[];
  /** Where the scroll bars are: rows that read the same can be other rows. */
  at?: number[];
  /** Controls left out: more than a question can hold. */
  omitted?: number;
}

export interface TaskSupport {
  /** The driver's tools the reading uses: each is asked for once, when a task starts. */
  reads: string[];
  /** It offers scrolling. */
  scrolls?: boolean;
  /** The app's front window; undefined: it has none that can be read. Throws when the driver fails. */
  screen(app: string, read: Send): Promise<Screen | undefined>;
  /** Names of the apps with a window. */
  apps(read: Send): Promise<string[]>;
}

/** A Choice question takes 255 options. */
export const MAX_CONTROLS = 200;
export const MAX_TEXTS = 40;
/** Text of the screen goes to a service on every step: no more of one than a person would need. */
export const clip = (s: string, n = 200) => { const t = s.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** An accessibility tree as agent-desktop gives it: role, name, value, states ("checked", "disabled", …), ref_id (what can be acted on), children. */
export type Node = Record<string, unknown>;
export const list = (v: unknown): Node[] => (Array.isArray(v) ? v.map(obj).filter((x): x is Node => !!x) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

interface El { ref: string; role: string; name: string; states: string[]; value: string; path: string[]; skip?: boolean; /** In a scrollable part that is in view itself. */ inArea: boolean }

const TEXT_ROLES = ["statictext", "heading", "label"];
const NAMES_A_PART = ["menu", "group", "dialog", "sheet", "toolbar", "tablist", "listbox", "table", "option", "cell"];
const NOT_CONTROLS = ["scrollarea", "listbox", "table", "tablist", "column", "image", "toolbar"];
const secret = (e: El) => /password|secure/i.test(e.role) || e.states.some((s) => /password|secure|protected/i.test(s));

function nameOf(n: Node): string {
  const own = str(n.name)?.trim();
  if (own) return own;
  for (const c of list(n.children)) { const x = nameOf(c); if (x) return x; }
  return "";
}

interface Area { ref: string; bars: number[]; off: boolean }

/** Elements with a handle, the texts between them and the scrollable parts in view, in reading order. */
function flat(tree: Node): { els: El[]; texts: string[]; areas: Area[] } {
  const els: El[] = [], texts: string[] = [], areas: Area[] = [];
  const walk = (n: Node, path: string[], named: boolean, area?: Area) => {
    const role = str(n.role) ?? "", ref = str(n.ref_id), states = strings(n.states), own = str(n.name)?.trim() ?? "";
    const value = n.value === undefined || n.value === null ? "" : String(n.value);
    const off = states.includes("offscreen") || states.includes("hidden");
    if (role === "scrollarea" && ref && !off) areas.push((area = { ref, bars: [], off: false }));
    if (area && role === "scrollbar" && !off) area.bars.push(Number(value) || 0);
    if (ref) {
      if (!states.includes("disabled") && !["scrollbar", "separator", "window"].includes(role)) els.push({ ref, role, name: clip(nameOf(n)), states, value, path: path.slice(-2), inArea: !!area });
      if (area && off && role !== "menuitem" && role !== "scrollbar") area.off = true;
      named = true;
    } else if (TEXT_ROLES.includes(role) && own && !named) texts.push(clip(own));
    if (!ref && value && (role === "statictext" || role === "textfield")) texts.push(clip(value));
    const inside = own && NAMES_A_PART.includes(role) ? [...path, clip(own, 80)] : path;
    for (const c of list(n.children)) walk(c, inside, named, area);
  };
  walk(tree, [], false);
  const out: El[] = [];
  for (const e of els) {
    const last = out.at(-1);
    // A menu button holds a switch or button of the same name (GTK 4): that is the one that can be clicked.
    if (last && last.name === e.name && ((last.role === "menubutton" && e.role === "button") || (["menubutton", "button"].includes(last.role) && e.role === "switch"))) out[out.length - 1] = { ...e, role: "menubutton" };
    else out.push(e);
  }
  return { els: out, texts, areas };
}

/** The driver's own calls for what can be done. */
export interface Calls {
  click(ref: string): Control["call"];
  set(ref: string): Control["call"];
  /** Choose in a closed list; without it the list is clicked open. */
  select?(ref: string, value: string): Control["call"];
  press(key: "return" | "escape"): Control["call"];
  /** Bring an element that is out of view into it. */
  show?(ref: string): Control["call"];
  /** Scroll by less than what is in view: long lists don't tell what else is in them. */
  scroll?(ref: string, direction: "up" | "down"): Control["call"];
}

/** The rules here come from the spike's recordings of GTK 3 and GTK 4 apps: which of several twins is the visible one,
 *  where a list's label is, what is worth offering. */
export function windowInWords(tree: Node, o: { window: string; menu: boolean; calls: Calls }): Screen {
  const { calls } = o;
  const { els, texts, areas } = flat(tree);
  const controls: Control[] = [], beyond: Control[] = [], fields: Field[] = [];
  // An editable list is a combobox and, next to it, a text field without a name.
  els.forEach((e, i) => { const n = els[i + 1]; if (e.role === "combobox" && n?.role === "textfield" && !n.name) { n.name = e.name; e.skip = true; } });
  const id = (e: El) => JSON.stringify([e.role, e.name, e.path]);
  const count = new Map<string, number>(), last = new Map<string, El>(), nth = new Map<string, number>();
  for (const e of els) { count.set(id(e), (count.get(id(e)) ?? 0) + 1); last.set(`${e.role}\n${e.name}`, e); }
  const tag = (e: El) => {
    const k = id(e), of = count.get(k)!;
    nth.set(k, (nth.get(k) ?? 0) + 1);
    return of > 1 ? ` (${nth.get(k)} of ${of})` : "";
  };
  let combo: { ref: string; label: string; value: string } | undefined;
  for (const e of els) {
    if (e.states.includes("hidden")) continue;
    const offscreen = e.states.includes("offscreen");
    if (e.role === "menuitem" && offscreen) {
      // A closed list keeps its entries off screen, after itself.
      if (combo && calls.select) controls.push({ op: "select", role: "choice", name: e.name, handle: combo.ref, text: `choose "${e.name}" in the list "${combo.label}" (now "${combo.value}")`, call: calls.select!(combo.ref, e.name) });
      continue;
    }
    if (offscreen && !e.skip && e.inArea && calls.show && e.name && !NOT_CONTROLS.includes(e.role) && last.get(`${e.role}\n${e.name}`) === e)
      beyond.push({ op: "scroll", role: "scroll", name: `${e.role} ${e.name}`, handle: e.ref, text: `scroll to the ${e.role} "${e.name}", which is out of view`, call: calls.show(e.ref) });
    if (e.role === "combobox") {
      if (e.skip) continue;
      combo = { ref: e.ref, label: e.name, value: clip(e.value) };
      fields.push({ field: `list "${e.name}"`, value: clip(e.value) });
      if (!calls.select && !offscreen) controls.push({ op: "click", role: e.role, name: e.name, handle: e.ref, text: `open the list "${e.name}" (now "${clip(e.value)}")`, call: calls.click(e.ref) });
      continue;
    }
    if (e.role !== "menu") combo = undefined;
    if (offscreen || NOT_CONTROLS.includes(e.role)) continue;
    if (e.role === "textfield" || e.role === "incrementor" || secret(e)) {
      const t = tag(e), label = `${e.name ? `"${e.name}"` : "without a name"}${t}`;
      const value = secret(e) ? (e.value ? "(hidden)" : "") : clip(e.value);
      controls.push({ op: "set", role: e.role, name: e.name + t, handle: e.ref, takes: "value", call: calls.set(e.ref),
        text: `fill in the ${e.role === "incrementor" ? "number" : "text"} field ${label} (now ${value ? JSON.stringify(value) : "empty"})` });
      fields.push({ field: label, value });
      continue;
    }
    if (!e.name) continue;
    let t = "";
    // Twins of other elements are other pages of the same window, hidden without saying so: the last one is in front.
    if (e.role === "switch") t = tag(e);
    else if (last.get(`${e.role}\n${e.name}`) !== e) continue;
    const s: string[] = [];
    // Only what the driver says: a wrong "off" would have it switched off.
    const box = ["checkbox", "switch", "radiobutton"].includes(e.role), unseen = box && e.states.includes("state_unknown");
    if (!e.states.includes("state_unknown") && (box || e.states.includes("checked"))) s.push(e.states.includes("checked") ? "on" : "off");
    if (e.states.includes("selected") && e.role !== "menu") s.push("selected");
    if (e.value && e.value !== e.name) s.push(`value ${clip(e.value, 80)}`);
    const parent = e.path.filter((p) => p !== e.name).at(-1);
    const where = parent && ["menuitem", "option", "cell"].includes(e.role) ? ` in "${parent}"` : "";
    controls.push({ op: "click", role: e.role, name: e.name + t, handle: e.ref, text: `click the ${e.role} "${e.name}"${t}${where}${s.length ? ` (${s.join(", ")})` : ""}`, call: calls.click(e.ref), ...(unseen ? { unseen } : {}) });
  }
  const all = controls.length + beyond.length;
  const kept = [...controls, ...beyond].slice(0, MAX_CONTROLS);
  if (calls.scroll) areas.slice(0, 5).forEach((a, i) => {
    const which = areas.length > 1 ? ` in scrollable part ${i + 1} of ${areas.length}` : "";
    // A bar tells the top (0) but not the end: that shows when nothing moves. Some systems hide the bars.
    for (const [dir, can] of [["down", a.off || a.bars.length > 0], ["up", a.bars.length ? a.bars.some((v) => v > 0) : a.off]] as const)
      if (can) kept.push({ op: "scroll", role: "scroll", name: `${dir} ${i + 1}`, handle: a.ref, text: `scroll ${dir}${which} to look for something that isn't listed here`, call: calls.scroll!(a.ref, dir) });
  });
  for (const [key, text, name] of [["return", "press Enter (confirms the focused or highlighted item)", "ENTER"], ["escape", "press Escape (closes a menu or dialog)", "ESC"]] as const)
    kept.push({ op: "press", role: "key", name, text, call: calls.press(key) });
  return { window: clip(o.window), menu: o.menu, text: texts.slice(0, MAX_TEXTS), fields, controls: kept, ...(areas.some((a) => a.bars.length) ? { at: areas.flatMap((a) => a.bars) } : {}), ...(all > MAX_CONTROLS ? { omitted: all - MAX_CONTROLS } : {}) };
}
