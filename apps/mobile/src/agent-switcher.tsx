// The title of the start page: the agent on screen, and with several of them the way to another one. A tap on the
// name opens a sheet from the bottom with every agent (face, name, how its connection is); Chats and Apps both
// follow the one picked.
import { useEffect, useRef, useState } from "react";
import { Animated, Easing, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@expo/vector-icons/Ionicons";
import { agentRows, canSwitch, type AgentRow } from "./agents.ts";
import { t } from "./i18n.ts";
import { useSession } from "./session.ts";
import { useColors } from "./theme.ts";
import { AgentFace } from "./ui.tsx";

export function AgentTitle() {
  const { instances, instance, identity, identities, pick, live } = useSession();
  const c = useColors(), screen = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const several = canSwitch(instances);
  useEffect(() => { if (!several) setOpen(false); }, [several]);
  const title = (
    <>
      <AgentFace size={30} />
      <Text numberOfLines={1} style={{ color: c.fg, fontSize: 19, fontWeight: "700", flexShrink: 1 }}>{identity.name}</Text>
    </>
  );
  // Room for the settings button and the edges of the bar.
  const box = [s.title, { maxWidth: screen.width - 96 }];
  if (!several) return <View style={box}>{title}</View>;
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={`${identity.name}, ${t("Switch agent")}`} accessibilityState={{ expanded: open }} hitSlop={8}
        onPress={() => setOpen(true)} android_ripple={{ color: c.line, borderless: false }} style={({ pressed }) => [box, s.press, { opacity: pressed ? 0.7 : 1 }]}>
        {title}
        <Ionicons name="chevron-down" size={16} color={c.muted} style={{ marginLeft: -4 }} />
      </Pressable>
      <AgentSheet visible={open} rows={agentRows(instances, instance.id, identities, live)} onClose={() => setOpen(false)} onPick={(id) => { pick(id); setOpen(false); }} />
    </>
  );
}

function AgentSheet({ visible, rows, onClose, onPick }: { visible: boolean; rows: AgentRow[]; onClose: () => void; onPick: (id: string) => void }) {
  const c = useColors(), insets = useSafeAreaInsets(), screen = useWindowDimensions();
  // The scrim fades with the window; the sheet comes up from the edge.
  const up = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!visible) return;
    up.setValue(0);
    Animated.timing(up, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
  }, [visible, up]);
  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Pressable accessibilityLabel={t("Close")} onPress={onClose} style={[StyleSheet.absoluteFill, { backgroundColor: c.dark ? "#000000a6" : "#00000066" }]} />
        <Animated.View accessibilityViewIsModal style={[s.sheet, { backgroundColor: c.card, borderColor: c.line, paddingBottom: insets.bottom + 12, maxHeight: screen.height * 0.7,
          paddingLeft: insets.left + 12, paddingRight: insets.right + 12, transform: [{ translateY: up.interpolate({ inputRange: [0, 1], outputRange: [48, 0] }) }] },
          c.dark ? { borderWidth: StyleSheet.hairlineWidth, borderBottomWidth: 0 } : { elevation: 12 }]}>
          <View style={[s.grabber, { backgroundColor: c.line }]} />
          <Text accessibilityRole="header" style={[s.heading, { color: c.muted }]}>{t("Switch agent")}</Text>
          <ScrollView contentContainerStyle={{ gap: 4 }}>
            {rows.map((r) => (
              <Pressable key={r.instance.id} accessibilityRole="radio" accessibilityState={{ selected: r.picked, disabled: r.disabled }} accessibilityLabel={`${r.identity.name}, ${r.sub}`}
                disabled={r.disabled} onPress={() => onPick(r.instance.id)} android_ripple={{ color: c.line }}
                style={[s.row, { backgroundColor: r.picked ? c.chip : "transparent", opacity: r.disabled ? 0.5 : 1 }]}>
                <AgentFace size={44} of={r} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text numberOfLines={1} style={{ color: c.fg, fontSize: 16, fontWeight: r.picked ? "700" : "600" }}>{r.identity.name}</Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View style={[s.dot, r.state === "offline" ? { borderWidth: 1.5, borderColor: c.muted } : { backgroundColor: r.state === "connecting" ? c.warn : c.accent }]} />
                    <Text numberOfLines={1} style={{ color: c.muted, fontSize: 13, flexShrink: 1 }}>{r.sub}</Text>
                  </View>
                </View>
                {r.picked ? <Ionicons name="checkmark-circle" size={24} color={c.accent} /> : null}
              </Pressable>
            ))}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  title: { flexDirection: "row", alignItems: "center", gap: 10 },
  press: { minHeight: 44, paddingRight: 8, borderRadius: 22, overflow: "hidden" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 8 },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, marginBottom: 10 },
  heading: { fontSize: 13, fontWeight: "700", paddingHorizontal: 12, paddingBottom: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 68, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 18, overflow: "hidden" },
  dot: { width: 8, height: 8, borderRadius: 4 },
});
