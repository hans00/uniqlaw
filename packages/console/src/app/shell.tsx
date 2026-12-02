import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { api, instance, selectInstance, subscribe, type RuntimeEvent } from "./api.ts";
import type { Me } from "./main.tsx";
import { Sessions } from "./pages/sessions.tsx";
import { Jobs } from "./pages/jobs.tsx";
import { Logs } from "./pages/logs.tsx";
import { Devices } from "./pages/devices.tsx";
import { Settings } from "./pages/settings.tsx";
import { Dreams } from "./pages/dreams.tsx";
import { Graph } from "./pages/graph.tsx";
import { Office } from "./pages/office.tsx";
import { ThemePicker } from "./theme-picker.tsx";
import { AgentFace, identity, loadIdentity } from "./identity.tsx";
import { LANGS, N, lang, langChosen, setLang, t, type Lang } from "./i18n.ts";
import { Instances, loadInstances, type HubInstance } from "./pages/instances.tsx";

const TABS = { sessions: N("Sessions"), graph: N("Graph"), office: N("Office"), jobs: N("Jobs"), dreams: N("Dreams"), settings: N("Settings"), logs: N("Logs"), devices: N("Devices"), instances: N("Instances") } as const;
type Tab = keyof typeof TABS;
const tabFromHash = (): Tab => { const h = location.hash.slice(1).split("/")[0]!; return h in TABS ? h as Tab : "sessions"; };

export const tab = signal<Tab>(tabFromHash());
export const live = signal(false);
/** A session another page asked the Sessions page to open. */
export const openSession = signal<string | null>(null);
/** Every runtime event, for pages to react to. */
const listeners = new Set<(ev: RuntimeEvent) => void>();
export function onEvent(fn: (ev: RuntimeEvent) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const inst = instance.value;
  useEffect(() => { live.value = false; return subscribe((ev) => { for (const l of listeners) l(ev); }, (v) => { live.value = v; }); }, [inst]);
  // Identity of the shown instance (favicon, title, header, chat); re-read when the tab comes back (settings may have changed).
  useEffect(() => { void loadIdentity(); const f = () => { if (document.visibilityState === "visible") void loadIdentity(); }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, [inst]);
  const [others, setOthers] = useState<HubInstance[]>([]);
  const refreshInstances = () => loadInstances().then((l) => {
    setOthers(l);
    if (instance.value && !l.some((i) => i.id === instance.value)) selectInstance("");   // gone: back to this one
  }).catch(() => {});
  useEffect(() => { void refreshInstances(); }, []);
  useEffect(() => { const f = () => { tab.value = tabFromHash(); }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  const logout = async () => {
    if (!confirm(t("Sign this browser out? It will need to be paired again."))) return;
    await api("/api/console/logout", {}); onSignedOut();
  };
  return (
    <>
      <header class="top">
        <span class="brand" title={`UniQlaw v${me.version}`}><AgentFace class="sm" /><strong>{identity.value?.name ?? "UniQlaw"}</strong></span>
        <nav>{(Object.keys(TABS) as Tab[]).map((k) => <a href={`#${k}`} class={tab.value === k ? "active" : ""} aria-current={tab.value === k ? "page" : undefined}>{t(TABS[k])}</a>)}</nav>
        <span class="spacer" />
        {others.length > 1 && (
          <select class="instance-pick" title={t("Instance shown by the pages")} value={inst || others.find((i) => i.kind === "self")?.id}
            onFocus={() => void refreshInstances()}
            onChange={(e) => { const id = (e.target as HTMLSelectElement).value; selectInstance(others.find((i) => i.id === id)?.kind === "self" ? "" : id); }}>
            {others.map((i) => <option value={i.id} disabled={!i.online}>{i.name}{i.kind === "self" ? ` (${t("this")})` : i.kind === "remote" ? ` (${t("remote")})` : ""}{i.online ? "" : ` — ${t("offline")}`}</option>)}
          </select>
        )}
        <select class="lang-pick" aria-label={t("Language")} title={t("Language")} value={langChosen() ? lang.value : ""}
          onChange={(e) => { const v = (e.target as HTMLSelectElement).value; setLang(v ? v as Lang : null); }}>
          <option value="">🌐 {t("Browser language")}</option>
          {(Object.keys(LANGS) as Lang[]).map((l) => <option value={l}>{LANGS[l]}</option>)}
        </select>
        <ThemePicker />
        <span class={`pill ${live.value ? "on" : "off"}`} title={t("live event stream")}>{live.value ? t("live") : t("offline")}</span>
        <span class="muted small" title={me.auth === "device" ? `device ${me.device?.id}` : undefined}>{me.auth === "device" ? me.device?.name : me.auth}</span>
        {me.auth !== "local" && <button class="ghost" onClick={logout}>{t("Sign out")}</button>}
      </header>
      {inst && <div class="via-bar">{t("Showing {name} through this console.", { name: others.find((i) => i.id === inst)?.name ?? inst })} <a href="#instances" onClick={() => selectInstance("")}>{t("Back to this instance")}</a></div>}
      <main key={inst}>
        {tab.value === "sessions" && <Sessions />}
        {tab.value === "graph" && <Graph />}
        {tab.value === "office" && <Office />}
        {tab.value === "jobs" && <Jobs />}
        {tab.value === "dreams" && <Dreams />}
        {tab.value === "settings" && <Settings />}
        {tab.value === "logs" && <Logs />}
        {tab.value === "devices" && <Devices me={me} />}
        {tab.value === "instances" && <Instances onChange={() => void refreshInstances()} />}
      </main>
    </>
  );
}
