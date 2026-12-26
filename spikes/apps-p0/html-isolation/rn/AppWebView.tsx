// The phone's half, as it would be written with react-native-webview 14 (already in apps/mobile). NOT RUN ON A
// DEVICE in this spike: what was measured is the same address, shim and bridge in Chrome as a top document
// (test/browser.test.ts) and in WebKitGTK (../desktop-webview). Still to check on a phone: that
// injectedJavaScriptBeforeContentLoaded runs before the page's module script on Android, and that iOS's WKWebView
// gives a document under `Content-Security-Policy: sandbox` no cookie and no storage (WebKitGTK does).
import React, { useMemo, useRef } from "react";
import { Linking } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { createBridge, WEBVIEW_SHIM, type Host, type Rpc } from "../host/bridge";

export function AppWebView({ url, host }: { url: string; host: Host }): React.JSX.Element {
  const web = useRef<WebView>(null);
  // The app's folder: the address up to its last slash. Nothing else is loaded in this view.
  const folder = url.slice(0, url.lastIndexOf("/") + 1);
  const bridge = useMemo(() => createBridge({ ...host, openLink: (to) => Linking.openURL(to) },
    (m: Rpc) => web.current?.injectJavaScript(`window.__uniqlawDeliver && window.__uniqlawDeliver(${JSON.stringify(m)}); true;`)), [host]);
  return (
    <WebView
      ref={web}
      source={{ uri: url }}
      // The ticket in the address is the right to read; this view has no use for the console's cookies.
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      incognito
      cacheEnabled={false}
      domStorageEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      originWhitelist={[new URL(url).origin]}
      injectedJavaScriptBeforeContentLoaded={`${WEBVIEW_SHIM}\ntrue;`}
      onMessage={(e: WebViewMessageEvent) => { try { bridge.receive(JSON.parse(e.nativeEvent.data)); } catch { /* not a bridge message */ } }}
      // A top document can take itself anywhere: only its own folder is let through, the rest goes nowhere.
      onShouldStartLoadWithRequest={(r) => r.url.startsWith(folder) || r.url === "about:blank"}
    />
  );
}
