// The agents' desktops: a list, or straight to the screen when there is only one.
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@expo/vector-icons/Ionicons";
import type { ScreenProps } from "../app.tsx";
import { call } from "../api.ts";
import { desktopsOf, type Desktop } from "../desktops.ts";
import { t } from "../i18n.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Note, errorText } from "../ui.tsx";

const STATE: Record<string, string> = { running: t("running"), stopped: t("not started"), none: t("not started"), starting: t("starting"), error: t("not working") };

export function DesktopsScreen({ navigation }: ScreenProps<"Desktops">) {
  const { server, instances } = useSession();
  const c = useColors(), insets = useSafeAreaInsets();
  const [list, setList] = useState<Desktop[]>();
  const [errs, setErrs] = useState<string[]>([]);
  const [pulling, setPulling] = useState(false);
  const first = useRef(true);
  const online = instances.filter((i) => i.online);
  const load = useCallback(async (still: () => boolean = () => true) => {
    const bad: string[] = [];
    const l = (await Promise.all(online.map((i) => desktopsOf((path) => call(server, path), i).catch((e) => { bad.push([i.name, errorText(e)].filter(Boolean).join(": ")); return []; })))).flat();
    if (!still()) return;
    const only = first.current && l.length === 1 && !bad.length ? l[0]! : undefined;
    first.current = false;
    if (only) { navigation.replace("Console", to(only)); return; }
    setList(l); setErrs(bad);
  }, [server, online.map((i) => i.id).join("\n")]);
  useFocusEffect(useCallback(() => { let on = true; void load(() => on); return () => { on = false; }; }, [load]));

  if (!list) return <ActivityIndicator style={{ flex: 1, backgroundColor: c.bg }} color={c.accent} />;
  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={{ paddingVertical: 8, paddingBottom: insets.bottom + 24 }}
      refreshControl={<RefreshControl refreshing={pulling} tintColor={c.accent} onRefresh={() => { setPulling(true); void load().finally(() => setPulling(false)); }} />}>
      {errs.length ? <View style={s.pad}>{errs.map((e) => <Note key={e} tone="danger">{e}</Note>)}</View> : null}
      {!list.length && !errs.length ? <View style={s.pad}><Note>{t("No agent has a desktop. Turn one on with \"computers.desktop\" in the instance's settings.")}</Note></View> : null}
      {list.map((d) => (
        <Pressable key={d.key} accessibilityRole="button" onPress={() => navigation.navigate("Console", to(d))} android_ripple={{ color: c.line }} style={s.row}>
          <Ionicons name="desktop-outline" size={24} color={d.state === "running" || !d.state ? c.accent : c.muted} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{d.title}</Text>
            <Text style={{ color: c.muted, fontSize: 14 }}>{[online.length > 1 && d.instance.name, d.computer, d.state && (STATE[d.state] ?? d.state)].filter(Boolean).join(" · ")}</Text>
          </View>
        </Pressable>
      ))}
    </ScrollView>
  );
}
const to = (d: Desktop) => ({ page: d.page, title: d.computer ?? d.title, instance: d.instance.id });

const s = StyleSheet.create({
  pad: { padding: 16, gap: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 16, paddingVertical: 12, minHeight: 64 },
});
