// Apps on the phone (docs/design/apps.md §5.4): a native list; an app is shown by the phone itself (screens/app.tsx),
// its components drawn or its own page in a web view.
import type { LiveEvent } from "./api.ts";
import { appIcon } from "./app-logic.ts";
import type { AppSummary } from "./shared.ts";

export type { AppSummary };

/** The session where the owner asks for a new app (the daemon's NEW_APP). */
export const NEW_APP_SESSION = "app:new";
/** The console page that shows an app, for the Console screen. */
export const appPage = (id: string): string => `apps/${encodeURIComponent(id)}`;

/** What a tile of the list shows; its one line is what is wrong with the app, else how things are (its status), else
 *  what it is. `path`: the drawing of the app's icon when it is a name of the icon set; `glyph`
 *  otherwise: the app's emoji, or the name's first letter (no icon, or a name the set doesn't have). */
export function appRow(a: AppSummary): { glyph: string; path?: string; title: string; sub: string; broken: boolean } {
  const i = appIcon(a);
  return { glyph: i.emoji ?? i.letter, ...(i.path ? { path: i.path } : {}), title: a.name, sub: a.error ?? a.status ?? a.description ?? "", broken: !!a.error };
}
/** Whether the phone shows the app itself: one that can be read, of components or of a page of its own. One that
 *  cannot is the console's page to explain. */
export const drawnHere = (a: AppSummary): boolean => !a.error;

/** An event after which the list is not what it was. */
export const changesApps = (ev: LiveEvent): boolean => ev.type === "app" && (ev.op === "def" || ev.op === "removed");
