// An app made of a page of its own (docs/design/apps.md §4.4), in a web view. The page comes from the daemon with a
// policy that lets it reach its own folder only, and without anything that says who the owner is; here it is the
// top document, so this side also refuses every address outside that folder, keeps nothing of it on the phone, and
// answers what it asks over the bridge (app-web.ts).
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { WebView } from "react-native-webview";
import { PAGE_SHIM, PageLink, mayLoad, ticketGone, type BridgeHost } from "./app-web.ts";
import { t } from "./i18n.ts";
import { useColors } from "./theme.ts";
import { Button, Note } from "./ui.tsx";

export interface AppPage { /** Load the page again. */ reload(): void; /** The app's data changed. */ data(): void }

interface Props {
  /** The page's address, with this screen's ticket; undefined while the daemon has not given one. */
  view: string | undefined;
  host: BridgeHost;
  dark: boolean;
  /** The ticket is no longer good: ask the daemon for another. */
  onExpired(): void;
  insets: { bottom: number; left: number; right: number };
}

export const AppWebView = forwardRef<AppPage, Props>(function AppWebView({ view, host, dark, onExpired, insets }, ref) {
  const c = useColors();
  const web = useRef<WebView<object>>(null);
  const at = useRef({ view, host });
  at.current = { view, host };
  // The address of the document the web view shows, as its own events say.
  const shows = useRef("");
  const link = useMemo(() => new PageLink({ host: { context: () => at.current.host.context(), data: () => at.current.host.data(), action: (n, a) => at.current.host.action(n, a), message: (x) => at.current.host.message(x), setState: (d) => at.current.host.setState(d), openLink: (u) => at.current.host.openLink?.(u) },
    inject: (script) => web.current?.injectJavaScript(script), view: () => at.current.view ?? "", at: () => shows.current }), []);
  const [failed, setFailed] = useState<string>();
  const [loading, setLoading] = useState(true);
  // A ticket that is refused is asked for again once; a second refusal in a row is said in words.
  const asked = useRef(0);
  useImperativeHandle(ref, () => ({ reload: () => { setFailed(undefined); web.current?.reload(); }, data: () => link.data() }), [link]);
  useEffect(() => { link.theme(); }, [link, dark]);
  useEffect(() => { setFailed(undefined); }, [view]);

  if (!view) return <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: c.bg }}><ActivityIndicator color={c.accent} /></View>;
  const again = () => { setFailed(undefined); asked.current = 0; onExpired(); };
  return (
    <View style={{ flex: 1, backgroundColor: c.bg, marginBottom: insets.bottom, marginLeft: insets.left, marginRight: insets.right }}>
      <WebView<object> ref={web} source={{ uri: view }} style={{ flex: 1, backgroundColor: c.bg }}
        // Nothing of the page stays on the phone, and it shares nothing with the console's page or another app.
        // Not `incognito`: on Android it clears the cookies of the whole phone app.
        sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} cacheEnabled={false} domStorageEnabled={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false} javaScriptCanOpenWindowsAutomatically={false} geolocationEnabled={false}
        originWhitelist={["http://*", "https://*"]}
        injectedJavaScriptBeforeContentLoaded={PAGE_SHIM} injectedJavaScriptForMainFrameOnly
        onMessage={(e) => { link.heard(e.nativeEvent.data); }}
        // The page is the top document: it goes nowhere but its own folder. Links are opened by ui/open-link only.
        onShouldStartLoadWithRequest={(r) => mayLoad(r.url, view)}
        onLoadStart={(e) => { shows.current = e.nativeEvent.url; link.started(); setLoading(true); }}
        onNavigationStateChange={(n) => { shows.current = n.url; }}
        onLoadEnd={() => setLoading(false)}
        onLoad={() => { asked.current = 0; }}
        onHttpError={(e) => {
          if (!mayLoad(e.nativeEvent.url, view)) return;
          if (ticketGone(e.nativeEvent.statusCode) && asked.current++ < 1) { onExpired(); return; }
          setFailed(ticketGone(e.nativeEvent.statusCode) ? t("The app's page is no longer open to this screen.") : t("The app's page could not be loaded ({why}).", { why: `HTTP ${e.nativeEvent.statusCode}` }));
        }}
        onError={(e) => setFailed(t("The app's page could not be loaded ({why}).", { why: e.nativeEvent.description || String(e.nativeEvent.code) }))}
        // The web view's own page for an error says nothing useful; ours is below.
        renderError={() => <View style={{ flex: 1, backgroundColor: c.bg }} />}
      />
      {loading && !failed ? <View pointerEvents="none" style={{ position: "absolute", top: 12, left: 0, right: 0, alignItems: "center" }}><ActivityIndicator color={c.accent} /></View> : null}
      {failed ? (
        <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, padding: 24, gap: 16, alignItems: "center", justifyContent: "center", backgroundColor: c.bg }}>
          <Note tone="danger">{failed}</Note>
          <Button title={t("Open it again")} onPress={again} />
        </View>) : null}
    </View>
  );
});
