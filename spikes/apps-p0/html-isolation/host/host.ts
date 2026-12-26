// The console's stand-in: opens the app (a ticket), puts it in an iframe, runs the bridge over postMessage.
// ?mode= picks what is being measured; see server.ts.
import { createBridge, type Rpc } from "./bridge.ts";

const query = new URLSearchParams(location.search);
const mode = query.get("mode") ?? "sandboxed";
const state = { mode, report: null as unknown, actions: [] as unknown[], messages: [] as string[], errors: [] as string[], log: [] as Rpc[], srcdoc: "pending" };
(window as unknown as { __host: typeof state }).__host = state;

async function main(): Promise<void> {
  const opened = await fetch(`/api/apps/demo/open?mode=${mode}${query.get("cors") === "0" ? "&cors=0" : ""}`, { method: "POST" }).then((r) => r.json()) as { url: string; external: string };
  const frame = document.createElement("iframe");
  // Never allow-same-origin: with allow-scripts it would let the app take the sandbox off.
  if (mode !== "control" && mode !== "header-only") frame.setAttribute("sandbox", "allow-scripts");
  frame.src = opened.url;
  frame.style.cssText = "width:100%;height:480px;border:0";
  const bridge = createBridge({
    context: () => ({ theme: "dark", locale: "zh-TW", platform: "web", displayMode: "inline" }),
    async action(name, args) {
      if (name === "probe-config") return { content: [{ type: "text", text: "" }], structuredContent: { external: opened.external, gentle: mode === "control" } };
      if (name === "probe-report") { state.report = args; return { content: [{ type: "text", text: "ok" }] }; }
      // The host calls the daemon with its own cookie: the app never has it.
      const r = await fetch(`/api/apps/demo/actions/${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params: args }) });
      const body = await r.json() as { ok: boolean; error?: string; result?: Record<string, unknown> };
      if (!body.ok) throw new Error(body.error ?? "failed");
      state.actions.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify(body.result) }], structuredContent: body.result };
    },
    async message(text) {
      await fetch("/api/apps/demo/message", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      state.messages.push(text);
    },
    resize: (size) => { if (typeof size.height === "number") frame.style.height = `${size.height}px`; },
    // An opaque origin cannot be named: "*" is the only target that reaches it. Only this frame's window is listened to.
  }, (m) => frame.contentWindow?.postMessage(m, "*"));
  state.log = bridge.log;
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow) return;
    if ((e.data as Rpc)?.method === "notifications/message") state.errors.push(JSON.stringify((e.data as Rpc).params));
    bridge.receive(e.data);
  });
  document.body.append(frame);

  // §4.4's reason not to use srcdoc: it takes this page's CSP (script-src 'self'), so its inline script is refused.
  const inline = document.createElement("iframe");
  inline.setAttribute("sandbox", "allow-scripts");
  inline.srcdoc = "<script>parent.postMessage('srcdoc-ran', '*')</script>";
  inline.hidden = true;
  window.addEventListener("message", (e) => { if (e.source === inline.contentWindow && e.data === "srcdoc-ran") state.srcdoc = "ran"; });
  inline.addEventListener("load", () => setTimeout(() => { if (state.srcdoc === "pending") state.srcdoc = "blocked"; }, 300));
  document.body.append(inline);
}
main().catch((e) => state.errors.push(String(e)));
