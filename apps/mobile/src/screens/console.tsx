// The web console in the app, signed in as this phone: one desktop (`screen?…`), one page (jobs), or all of it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, Linking, View, useWindowDimensions } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { ScreenProps } from "../app.tsx";
import { call } from "../api.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Button, Note, errorText } from "../ui.tsx";
import { t } from "../i18n.ts";

export function ConsoleScreen({ navigation, route }: ScreenProps<"Console">) {
  const { server, instance } = useSession(), { page } = route.params;
  const desktop = page.startsWith("screen?"), { width, height } = useWindowDimensions(), headerHeight = useHeaderHeight();
  // A desktop gets the whole of a phone held sideways; the back gesture still leaves it.
  const wide = desktop && width > height;
  useLayoutEffect(() => { navigation.setOptions({ headerShown: !wide }); }, [navigation, wide]);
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
  // Read by the console before its own scripts run.
  const before = server.hub ? `try { localStorage.setItem("uq.instance", ${JSON.stringify(route.params.instance ?? instance.id)}) } catch (e) {} true;` : "true;";
  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={wide ? 0 : headerHeight} style={{ flex: 1, backgroundColor: c.bg }}>
    <WebView<object> ref={web} source={{ uri: `${own}?embed=${page === "sessions" ? "console" : "page"}#${page}` }} style={{ flex: 1, backgroundColor: c.bg, marginBottom: insets.bottom, marginLeft: insets.left, marginRight: insets.right, marginTop: wide ? insets.top : 0 }}
      sharedCookiesEnabled allowsBackForwardNavigationGestures onNavigationStateChange={(n) => setBack(n.canGoBack)}
      injectedJavaScriptBeforeContentLoaded={before}
      setSupportMultipleWindows={false} onShouldStartLoadWithRequest={(r) => {
        if (r.url.startsWith(own) || r.url.startsWith("about:")) return true;
        void Linking.openURL(r.url).catch(() => {});
        return false;
      }} />
    </KeyboardAvoidingView>
  );
}
