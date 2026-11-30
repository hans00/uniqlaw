import { render } from "preact";
import { signal } from "@preact/signals";
import { api, ApiError } from "./api.ts";
import { Pair } from "./pair.tsx";
import { Shell } from "./shell.tsx";

export interface Me { auth: "admin" | "device" | "local"; device?: { id: string; name: string }; version: string }

const me = signal<Me | "loading" | "pair" | { error: string }>("loading");

export async function refreshMe() {
  try { me.value = await api<Me>("/api/console/me"); }
  catch (e) { me.value = e instanceof ApiError && e.status === 401 ? "pair" : { error: e instanceof Error ? e.message : String(e) }; }
}

function App() {
  const m = me.value;
  if (m === "loading") return <div class="center muted">Loading…</div>;
  if (m === "pair") return <Pair onPaired={refreshMe} />;
  if ("error" in m) return <div class="center"><p class="error">{m.error}</p><button onClick={refreshMe}>Retry</button></div>;
  return <Shell me={m} onSignedOut={refreshMe} />;
}

render(<App />, document.getElementById("app")!);
void refreshMe();
