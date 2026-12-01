import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { api, subscribe, type RuntimeEvent } from "./api.ts";
import type { Me } from "./main.tsx";
import { Sessions } from "./pages/sessions.tsx";
import { Jobs } from "./pages/jobs.tsx";
import { Logs } from "./pages/logs.tsx";
import { Devices } from "./pages/devices.tsx";
import { Settings } from "./pages/settings.tsx";
import { Dreams } from "./pages/dreams.tsx";
import { ThemePicker } from "./theme-picker.tsx";

const TABS = { sessions: "Sessions", jobs: "Jobs", dreams: "Dreams", settings: "Settings", logs: "Logs", devices: "Devices" } as const;
type Tab = keyof typeof TABS;
const tabFromHash = (): Tab => { const h = location.hash.slice(1); return h in TABS ? h as Tab : "sessions"; };

export const tab = signal<Tab>(tabFromHash());
export const live = signal(false);
/** Every runtime event, for pages to react to. */
const listeners = new Set<(ev: RuntimeEvent) => void>();
export function onEvent(fn: (ev: RuntimeEvent) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  useEffect(() => subscribe((ev) => { for (const l of listeners) l(ev); }, (v) => { live.value = v; }), []);
  useEffect(() => { const f = () => { tab.value = tabFromHash(); }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  const logout = async () => {
    if (!confirm("Sign this browser out? It will need to be paired again.")) return;
    await api("/api/console/logout", {}); onSignedOut();
  };
  return (
    <>
      <header class="top">
        <strong class="brand">UniQlaw</strong>
        <span class="muted small">v{me.version}</span>
        <nav>{(Object.keys(TABS) as Tab[]).map((t) => <a href={`#${t}`} class={tab.value === t ? "active" : ""}>{TABS[t]}</a>)}</nav>
        <span class="spacer" />
        <ThemePicker />
        <span class={`pill ${live.value ? "on" : "off"}`} title="live event stream">{live.value ? "live" : "offline"}</span>
        <span class="muted small" title={me.auth === "device" ? `device ${me.device?.id}` : undefined}>{me.auth === "device" ? me.device?.name : me.auth}</span>
        {me.auth !== "local" && <button class="ghost" onClick={logout}>Sign out</button>}
      </header>
      <main>
        {tab.value === "sessions" && <Sessions />}
        {tab.value === "jobs" && <Jobs />}
        {tab.value === "dreams" && <Dreams />}
        {tab.value === "settings" && <Settings />}
        {tab.value === "logs" && <Logs />}
        {tab.value === "devices" && <Devices me={me} />}
      </main>
    </>
  );
}
