// Copying a piece of text with one tap (inline code in a message, md.tsx), and the word that says so: "Copied", for a
// moment, at the bottom of the screen.
import { useEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { saysCopied } from "./app-logic.ts";
import { t } from "./i18n.ts";
import { useColors } from "./theme.ts";

const listeners = new Set<() => void>();

export async function copyText(text: string): Promise<void> {
  try { await Clipboard.setStringAsync(text); } catch { return; }
  if (!saysCopied(Platform.OS, Platform.Version)) for (const l of listeners) l();
}

/** Mounted once, over everything (app.tsx). */
export function CopiedHint() {
  const c = useColors();
  const [n, setN] = useState(0);
  useEffect(() => { const on = () => setN((x) => x + 1); listeners.add(on); return () => { listeners.delete(on); }; }, []);
  const [shown, setShown] = useState(false);
  useEffect(() => { if (!n) return; setShown(true); const timer = setTimeout(() => setShown(false), 1400); return () => clearTimeout(timer); }, [n]);
  if (!shown) return null;
  return (
    <View pointerEvents="none" accessibilityLiveRegion="polite" style={{ position: "absolute", left: 0, right: 0, bottom: 96, alignItems: "center" }}>
      <View style={{ backgroundColor: c.fg, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 7 }}>
        <Text accessibilityRole="alert" style={{ color: c.bg, fontSize: 14, fontWeight: "600" }}>{t("Copied")}</Text>
      </View>
    </View>
  );
}
