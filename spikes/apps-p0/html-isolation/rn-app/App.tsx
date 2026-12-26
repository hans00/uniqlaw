// Runs by itself when opened: signs a web view in to the console stand-in (so the app's cookie store holds the
// console's cookies), then opens the sample HTML app in a row of ways and posts what each found to the collector
// on the computer. The three addresses are the computer's, reached through `adb reverse`.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { AppWebView } from "./AppWebView";
import { createBridge, WEBVIEW_SHIM, type Host, type Rpc } from "../host/bridge";

const SERVER = "http://127.0.0.1:18741", EXTERNAL = "http://127.0.0.1:18742", COLLECT = "http://127.0.0.1:18743";

type Stage =
  | { name: string; kind: "login" }
  /** `view`: "plain" is a web view with nothing set but the bridge; "sketch" is AppWebView. */
  | { name: string; kind: "app"; mode: "control" | "webview"; view: "plain" | "sketch"; incognito?: boolean; navigate?: boolean };

const STAGES: Stage[] = [
  { name: "login", kind: "login" },
  { name: "control", kind: "app", mode: "control", view: "plain" },
  { name: "sandbox-plain", kind: "app", mode: "webview", view: "plain", navigate: true },
  { name: "sandbox-sketch", kind: "app", mode: "webview", view: "sketch", navigate: true },
  { name: "sandbox-sketch-2", kind: "app", mode: "webview", view: "sketch" },
  { name: "sandbox-sketch-3", kind: "app", mode: "webview", view: "sketch" },
  { name: "control-again", kind: "app", mode: "control", view: "plain" },
  { name: "sandbox-incognito", kind: "app", mode: "webview", view: "sketch", incognito: true },
  { name: "control-after-incognito", kind: "app", mode: "control", view: "plain" },
];

const post = (path: string, body: unknown): Promise<unknown> => fetch(COLLECT + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);

function Run({ stage, done }: { stage: Extract<Stage, { kind: "app" }>; done: (line: string) => void }): React.JSX.Element | null {
  const [url, setUrl] = useState<string | null>(null);
  const web = useRef<WebView<object>>(null);
  const state = useRef({ report: null as unknown, actions: [] as unknown[], messages: [] as string[], refused: [] as string[], loads: [] as string[], errors: [] as string[], finished: false });
  const finish = (why: string): void => {
    const s = state.current;
    if (s.finished) return;
    s.finished = true;
    void post("/report", { stage: stage.name, why, report: s.report, actions: s.actions, messages: s.messages, refused: s.refused, loads: s.loads, errors: s.errors }).then(() => done(`${stage.name}: ${why}`));
  };
  const host = useMemo<Host>(() => ({
    context: () => ({ theme: "dark", locale: "zh-TW", platform: "mobile", displayMode: "fullscreen" }),
    async action(name, args) {
      if (name === "probe-config") return { content: [{ type: "text", text: "" }], structuredContent: { external: EXTERNAL, gentle: stage.mode === "control" } };
      if (name === "probe-report") {
        state.current.report = args;
        if (stage.navigate) {
          // The page, a top document here, tries to leave its folder; a moment for whatever happens to happen.
          setTimeout(() => web.current?.injectJavaScript("location.href = '/api/secret'; true;"), 300);
          setTimeout(() => finish("reported, then asked to navigate away"), 2500);
        } else setTimeout(() => finish("reported"), 300);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (name !== "toggle-light") throw new Error(`no action "${name}" in this app`);
      state.current.actions.push({ name, args });
      return { content: [{ type: "text", text: "" }], structuredContent: { state: "off" } };
    },
    async message(text) { state.current.messages.push(text); },
  }), [stage]);
  useEffect(() => {
    void post("/stage", { stage: stage.name });
    // The console's cookie is sent by hand: what is under test is the web view, not this request.
    fetch(`${SERVER}/api/apps/demo/open?mode=${stage.mode}`, { method: "POST", headers: { cookie: "uq_dev=secret" } })
      .then((r) => r.json()).then((o: { url: string }) => setUrl(SERVER + o.url), (e) => { state.current.errors.push(String(e)); finish("could not open"); });
    const t = setTimeout(() => finish("timeout"), 30_000);
    return () => clearTimeout(t);
  }, [stage]);
  const plain = useMemo(() => createBridge(host, (m: Rpc) => web.current?.injectJavaScript(`window.__uniqlawDeliver && window.__uniqlawDeliver(${JSON.stringify(m)}); true;`)), [host]);
  if (!url) return null;
  if (stage.view === "sketch") return <AppWebView url={url} host={host} webRef={web} onRefused={(u) => state.current.refused.push(u)} extra={stage.incognito ? { incognito: true } : undefined} />;
  return (
    <WebView<object>
      ref={web}
      source={{ uri: url }}
      injectedJavaScriptBeforeContentLoaded={`${WEBVIEW_SHIM}\ntrue;`}
      onMessage={(e) => { try { plain.receive(JSON.parse(e.nativeEvent.data)); } catch { /* not a bridge message */ } }}
      onLoadEnd={(e) => state.current.loads.push(e.nativeEvent.url)}
      onError={(e) => state.current.errors.push(e.nativeEvent.description)}
    />
  );
}

export function App(): React.JSX.Element {
  const [at, setAt] = useState(0);
  const [lines, setLines] = useState<string[]>([]);
  const stage = STAGES[at];
  const next = (line: string): void => { setLines((l) => [...l, line]); setAt((i) => i + 1); };
  useEffect(() => { if (!stage) void post("/done", {}); }, [stage]);
  return (
    <View style={{ flex: 1, paddingTop: 48, backgroundColor: "#12151c" }}>
      <ScrollView style={{ maxHeight: 220, padding: 8 }}>
        <Text style={{ color: "#fff" }}>{`UniQlaw spike probe · ${stage ? `${at + 1}/${STAGES.length} ${stage.name}` : "done"}`}</Text>
        {lines.map((l, i) => <Text key={i} style={{ color: "#a0a8b8" }}>{l}</Text>)}
      </ScrollView>
      <View style={{ flex: 1 }}>
        {stage?.kind === "login" && <WebView<object> key={stage.name} source={{ uri: `${SERVER}/login` }} onLoadEnd={(e) => { if (e.nativeEvent.url.endsWith("/blank")) { void post("/stage", { stage: "login" }); next("login: the web view has the console's cookies"); } }} onError={(e) => next(`login failed: ${e.nativeEvent.description}`)} />}
        {stage?.kind === "app" && <Run key={stage.name} stage={stage} done={next} />}
      </View>
    </View>
  );
}
