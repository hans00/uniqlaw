// The phone's half, with react-native-webview 14 (already in apps/mobile). Run on a Pixel 7 Pro (Android 17,
// Vanadium WebView 158) by the test app here (App.tsx); not run on iOS.
import React, { useMemo, useRef } from "react";
import { Linking } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewProps } from "react-native-webview";
import { createBridge, WEBVIEW_SHIM, type Host, type Rpc } from "../host/bridge";

export interface AppWebViewProps {
  url: string;
  host: Host;
  /** Told each address the page tried to go to and was refused. */
  onRefused?: (url: string) => void;
  /** The view itself, for the test to run a script in the page. */
  webRef?: React.RefObject<WebView<object> | null>;
  /** Only for the test: props to try on top of these. */
  extra?: Partial<WebViewProps>;
}

export function AppWebView({ url, host, onRefused, webRef, extra }: AppWebViewProps): React.JSX.Element {
  const own = useRef<WebView<object>>(null);
  const web = webRef ?? own;
  // The app's folder: the address up to its last slash. Nothing else is loaded in this view.
  const folder = url.slice(0, url.lastIndexOf("/") + 1);
  const bridge = useMemo(() => createBridge({ ...host, openLink: (to) => Linking.openURL(to) },
    (m: Rpc) => web.current?.injectJavaScript(`window.__uniqlawDeliver && window.__uniqlawDeliver(${JSON.stringify(m)}); true;`)), [host, web]);
  return (
    <WebView<object>
      ref={web}
      source={{ uri: url }}
      // The ticket in the address is the right to read; this view has no use for the console's cookies.
      // NOT `incognito`: on Android it calls CookieManager.removeAllCookies(), which signs the console's own
      // web view out (the cookie store is one per app).
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      cacheEnabled={false}
      domStorageEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      originWhitelist={["http://*", "https://*"]}
      injectedJavaScriptBeforeContentLoaded={`${WEBVIEW_SHIM}\ntrue;`}
      onMessage={(e: WebViewMessageEvent) => { try { bridge.receive(JSON.parse(e.nativeEvent.data)); } catch { /* not a bridge message */ } }}
      // A top document can take itself anywhere: only its own folder is let through, the rest goes nowhere.
      onShouldStartLoadWithRequest={(r) => { const ok = r.url.startsWith(folder) || r.url === "about:blank"; if (!ok) onRefused?.(r.url); return ok; }}
      {...extra}
    />
  );
}
