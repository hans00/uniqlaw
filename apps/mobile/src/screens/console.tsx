// The web console in the app, signed in as this phone: the agents' desktops, jobs, and everything else it has.
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Linking, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { ScreenProps } from "../app.tsx";
import { call } from "../api.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Button, Note, errorText } from "../ui.tsx";
import { t } from "../i18n.ts";

export function ConsoleScreen({ route }: ScreenProps<"Console">) {
  const { server, instance } = useSession();
  const c = useColors(), insets = useSafeAreaInsets();
  const web = useRef<WebView<object>>(null);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState("");
  const [back, setBack] = useState(false);
  // The console signs in with a cookie; the app's requests and the web view share theirs.
  const signIn = () => { setErr(""); void call(server, "/api/console/cookie", {}).then(() => setReady(true), (e) => setErr(errorText(e))); };
  useEffect(signIn, [server]);
  useFocusEffect(useCallback(() => {
    const s = BackHandler.addEventListener("hardwareBackPress", () => { if (!back) return false; web.current?.goBack(); return true; });
    return () => s.remove();
  }, [back]));
  if (err) return <View style={{ flex: 1, backgroundColor: c.bg, padding: 24, gap: 16, justifyContent: "center" }}><Note tone="danger">{err}</Note><Button title={t("Try again")} onPress={signIn} /></View>;
  if (!ready) return <ActivityIndicator style={{ flex: 1, backgroundColor: c.bg }} color={c.accent} />;
  const own = `${server.base}/`;
  return (
    <WebView<object> ref={web} source={{ uri: `${own}#${route.params.page}` }} style={{ flex: 1, backgroundColor: c.bg, marginBottom: insets.bottom }}
      sharedCookiesEnabled allowsBackForwardNavigationGestures onNavigationStateChange={(n) => setBack(n.canGoBack)}
      injectedJavaScriptBeforeContentLoaded={server.hub ? `try { localStorage.setItem("uq.instance", ${JSON.stringify(instance.id)}) } catch (e) {} true;` : "true;"}
      setSupportMultipleWindows={false} onShouldStartLoadWithRequest={(r) => {
        if (r.url.startsWith(own) || r.url.startsWith("about:")) return true;
        void Linking.openURL(r.url).catch(() => {});
        return false;
      }} />
  );
}
