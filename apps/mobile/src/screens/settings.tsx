// This phone's connection and notifications, and the way to the rest of the console.
import { useCallback, useEffect, useState } from "react";
import { Alert, AppState, PermissionsAndroid, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { link } from "../../modules/link/index.ts";
import type { ScreenProps } from "../app.tsx";
import { t } from "../i18n.ts";
import { useSession } from "../session.ts";
import { useColors } from "../theme.ts";
import { Button, Note } from "../ui.tsx";

const POST = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
const needsAsk = Platform.OS === "android" && Number(Platform.Version) >= 33;
export async function askNotifications(): Promise<boolean> {
  return !needsAsk || !POST || (await PermissionsAndroid.request(POST)) === PermissionsAndroid.RESULTS.GRANTED;
}

export function SettingsScreen({ navigation }: ScreenProps<"Settings">) {
  const { server, instance, phone, signOut } = useSession();
  const c = useColors(), insets = useSafeAreaInsets();
  const [allowed, setAllowed] = useState(true);
  const [exempt, setExempt] = useState(true);
  const check = useCallback(async () => {
    if (needsAsk && POST) setAllowed(await PermissionsAndroid.check(POST));
    if (link) setExempt(link.batteryExempt());
  }, []);
  useEffect(() => { void check(); const s = AppState.addEventListener("change", (v) => { if (v === "active") void check(); }); return () => s.remove(); }, [check]);

  const via = phone?.via;
  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 24 }}>
      <View style={s.group}>
        <Text accessibilityRole="header" style={[s.head, { color: c.fg }]}>{t("Notifications")}</Text>
        <Note>{!via ? t("Not set up yet: the server can't be reached.")
          : via === "push" ? t("Through Google's push service. A push only says that something is waiting; the text comes from your server.")
          : via === "direct" ? t("Over this phone's own connection to your server. Android shows a small permanent notification for it.")
          : t("Not available on this phone yet: messages arrive while the app is open.")}</Note>
        {via && via !== "none" && !allowed ? <><Note tone="warn">{t("Android doesn't let the app show notifications.")}</Note><Button title={t("Allow notifications")} onPress={() => void askNotifications().then(check)} /></> : null}
        {via === "direct" && !exempt ? <><Note tone="warn">{t("Android cuts the connection while the phone sleeps, unless the app may ignore battery optimization.")}</Note><Button title={t("Keep the connection")} onPress={() => link?.askBatteryExempt()} /></> : null}
      </View>
      <View style={s.group}>
        <Text accessibilityRole="header" style={[s.head, { color: c.fg }]}>{t("Console")}</Text>
        <Button title={t("Agents' desktops")} onPress={() => navigation.navigate("Console", { page: "computers", title: t("Agents' desktops") })} />
        <Button title={t("Scheduled jobs")} onPress={() => navigation.navigate("Console", { page: "jobs", title: t("Scheduled jobs") })} />
        <Button title={t("Whole console")} onPress={() => navigation.navigate("Console", { page: "sessions", title: t("Console") })} />
      </View>
      <View style={s.group}>
        <Text accessibilityRole="header" style={[s.head, { color: c.fg }]}>{t("Server")}</Text>
        <Note>{`${server.base}${server.hub ? ` (${t("hub")}${instance.name ? `: ${instance.name}` : ""})` : ""}\n${t("This phone: {name}", { name: server.device.name })}`}</Note>
        <Button title={t("Disconnect this phone")} kind="danger" onPress={() => Alert.alert(t("Disconnect this phone?"), t("It has to be paired again to come back."), [
          { text: t("Cancel"), style: "cancel" }, { text: t("Disconnect"), style: "destructive", onPress: () => void signOut() }])} />
      </View>
    </ScrollView>
  );
}
const s = StyleSheet.create({ group: { gap: 10 }, head: { fontSize: 18, fontWeight: "700" } });
