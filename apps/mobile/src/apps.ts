// Apps on the phone (docs/design/apps.md §5.4): a native list; an app itself is the console's page in a web view,
// until the phone draws the components itself.
import type { LiveEvent } from "./api.ts";
import type { AppSummary } from "./shared.ts";

export type { AppSummary };

/** The session where the owner asks for a new app (the daemon's NEW_APP). */
export const NEW_APP_SESSION = "app:new";
/** The console page that shows an app, for the Console screen. */
export const appPage = (id: string): string => `apps/${encodeURIComponent(id)}`;

/** What a row of the list shows. `glyph`: the app's emoji; for a name of the icon set (drawn only where there is SVG)
 *  or no icon, the name's first letter. */
export function appRow(a: AppSummary): { glyph: string; title: string; sub: string; broken: boolean } {
  const emoji = a.icon && !/^[A-Za-z][A-Za-z0-9]*$/.test(a.icon) ? a.icon : undefined;
  return { glyph: emoji ?? ([...a.name.trim()][0]?.toUpperCase() ?? "?"), title: a.name, sub: a.error ?? a.description ?? "", broken: !!a.error };
}

/** An event after which the list is not what it was. */
export const changesApps = (ev: LiveEvent): boolean => ev.type === "app" && (ev.op === "def" || ev.op === "removed");
