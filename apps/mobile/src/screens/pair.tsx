// First run: the server's address, then a code an operator approves.
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { parseAddress } from "../address.ts";
import type { Server } from "../api.ts";
import { t } from "../i18n.ts";
import { pollPairing, prettyCode, startPairing, type PairRequest } from "../pairing.ts";
import { phoneName } from "../session.ts";
import { useColors } from "../theme.ts";
import { Button, Note, errorText } from "../ui.tsx";

const POLL_MS = 2000;

export function PairScreen({ notice, onPaired }: { notice?: string; onPaired: (s: Server) => void }) {
  const c = useColors(), insets = useSafeAreaInsets();
  const [raw, setRaw] = useState("");
  const [plain, setPlain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [req, setReq] = useState<PairRequest>();
  const done = useRef(onPaired);
  done.current = onPaired;
  const address = parseAddress(raw);

  const start = async () => {
    if (!address) { setErr(t("That is not an address. Example: {example}", { example: "https://agent.example.com" })); return; }
    setBusy(true); setErr("");
    try { setReq(await startPairing(address.base, phoneName())); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!req) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => { timer = setTimeout(() => void poll(), POLL_MS); };
    const poll = async () => {
      try {
        const r = await pollPairing(req);
        if (stop) return;
        if (r.status === "approved") { done.current(r.server); return; }
        if (r.status !== "pending") { setReq(undefined); setErr(r.status === "denied" ? t("The request was denied.") : t("The code has expired. Ask for a new one.")); return; }
        setErr("");
      } catch (e) { if (!stop) setErr(errorText(e)); }
      if (!stop) again();
    };
    again();
    return () => { stop = true; clearTimeout(timer); };
  }, [req]);

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: c.bg }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24, paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24, gap: 16 }}>
        <Text accessibilityRole="header" style={[s.title, { color: c.fg }]}>UniQlaw</Text>
        {notice && !req ? <Note tone="warn">{notice}</Note> : null}
        {!req ? <>
          <Text style={{ color: c.fg, fontSize: 16, lineHeight: 23 }}>{t("Connect this phone to your UniQlaw daemon or hub.")}</Text>
          <TextInput value={raw} onChangeText={(v) => { setRaw(v); setPlain(false); setErr(""); }} placeholder="https://agent.example.com" placeholderTextColor={c.muted} accessibilityLabel={t("Server address")}
            autoCapitalize="none" autoCorrect={false} keyboardType="url" returnKeyType="go" onSubmitEditing={() => { if (address && (!address.insecure || plain)) void start(); }}
            style={[s.input, { color: c.fg, borderColor: c.line, backgroundColor: c.card }]} />
          {address?.insecure ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <View style={{ flex: 1 }}><Note tone="warn">{t("This address is not encrypted: anyone on the way can read along and take over this sign-in. Only use it inside a network you trust, such as a VPN.")}</Note></View>
              <Switch value={plain} onValueChange={setPlain} accessibilityLabel={t("Use it anyway")} trackColor={{ true: c.accent, false: c.line }} />
            </View>
          ) : null}
          <Button title={t("Connect")} kind="primary" busy={busy} disabled={!raw.trim() || (address?.insecure && !plain)} onPress={() => void start()} />
        </> : <>
          <Text style={{ color: c.fg, fontSize: 16, lineHeight: 23 }}>{t("Approve this code on the server:")}</Text>
          <Text selectable accessibilityLabel={req.code.split("").join(" ")} style={[s.code, { color: c.fg, backgroundColor: c.chip }]}>{prettyCode(req.code)}</Text>
          <Note>{t("In the web console: Devices. In an operator's chat: /pair approve {code}. In a terminal: uniqlaw console approve {code} (for a hub: uniqlaw hub approve {code}).", { code: prettyCode(req.code) })}</Note>
          <Button title={t("Cancel")} onPress={() => { setReq(undefined); setErr(""); }} />
        </>}
        {err ? <Note tone="danger">{err}</Note> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  title: { fontSize: 32, fontWeight: "800" },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, minHeight: 50, fontSize: 16 },
  code: { fontSize: 34, fontWeight: "700", letterSpacing: 3, textAlign: "center", paddingVertical: 18, borderRadius: 14, overflow: "hidden" },
});
