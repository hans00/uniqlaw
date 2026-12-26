import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { api, hubMode, instance, selectInstance, subscribe, type RuntimeEvent } from "./api.ts";
import type { Me } from "./main.tsx";
import { Sessions } from "./pages/sessions.tsx";
import { Apps } from "./pages/apps.tsx";
import { Jobs } from "./pages/jobs.tsx";
import { Logs } from "./pages/logs.tsx";
import { Devices } from "./pages/devices.tsx";
import { Computers } from "./pages/computers.tsx";
import { Settings } from "./pages/settings.tsx";
import { Permissions } from "./pages/permissions.tsx";
import { Dreams } from "./pages/dreams.tsx";
import { Graph } from "./pages/graph.tsx";
import { Office } from "./pages/office.tsx";
import { ThemePicker } from "./theme-picker.tsx";
import { AgentFace, identity, loadIdentity } from "./identity.tsx";
import { LANGS, N, lang, langChosen, setLang, t, type Lang } from "./i18n.ts";
import { Instances, loadInstances, type HubInstance } from "./pages/instances.tsx";

const TABS = { sessions: N("Sessions"), apps: N("Apps"), graph: N("Graph"), office: N("Office"), jobs: N("Jobs"), dreams: N("Dreams"), settings: N("Settings"), permissions: N("Permissions"), logs: N("Logs"), devices: N("Devices"), computers: N("Computers"), instances: N("Instances") } as const;
type Tab = keyof typeof TABS;
const tabFromHash = (): Tab => { const h = location.hash.slice(1).split("/")[0]!; return h in TABS ? h as Tab : "sessions"; };

export const tab = signal<Tab>(tabFromHash());
/** Pages about the hub itself (its instances, its sign-ins): open on the hub even with no instance to show. */
const HUB_OWN = new Set<Tab>(["instances", "devices"]);
export const live = signal(false);
/** A session another page asked the Sessions page to open. */
export const openSession = signal<string | null>(null);
/** Every runtime event, for pages to react to. */
const listeners = new Set<(ev: RuntimeEvent) => void>();
export function onEvent(fn: (ev: RuntimeEvent) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const inst = instance.value;
  const hub = hubMode.value;
  const [others, setOthers] = useState<HubInstance[]>([]);
  // On the hub every page shows one instance: the picked one while it is listed, else the first online one.
  const shown = hub ? others.find((i) => i.id === inst && i.online) : undefined;
  const ready = !hub || !!shown;
  useEffect(() => { live.value = false; if (!ready) return; return subscribe((ev) => { for (const l of listeners) l(ev); }, (v) => { live.value = v; }); }, [inst, ready]);
  // Identity of the shown instance (favicon, title, header, chat); re-read when the tab comes back (settings may have changed).
  useEffect(() => { if (!ready) return; void loadIdentity(); const f = () => { if (document.visibilityState === "visible") void loadIdentity(); }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, [inst, ready]);
  const refreshInstances = () => (hubMode.value ? loadInstances() : Promise.resolve([])).then((l) => {
    setOthers(l);
    if (hubMode.value && !l.some((i) => i.id === instance.value && i.online)) selectInstance(l.find((i) => i.online)?.id ?? "");
  }).catch(() => {});
  useEffect(() => { void refreshInstances(); }, [hub]);
  useEffect(() => { const f = () => { tab.value = tabFromHash(); }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  const logout = async () => {
    if (!confirm(t("Sign this browser out? It will need to be paired again."))) return;
    await api("/api/console/logout", {}); onSignedOut();
  };
  return (
    <>
      <header class="top">
        <span class="brand" title={`UniQlaw v${me.version}`}><AgentFace class="sm" /><strong>{identity.value?.name ?? "UniQlaw"}</strong></span>
        <nav>{(Object.keys(TABS) as Tab[]).filter((k) => hub ? (ready || HUB_OWN.has(k)) : k !== "instances").map((k) => <a href={`#${k}`} class={tab.value === k ? "active" : ""} aria-current={tab.value === k ? "page" : undefined}>{t(TABS[k])}</a>)}</nav>
        <span class="spacer" />
        {hub && others.length > 0 && (
          <select class="instance-pick" title={t("Instance shown by the pages")} value={inst}
            onFocus={() => void refreshInstances()}
            onChange={(e) => selectInstance((e.target as HTMLSelectElement).value)}>
            {others.map((i) => <option value={i.id} disabled={!i.online}>{i.name}{i.kind === "remote" ? ` (${t("remote")})` : ""}{i.online ? "" : ` — ${t("offline")}`}</option>)}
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
      <main key={hub ? shown?.id ?? "" : ""}>
        {hub && (tab.value === "instances" || (!ready && !HUB_OWN.has(tab.value))) && <Instances onChange={() => void refreshInstances()} />}
        {hub && !ready && tab.value === "devices" && <Devices me={me} />}
        {ready && tab.value !== "instances" && <>
        {tab.value === "sessions" && <Sessions />}
        {tab.value === "apps" && <Apps />}
        {tab.value === "graph" && <Graph />}
        {tab.value === "office" && <Office />}
        {tab.value === "jobs" && <Jobs />}
        {tab.value === "dreams" && <Dreams />}
        {tab.value === "settings" && <Settings />}
        {tab.value === "permissions" && <Permissions />}
        {tab.value === "logs" && <Logs />}
        {tab.value === "devices" && <Devices me={me} />}
        {tab.value === "computers" && <Computers />}
        </>}
      </main>
    </>
  );
}
