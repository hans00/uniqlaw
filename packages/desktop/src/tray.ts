// The tray icon (docs §18.6b/§18.6d): a StatusNotifierItem with a dbusmenu menu, on the session bus. GNOME shows it
// with the AppIndicator extension (Ubuntu ships it); KDE and most other desktops natively. The menu holds the state,
// the Connect / Disconnect switch, Stop all, Open window and Quit. GPUIX has no tray, so this is plain D-Bus.
import { DBus, Variant } from "@uniqlaw/daemon";
import { tr, type Lang, type T } from "./i18n.ts";
import { connectionText, type Connection } from "./model.ts";
import { IconDir, trayIconSvg, watchPanelTone, type Avatar, type IconState, type PanelTone } from "./tray-icon.ts";

const SNI = "org.kde.StatusNotifierItem";
const MENU = "com.canonical.dbusmenu";
const ITEM_PATH = "/StatusNotifierItem";
const MENU_PATH = "/MenuBar";

export interface TrayState { connection: Connection; computer?: string; approvals: number; workers: number; /** The main agent's name. */ agent?: string;
  /** Agents can use this computer's desktop (or their own one here); halted: someone stopped that. Unset: they can't. */
  computerUse?: "on" | "halted";
  /** The app's language (its setting in desktop.json, resolved); default English. */ lang?: Lang;
  /** The main agents' pinned apps (docs/design/apps.md §5.3): choosing one opens the window at it. */
  apps?: TrayApp[] }
export interface TrayApp { id: string; name: string; /** The main agent it is of (a link's id). */ link: string;
  /** That agent's name, when this computer is paired with several: the menu says whose app it is. */ agent?: string;
  /** Its agent's link is down: listed, and can't be chosen (as in the window's list). */ off?: boolean }
export interface TrayActions { toggle(): void; stopAll(): void; computerUse(): void; open(): void; quit(): void; openApp(id: string, link: string): void }
/** The most pinned apps the menu lists, and the id of the first one's item. */
export const TRAY_APPS_MAX = 10;
const APP_ITEM = 100;

/** Attention when someone must act (approvals waiting, link down); dimmed whenever it isn't connected. */
export function iconState(s: TrayState): IconState {
  if (s.approvals || s.connection === "link-down") return "attention";
  return s.connection === "connected" ? "on" : "off";
}

interface MenuItem { id: number; label?: string; enabled?: boolean; separator?: boolean; action?: Exclude<keyof TrayActions, "openApp">; /** A pinned app to open. */ app?: TrayApp }

const approvalsText = (n: number, t: T) => (n === 1 ? t("1 approval waiting") : t("{n} approvals waiting", { n }));

export function menuItems(s: TrayState): MenuItem[] {
  const t = tr(s.lang ?? "en");
  const items: MenuItem[] = [
    { id: 1, label: `${s.computer ? `${s.computer}: ` : ""}${connectionText(s.connection, t)}`, enabled: false },
  ];
  if (s.approvals) items.push({ id: 2, label: approvalsText(s.approvals, t), action: "open" });
  items.push({ id: 3, separator: true });
  const known = s.connection !== "unreachable" && s.connection !== "starting" && s.connection !== "not-paired";
  items.push({ id: 4, label: t(s.connection === "disconnected" ? "Connect" : "Disconnect"), enabled: known, action: "toggle" });
  items.push({ id: 5, label: !s.workers ? t("Stop all") : s.workers === 1 ? t("Stop all (1 worker)") : t("Stop all ({n} workers)", { n: s.workers }), enabled: known, action: "stopAll" });
  if (s.computerUse) items.push({ id: 9, label: t(s.computerUse === "halted" ? "Resume computer use" : "Stop computer use"), action: "computerUse" });
  const apps = (s.apps ?? []).slice(0, TRAY_APPS_MAX);
  if (apps.length) items.push({ id: 10, separator: true }, ...apps.map((app, i): MenuItem => ({ id: APP_ITEM + i, label: app.agent ? `${app.name} · ${app.agent}` : app.name, app, ...(app.off ? { enabled: false } : {}) })));
  items.push({ id: 6, separator: true }, { id: 7, label: t("Open window"), action: "open" }, { id: 8, label: t("Quit"), action: "quit" });
  return items;
}

export function tooltipText(s: TrayState): string {
  const t = tr(s.lang ?? "en");
  return `${connectionText(s.connection, t)}${s.approvals ? ` · ${approvalsText(s.approvals, t)}` : ""}`;
}

function props(m: MenuItem): [string, Variant][] {
  if (m.separator) return [["type", new Variant("s", "separator")]];
  return [["label", new Variant("s", m.label ?? "")], ["enabled", new Variant("b", m.enabled !== false)], ["visible", new Variant("b", true)]];
}

export class Tray {
  private state: TrayState = { connection: "starting", approvals: 0, workers: 0 };
  private revision = 1;
  readonly name = `org.kde.StatusNotifierItem-${process.pid}-1`;
  private tone: PanelTone = "dark";
  private avatar?: Avatar;
  private iconName = "";

  private constructor(private readonly bus: DBus, private readonly actions: TrayActions, private readonly icons: IconDir) {}

  /** Export the item and its menu and register with the desktop's watcher. Returns undefined when there is no
   *  session bus or no tray host (the window still works without it). */
  static async start(actions: TrayActions, o: { address?: string; log?: (s: string) => void; /** Tests. */ iconBase?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Tray | undefined> {
    let bus: DBus;
    try { bus = await DBus.session(o.address); } catch (e) { o.log?.(`tray: no session bus (${e instanceof Error ? e.message : e})`); return undefined; }
    const t = new Tray(bus, actions, new IconDir(o.iconBase));
    t.redraw();
    t.exportAll();
    t.tone = await watchPanelTone(bus, (tone) => { t.tone = tone; t.redraw(); }, o.env);
    t.redraw();
    await bus.requestName(t.name);
    try {
      await bus.call({ destination: "org.kde.StatusNotifierWatcher", path: "/StatusNotifierWatcher", interface: "org.kde.StatusNotifierWatcher",
        member: "RegisterStatusNotifierItem", signature: "s", body: [t.name] });
    } catch (e) {
      o.log?.(`tray: no tray host on this desktop (${e instanceof Error ? e.message : e}); on GNOME, enable the AppIndicator extension`);
    }
    return t;
  }

  close() { this.bus.close(); this.icons.remove(); }

  /** The main agent's avatar (undefined: the default icon). */
  setAvatar(a: Avatar | undefined) { this.avatar = a; this.redraw(); }

  private redraw() {
    const name = this.icons.icon(trayIconSvg({ tone: this.tone, state: iconState(this.state), ...(this.avatar ? { avatar: this.avatar } : {}) }));
    if (name === this.iconName) return;
    const first = !this.iconName;
    this.iconName = name;
    if (!first) { this.bus.emit(ITEM_PATH, SNI, "NewIcon"); this.bus.emit(ITEM_PATH, SNI, "NewAttentionIcon"); }
  }

  update(s: TrayState) {
    const was = this.state;
    this.state = s;
    this.redraw();
    if (tooltipText(was) !== tooltipText(s) || was.agent !== s.agent) {
      this.bus.emit(ITEM_PATH, SNI, "NewToolTip");
      this.bus.emit(ITEM_PATH, SNI, "NewStatus", "s", [this.status()]);
    }
    if (JSON.stringify(menuItems(was)) !== JSON.stringify(menuItems(s))) {
      this.revision++;
      this.bus.emit(MENU_PATH, MENU, "LayoutUpdated", "ui", [this.revision, 0]);
    }
  }

  private status() { return this.state.approvals || this.state.connection === "link-down" ? "NeedsAttention" : "Active"; }
  private tooltip() { return tooltipText(this.state); }

  private exportAll() {
    const bus = this.bus;
    bus.export(ITEM_PATH, SNI, {
      properties: {
        Category: { sig: "s", get: () => "ApplicationStatus" },
        Id: { sig: "s", get: () => "uniqlaw" },
        Title: { sig: "s", get: () => "UniQlaw" },
        Status: { sig: "s", get: () => this.status() },
        WindowId: { sig: "i", get: () => 0 },
        // Our own SVGs (tray-icon.ts), found in IconThemePath; the attention state is drawn into the icon.
        IconName: { sig: "s", get: () => this.iconName },
        AttentionIconName: { sig: "s", get: () => this.iconName },
        IconThemePath: { sig: "s", get: () => this.icons.dir },
        ToolTip: { sig: "(sa(iiay)ss)", get: () => ["", [], this.state.agent ?? "UniQlaw", this.tooltip()] },
        ItemIsMenu: { sig: "b", get: () => false },
        Menu: { sig: "o", get: () => MENU_PATH },
      },
      methods: {
        Activate: { in: "ii", fn: () => this.actions.open() },
        SecondaryActivate: { in: "ii", fn: () => this.actions.open() },
        ContextMenu: { in: "ii", fn: () => undefined },
        Scroll: { in: "is", fn: () => undefined },
      },
      signals: { NewTitle: "", NewIcon: "", NewAttentionIcon: "", NewToolTip: "", NewStatus: "s" },
    });
    const layout = (): unknown[] => [0, [["children-display", new Variant("s", "submenu")]],
      menuItems(this.state).map((m) => new Variant("(ia{sv}av)", [m.id, props(m), []]))];
    bus.export(MENU_PATH, MENU, {
      properties: {
        Version: { sig: "u", get: () => 3 },
        TextDirection: { sig: "s", get: () => "ltr" },
        Status: { sig: "s", get: () => "normal" },
        IconThemePath: { sig: "as", get: () => [] },
      },
      methods: {
        GetLayout: { in: "iias", out: "u(ia{sv}av)", fn: () => [this.revision, layout()] },
        GetGroupProperties: { in: "aias", out: "a(ia{sv})", fn: (ids) => {
          const want = new Set(ids as number[]);
          return menuItems(this.state).filter((m) => !want.size || want.has(m.id)).map((m) => [m.id, props(m)]);
        } },
        GetProperty: { in: "is", out: "v", fn: (id, name) => {
          const m = menuItems(this.state).find((x) => x.id === id);
          const p = m ? props(m).find(([k]) => k === name) : undefined;
          if (!p) throw new Error(`no property ${String(name)} on item ${String(id)}`);
          return p[1];
        } },
        Event: { in: "isvu", fn: (id, eventId) => { if (eventId === "clicked") this.click(Number(id)); } },
        EventGroup: { in: "a(isvu)", out: "ai", fn: (events) => {
          for (const [id, eventId] of events as [number, string][]) if (eventId === "clicked") this.click(id);
          return [];
        } },
        AboutToShow: { in: "i", out: "b", fn: () => false },
        AboutToShowGroup: { in: "ai", out: "aiai", fn: () => [[], []] },
      },
      signals: { ItemsPropertiesUpdated: "a(ia{sv})a(ias)", LayoutUpdated: "ui", ItemActivationRequested: "iu" },
    });
  }

  private click(id: number) {
    const m = menuItems(this.state).find((x) => x.id === id);
    if (m?.app) { if (m.enabled !== false) this.actions.openApp(m.app.id, m.app.link); }
    else if (m?.action && m.enabled !== false) this.actions[m.action]();
  }
}
