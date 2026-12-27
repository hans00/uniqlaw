import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, AppState, Linking, Pressable, View, useColorScheme } from "react-native";
import { DarkTheme, DefaultTheme, NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createNativeStackNavigator, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import Ionicons from "@expo/vector-icons/Ionicons";
import { link } from "../modules/link/index.ts";
import { call, instancesOf, onSignedOut, subscribe, type Identity, type Instance, type LiveEvent, type PhoneState, type Server } from "./api.ts";
import { AgentTitle } from "./agent-switcher.tsx";
import { canSwitch, identityOf } from "./agents.ts";
import { CopiedHint } from "./copied.tsx";
import { t } from "./i18n.ts";
import { SessionContext, forgetServer, loadServer, registerPhone, saveServer, setInFront, type Delivery, type Session } from "./session.ts";
import type { Theme } from "./shared.ts";
import { ThemeContext, colorsOf, useColors } from "./theme.ts";
import { Button, Note, errorText } from "./ui.tsx";
import { ChatScreen } from "./screens/chat.tsx";
import { ConsoleScreen } from "./screens/console.tsx";
import { AppScreen } from "./screens/app.tsx";
import { DesktopsScreen } from "./screens/desktops.tsx";
import { HomeScreen } from "./screens/home.tsx";
import { PairScreen } from "./screens/pair.tsx";
import { SettingsScreen, askNotifications } from "./screens/settings.tsx";

export type Screens = { Home: undefined; Chat: { instance: string; session: string; title: string }; Settings: undefined; Desktops: undefined; Console: { page: string; title: string; /** Default: the picked one. */ instance?: string };
  /** An app made of components, drawn by the phone itself. */
  App: { instance: string; id: string; title: string } };
export type ScreenProps<K extends keyof Screens> = NativeStackScreenProps<Screens, K>;
const Stack = createNativeStackNavigator<Screens>();
const nav = createNavigationContainerRef<Screens>();

export function App() {
  const [server, setServer] = useState<Server | null>();
  const [notice, setNotice] = useState("");
  const [theme, setTheme] = useState<Partial<Theme>>();
  const dark = useColorScheme() === "dark";
  const colors = useMemo(() => colorsOf(theme, dark), [theme, dark]);
  useEffect(() => { void loadServer().then(setServer); }, []);
  useEffect(() => onSignedOut(() => { void forgetServer(); setServer(null); setNotice(t("This phone was removed on the server. Pair it again to go on.")); }), []);
  const paired = (s: Server) => { setNotice(""); setServer(s); void saveServer(s).catch((e) => console.warn("save:", String(e))); };
  return (
    <SafeAreaProvider>
      <ThemeContext.Provider value={colors}>
        <StatusBar style={colors.dark ? "light" : "dark"} />
        {server === undefined ? <View style={{ flex: 1, backgroundColor: colors.bg }} />
          : server ? <SignedIn key={server.device.id} server={server} onTheme={setTheme} onOut={() => { void forgetServer(); setServer(null); }} />
          : <PairScreen {...(notice ? { notice } : {})} onPaired={paired} />}
        <CopiedHint />
      </ThemeContext.Provider>
    </SafeAreaProvider>
  );
}

/** uniqlaw://chat?instance=…&session=…, from a notification. */
function chatOf(url?: string | null): { instance: string; session: string } | undefined {
  const m = url?.match(/^uniqlaw:\/\/chat\/?\?(.*)$/);
  if (!m) return undefined;
  const q = new Map(m[1]!.split("&").map((p) => p.split("=").map((x) => decodeURIComponent(x.replace(/\+/g, " "))) as [string, string]));
  const instance = q.get("instance"), session = q.get("session");
  return instance && session ? { instance, session } : undefined;
}

function SignedIn({ server, onTheme, onOut }: { server: Server; onTheme: (t: Partial<Theme> | undefined) => void; onOut: () => void }) {
  const colors = useColors();
  const [instances, setInstances] = useState<Instance[]>([]);
  const [picked, setPicked] = useState("");
  const [phones, setPhones] = useState<Record<string, PhoneState & { via: Delivery }>>({});
  const [identities, setIdentities] = useState<Record<string, Identity>>({});
  const [live, setLive] = useState(false);
  const [err, setErr] = useState("");
  const [active, setActive] = useState(AppState.currentState !== "background");
  const listeners = useRef(new Set<(ev: LiveEvent) => void>());
  const instance = instances.find((i) => i.id === picked) ?? instances.find((i) => i.online) ?? instances[0];

  const whoIs = useCallback((i: Instance) => call<{ identity: Identity }>(server, `${i.prefix}/api/identity`)
    .then((r) => setIdentities((m) => (JSON.stringify(m[i.id]) === JSON.stringify(r.identity) ? m : { ...m, [i.id]: r.identity })), () => {}), [server]);
  const refresh = useCallback(async () => {
    try {
      const l = await instancesOf(server);
      setInstances(l); setErr(l.length ? "" : t("This hub manages no instance yet."));
      // Who the others are, for the list under the title; the one on screen is asked below.
      if (canSwitch(l)) for (const i of l) if (i.online) void whoIs(i);
      setPhones(await registerPhone(server, l));
    } catch (e) { setErr(errorText(e)); }
  }, [server, whoIs]);
  useEffect(() => { void refresh().then(() => { if (link) void askNotifications().catch(() => false); }); }, [refresh]);
  useEffect(() => {
    const s = AppState.addEventListener("change", (v) => { if (v === "active") { setActive(true); setInFront(true); void refresh(); } else if (v === "background") { setActive(false); setInFront(false); } });
    return () => s.remove();
  }, [refresh]);

  // Live while on screen; in the background the notifications take over (modules/link).
  useEffect(() => {
    if (!instance || !active) return;
    setLive(false);
    return subscribe(server, instance, (ev) => { for (const l of [...listeners.current]) l(ev); }, setLive);
  }, [server, instance?.id, active]);
  useEffect(() => {
    if (!instance) return;
    void whoIs(instance);
    void call<{ theme?: Theme }>(server, `${instance.prefix}/api/console/me`).then((r) => onTheme(r.theme)).catch(() => {});
  }, [server, instance?.id, live]);

  // A tapped notification, once there is a screen to show it on.
  const wanted = useRef<{ instance: string; session: string }>(undefined);
  const go = useCallback(() => {
    const w = wanted.current;
    if (!w || !nav.isReady()) return;
    wanted.current = undefined;
    setPicked(w.instance);
    nav.navigate("Chat", { ...w, title: "" });
  }, []);
  useEffect(() => {
    const take = (url?: string | null) => { const w = chatOf(url); if (w) { wanted.current = w; go(); } };
    void Linking.getInitialURL().then((u) => take(u));
    const s = Linking.addEventListener("url", (e) => take(e.url));
    return () => s.remove();
  }, [go]);

  const onEvent = useCallback((fn: (ev: LiveEvent) => void) => { listeners.current.add(fn); return () => { listeners.current.delete(fn); }; }, []);
  const signOut = useCallback(async () => {
    await Promise.all(instances.filter((i) => i.online).map((i) => call(server, `${i.prefix}/api/phone`, {}, "DELETE").catch(() => {})));
    await call(server, "/api/console/logout", {}).catch(() => {});
    onOut();
  }, [server, instances, onOut]);

  if (!instance) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, justifyContent: "center", padding: 24, gap: 16 }}>
        {err ? <><Note tone="danger">{err}</Note><Note>{server.base}</Note><Button title={t("Try again")} kind="primary" onPress={() => { setErr(""); void refresh(); }} /><Button title={t("Disconnect this phone")} kind="danger" onPress={() => void signOut()} /></>
          : <ActivityIndicator color={colors.accent} />}
      </View>
    );
  }
  const phone = phones[instance.id];
  const who = identityOf(instance, identities);
  const value: Session = { server, instances, instance, pick: setPicked, identity: who, identities, phones, live, onEvent, refresh, signOut, ...(phone ? { phone } : {}) };
  const base = colors.dark ? DarkTheme : DefaultTheme;
  return (
    <SessionContext.Provider value={value}>
      <NavigationContainer ref={nav} onReady={go} theme={{ ...base, colors: { ...base.colors, primary: colors.accent, background: colors.bg, card: colors.card, text: colors.fg, border: colors.line } }}>
        <Stack.Navigator>
          <Stack.Screen name="Home" component={HomeScreen} options={({ navigation }) => ({
            headerTitle: () => <AgentTitle />,
            headerRight: () => <Pressable accessibilityRole="button" accessibilityLabel={t("Settings")} hitSlop={12} onPress={() => navigation.navigate("Settings")} style={{ padding: 6 }}><Ionicons name="settings-outline" size={22} color={colors.fg} /></Pressable>,
          })} />
          <Stack.Screen name="Chat" component={ChatScreen} getId={({ params }) => `${params.instance}\n${params.session}`} />
          <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: t("Settings") }} />
          <Stack.Screen name="Desktops" component={DesktopsScreen} options={{ title: t("Agents' desktops") }} />
          <Stack.Screen name="Console" component={ConsoleScreen} options={({ route }) => ({ title: route.params.title })} />
          <Stack.Screen name="App" component={AppScreen} getId={({ params }) => `${params.instance}\n${params.id}`} options={({ route }) => ({ title: route.params.title })} />
        </Stack.Navigator>
      </NavigationContainer>
    </SessionContext.Provider>
  );
}
