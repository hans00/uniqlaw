// The Apps tab (docs/design/apps.md §5.4): the instance's apps as tiles, each with its icon in its own colour, its
// name and one line about how things are. Opening one made of components
// shows it drawn by the phone (screens/app.tsx), any other the console's page for it in a web view; long-pressing
// one pins or deletes it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect } from "@react-navigation/native";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import type { ScreenProps } from "../app.tsx";
import { call } from "../api.ts";
import { blend, listColumns, ownColors } from "../app-logic.ts";
import { NEW_APP_SESSION, appPage, appRow, changesApps, drawnHere, type AppSummary } from "../apps.ts";
import { t } from "../i18n.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Note, errorText } from "../ui.tsx";

export function AppsList({ navigation }: ScreenProps<"Home">) {
  const { server, instance, identity, live, onEvent } = useSession();
  const c = useColors(), insets = useSafeAreaInsets(), screen = useWindowDimensions();
  // Tiles side by side: two on a phone held upright, more where there is room.
  const grid = listColumns(screen.width - insets.left - insets.right - 2 * EDGE, GAP);
  const [apps, setApps] = useState<AppSummary[]>();
  const [err, setErr] = useState("");
  const [pulling, setPulling] = useState(false);
  const [asking, setAsking] = useState("");
  const shown = useRef(instance.id);
  shown.current = instance.id;
  const load = useCallback(async () => {
    try {
      const r = await call<{ apps: AppSummary[] }>(server, `${instance.prefix}/api/apps`);
      if (shown.current !== instance.id) return;
      setApps(r.apps); setErr("");
    } catch (e) { setErr(errorText(e)); }
  }, [server, instance.id, instance.prefix]);
  useEffect(() => { setApps(undefined); }, [instance.id]);
  // Also when the connection is back, and when coming back from an app (it may have been pinned or deleted there).
  useFocusEffect(useCallback(() => { void load(); }, [load, live]));
  useEffect(() => onEvent((ev) => { if (changesApps(ev)) void load(); }), [onEvent, load]);

  const change = (f: () => Promise<unknown>) => { void f().then(load, (e) => setErr(errorText(e))); };
  const more = (a: AppSummary) => Alert.alert(a.name, a.description, [
    { text: a.pinned ? t("Unpin") : t("Pin to the top"), onPress: () => change(() => call(server, `${instance.prefix}/api/apps/${a.id}/pin`, { pinned: !a.pinned }, "PUT")) },
    { text: t("Delete"), style: "destructive", onPress: () => Alert.alert(t("Delete the app “{name}”? It is kept in the project's apps/.history folder.", { name: a.name }), undefined, [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Delete"), style: "destructive", onPress: () => change(() => call(server, `${instance.prefix}/api/apps/${a.id}`, undefined, "DELETE")) }]) },
    { text: t("Cancel"), style: "cancel" },
  ]);
  // An example goes to the agent as it is; its reply (and the questions it has) are in that chat.
  const ask = (text: string) => {
    if (asking) return;
    setAsking(text);
    void call(server, `${instance.prefix}/api/apps`, { text })
      .then(() => navigation.navigate("Chat", { instance: instance.id, session: NEW_APP_SESSION, title: t("New app") }), (e) => setErr(errorText(e)))
      .finally(() => setAsking(""));
  };
  const examples = [t("A remote for the lights and the TV in my living room"), t("A habit tracker with a chart of this week"), t("A board with today's weather and my next reminders")];

  return (
    <FlatList style={{ backgroundColor: c.bg }} data={apps ?? []} keyExtractor={(a) => a.id} key={grid.count} numColumns={grid.count} columnWrapperStyle={{ gap: GAP }}
      contentContainerStyle={{ padding: EDGE, paddingLeft: EDGE + insets.left, paddingRight: EDGE + insets.right, gap: GAP, flexGrow: 1 }}
      refreshControl={<RefreshControl refreshing={pulling} tintColor={c.accent} onRefresh={() => { setPulling(true); void load().finally(() => setPulling(false)); }} />}
      ListHeaderComponent={err ? <Note tone="danger">{err}</Note> : undefined}
      ListEmptyComponent={apps ? (
        <View style={{ padding: 24, gap: 14, alignItems: "center" }}>
          <Text accessibilityRole="header" style={{ color: c.fg, fontSize: 18, fontWeight: "700" }}>{t("No apps yet")}</Text>
          <Text style={{ color: c.muted, fontSize: 15, textAlign: "center" }}>{t("Ask {name} in a chat to make one, or start from one of these:", { name: identity.name })}</Text>
          {examples.map((x) => (
            <Pressable key={x} accessibilityRole="button" disabled={!!asking} onPress={() => ask(x)} android_ripple={{ color: c.line }}
              style={[s.example, { borderColor: c.line, backgroundColor: c.card, opacity: asking && asking !== x ? 0.5 : 1 }]}>
              <Text style={{ color: c.fg, fontSize: 15 }}>{x}</Text>
            </Pressable>
          ))}
        </View>
      ) : undefined}
      renderItem={({ item }) => {
        const r = appRow(item), own = ownColors(c, item.accent).accent;
        return (
          <Pressable accessibilityRole="button" accessibilityHint={t("Hold for more")} onPress={() => (drawnHere(item) ? navigation.navigate("App", { instance: instance.id, id: item.id, title: item.name }) : navigation.navigate("Console", { page: appPage(item.id), title: item.name }))} onLongPress={() => more(item)}
            android_ripple={{ color: c.line }} style={[s.tile, { width: grid.width, backgroundColor: c.card }, c.dark ? { borderWidth: StyleSheet.hairlineWidth, borderColor: c.line } : { elevation: 3, shadowColor: "#00000066" }]}>
            {/* The app's colour, fading from the corner its icon is in. */}
            <Svg pointerEvents="none" accessible={false} style={StyleSheet.absoluteFill} width="100%" height="100%">
              <Defs><LinearGradient id="own" x1="0" y1="0" x2="1" y2="1"><Stop offset="0" stopColor={own} stopOpacity={c.dark ? 0.16 : 0.1} /><Stop offset="0.35" stopColor={own} stopOpacity={c.dark ? 0.06 : 0.035} /><Stop offset="0.8" stopColor={own} stopOpacity={0} /></LinearGradient></Defs>
              <Rect x="0" y="0" width="100%" height="100%" fill="url(#own)" /></Svg>
            <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between" }}>
              <View style={[s.icon, { backgroundColor: blend(own, c.card, c.dark ? 0.2 : 0.14) }]}>{r.path
                ? <Svg width={24} height={24} viewBox="0 0 24 24" accessible={false}><Path d={r.path} fill={own} /></Svg>
                : <Text style={{ fontSize: 22, color: own, fontWeight: "700" }}>{r.glyph}</Text>}</View>
              {item.tier === "html" ? <Text style={[s.tag, { color: c.muted, borderColor: c.line }]}>HTML</Text> : null}
            </View>
            <View style={{ gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: "700", flexShrink: 1 }}>{r.title}</Text>
                {item.pinned ? <Text accessibilityLabel={t("Pinned")} style={{ fontSize: 12 }}>📌</Text> : null}
              </View>
              {r.sub ? <Text numberOfLines={2} style={{ color: r.broken ? c.danger : c.muted, fontSize: 13, lineHeight: 17 }}>{r.sub}</Text> : null}
            </View>
          </Pressable>
        );
      }} />
  );
}

const EDGE = 16, GAP = 12;

const s = StyleSheet.create({
  tile: { minHeight: 132, borderRadius: 20, padding: 16, gap: 14, justifyContent: "space-between", overflow: "hidden" },
  icon: { width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center" },
  tag: { fontSize: 11, borderWidth: 1, borderRadius: 8, paddingHorizontal: 6, paddingVertical: 1 },
  example: { alignSelf: "stretch", borderWidth: 1, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, minHeight: 48, justifyContent: "center" },
});
