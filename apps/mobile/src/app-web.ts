// An app made of a page of its own, on the phone (docs/design/apps.md §4.4): everything about it that is decided
// without a screen. The page is the top document of a web view (app-webview.tsx), so this side keeps it inside its
// own folder, and is the other end of the bridge the page talks over (the console's apps-bridge.ts).
import { createBridge, folderOf, insideFolder, topDocumentShim, type Bridge, type BridgeHost, type BridgeJson, type Rpc } from "../../../packages/console/src/app/apps-bridge.ts";

export type { BridgeHost, BridgeJson, Rpc };

/** What `POST /api/apps/<id>/open` adds for an app made of a page: where its files are, for this screen only. */
export interface AppView { ticket: string; url: string }

/** The page's address: the daemon's path after the phone's own address, which is a hub's `/i/<instance>` too when
 *  the phone talks through one. */
export const viewAddress = (base: string, prefix: string, url: string): string => `${base.replace(/\/+$/, "")}${prefix}${url}`;

/** Whether the web view may load this address: the page's own folder and nothing else. A link to anywhere else is
 *  not followed (the page asks with ui/open-link, and the phone's browser opens it). */
export const mayLoad = (url: string, view: string): boolean => /^https?:\/\//i.test(view) && insideFolder(url, folderOf(view));

/** Run before the page's own scripts: what the page posts to its parent comes to the phone's app. */
export const PAGE_SHIM = `${topDocumentShim("window.ReactNativeWebView.postMessage(text)")}\ntrue;`;

/** The script that hands the page a message. U+2028 and U+2029 are written out: a line end inside a string. */
export const deliverScript = (message: Rpc): string =>
  `window.__uniqlawDeliver && window.__uniqlawDeliver(${JSON.stringify(message).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")}); true;`;

/** A page that could not be loaded: its ticket is no longer good (the screen was away too long, or the app was
 *  saved again), or something else. */
export const ticketGone = (status: number): boolean => status === 403 || status === 404 || status === 410;

export interface PageCalls {
  /** `POST <the app's address>/<path>` with a JSON body; throws when the daemon refuses. */
  post(path: string, body: unknown): Promise<unknown>;
  data(): BridgeJson;
  /** Done once `data()` is the data as it was at this number (an action's answer names it; the change itself
   *  comes by the stream, before or after). */
  reached?(seq: number): Promise<void>;
  dark(): boolean;
  locale: string;
  open(url: string): Promise<void> | void;
  /** What an action said, and what went wrong with one. */
  toast(text: string, tone?: "info" | "error"): void;
  /** How a thrown error reads. */
  words(e: unknown): string;
}

/** What the page's calls become on the phone. */
export function pageHost(o: PageCalls): BridgeHost {
  let timeZone: string | undefined;
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* the page does without */ }
  return {
    context: () => ({ theme: o.dark() ? "dark" : "light", locale: o.locale, platform: "mobile", ...(timeZone ? { timeZone } : {}) }),
    data: o.data,
    action: async (name, args) => {
      let r: { ok?: boolean; toast?: string; error?: string; seq?: number };
      try { r = (await o.post(`actions/${encodeURIComponent(name)}`, { params: args })) as typeof r; }
      catch (e) { r = { ok: false, error: o.words(e) }; }
      if (r.ok) { if (r.toast) o.toast(r.toast); if (typeof r.seq === "number") await o.reached?.(r.seq); return { ok: true, ...(r.toast ? { toast: r.toast } : {}) }; }
      const error = r.error ?? "failed";
      o.toast(error, "error");
      return { ok: false, error };
    },
    message: async (text) => { await o.post("message", { text }); },
    setState: async (data) => { await o.post("state", { data }); },
    // The bridge lets only http(s) addresses get here; said again, for this is what leaves the app.
    openLink: async (url) => { if (/^https?:\/\//i.test(url)) await o.open(url); },
  };
}

/** One page in a web view and the phone's app, talking. */
export class PageLink {
  private bridge: Bridge;
  /** `at`: the address of the document the web view shows now. On Android a message comes with its sender's
   *  origin only, and a page in a sandbox has none; what the web view shows is known from its own events. */
  constructor(private o: { host: BridgeHost; inject(script: string): void; view(): string; at(): string }) { this.bridge = this.fresh(); }
  private fresh(): Bridge { return createBridge(this.o.host, (m) => this.o.inject(deliverScript(m)), { name: "uniqlaw-mobile", version: "1" }); }
  /** A page starts to load: it knows nothing of what the one before was told. */
  started(): void { this.bridge = this.fresh(); }
  /** What the document in the web view posted: heard only while that document is the app's own page. */
  heard(text: string): boolean {
    const from = this.o.at();
    if (!mayLoad(from, this.o.view()) || from.startsWith("about:")) return false;
    let message: unknown;
    try { message = JSON.parse(text); } catch { return false; }
    this.bridge.receive(message);
    return true;
  }
  /** The app's data is not what it was. */
  data(): void { this.bridge.dataChanged(); }
  /** Light became dark, or the other way. */
  theme(): void { this.bridge.contextChanged(); }
  get ready(): boolean { return this.bridge.ready; }
}
