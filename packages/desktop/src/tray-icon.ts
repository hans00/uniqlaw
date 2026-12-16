// The tray icon's image (docs §18.6d): the main agent's avatar when it has one, else the console's default icon (a
// rounded tile with a "Q"), drawn as SVG files in a directory offered to the tray host as IconThemePath. A dimmed
// icon means the computer isn't connected; a dot in the corner means it needs the user (approvals, link down).
// Monochrome parts follow the panel's tone: light on a dark panel, dark on a light one.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Variant, type DBus } from "@uniqlaw/daemon";

export type PanelTone = "dark" | "light";
export type IconState = "on" | "off" | "attention";
export interface Avatar { type: string; body: Uint8Array }

/** Glyph colour on each panel tone. */
const INK: Record<PanelTone, string> = { dark: "#f2f2f2", light: "#2b2b2b" };
const DOT = "#f59e0b";

/** The icon as an SVG document (64 × 64). */
export function trayIconSvg(o: { tone: PanelTone; state: IconState; avatar?: Avatar }): string {
  const ink = INK[o.tone];
  const dot = o.state === "attention";
  // The dot is cut out of the picture with a gap, so it reads on any avatar or panel.
  const cut = dot ? `<circle cx="52" cy="12" r="14" fill="black"/>` : "";
  let picture: string;
  if (o.avatar) {
    const href = `data:${o.avatar.type};base64,${Buffer.from(o.avatar.body).toString("base64")}`;
    picture = `<clipPath id="round"><circle cx="32" cy="32" r="30"/></clipPath>`
      + `<image href="${href}" x="2" y="2" width="60" height="60" preserveAspectRatio="xMidYMid slice" clip-path="url(#round)"/>`;
  } else {
    // The console's default icon: a filled tile with a "Q" knocked out (paths, not text: no font needed).
    picture = `<mask id="q"><rect x="4" y="4" width="56" height="56" rx="14" fill="white"/>`
      + `<circle cx="31" cy="30" r="12.5" fill="none" stroke="black" stroke-width="6"/>`
      + `<path d="M37 37l9 9" stroke="black" stroke-width="6" stroke-linecap="round"/></mask>`
      + `<rect x="4" y="4" width="56" height="56" rx="14" fill="${ink}" mask="url(#q)"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">`
    + `<defs><mask id="dot"><rect width="64" height="64" fill="white"/>${cut}</mask></defs>`
    + `<g mask="url(#dot)" opacity="${o.state === "off" ? 0.45 : 1}">${picture}</g>`
    + (dot ? `<circle cx="52" cy="12" r="10" fill="${DOT}"/>` : "")
    + `</svg>`;
}

/** Icon files for the tray host. A name is never reused for a different image (hosts cache icons by name). */
export class IconDir {
  readonly dir: string;
  private current?: string;
  constructor(base = process.env.XDG_RUNTIME_DIR || tmpdir()) {
    this.dir = join(base, `uniqlaw-tray-${process.pid}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  /** Write the icon (if new) and return its name; the previous file goes. */
  icon(svg: string): string {
    const name = `uniqlaw-tray-${Bun.hash(svg).toString(36)}`;
    if (name === this.current) return name;
    writeFileSync(join(this.dir, `${name}.svg`), svg);
    for (const f of readdirSync(this.dir)) if (f !== `${name}.svg`) rmSync(join(this.dir, f), { force: true });
    this.current = name;
    return name;
  }
  remove() { rmSync(this.dir, { recursive: true, force: true }); }
}

/** The panel's tone, then its changes.
 *  - UNIQLAW_TRAY_TONE=dark|light decides.
 *  - GNOME's top bar is dark in light and dark mode alike.
 *  - Elsewhere the desktop's colour scheme (XDG portal `org.freedesktop.appearance color-scheme`: 1 dark, 2 light,
 *    0 no preference = light) decides, and its SettingChanged signal updates it. */
export async function watchPanelTone(bus: DBus | undefined, onChange: (t: PanelTone) => void, env = process.env): Promise<PanelTone> {
  const forced = env.UNIQLAW_TRAY_TONE;
  if (forced === "dark" || forced === "light") return forced;
  if ((env.XDG_CURRENT_DESKTOP ?? "").split(":").some((d) => d.toUpperCase() === "GNOME")) return "dark";
  return (await watchColorScheme(bus, onChange)) ?? "light"; // no portal: assume the common default
}

/** The desktop's colour scheme (XDG portal `org.freedesktop.appearance color-scheme`: 1 dark, 2 light, 0 no
 *  preference = light), then its changes (SettingChanged). Undefined without a portal. */
export async function watchColorScheme(bus: DBus | undefined, onChange: (t: PanelTone) => void): Promise<PanelTone | undefined> {
  if (!bus) return undefined;
  const tone = (v: unknown): PanelTone => {
    while (v instanceof Variant) v = v.value;
    return v === 1 ? "dark" : "light";
  };
  let now: PanelTone;
  try {
    const [v] = await bus.call({ destination: "org.freedesktop.portal.Desktop", path: "/org/freedesktop/portal/desktop",
      interface: "org.freedesktop.portal.Settings", member: "ReadOne", signature: "ss", body: ["org.freedesktop.appearance", "color-scheme"] });
    now = tone(v);
  } catch { return undefined; }
  try {
    await bus.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s",
      body: ["type='signal',interface='org.freedesktop.portal.Settings',member='SettingChanged',arg0='org.freedesktop.appearance',arg1='color-scheme'"] });
    bus.onSignal((m) => {
      if (m.member !== "SettingChanged" || m.body[0] !== "org.freedesktop.appearance" || m.body[1] !== "color-scheme") return;
      const t = tone(m.body[2]);
      if (t !== now) { now = t; onChange(t); }
    });
  } catch { /* no live updates */ }
  return now;
}
