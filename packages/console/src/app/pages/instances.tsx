// Instances (docs §17 M4): this console is a hub for the other UniQlaw instances on this machine (found on their
// own) and for remote ones, paired once by URL. Picking one points every page at it.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { AgentFace, identityOf, type Identity } from "../identity.tsx";
import { api, fmtTime, instance, prettyCode, selectInstance } from "../api.ts";

export interface HubInstance { id: string; name: string; kind: "self" | "local" | "remote"; url?: string; projectDir?: string; version?: string; online: boolean; error?: string }

export async function loadInstances(): Promise<HubInstance[]> {
  return (await api<{ instances: HubInstance[] }>("/api/hub/instances")).instances;
}

export function Instances({ onChange }: { onChange: () => void }) {
  const [list, setList] = useState<HubInstance[] | null>(null);
  const [error, setError] = useState("");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [pairing, setPairing] = useState<{ requestId: string; code: string; expiresAt: number; url: string; status: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [faces, setFaces] = useState<Record<string, Identity | null>>({});
  const baseOf = (i: HubInstance) => (i.kind === "self" ? "" : `/i/${encodeURIComponent(i.id)}`);
  const load = () => loadInstances().then((l) => {
    setList(l); onChange();
    for (const i of l) if (i.online) void identityOf(baseOf(i)).then((id) => setFaces((f) => ({ ...f, [i.id]: id })));
  }).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => { void load(); }, []);

  // Poll the remote while its operator approves.
  useEffect(() => {
    if (!pairing || pairing.status !== "pending") return;
    const t = setInterval(async () => {
      try {
        const r = await api<{ status: string; instance?: { id: string } }>("/api/hub/remotes/poll", { requestId: pairing.requestId });
        if (r.status !== "pending") { setPairing({ ...pairing, status: r.status }); if (r.status === "approved") void load(); }
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    }, 2000);
    return () => clearInterval(t);
  }, [pairing?.requestId, pairing?.status]);

  const add = async (e: Event) => {
    e.preventDefault(); setError(""); setBusy(true);
    try {
      const r = await api<{ requestId: string; code: string; expiresAt: number; url: string }>("/api/hub/remotes", { url, ...(name.trim() ? { name } : {}) });
      setPairing({ ...r, status: "pending" }); setUrl(""); setName("");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const remove = async (i: HubInstance) => {
    if (!confirm(t("Remove {name}? The hub signs out there; adding it again needs a new approval.", { name: i.name }))) return;
    try { await api(`/api/hub/remotes/${encodeURIComponent(i.id)}`, undefined, "DELETE"); if (instance.value === i.id) selectInstance(""); void load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const rename = async (i: HubInstance) => {
    const n = prompt(t("Name for this instance"), i.name);
    if (!n?.trim()) return;
    try { await api(`/api/hub/remotes/${encodeURIComponent(i.id)}/rename`, { name: n }); void load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  return (
    <div class="stack">
      <section class="card pad">
        <div class="toolbar">
          <h1 style="margin:0">{t("Instances")}</h1>
          <span class="spacer" />
          <button onClick={() => void load()}>{t("Refresh")}</button>
        </div>
        <p class="muted small">{t("Pages show the instance picked here or in the header. Instances on this machine show up on their own; remote ones are added below. Requests to them go through this console, which holds their credentials.")}</p>
        {error && <p class="error">{error}</p>}
        {!list ? <p class="muted">{t("Loading…")}</p> : (
          <div class="scroll-x">
            <table>
              <thead><tr><th>{t("Name")}</th><th>{t("Where")}</th><th>{t("Version")}</th><th>{t("State")}</th><th /></tr></thead>
              <tbody>{list.map((i) => {
                const cur = (instance.value || list.find((x) => x.kind === "self")?.id) === i.id;
                return (
                  <tr key={i.id} class={cur ? "sel" : ""}>
                    <td><span class="who-cell"><AgentFace id={faces[i.id] ?? { name: i.name }} base={baseOf(i)} class="sm" /><span><strong>{faces[i.id]?.name ?? i.name}</strong>{faces[i.id] && faces[i.id]!.name !== i.name && <span class="muted small"> · {i.name}</span>} <span class="muted small mono">{i.id}</span></span></span></td>
                    <td class="small">{i.kind === "self" ? t("this console") : i.kind === "local" ? <span class="mono">{i.projectDir}</span> : <span class="mono">{i.url}</span>}</td>
                    <td class="small">{i.version ?? "—"}</td>
                    <td><span class={`state ${i.online ? "running" : ""}`} title={i.error}>{i.online ? t("online") : i.error ?? t("offline")}</span></td>
                    <td class="actions">
                      <button class={cur ? "" : "primary"} disabled={cur || !i.online} onClick={() => selectInstance(i.kind === "self" ? "" : i.id)}>{cur ? t("Shown") : t("Show")}</button>
                      {i.kind === "remote" && <button class="ghost" onClick={() => rename(i)}>{t("Rename")}</button>}
                      {i.kind === "remote" && <button class="ghost danger" onClick={() => remove(i)}>{t("Remove")}</button>}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </section>
      <section class="card pad">
        <h2>{t("Add a remote instance")}</h2>
        <form class="actions" onSubmit={add}>
          <input style="flex:2;min-width:220px" placeholder="https://claw.example.net" value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} required />
          <input style="flex:1;min-width:120px" placeholder={t("Name (optional)")} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <button class="primary" disabled={busy || !url.trim()}>{t("Pair")}</button>
        </form>
        {pairing && (
          <div style="margin-top:12px">
            {pairing.status === "pending" && <>
              <p class="small">{t("Approve this hub on {url}: run one of these there, or approve it from a console already paired with it. Expires {time}.", { url: pairing.url, time: fmtTime(pairing.expiresAt) })} <code>uniqlaw console approve {pairing.code}</code> · <code>/pair approve {pairing.code}</code></p>
              <div class="code">{prettyCode(pairing.code)}</div>
              <p class="muted small">{t("Waiting for approval…")}</p>
            </>}
            {pairing.status === "approved" && <p class="notice">{t("Paired. It is in the list above.")}</p>}
            {pairing.status !== "pending" && pairing.status !== "approved" && <p class="notice warn">{pairing.status === "denied" ? t("The request was denied. Pair again to retry.") : t("The request expired or is gone. Pair again to retry.")}</p>}
          </div>
        )}
        <p class="muted small" style="margin-bottom:0">{t("Use https for anything outside your own network: the hub sends its device token to that address on every request.")}</p>
      </section>
    </div>
  );
}
