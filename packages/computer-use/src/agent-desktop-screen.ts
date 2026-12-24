// How the task runner (docs §18.5a) reads a window through agent-desktop.
import { obj, str, textOf, type Send } from "./descriptor.ts";
import { list, windowInWords, type Calls, type Node, type TaskSupport } from "./screen.ts";

const calls = (app: string): Calls => ({
  click: (ref_id) => ({ tool: "desktop_click", args: { ref_id } }),
  set: (ref_id) => ({ tool: "desktop_set_value", args: { ref_id } }),
  select: (ref_id, value) => ({ tool: "desktop_select", args: { ref_id, value } }),
  press: (combo) => ({ tool: "desktop_press", args: { combo, app } }),
  // Through the accessibility interface: no pointer, and it works in a dialog over the window, where the wheel is refused.
  show: (ref_id) => ({ tool: "desktop_scroll_to", args: { ref_id } }),
  // 3 units: about half of what is in view in GTK 3 and 4.
  scroll: (ref_id, direction) => ({ tool: "desktop_scroll", args: { ref_id, direction, amount: 3 } }),
});

async function data(read: Send, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const r = await read(tool, args);
  let e: Node | undefined;
  try { e = obj(JSON.parse(textOf(r))); } catch { /* not an envelope */ }
  if (e?.ok !== true) throw new Error(str(obj(e?.error)?.message) ?? (textOf(r).slice(0, 200) || `${tool} failed`));
  return e.data;
}
const DEPTH = 40;

const windowsOf = async (read: Send, args: Record<string, unknown>) => { const d = await data(read, "desktop_list_windows", args); return list(Array.isArray(d) ? d : obj(d)?.windows); };

export const agentDesktopTask: TaskSupport = {
  apps: async (read) => (await windowsOf(read, {})).flatMap((w) => str(w.app_name) ?? []),
  scrolls: true,
  reads: ["desktop_list_windows", "desktop_list_surfaces", "desktop_snapshot"],
  async screen(app, read) {
    const windows = (await windowsOf(read, { app })).filter((w) => str(w.app_name)?.toLowerCase() === app.toLowerCase());
    const front = windows.find((w) => w.is_focused === true) ?? windows.at(-1);
    if (!front) return undefined;
    const exact = str(front.app_name)!;
    const surfaces = list(obj(await data(read, "desktop_list_surfaces", { app: exact }).catch(() => undefined))?.surfaces);
    // An open menu is a surface of its own, over the window.
    if (surfaces.some((s) => s.type === "menu")) {
      const m = obj(await data(read, "desktop_snapshot", { app: exact, surface: "menu", max_depth: DEPTH }).catch(() => undefined));
      if (obj(m?.tree)) return windowInWords(m!.tree as Node, { calls: calls(exact), window: str(front.title) ?? exact, menu: true });
    }
    const d = obj(await data(read, "desktop_snapshot", { window_id: front.id, max_depth: DEPTH }));
    if (!obj(d?.tree)) return undefined;
    return windowInWords(d!.tree as Node, { calls: calls(exact), window: str(obj(d!.window)?.title) ?? str(front.title) ?? exact, menu: false });
  },
};
