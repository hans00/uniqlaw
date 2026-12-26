// The Apps tab (docs/design/apps.md §5.4): the instance's apps as a native list. Opening one shows the console's
// page for it in a web view; long-pressing one pins or deletes it (its versions are in the page's own menu).
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import type { ScreenProps } from "../app.tsx";
import { call } from "../api.ts";
import { NEW_APP_SESSION, appPage, appRow, changesApps, type AppSummary } from "../apps.ts";
import { t } from "../i18n.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Note, errorText } from "../ui.tsx";

export function AppsList({ navigation }: ScreenProps<"Home">) {
  const { server, instance, identity, live, onEvent } = useSession();
  const c = useColors();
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
    <FlatList style={{ backgroundColor: c.bg }} data={apps ?? []} keyExtractor={(a) => a.id} contentContainerStyle={{ paddingVertical: 8, flexGrow: 1 }}
      refreshControl={<RefreshControl refreshing={pulling} tintColor={c.accent} onRefresh={() => { setPulling(true); void load().finally(() => setPulling(false)); }} />}
      ListHeaderComponent={err ? <View style={{ padding: 16 }}><Note tone="danger">{err}</Note></View> : undefined}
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
        const r = appRow(item);
        return (
          <Pressable accessibilityRole="button" accessibilityHint={t("Hold for more")} onPress={() => navigation.navigate("Console", { page: appPage(item.id), title: item.name })} onLongPress={() => more(item)}
            android_ripple={{ color: c.line }} style={s.row}>
            <View style={[s.icon, { backgroundColor: c.chip }]}><Text style={{ fontSize: 22, color: c.accent, fontWeight: "700" }}>{r.glyph}</Text></View>
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{r.title}</Text>
              {r.sub ? <Text numberOfLines={1} style={{ color: r.broken ? c.danger : c.muted, fontSize: 14 }}>{r.sub}</Text> : null}
            </View>
            {item.tier === "html" ? <Text style={[s.tag, { color: c.muted, borderColor: c.line }]}>HTML</Text> : null}
            {item.pinned ? <Text accessibilityLabel={t("Pinned")} style={{ fontSize: 13 }}>📌</Text> : null}
          </Pressable>
        );
      }} />
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10, minHeight: 64 },
  icon: { width: 44, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  tag: { fontSize: 11, borderWidth: 1, borderRadius: 8, paddingHorizontal: 6, paddingVertical: 1 },
  example: { alignSelf: "stretch", borderWidth: 1, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, minHeight: 48, justifyContent: "center" },
});
