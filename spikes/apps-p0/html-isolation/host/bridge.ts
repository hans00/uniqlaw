// The host's half of the MCP Apps bridge (JSON-RPC 2.0 over whatever carries messages to the view): the subset
// §4.4 lists. No import: the console (iframe + postMessage), the phone app (WebView) and the desktop app's webview
// would all use this one, each with its own `send`.

export type Rpc = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

export interface Host {
  /** theme, locale, platform …: ui/initialize's hostContext. */
  context(): Record<string, unknown>;
  /** A direct action of the app's manifest; an unknown name rejects. */
  action(name: string, args: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }>;
  /** ui/message: to the agent. */
  message(text: string): Promise<void>;
  openLink?(url: string): Promise<void>;
  resize?(size: { width?: number; height?: number }): void;
}

export const PROTOCOL = "2026-01-26";

export function createBridge(host: Host, send: (message: Rpc) => void): { receive(message: unknown): void; notify(method: string, params: Record<string, unknown>): void; log: Rpc[] } {
  const log: Rpc[] = [];
  const out = (m: Rpc): void => { log.push(m); send(m); };
  const answer = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
    try {
      let result: unknown;
      switch (method) {
        case "ui/initialize":
          result = { protocolVersion: PROTOCOL, hostInfo: { name: "uniqlaw", version: "0.0.0-spike" }, hostCapabilities: { serverTools: {}, message: { text: {} }, openLinks: {}, logging: {} }, hostContext: host.context() };
          break;
        case "tools/call":
          result = await host.action(String(params.name), (params.arguments ?? {}) as Record<string, unknown>);
          break;
        case "ui/message": {
          const content = Array.isArray(params.content) ? params.content as { type?: string; text?: string }[] : [];
          await host.message(content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"));
          result = {};
          break;
        }
        case "ui/open-link":
          if (!host.openLink) throw new Error("links cannot be opened here");
          await host.openLink(String(params.url));
          result = {};
          break;
        case "ping": result = {}; break;
        default: out({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }); return;
      }
      out({ jsonrpc: "2.0", id, result });
    } catch (e) {
      out({ jsonrpc: "2.0", id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } });
    }
  };
  return {
    log,
    receive(message) {
      if (typeof message !== "object" || message === null || (message as Rpc).jsonrpc !== "2.0") return;
      const m = message as Rpc;
      log.push(m);
      if (typeof m.method !== "string") return;                      // an answer to something we asked: nothing is asked yet
      if (m.id !== undefined) { void answer(m.id, m.method, m.params ?? {}); return; }
      if (m.method === "ui/notifications/size-changed") host.resize?.(m.params ?? {});
      if (m.method === "ui/notifications/initialized") {
        // Host to view: what the view was opened with, and a first result.
        out({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
        out({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "hello from the host" }] } });
      }
    },
    notify(method, params) { out({ jsonrpc: "2.0", method, params }); },
  };
}

/** For a view that is the top document of a WebView (React Native): the official App posts to window.parent, which
 *  there is the window itself. This is injected before the page's scripts: what the app posts goes to the native
 *  side, and what the native side delivers arrives as a message from "the parent". The app does not change. */
export const WEBVIEW_SHIM = `(() => {
  if (window.top !== window || !window.ReactNativeWebView) return;
  const native = window.ReactNativeWebView;
  window.postMessage = (message) => { native.postMessage(JSON.stringify(message)); };
  window.__uniqlawDeliver = (message) => { window.dispatchEvent(new MessageEvent("message", { data: message, source: window, origin: location.origin })); };
})();`;
