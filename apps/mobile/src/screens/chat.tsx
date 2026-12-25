// One session's chat: what was said, tool calls folded away, open questions, and a box to write in.
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Image, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { useHeaderHeight } from "@react-navigation/elements";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import Ionicons from "@expo/vector-icons/Ionicons";
import type { ScreenProps } from "../app.tsx";
import { authHeaders, call, sessionPath, type Choice } from "../api.ts";
import { EMPTY, addEntries, lastId, onLive, type ChatState } from "../chat-state.ts";
import { locale, t } from "../i18n.ts";
import { fileSize, keyLabel, senderOf } from "../labels.ts";
import { Md } from "../md.tsx";
import { SessionContext, showing, useSession, type Session } from "../session.ts";
import { sameTool, toChat, type Entry, type Item, type SentFile, type ToolCall } from "../shared.ts";
import { useColors } from "../theme.ts";
import { ChoiceCard, Note, errorText } from "../ui.tsx";

type Row = { key: string; day?: string; item: Item | { type: "draft"; key: string; at: number; text: string } };
const time = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
const day = (ms: number) => new Date(ms).toLocaleDateString(locale, { month: "long", day: "numeric", weekday: "short" });
const MAX_FILES = 4;
interface Picked { uri: string; name: string }

const noEvents = () => () => {};
/** The chat of the instance it was opened for, whichever one is picked now: a notification may have put a chat of
 *  another instance on top of this one. Coming back to it picks its instance again, which brings its live events. */
export function ChatScreen(props: ScreenProps<"Chat">) {
  const app = useSession(), { pick } = app;
  const target = app.instances.find((i) => i.id === props.route.params.instance);
  const id = target?.id;
  useFocusEffect(useCallback(() => { if (id) pick(id); }, [id, pick]));
  const value = useMemo((): Session | undefined => {
    if (!target) return undefined;
    if (target.id === app.instance.id) return app;
    const { phone: _, ...rest } = app, phone = app.phones[target.id];
    return { ...rest, instance: target, identity: { name: target.name || "UniQlaw" }, live: false, onEvent: noEvents, ...(phone ? { phone } : {}) };
  }, [app, target]);
  if (!value) return <View style={s.empty}><Note tone="warn">{t("This agent is no longer on the server.")}</Note></View>;
  return <SessionContext.Provider value={value}><Chat {...props} /></SessionContext.Provider>;
}

function Chat({ navigation, route }: ScreenProps<"Chat">) {
  const { session } = route.params;
  const { server, instance, identity, phone, live, onEvent } = useSession();
  // Opened from a notification, only the session is known.
  const title = route.params.title || (session === phone?.chat ? identity.name : keyLabel(session));
  const c = useColors(), insets = useSafeAreaInsets(), headerHeight = useHeaderHeight();
  const [state, update] = useReducer((s: ChatState, f: (s: ChatState) => ChatState) => f(s), EMPTY);
  const current = useRef(state);
  current.current = state;
  const [loaded, setLoaded] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Picked[]>([]);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  // One request at a time; asked again meanwhile, once more after it.
  const loading = useRef<{ again: boolean; all: boolean }>(undefined);
  const load = useCallback(async (all = false): Promise<void> => {
    if (loading.current) { loading.current.again = true; loading.current.all ||= all; return; }
    const me = loading.current = { again: false, all: false };
    try {
      const s = current.current;
      const pending = s.entries.find((e) => e.kind === "tool" && e.meta?.ok === undefined);
      // From before the oldest call without a result: its row changes when it ends.
      const after = all ? 0 : pending ? pending.id - 1 : lastId(s);
      const r = await call<{ entries: Entry[] }>(server, `${sessionPath(instance, session, "transcript")}?after=${after}`);
      update((x) => addEntries(x, r.entries)); setErr("");
    } catch (e) { setErr(errorText(e)); }
    finally { loading.current = undefined; setLoaded(true); }
    if (me.again) await load(me.all);
  }, [server, instance, session]);

  useEffect(() => {
    if (!live && loaded) return;
    void load();
    void call<{ choices: Choice[] }>(server, sessionPath(instance, session, "choices")).then((r) => update((s) => ({ ...s, choices: r.choices }))).catch(() => {});
    void call<{ agents: { name: string; state: string }[] }>(server, `${instance.prefix}/api/agents`).then((r) => update((s) => ({ ...s, working: ["running", "waiting"].includes(r.agents.find((a) => a.name === session)?.state ?? "") }))).catch(() => {});
  }, [load, live]);
  useEffect(() => onEvent((ev) => {
    if (ev.channelKey !== session) return;
    let reload = false;
    update((s) => { const r = onLive(s, ev); reload = r.reload; return r.state; });
    if (reload || ["transcript", "turn_end", "tool"].includes(ev.type)) void load();
  }), [onEvent, session, load]);
  useFocusEffect(useCallback(() => showing(`${instance.id}\n${session}`), [instance.id, session]));

  const stop = () => void call(server, sessionPath(instance, session, "stop"), {}).catch((e) => setErr(errorText(e)));
  const fresh = () => Alert.alert(t("Start over?"), t("The agent forgets this conversation. What was said stays visible here."), [
    { text: t("Cancel"), style: "cancel" },
    { text: t("Start over"), style: "destructive", onPress: () => void call(server, sessionPath(instance, session, "reset"), {}).catch((e) => setErr(errorText(e))) },
  ]);
  useLayoutEffect(() => {
    navigation.setOptions({ title, headerRight: () => (
      <Pressable accessibilityRole="button" accessibilityLabel={t("Start over")} hitSlop={12} onPress={fresh} style={{ padding: 6 }}><Ionicons name="refresh" size={22} color={c.fg} /></Pressable>
    ) });
  }, [navigation, title, c.fg, session]);

  const attach = async () => {
    try {
      const r = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
      if (!r.canceled) setFiles((l) => [...l, ...r.assets.map((a) => ({ uri: a.uri, name: a.name }))].slice(0, MAX_FILES));
    } catch (e) { setErr(errorText(e)); }
  };
  const send = async () => {
    const body = text.trim();
    if ((!body && !files.length) || sending) return;
    setSending(true); setErr("");
    try {
      const ids: string[] = [];
      for (const f of files) {
        const r = await new File(f.uri).upload(`${server.base}${sessionPath(instance, session, "files")}?name=${encodeURIComponent(f.name)}`,
          { httpMethod: "POST", headers: { ...authHeaders(server), "content-type": "application/octet-stream" } });
        const j = JSON.parse(r.body || "{}") as { id?: string; error?: string };
        if (r.status !== 200 || !j.id) throw new Error(j.error ?? `HTTP ${r.status}`);
        ids.push(j.id);
      }
      await call(server, sessionPath(instance, session, "send"), { text: body, ...(ids.length ? { files: ids } : {}) });
      // Typed on meanwhile: that stays.
      setText((now) => (now.trim() === body ? "" : now)); setFiles([]);
    } catch (e) { setErr(errorText(e)); } finally { setSending(false); }
  };

  const rows = useMemo(() => {
    const out: Row[] = [];
    let prev = "";
    const add = (item: Row["item"]) => { const d = day(item.at); out.push({ key: item.key, item, ...(d !== prev ? { day: d } : {}) }); prev = d; };
    for (const it of toChat(state.entries)) if (!(it.type === "agent" && it.silent)) add(it);
    for (const [id, body] of Object.entries(state.drafts)) if (body.trim()) add({ type: "draft", key: `draft-${id}`, at: Date.now(), text: body });
    return out.reverse(); // the list is upside down: newest first
  }, [state.entries, state.drafts]);
  const empty = !text.trim() && !files.length;

  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={headerHeight} style={{ flex: 1, backgroundColor: c.bg }}>
      {!loaded ? <ActivityIndicator style={{ flex: 1 }} color={c.accent} /> : rows.length ? (
        // Selectable text takes the focus when touched; Android would scroll to it.
        <FlatList inverted scrollsChildToFocus={false} data={rows} keyExtractor={(r) => r.key} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 14, paddingVertical: 12, gap: 10 }} keyboardShouldPersistTaps="handled" keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
          renderItem={({ item: r }) => <View style={{ gap: 10 }}>{r.day ? <Text style={[s.day, { color: c.muted }]}>{r.day}</Text> : null}<Message item={r.item} me={phone?.id} working={state.working} /></View>} />
      ) : <View style={s.empty}><Note>{t("Write to {name}. The answer shows up here.", { name: identity.name })}</Note></View>}
      <View style={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 8, gap: 8 }}>
        {state.working ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActivityIndicator size="small" color={c.accent} />
          <View style={{ flex: 1 }}><Note>{t("{name} is working…", { name: identity.name })}</Note></View>
          <Pressable accessibilityRole="button" onPress={stop} hitSlop={8} style={{ padding: 8 }}><Text style={{ color: c.danger, fontWeight: "600" }}>{t("Stop")}</Text></Pressable>
        </View> : null}
        {state.choices.map((q) => <ChoiceCard key={q.id} choice={q} onDone={(id) => update((x) => ({ ...x, choices: x.choices.filter((y) => y.id !== id) }))} />)}
        {!live && loaded ? <Note tone="warn">{t("Connecting…")}</Note> : null}
        {err ? <Note tone="danger">{err}</Note> : null}
        {files.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{files.map((f, i) => (
          <Pressable key={f.uri} accessibilityRole="button" accessibilityLabel={t("Remove {name}", { name: f.name })} disabled={sending} onPress={() => setFiles((l) => l.filter((_, k) => k !== i))} style={[s.file, { backgroundColor: c.chip }]}>
            <Text numberOfLines={1} style={{ color: c.fg, flexShrink: 1 }}>{f.name}</Text><Ionicons name="close" size={16} color={c.muted} />
          </Pressable>
        ))}</View> : null}
        <View style={[s.composer, { backgroundColor: c.card, borderColor: c.line }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("Attach files")} disabled={sending || files.length >= MAX_FILES} onPress={() => void attach()} style={s.icon}><Ionicons name="add" size={26} color={c.muted} /></Pressable>
          <TextInput value={text} onChangeText={setText} multiline placeholder={t("Message")} accessibilityLabel={t("Message")} placeholderTextColor={c.muted} style={[s.input, { color: c.fg }]} />
          <Pressable accessibilityRole="button" accessibilityLabel={t("Send")} accessibilityState={{ disabled: empty || sending }} disabled={empty || sending} onPress={() => void send()} style={[s.icon, s.send, { backgroundColor: empty ? c.chip : c.accent }]}>
            {sending ? <ActivityIndicator size="small" color={c.accentFg} /> : <Ionicons name="arrow-up" size={22} color={empty ? c.muted : c.accentFg} />}
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function Message({ item: it, me, working }: { item: Row["item"]; me?: string; working: boolean }) {
  const c = useColors();
  if (it.type === "note") return <Text style={{ color: it.tone === "info" ? c.muted : c[it.tone === "warn" ? "warn" : "danger"], fontSize: 13, textAlign: "center" }}>{t(it.text)}</Text>;
  if (it.type === "tools") return <Tools calls={it.calls} working={working} />;
  if (it.type === "thinking") return <Fold title={t("Thinking")}><Md text={it.text} color={c.muted} /></Fold>;
  if (it.type === "msg") {
    const mine = it.from.kind === "human" && it.from.platform === "console" && it.from.id === me;
    const w = senderOf(it.from);
    return (
      <View style={[s.bubble, mine ? { alignSelf: "flex-end", backgroundColor: c.accent } : { alignSelf: "flex-start", backgroundColor: c.card, borderColor: c.line, borderWidth: StyleSheet.hairlineWidth }]}>
        {!mine ? <Text style={{ color: c.muted, fontSize: 13, fontWeight: "600" }}>{[w.name, w.sub].filter(Boolean).join(" · ")}</Text> : null}
        {it.reply ? <Text numberOfLines={2} style={{ color: mine ? c.accentFg : c.muted, opacity: 0.8, fontSize: 14, borderLeftWidth: 2, borderLeftColor: mine ? c.accentFg : c.muted, paddingLeft: 8 }}>{it.reply.snippet}</Text> : null}
        {/* One's own text as typed; Markdown colours don't suit the accent. */}
        {it.text.trim() ? mine ? <Text selectable style={{ color: c.accentFg, fontSize: 16, lineHeight: 23 }}>{it.text}</Text> : <Md text={it.text} /> : null}
        {it.files?.map((f, i) => <Text key={i} style={{ color: mine ? c.accentFg : c.fg }}>📎 {f.name ?? f.kind}</Text>)}
        <Text style={{ color: mine ? c.accentFg : c.muted, opacity: 0.8, fontSize: 12, alignSelf: "flex-end" }}>{time(it.at)}</Text>
      </View>
    );
  }
  return (
    <View style={{ gap: 6 }}>
      {it.type === "agent" && it.file ? <FileCard file={it.file} /> : null}
      {it.text ? <Md text={it.text} /> : null}
      {it.type === "agent" ? <Text style={{ color: c.muted, fontSize: 12 }}>{time(it.at)}</Text> : null}
    </View>
  );
}

function Fold({ title, state, children }: { title: string; state?: "running" | "failed"; children: React.ReactNode }) {
  const c = useColors();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 }}>
        <Ionicons name={open ? "chevron-down" : "chevron-forward"} size={14} color={c.muted} />
        <Text numberOfLines={open ? undefined : 1} style={{ color: c.muted, fontSize: 14, flexShrink: 1 }}>{title}</Text>
        {state === "running" ? <ActivityIndicator size="small" color={c.muted} /> : state === "failed" ? <Text style={{ color: c.danger, fontSize: 13 }}>{t("failed")}</Text> : null}
      </Pressable>
      {open ? <View style={{ borderLeftWidth: 2, borderLeftColor: c.line, paddingLeft: 12, gap: 8 }}>{children}</View> : null}
    </View>
  );
}
function Tools({ calls, working }: { calls: ToolCall[]; working: boolean }) {
  const stateOf = (x: ToolCall) => (x.ok === false ? "failed" as const : x.ok === undefined && !x.ended && working ? "running" as const : undefined);
  const one = (x: ToolCall) => {
    const st = stateOf(x);
    return (
      <Fold key={x.key} title={x.line} {...(st ? { state: st } : {})}>
        {x.reason ? <Note>{x.reason}</Note> : null}
        {x.allowed ? <Note>{t("Allowed by {rule}", { rule: x.allowed })}</Note> : null}
        {x.input ? <Mono text={x.input} /> : null}
        {x.result ? <Mono text={x.result} /> : null}
        {!x.input && !x.result ? <Note>{t("No details.")}</Note> : null}
      </Fold>
    );
  };
  if (calls.length === 1) return one(calls[0]!);
  const st = calls.some((x) => stateOf(x) === "running") ? "running" as const : calls.some((x) => x.ok === false) ? "failed" as const : undefined;
  return <Fold title={sameTool(calls) ?? `${t("{n} tool calls", { n: calls.length })} · ${calls.at(-1)!.line}`} {...(st ? { state: st } : {})}>{calls.map(one)}</Fold>;
}
function Mono({ text }: { text: string }) {
  const c = useColors();
  return <Text selectable style={{ fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 12, lineHeight: 17, color: c.fg, backgroundColor: c.chip, padding: 8, borderRadius: 6 }}>{text.length > 4000 ? `${text.slice(0, 4000)}…` : text}</Text>;
}

/** A file the agent sent: tap to save or open it elsewhere. */
function FileCard({ file }: { file: SentFile }) {
  const { server, instance } = useSession();
  const c = useColors();
  const [busy, setBusy] = useState(false);
  const url = `${server.base}${instance.prefix}/api/files/${encodeURIComponent(file.id)}`;
  const picture = file.kind === "image" && /\.(png|jpe?g|gif|webp)$/i.test(file.name);
  const open = async () => {
    setBusy(true);
    try {
      // In a folder of its own, so it keeps its name.
      const dir = new Directory(Paths.cache, "received", file.id);
      dir.create({ intermediates: true, idempotent: true });
      const to = new File(dir, file.name.replace(/[/\\]/g, "_"));
      if (!to.exists || to.size !== file.size) await File.downloadFileAsync(url, to, { headers: authHeaders(server), idempotent: true });
      await Sharing.shareAsync(to.uri);
    } catch (e) { Alert.alert(t("The file can't be opened"), errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${file.name}, ${fileSize(file.size)}`} onPress={() => void open()} disabled={busy} style={{ gap: 6, alignSelf: "flex-start", maxWidth: "100%" }}>
      {picture ? <Image source={{ uri: `${url}?inline=1`, headers: authHeaders(server) }} resizeMode="contain" style={{ width: 260, height: 200, borderRadius: 10, backgroundColor: c.chip }} /> : null}
      <View style={[s.file, { backgroundColor: c.chip, maxWidth: "100%" }]}>
        {busy ? <ActivityIndicator size="small" color={c.accent} /> : <Ionicons name="document-outline" size={18} color={c.accent} />}
        <Text numberOfLines={1} style={{ color: c.fg, flexShrink: 1 }}>{file.name}</Text><Text style={{ color: c.muted, fontSize: 13 }}>{fileSize(file.size)}</Text>
      </View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  day: { textAlign: "center", fontSize: 13, paddingVertical: 4 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  bubble: { maxWidth: "86%", borderRadius: 16, paddingHorizontal: 13, paddingVertical: 9, gap: 4 },
  composer: { flexDirection: "row", alignItems: "flex-end", borderWidth: 1, borderRadius: 24, padding: 4 },
  input: { flex: 1, fontSize: 16, lineHeight: 22, minHeight: 44, maxHeight: 150, paddingHorizontal: 6, paddingVertical: 10 },
  icon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  send: { borderRadius: 22 },
  file: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40, paddingHorizontal: 12, borderRadius: 10, maxWidth: 260 },
});
