// One app, drawn by the phone itself (docs/design/apps.md §5.4): its title bar, its components (app-render.tsx) or,
// for an app made of a page of its own, that page in a web view (app-webview.tsx), what an action said, and the
// way to the chat where the agent answers. As the console's page (pages/apps.tsx):
// the daemon is told while the screen shows the app, the app's events change it in place, and an input that was
// not accepted goes back to what it was.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState as PhoneState, KeyboardAvoidingView, Linking, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { File } from "expo-file-system";
import Ionicons from "@expo/vector-icons/Ionicons";
import type { ScreenProps } from "../app.tsx";
import { ApiError, call } from "../api.ts";
import { fetched, ownColors, uploadPath } from "../app-logic.ts";
import { AppSurface, type AppHost } from "../app-render.tsx";
import { pageHost, viewAddress, type AppView } from "../app-web.ts";
import { AppWebView, type AppPage } from "../app-webview.tsx";
import { appPage } from "../apps.ts";
import { locale, t } from "../i18n.ts";
import { useSession } from "../session.ts";
import { AppState, OSM_CREDIT, OSM_TILES, renewEvery, type AppDoc, type AppEvent, type Json, type RunResult } from "../shared.ts";
import { ThemeContext, useColors } from "../theme.ts";
import { Button, Note, errorText } from "../ui.tsx";

interface Toast { id: number; text: string; tone: "info" | "error" }
let toastId = 0;
const gone404 = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

export function AppScreen({ navigation, route }: ScreenProps<"App">) {
  const session = useSession(), { server, identity, live, onEvent, pick } = session, { id } = route.params;
  // The instance the app was opened in, whichever one is picked now (a notification may have changed it): coming
  // back picks it again, which brings its events.
  const instance = session.instances.find((i) => i.id === route.params.instance) ?? session.instance;
  useFocusEffect(useCallback(() => { pick(instance.id); }, [instance.id, pick]));
  const c = useColors(), insets = useSafeAreaInsets(), headerHeight = useHeaderHeight();
  const base = `${instance.prefix}/api/apps/${encodeURIComponent(id)}`;
  const [state, setState] = useState<AppState | null>(null);
  const [, setTick] = useState(0);
  const [err, setErr] = useState("");
  const [gone, setGone] = useState(false);
  const [menu, setMenu] = useState(false);
  const [telling, setTelling] = useState<string>();
  const [sending, setSending] = useState(false);
  const [running, setRunning] = useState(0);
  const [asked, setAsked] = useState<string>();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [held, setHeld] = useState(false);
  const [pulling, setPulling] = useState(false);
  const ref = useRef<AppState | null>(null);
  // An app made of a page: where the page is for this screen (the daemon's ticket is in it), and the page itself.
  const [view, setView] = useState<string>();
  const [reopen, setReopen] = useState(0);
  const page = useRef<AppPage>(null);
  // The ticket this screen had: given back after the phone's app was away, so the page it shows stays good.
  const ticket = useRef<string | undefined>(undefined);
  const redraw = () => setTick((x) => x + 1);
  const toast = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const mine = ++toastId;
    setToasts((l) => [...l.slice(-3), { id: mine, text, tone }]);
    setTimeout(() => setToasts((l) => l.filter((x) => x.id !== mine)), tone === "error" ? 7000 : 3500);
  }, []);
  const take = useCallback((doc: AppDoc) => { if (ref.current) ref.current.load(doc); else { ref.current = new AppState(doc); setState(ref.current); } setErr(""); redraw(); page.current?.data(); }, []);
  const fetchApp = useCallback(() => call<{ app: AppDoc }>(server, base).then((r) => take(r.app), (e) => { if (gone404(e)) setGone(true); else setErr(errorText(e)); }), [server, base, take]);
  // The app as it is now and, for one made of a page, the page loaded again.
  const refresh = useCallback(() => fetchApp().then(() => page.current?.reload()), [fetchApp]);

  // In front: this screen is the one shown, and the phone's app is the one in use.
  const focused = useIsFocused();
  const [active, setActive] = useState(PhoneState.currentState === "active");
  useEffect(() => { const s = PhoneState.addEventListener("change", (v) => setActive(v === "active")); return () => s.remove(); }, []);
  const shown = focused && active;

  // The daemon runs the app's sources while a screen says it shows it: said again before the time is up, and taken
  // back when the screen is left or the phone's app goes to the background.
  useEffect(() => {
    if (!shown) return;
    let sub: string | undefined, timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const open = async () => {
      if (stopped) return;
      try {
        const r = await call<{ sub: string; ttlMs: number; app: AppDoc; view?: AppView }>(server, `${base}/open`, sub ? { sub } : ticket.current ? { ticket: ticket.current } : {});
        if (stopped) { void call(server, `${base}/close`, { sub: r.sub }).catch(() => {}); return; }
        sub = r.sub;
        // The page's files are served to this open only: a new open, a new address, and the page loads from it.
        ticket.current = r.view?.ticket;
        if (r.view) setView(viewAddress(server.base, instance.prefix, r.view.url));
        // The answer is the app as it is now: catches up with anything the event stream missed.
        if (!ref.current || r.app.seq !== ref.current.doc.seq || r.app.rev !== ref.current.doc.rev) take(r.app);
        timer = setTimeout(() => void open(), renewEvery(r.ttlMs));
      } catch (e) {
        if (stopped) return;
        if (gone404(e)) { setGone(true); return; }
        setErr(errorText(e));
        timer = setTimeout(() => void open(), 5000);
      }
    };
    void open();
    return () => { stopped = true; clearTimeout(timer); if (sub) void call(server, `${base}/close`, { sub }).catch(() => {}); };
  }, [shown, server, base, instance.prefix, take, reopen]);

  const chat = useCallback((to?: string) => {
    const doc = ref.current?.doc;
    if (!doc) return;
    setAsked(undefined);
    navigation.navigate("Chat", { instance: instance.id, session: to ?? doc.session, title: doc.name });
  }, [navigation, instance.id]);

  useEffect(() => onEvent((ev) => {
    const s = ref.current;
    if (ev.type === "app" && ev.app === id) {
      if (ev.op === "action") { setRunning((n) => (ev.state === "start" ? n + 1 : Math.max(0, n - 1))); return; }
      if (!s) return;
      const r = s.apply(ev as unknown as AppEvent);
      if (r === "data") { redraw(); page.current?.data(); } else if (r === "reload") void refresh(); else if (r === "removed") setGone(true);
    }
    // The agent asks something about this app (a permission, a choice): show where it can be answered.
    if (s && ev.type === "console" && ev.op === "choice" && ev.channelKey === s.doc.session) setAsked(s.doc.session);
  }), [onEvent, id, refresh]);
  // The stream came back: what it missed is not coming again.
  useEffect(() => { if (live && ref.current) { setRunning(0); void fetchApp(); } }, [live, fetchApp]);

  const host = useMemo<AppHost | null>(() => state && {
    state, shown,
    write: (node, prop, value) => { const at = state.write(node, prop, value); redraw(); return at; },
    source: (kind, url, tick) => fetched(kind, url, { base: server.base, prefix: instance.prefix, app: id, token: server.token, ...(tick ? { tick } : {}) }),
    upload: async (uri, name) => {
      const r = await new File(uri).upload(`${server.base}${uploadPath(instance.prefix, id, name)}`, { httpMethod: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" } });
      const b = JSON.parse(r.body || "{}") as { ok?: boolean; file?: Json; error?: string };
      if (r.status !== 200 || !b.ok || b.file === undefined) throw new Error(b.error ?? `HTTP ${r.status}`);
      return b.file;
    },
    toast,
    hold: setHeld,
    tiles: state.doc.tiles ?? { url: OSM_TILES, credit: OSM_CREDIT },
    act: async (node, action, more, o) => {
      const req = state.request(node, action, more);
      if (!req) return false;
      if ("openUrl" in req) { void Linking.openURL(req.openUrl).catch((e) => toast(errorText(e), "error")); return true; }
      if ("local" in req) { redraw(); return true; }
      let r: RunResult;
      try { r = await call<RunResult>(server, `${base}/actions/${encodeURIComponent(req.name)}`, { params: req.params }); }
      catch (e) { r = { ok: false, error: errorText(e) }; }
      if (r.ok) {
        if (r.toast) toast(r.toast);
        if (o?.revert !== undefined) state.sent(o.revert);
        // The agent's reply, and what it asks, are in its chat: the app's own, or the one the action names.
        // (also when a script handed the agent a prompt: the answer then names the session).
        if (req.agent || r.session) chat(r.session);
        return true;
      }
      if (o?.revert !== undefined) { state.revert(o.revert); redraw(); }
      toast(r.error, "error");
      return false;
    },
  }, [state, shown, server, instance.prefix, id, base, toast, chat]);

  const doc = state?.doc, name = doc?.name ?? route.params.title;
  // The app's own colour is the accent of everything drawn inside it.
  const inApp = useMemo(() => ownColors(c, doc?.accent), [c, doc?.accent]);
  // An app made of a page of its own: what the page asks for over the bridge.
  const html = doc?.tier === "html";
  const dark = useRef(c.dark);
  dark.current = c.dark;
  const web = useMemo(() => pageHost({
    post: (path, body) => call(server, `${base}/${path}`, body),
    data: () => ref.current?.doc.data ?? null,
    reached: (seq) => ref.current?.reached(seq) ?? Promise.resolve(),
    dark: () => dark.current,
    locale,
    open: (url) => Linking.openURL(url),
    toast,
    words: errorText,
  }), [server, base, toast]);
  useLayoutEffect(() => {
    const icon = (glyph: keyof typeof Ionicons.glyphMap, label: string, onPress: () => void, dot = false) => (
      <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={onPress} style={{ padding: 6 }}>
        <Ionicons name={glyph} size={22} color={c.fg} />{dot ? <View style={[s.dot, { backgroundColor: c.accent }]} /> : null}</Pressable>);
    navigation.setOptions({ title: name, headerRight: () => (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {running > 0 ? <ActivityIndicator accessibilityLabel={t("running")} size="small" color={c.accent} /> : null}
        {icon("refresh", t("Refresh"), () => void refresh())}
        {doc ? icon("chatbubble-ellipses-outline", t("{name}'s replies", { name: identity.name }), () => chat(), !!asked) : null}
        {doc ? icon("ellipsis-horizontal", t("More"), () => setMenu(true)) : null}
      </View>) });
  }, [navigation, name, c.fg, c.accent, running, !!doc, asked, identity.name, refresh, chat]);

  if (gone) return <View style={[s.center, { backgroundColor: c.bg }]}><Note>{t("This app is not there any more.")}</Note><Button title={t("All apps")} onPress={() => navigation.goBack()} /></View>;
  if (!state || !host || !doc) return <View style={[s.center, { backgroundColor: c.bg }]}>{err ? <><Note tone="danger">{err}</Note><Button title={t("Retry")} onPress={() => void fetchApp()} /></> : <ActivityIndicator color={c.accent} />}</View>;

  const item = (text: string, onPress: () => void, danger = false) => (
    <Pressable accessibilityRole="menuitem" onPress={() => { setMenu(false); onPress(); }} android_ripple={{ color: c.line }} style={s.item}><Text style={{ color: danger ? c.danger : c.fg, fontSize: 16 }}>{text}</Text></Pressable>);
  const pin = () => void call(server, `${base}/pin`, { pinned: !doc.pinned }, "PUT").then(fetchApp, (e) => toast(errorText(e), "error"));
  const remove = () => void call(server, base, undefined, "DELETE").then(() => navigation.goBack(), (e) => toast(errorText(e), "error"));
  const say = () => {
    const text = (telling ?? "").trim();
    if (!text || sending) return;
    setSending(true);
    void call(server, `${base}/say`, { text }).then(() => { setTelling(undefined); chat(); }, (e) => toast(errorText(e), "error")).finally(() => setSending(false));
  };
  const sheet = (visible: boolean, close: () => void, body: React.ReactNode) => (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <Pressable accessible={false} style={s.back} onPress={close}>
          <Pressable accessible={false} onPress={() => {}} style={[s.sheet, { backgroundColor: c.card, borderColor: c.line, marginBottom: insets.bottom + 12 }]}>{body}</Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>);

  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={headerHeight} style={{ flex: 1, backgroundColor: c.bg }}>
      {err ? <View style={{ paddingHorizontal: 16, paddingTop: 8 }}><Note tone="danger">{err}</Note></View> : null}
      {asked ? (
        <Pressable accessibilityRole="button" onPress={() => chat(asked)} android_ripple={{ color: c.line }} style={[s.asked, { backgroundColor: c.card, borderColor: c.accent }]}>
          <Text style={{ color: c.fg, fontSize: 15, flex: 1 }}>{t("{name} asks something about this app.", { name: identity.name })}</Text>
          <Text style={{ color: c.accent, fontSize: 15, fontWeight: "600" }}>{t("Answer")}</Text>
        </Pressable>) : null}
      {html ? <AppWebView ref={page} view={view} host={web} dark={c.dark} onExpired={() => { ticket.current = undefined; setReopen((n) => n + 1); }} insets={insets} /> : <ScrollView scrollEnabled={!held} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }}
        refreshControl={<RefreshControl enabled={!held} refreshing={pulling} tintColor={c.accent} onRefresh={() => { setPulling(true); void fetchApp().finally(() => setPulling(false)); }} />}>
        <ThemeContext.Provider value={inApp}><AppSurface host={host} /></ThemeContext.Provider>
      </ScrollView>}
      <View pointerEvents="none" accessibilityLiveRegion="polite" style={[s.toasts, { bottom: insets.bottom + 16 }]}>
        {toasts.map((x) => <View key={x.id} style={[s.toast, x.tone === "error" ? { backgroundColor: c.danger, borderRadius: 10 } : { backgroundColor: c.fg }]}><Text style={{ color: x.tone === "error" ? "#fff" : c.bg, fontSize: 14 }}>{x.text}</Text></View>)}
      </View>
      {sheet(menu, () => setMenu(false), <>
        {item(t("Tell {name} what to change", { name: identity.name }), () => setTelling(""))}
        {/* The versions are in the console's page for the app, under its own menu. */}
        {item(t("Version history, in the console's page"), () => navigation.navigate("Console", { page: appPage(id), title: doc.name, instance: instance.id }))}
        {item(doc.pinned ? t("Unpin") : t("Pin to the top"), pin)}
        {item(t("Delete"), () => Alert.alert(t("Delete the app “{name}”? It is kept in the project's apps/.history folder.", { name: doc.name }), undefined, [{ text: t("Cancel"), style: "cancel" }, { text: t("Delete"), style: "destructive", onPress: remove }]), true)}
      </>)}
      {sheet(telling !== undefined, () => setTelling(undefined), <View style={{ padding: 14, gap: 10 }}>
        <Text style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{t("Tell {name} what to change", { name: identity.name })}</Text>
        <TextInput autoFocus multiline value={telling ?? ""} onChangeText={setTelling} placeholder={t("What should be different?")} placeholderTextColor={c.muted}
          style={{ color: c.fg, backgroundColor: c.bg, borderColor: c.line, borderWidth: 1, borderRadius: 10, padding: 10, fontSize: 16, minHeight: 90, maxHeight: 220, textAlignVertical: "top" }} />
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
          <Button title={t("Cancel")} onPress={() => setTelling(undefined)} />
          <Button title={t("Send")} kind="primary" busy={sending} disabled={!(telling ?? "").trim()} onPress={say} />
        </View>
      </View>)}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  center: { flex: 1, padding: 24, gap: 16, alignItems: "center", justifyContent: "center" },
  dot: { position: "absolute", right: 4, top: 4, width: 9, height: 9, borderRadius: 5 },
  back: { flex: 1, backgroundColor: "#0008", justifyContent: "flex-end", padding: 12 },
  sheet: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
  item: { paddingHorizontal: 18, paddingVertical: 14, minHeight: 50, justifyContent: "center" },
  asked: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 16, marginTop: 8, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, borderRadius: 12, minHeight: 48 },
  toasts: { position: "absolute", left: 16, right: 16, alignItems: "center", gap: 6 },
  toast: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 99, maxWidth: 520 },
});
