// Markdown of a message, drawn with native text (the console's parser, md-parse.ts).
import { memo, type ReactNode } from "react";
import { Linking, Platform, ScrollView, StyleSheet, Text, View, type TextStyle } from "react-native";
import { copyText } from "./copied.tsx";
import { t } from "./i18n.ts";
import { parseMd, type Block, type Inline } from "./shared.ts";
import { useColors, type Colors } from "./theme.ts";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";
const INLINE: Partial<Record<Inline["t"], TextStyle>> = { strong: { fontWeight: "700" }, em: { fontStyle: "italic" }, s: { textDecorationLine: "line-through" } };

function spans(l: Inline[], c: Colors): ReactNode[] {
  return l.map((n, i) => {
    switch (n.t) {
      case "text": return n.text;
      case "br": return "\n";
      // A tap copies it (copied.tsx says so), as in the web console and the desktop app.
      case "code": return <Text key={i} accessibilityRole="button" accessibilityHint={t("Copy")} suppressHighlighting onPress={() => void copyText(n.text)} style={{ fontFamily: MONO, fontSize: 14, backgroundColor: c.chip }}>{n.text}</Text>;
      case "link": return <Text key={i} accessibilityRole="link" style={{ color: c.accent, textDecorationLine: "underline" }} onPress={() => void Linking.openURL(n.href).catch(() => {})}>{spans(n.children, c)}</Text>;
      default: return <Text key={i} style={INLINE[n.t]}>{spans(n.children, c)}</Text>;
    }
  });
}

const HEADING = [20, 18, 17, 16, 16, 16];
function draw(b: Block, key: number, c: Colors, color: string): ReactNode {
  const text = [s.text, { color }];
  switch (b.t) {
    case "p": return <Text key={key} selectable style={text}>{spans(b.children, c)}</Text>;
    case "heading": return <Text key={key} selectable accessibilityRole="header" style={[text, { fontWeight: "700", fontSize: HEADING[b.level - 1] ?? 16, lineHeight: (HEADING[b.level - 1] ?? 16) * 1.35 }]}>{spans(b.children, c)}</Text>;
    case "hr": return <View key={key} style={{ height: StyleSheet.hairlineWidth, backgroundColor: c.muted, marginVertical: 6 }} />;
    case "code": return (
      <ScrollView key={key} horizontal scrollsChildToFocus={false} style={[s.code, { backgroundColor: c.chip, borderColor: c.line }]} contentContainerStyle={{ padding: 10 }}>
        <Text selectable style={{ fontFamily: MONO, fontSize: 13, lineHeight: 19, color: c.fg }}>{b.text}</Text>
      </ScrollView>
    );
    case "quote": return <View key={key} style={{ borderLeftWidth: 3, borderLeftColor: c.muted, paddingLeft: 10, gap: 6 }}>{b.children.map((x, i) => draw(x, i, c, c.muted))}</View>;
    case "list": return (
      <View key={key} style={{ gap: 4 }}>{b.items.map((it, i) => (
        <View key={i} style={{ flexDirection: "row", gap: 6 }}>
          <Text style={[text, { minWidth: 16 }]}>{it.task !== undefined ? (it.task ? "☑" : "☐") : b.ordered ? `${b.start + i}.` : "•"}</Text>
          {/* Not flex: 1. A bubble is as wide as its content, and that would count as no width: the text then wraps to more lines than there is room for. */}
          <View style={{ flexShrink: 1, gap: 4 }}>{it.children.map((x, k) => draw(x, k, c, color))}</View>
        </View>
      ))}</View>
    );
    case "table": {
      const row = (cells: Inline[][], head: boolean, k: number) => (
        <View key={k} style={{ flexDirection: "row", borderTopWidth: head ? 0 : StyleSheet.hairlineWidth, borderColor: c.line }}>
          {cells.map((cell, i) => <Text key={i} selectable style={[text, s.cell, { textAlign: b.align[i] ?? "left", fontWeight: head ? "700" : "400" }]}>{spans(cell, c)}</Text>)}
        </View>
      );
      return <ScrollView key={key} horizontal scrollsChildToFocus={false}><View style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: c.line, borderRadius: 8 }}>{row(b.head, true, -1)}{b.rows.map((r, i) => row(r, false, i))}</View></ScrollView>;
    }
  }
}

export const Md = memo(function Md({ text, color }: { text: string; color?: string }) {
  const c = useColors();
  return <View style={{ gap: 8 }}>{parseMd(text).map((b, i) => draw(b, i, c, color ?? c.fg))}</View>;
});

const s = StyleSheet.create({
  text: { fontSize: 16, lineHeight: 23 },
  code: { borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, flexGrow: 0 },
  cell: { width: 140, paddingHorizontal: 8, paddingVertical: 6, fontSize: 14, lineHeight: 20 },
});
