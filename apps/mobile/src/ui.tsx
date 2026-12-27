// Small pieces the screens share.
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { ApiError, authHeaders, call, type Choice, type Identity, type Instance } from "./api.ts";
import { t } from "./i18n.ts";
import { isRefusal } from "./labels.ts";
import { Md } from "./md.tsx";
import { useSession } from "./session.ts";
import { useColors } from "./theme.ts";

export const errorText = (e: unknown): string => {
  if (e instanceof Error && e.name === "AbortError") return t("The server didn't answer in time.");
  if (e instanceof TypeError || (e instanceof Error && /network request failed/i.test(e.message))) return t("The server can't be reached.");
  return e instanceof Error ? e.message : String(e);
};

export function Button({ title, onPress, kind = "plain", busy, disabled, style }: { title: string; onPress: () => void; kind?: "primary" | "danger" | "plain"; busy?: boolean; disabled?: boolean; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  const color = kind === "primary" ? c.accentFg : kind === "danger" ? c.danger : c.fg;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!disabled || !!busy, busy: !!busy }} disabled={disabled || busy} onPress={onPress}
      android_ripple={{ color: c.line }}
      style={({ pressed }) => [s.button, { backgroundColor: kind === "primary" ? c.accent : c.card, borderColor: kind === "primary" ? c.accent : kind === "danger" ? c.danger : c.line, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }, style]}>
      {busy ? <ActivityIndicator size="small" color={color} /> : <Text style={{ color, fontSize: 16, fontWeight: "600", textAlign: "center" }}>{title}</Text>}
    </Pressable>
  );
}

export function Note({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "danger" | "warn" }) {
  const c = useColors();
  return <Text accessibilityLiveRegion={tone === "danger" ? "polite" : "none"} style={{ color: c[tone], fontSize: 14, lineHeight: 20 }}>{children}</Text>;
}

/** An agent's face: its picture, else its emoji, else its initial. `of`: another agent than the one on screen. */
export function AgentFace({ size = 36, of }: { size?: number; of?: { instance: Instance; identity: Identity } }) {
  const session = useSession(), { server } = session;
  const { instance, identity } = of ?? session;
  const c = useColors();
  const [failed, setFailed] = useState("");
  const box = { width: size, height: size, borderRadius: size / 2 };
  if (identity.avatar && failed !== identity.avatar) {
    return <Image accessible={false} style={[box, { backgroundColor: c.chip }]} onError={() => setFailed(identity.avatar!)} source={{ uri: `${server.base}${instance.prefix}/api/identity/avatar?${identity.avatar}`, headers: authHeaders(server) }} />;
  }
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={[box, s.center, { backgroundColor: identity.emoji ? c.chip : c.accent }]}>
      <Text style={{ fontSize: size * 0.5, color: c.accentFg, fontWeight: "700" }}>{identity.emoji ?? [...identity.name][0]?.toUpperCase() ?? "?"}</Text>
    </View>
  );
}

/** A question waiting for an answer. `where`: the chat it was asked in, when that isn't the one on screen. */
export function ChoiceCard({ choice, where, onDone }: { choice: Choice; where?: string; onDone: (id: string) => void }) {
  const { server, instance } = useSession();
  const c = useColors();
  const [busy, setBusy] = useState<number>();
  const [err, setErr] = useState("");
  const answer = async (index: number) => {
    setBusy(index); setErr("");
    try { await call(server, `${instance.prefix}/api/console/choice`, { id: choice.id, index }); onDone(choice.id); }
    catch (e) {
      if (e instanceof ApiError && e.status === 404) onDone(choice.id); // answered elsewhere, or too late
      else setErr(errorText(e));
    } finally { setBusy(undefined); }
  };
  return (
    <View style={[s.card, { backgroundColor: c.card, borderColor: c.warn }]}>
      <Text style={{ color: c.fg, fontSize: 16, fontWeight: "700" }}>{choice.title}</Text>
      {where ? <Note>{where}</Note> : null}
      {choice.body ? <Md text={choice.body} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {choice.options.map((o, i) => <Button key={i} title={o} kind={isRefusal(o) ? "danger" : i === 0 ? "primary" : "plain"} busy={busy === i} disabled={busy !== undefined} onPress={() => void answer(i)} style={{ flexGrow: 1, flexBasis: choice.options.length > 3 ? "100%" : "auto" }} />)}
      </View>
      {err ? <Note tone="danger">{err}</Note> : null}
    </View>
  );
}

const s = StyleSheet.create({
  button: { minHeight: 48, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, borderWidth: 1, justifyContent: "center", overflow: "hidden" },
  card: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 10 },
  center: { alignItems: "center", justifyContent: "center" },
});
