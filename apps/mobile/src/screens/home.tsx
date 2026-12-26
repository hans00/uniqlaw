// What is going on: questions first, then this phone's own chat, the other chats, workers and scheduled jobs.
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, SectionList, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ScreenProps } from "../app.tsx";
import { call, type Agent, type Choice } from "../api.ts";
import { choiceOf } from "../chat-state.ts";
import { locale, t } from "../i18n.ts";
import { keyLabel, sessionLabel } from "../labels.ts";
import { loadShown, saveShown, showing, useSession, type Extra } from "../session.ts";
import { useColors } from "../theme.ts";
import { AgentFace, ChoiceCard, Note, errorText } from "../ui.tsx";
import Ionicons from "@expo/vector-icons/Ionicons";
import { AppsList } from "./apps.tsx";

const when = (ms?: number) => {
  if (!ms) return "";
  const d = new Date(ms), today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString(locale, { month: "short", day: "numeric" });
};
const EXTRAS: { id: Extra; label: string }[] = [{ id: "worker", label: t("Workers") }, { id: "job", label: t("Cron & heartbeat") }, { id: "a2a", label: t("A2A") }];
const RELOAD = new Set(["state", "turn_start", "turn_end", "message"]);

/** Two tabs at the bottom: the chats, and the apps the agents made (docs/design/apps.md §5.4). */
export function HomeScreen(props: ScreenProps<"Home">) {
  const c = useColors(), insets = useSafeAreaInsets();
  const [tab, setTab] = useState<"chats" | "apps">("chats");
  const tabs = [{ id: "chats" as const, label: t("Chats"), icon: "chatbubbles" as const }, { id: "apps" as const, label: t("Apps"), icon: "apps" as const }];
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ flex: 1 }}>{tab === "chats" ? <Chats {...props} /> : <AppsList {...props} />}</View>
      <View accessibilityRole="tablist" style={[s.tabs, { backgroundColor: c.card, borderTopColor: c.line, paddingBottom: insets.bottom }]}>
        {tabs.map((x) => {
          const on = tab === x.id;
          return (
            <Pressable key={x.id} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={x.label} onPress={() => setTab(x.id)} android_ripple={{ color: c.line, borderless: true }} style={s.tab}>
              <Ionicons name={on ? x.icon : `${x.icon}-outline`} size={22} color={on ? c.accent : c.muted} />
              <Text style={{ color: on ? c.accent : c.muted, fontSize: 12, fontWeight: on ? "700" : "500" }}>{x.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function Chats({ navigation }: ScreenProps<"Home">) {
  const { server, instances, instance, pick, identity, phone, live, onEvent, refresh } = useSession();
  const c = useColors();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [err, setErr] = useState("");
  const [pulling, setPulling] = useState(false);
  const [extras, setExtras] = useState<Extra[]>([]);
  useEffect(() => { void loadShown().then(setExtras); }, []);
  const toggle = (x: Extra) => { const next = extras.includes(x) ? extras.filter((y) => y !== x) : [...extras, x]; setExtras(next); void saveShown(next); };
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const shown = useRef(instance.id);
  shown.current = instance.id;
  const load = useCallback(async () => {
    try {
      const [a, q] = await Promise.all([call<{ agents: Agent[] }>(server, `${instance.prefix}/api/agents`), call<{ choices: Choice[] }>(server, `${instance.prefix}/api/console/choices`)]);
      if (shown.current !== instance.id) return; // another one was picked meanwhile
      setAgents(a.agents.filter((x) => x.role !== "remote")); setChoices(q.choices); setErr("");
    } catch (e) { setErr(errorText(e)); }
  }, [server, instance.id, instance.prefix]);
  useEffect(() => { setAgents([]); setChoices([]); }, [instance.id]);
  // Also when the connection is back: events were missed.
  useFocusEffect(useCallback(() => {
    void load();
    const gone = showing(`${instance.id}\n*`);
    return () => { clearTimeout(timer.current); timer.current = undefined; gone(); };
  }, [load, live, instance.id]));
  useEffect(() => onEvent((ev) => {
    if (ev.type === "console" && ev.op === "choice") setChoices((l) => [...l.filter((x) => x.id !== ev.id), choiceOf(ev)]);
    else if (ev.type === "console" && ev.op === "choice_done") setChoices((l) => l.filter((x) => x.id !== ev.id));
    else if (RELOAD.has(ev.type)) timer.current ??= setTimeout(() => { timer.current = undefined; void load(); }, 1000);
  }), [onEvent, load]);

  const mine = phone?.chat;
  const rest = agents.filter((a) => a.name !== mine).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  const own = agents.find((a) => a.name === mine);
  const sections = [
    { title: t("Chats"), data: rest.filter((a) => a.role === "channel") },
    ...EXTRAS.filter((x) => extras.includes(x.id)).map((x) => ({ title: x.label, data: rest.filter((a) => a.role === x.id) })),
  ].filter((s) => s.data.length);
  const chips = EXTRAS.map((x) => ({ ...x, on: extras.includes(x.id), n: rest.filter((a) => a.role === x.id).length })).filter((x) => x.on || x.n);
  const open = (session: string, title: string) => navigation.navigate("Chat", { instance: instance.id, session, title });
  const dot = (a?: Agent) => (a?.state === "running" || a?.state === "waiting" ? <View accessibilityLabel={t("working")} style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: a.state === "waiting" ? c.warn : c.accent }} /> : null);

  return (
    <SectionList style={{ backgroundColor: c.bg }} sections={sections} keyExtractor={(a) => a.name} stickySectionHeadersEnabled={false}
      contentContainerStyle={{ paddingBottom: 24 }}
      refreshControl={<RefreshControl refreshing={pulling} tintColor={c.accent} onRefresh={() => { setPulling(true); void Promise.all([refresh(), load()]).finally(() => setPulling(false)); }} />}
      ListHeaderComponent={
        <View style={{ padding: 16, gap: 14 }}>
          {instances.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {instances.map((i) => (
                <Pressable key={i.id} accessibilityRole="tab" accessibilityState={{ selected: i.id === instance.id, disabled: !i.online }} disabled={!i.online} onPress={() => pick(i.id)}
                  style={[s.chip, { backgroundColor: i.id === instance.id ? c.accent : c.chip, opacity: i.online ? 1 : 0.5 }]}>
                  <Text style={{ color: i.id === instance.id ? c.accentFg : c.fg, fontWeight: "600" }}>{i.name}{i.online ? "" : ` (${t("offline")})`}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          {err ? <Note tone="danger">{err}</Note> : !live ? <Note tone="warn">{t("Connecting…")}</Note> : null}
          {choices.map((q) => <ChoiceCard key={q.id} choice={q} where={q.channelKey === mine ? undefined : t("Asked in {name}", { name: nameOf(agents, q.channelKey) })} onDone={(id) => setChoices((l) => l.filter((x) => x.id !== id))} />)}
          {mine ? (
            <Pressable accessibilityRole="button" onPress={() => open(mine, identity.name)} android_ripple={{ color: c.line }} style={[s.own, { backgroundColor: c.card, borderColor: c.line }]}>
              <AgentFace size={48} />
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={{ color: c.fg, fontSize: 18, fontWeight: "700" }}>{identity.name}</Text>
                <Note>{own ? t("Your chat on this phone") : t("Start a chat")}</Note>
              </View>
              {dot(own)}
            </Pressable>
          ) : null}
          {chips.length ? (
            <View accessibilityLabel={t("Also show")} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {chips.map((x) => (
                <Pressable key={x.id} accessibilityRole="switch" accessibilityState={{ checked: x.on }} hitSlop={4} onPress={() => toggle(x.id)}
                  style={[s.extra, { borderColor: x.on ? c.accent : c.line, backgroundColor: x.on ? c.chip : "transparent" }]}>
                  <Text style={{ color: x.on ? c.fg : c.muted, fontSize: 14 }}>{`${x.label} ${x.n}`}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      }
      renderSectionHeader={({ section }) => <Text accessibilityRole="header" style={[s.section, { color: c.muted }]}>{section.title}</Text>}
      renderItem={({ item }) => {
        const l = sessionLabel(item);
        return (
          <Pressable accessibilityRole="button" onPress={() => open(item.name, l.title)} android_ripple={{ color: c.line }} style={s.row}>
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: "600" }}>{l.title}</Text>
              <Text numberOfLines={1} style={{ color: c.muted, fontSize: 14 }}>{[l.sub, item.profile].filter(Boolean).join(" · ")}</Text>
            </View>
            {dot(item)}
            <Text style={{ color: c.muted, fontSize: 13 }}>{when(item.lastActivityAt)}</Text>
          </Pressable>
        );
      }} />
  );
}
const nameOf = (agents: Agent[], key: string) => { const a = agents.find((x) => x.name === key); return a ? sessionLabel(a).title : keyLabel(key); };

const s = StyleSheet.create({
  tabs: { flexDirection: "row", borderTopWidth: StyleSheet.hairlineWidth },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, minHeight: 56, paddingTop: 6, paddingBottom: 4 },
  chip: { paddingHorizontal: 14, minHeight: 40, justifyContent: "center", borderRadius: 20 },
  extra: { paddingHorizontal: 12, minHeight: 36, justifyContent: "center", borderRadius: 18, borderWidth: 1 },
  own: { flexDirection: "row", alignItems: "center", gap: 14, padding: 14, borderWidth: 1, borderRadius: 16, overflow: "hidden" },
  section: { fontSize: 13, fontWeight: "700", paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 11, minHeight: 60 },
});
