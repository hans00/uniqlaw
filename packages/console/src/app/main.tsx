import { render } from "preact";
import { signal } from "@preact/signals";
import { api, ApiError, hubMode } from "./api.ts";
import { Pair } from "./pair.tsx";
import { Shell } from "./shell.tsx";
import { applyLang, t } from "./i18n.ts";
import { applyTheme, setServerTheme, type Theme } from "./theme.ts";

export interface Me { auth: "admin" | "device" | "local"; device?: { id: string; name: string }; version: string; theme?: Theme; hub?: boolean }

const me = signal<Me | "loading" | "pair" | { error: string }>("loading");

export async function refreshMe() {
  try { const m = await api<Me>("/api/console/me"); hubMode.value = !!m.hub; setServerTheme(m.theme); me.value = m; }
  catch (e) {
    if (e instanceof ApiError && e.status === 401) { hubMode.value = !!e.body?.hub; me.value = "pair"; }
    else me.value = { error: e instanceof Error ? e.message : String(e) };
  }
}

function App() {
  const m = me.value;
  if (m === "loading") return <div class="center muted">{t("Loading…")}</div>;
  if (m === "pair") return <Pair onPaired={refreshMe} />;
  if ("error" in m) return <div class="center"><p class="error">{m.error}</p><button onClick={refreshMe}>{t("Retry")}</button></div>;
  return <Shell me={m} onSignedOut={refreshMe} />;
}

applyTheme();
applyLang();
render(<App />, document.getElementById("app")!);
void refreshMe();
