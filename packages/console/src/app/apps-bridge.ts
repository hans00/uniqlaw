// The host's half of the bridge an HTML app talks over (docs/design/apps.md §4.4): MCP Apps' JSON-RPC, the part an
// app made here needs. No import, so the console (an iframe and postMessage), the phone app (a WebView) and the
// desktop app (a webview window, lines on a pipe) share it, each with its own `send`.
//
//   the page asks                    the host does
//   ui/initialize                    answers with the theme, the language, the platform and the app's data
//   tools/call {name, arguments}     runs that action of the app's manifest (in the daemon); another name is an error
//   ui/message                       hands the text to the app's agent, as data
//   ui/open-link                     opens an http(s) address outside the app
//   ui/set-view-state {state}        keeps it as the app's data
//   ui/notifications/size-changed    makes the frame as high as the page
//
//   the host tells                   when
//   ui/notifications/tool-result     once the page is ready, and whenever the data changed: structuredContent.data
//   ui/notifications/host-context-changed   the data (viewState) or the theme changed

export type Rpc = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };
export type BridgeJson = null | boolean | number | string | BridgeJson[] | { [key: string]: BridgeJson };

export interface BridgeHost {
  /** What the page may know of where it is shown. */
  context(): { theme: "light" | "dark"; locale: string; platform: "web" | "desktop" | "mobile"; timeZone?: string; width?: number; maxHeight?: number };
  /** The app's data model as it is now. */
  data(): BridgeJson;
  /** Run an action of the app's manifest. */
  action(name: string, args: Record<string, unknown>): Promise<{ ok: true; toast?: string } | { ok: false; error: string }>;
  /** The page's words for the app's agent. */
  message(text: string): Promise<void>;
  /** Keep the page's state as the app's data. */
  setState(data: BridgeJson): Promise<void>;
  /** Open an address outside the app; only http(s) ones get here. */
  openLink?(url: string): Promise<void> | void;
  /** The page's own size, for a frame that follows it. */
  resize?(size: { width?: number; height?: number }): void;
}

export const BRIDGE_PROTOCOL = "2026-01-26";
/** The longest text of one ui/message, and the most a page may ask in a row without an answer. */
export const BRIDGE_MESSAGE_MAX = 20_000;
/** How much state a page may keep (the size of an app's data model, which the daemon checks again). */
export const BRIDGE_STATE_MAX = 1_000_000;
const PENDING_MAX = 32;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (t: string) => [{ type: "text", text: t }];

export interface Bridge {
  /** A message from the page (already known to be from it). Anything that is not JSON-RPC is ignored. */
  receive(message: unknown): void;
  /** The app's data changed: tell the page, if it is ready. */
  dataChanged(): void;
  /** The theme or the size changed. */
  contextChanged(): void;
  /** Whether the page said it is ready. */
  readonly ready: boolean;
}

export function createBridge(host: BridgeHost, send: (message: Rpc) => void, hostInfo: { name: string; version: string } = { name: "uniqlaw", version: "1" }): Bridge {
  let ready = false, pending = 0;
  const context = (): Record<string, unknown> => {
    const c = host.context(), data = host.data();
    return { theme: c.theme, locale: c.locale, platform: c.platform, displayMode: "inline", availableDisplayModes: ["inline"], ...(c.timeZone ? { timeZone: c.timeZone } : {}),
      ...(c.width ? { containerDimensions: { width: c.width, ...(c.maxHeight ? { maxHeight: c.maxHeight } : {}) } } : {}), viewState: isObj(data) ? data : null };
  };
  const result = (toastText?: string): Record<string, unknown> => ({ content: text(toastText ?? "ok"), structuredContent: { data: host.data() } });
  const answer = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
    const fail = (code: number, message: string): void => send({ jsonrpc: "2.0", id, error: { code, message } });
    if (pending >= PENDING_MAX) { fail(-32000, "too many requests at once"); return; }
    pending++;
    try {
      let out: unknown;
      switch (method) {
        case "ui/initialize":
          ready = false; // a page that loaded again starts over
          out = { protocolVersion: BRIDGE_PROTOCOL, hostInfo, hostCapabilities: { serverTools: {}, message: { text: {} }, openLinks: {}, viewState: { maxBytes: BRIDGE_STATE_MAX }, logging: {} }, hostContext: context() };
          break;
        case "tools/call": {
          if (typeof params.name !== "string") { fail(-32602, "name is required"); return; }
          const r = await host.action(params.name, isObj(params.arguments) ? params.arguments : {});
          // A failed action is a result the page reads, not a broken call.
          out = r.ok ? result(r.toast) : { content: text(r.error), isError: true };
          break;
        }
        case "ui/message": {
          const parts = Array.isArray(params.content) ? params.content : [];
          const said = parts.filter((c): c is { type: "text"; text: string } => isObj(c) && c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n").trim().slice(0, BRIDGE_MESSAGE_MAX);
          if (!said) { fail(-32602, "a text is required"); return; }
          await host.message(said);
          out = {};
          break;
        }
        case "ui/open-link": {
          const url = typeof params.url === "string" ? params.url : "";
          if (!host.openLink || !/^https?:\/\//i.test(url)) { out = { isError: true }; break; }
          await host.openLink(url);
          out = {};
          break;
        }
        case "ui/set-view-state":
          if (!("state" in params) || (params.state !== null && !isObj(params.state))) { fail(-32602, "state must be an object or null"); return; }
          await host.setState((params.state ?? {}) as BridgeJson);
          out = {};
          break;
        case "ui/request-display-mode": out = { mode: "inline" }; break;
        case "ui/update-model-context": case "ping": out = {}; break;
        default: fail(-32601, `Method not found: ${method}`); return;
      }
      send({ jsonrpc: "2.0", id, result: out });
    } catch (e) {
      fail(-32000, e instanceof Error ? e.message : String(e));
    } finally { pending--; }
  };
  return {
    get ready() { return ready; },
    receive(message) {
      if (!isObj(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
      const m = message as Rpc & { method: string };
      const params = isObj(m.params) ? m.params : {};
      if (typeof m.id === "number" || typeof m.id === "string") { void answer(m.id, m.method, params); return; }
      if (m.method === "ui/notifications/size-changed") { host.resize?.({ ...(typeof params.width === "number" ? { width: params.width } : {}), ...(typeof params.height === "number" ? { height: params.height } : {}) }); return; }
      if (m.method === "ui/notifications/initialized") {
        ready = true;
        send({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
        send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result() });
      }
    },
    dataChanged() {
      if (!ready) return;
      send({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { viewState: context().viewState } });
      send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result() });
    },
    contextChanged() { if (ready) send({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: context() }); },
  };
}

/** Whether a page may go to this address: only inside its own folder. For the ends where the page is the top
 *  document (a phone's WebView, the desktop's webview window) and could take itself anywhere. */
export function insideFolder(url: string, folder: string): boolean {
  if (url === "about:blank" || url === "about:srcdoc") return true;
  if (!folder.endsWith("/") || !url.startsWith(folder)) return false;
  const rest = url.slice(folder.length).split(/[?#]/)[0]!;
  // No way up and out, however it is written.
  let path: string;
  try { path = decodeURIComponent(rest); } catch { return false; }
  return !path.split(/[\\/]/).some((p) => p === "..") && !/%2f|%5c/i.test(rest);
}
/** The folder of a view address: up to its last slash. */
export const folderOf = (url: string): string => url.slice(0, url.split(/[?#]/)[0]!.lastIndexOf("/") + 1);

/** Where a page that is the top document of a WebView hands its messages: the phone app's WebView, or the desktop
 *  app's webview window. In a browser's own tab neither is there, and nothing is sent. */
export const NATIVE_OUT = "(window.ReactNativeWebView ? window.ReactNativeWebView.postMessage(text) : window.ipc && window.ipc.postMessage(text))";

/** For a page that is the top document of a WebView: the official App posts to `window.parent`, which there is the
 *  window itself. Run before the page's own scripts: what the page posts goes to the native side through `out`
 *  (an expression that takes a string), and what the native side delivers arrives as a message from the parent. */
export const topDocumentShim = (out: string): string => `(() => {
  if (window.top !== window || window.__uniqlawDeliver) return;
  const post = (text) => { ${out}; };
  window.postMessage = (message) => { try { post(JSON.stringify(message)); } catch (e) {} };
  window.__uniqlawDeliver = (message) => { window.dispatchEvent(new MessageEvent("message", { data: message, source: window, origin: location.origin })); };
})();`;
