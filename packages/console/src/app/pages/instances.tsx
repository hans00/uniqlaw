// Instances (docs §17 M4): this console is a hub for the other UniQlaw instances on this machine (found on their
// own) and for remote ones, paired once by URL. Picking one points every page at it.
import { useEffect, useState } from "preact/hooks";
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

  const load = () => loadInstances().then((l) => { setList(l); onChange(); }).catch((e) => setError(e instanceof Error ? e.message : String(e)));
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
    if (!confirm(`Remove ${i.name}? The hub signs out there; adding it again needs a new approval.`)) return;
    try { await api(`/api/hub/remotes/${encodeURIComponent(i.id)}`, undefined, "DELETE"); if (instance.value === i.id) selectInstance(""); void load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const rename = async (i: HubInstance) => {
    const n = prompt("Name for this instance", i.name);
    if (!n?.trim()) return;
    try { await api(`/api/hub/remotes/${encodeURIComponent(i.id)}/rename`, { name: n }); void load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  return (
    <div class="stack">
      <section class="card pad">
        <div class="toolbar">
          <h1 style="margin:0">Instances</h1>
          <span class="spacer" />
          <button onClick={() => void load()}>Refresh</button>
        </div>
        <p class="muted small">Pages show the instance picked here or in the header. Instances on this machine show up on their own; remote ones are added below. Requests to them go through this console, which holds their credentials.</p>
        {error && <p class="error">{error}</p>}
        {!list ? <p class="muted">Loading…</p> : (
          <div class="scroll-x">
            <table>
              <thead><tr><th>Name</th><th>Where</th><th>Version</th><th>State</th><th /></tr></thead>
              <tbody>{list.map((i) => {
                const cur = (instance.value || list.find((x) => x.kind === "self")?.id) === i.id;
                return (
                  <tr key={i.id} class={cur ? "sel" : ""}>
                    <td><strong>{i.name}</strong> <span class="muted small mono">{i.id}</span></td>
                    <td class="small">{i.kind === "self" ? "this console" : i.kind === "local" ? <span class="mono">{i.projectDir}</span> : <span class="mono">{i.url}</span>}</td>
                    <td class="small">{i.version ?? "—"}</td>
                    <td><span class={`state ${i.online ? "running" : ""}`} title={i.error}>{i.online ? "online" : i.error ?? "offline"}</span></td>
                    <td class="actions">
                      <button class={cur ? "" : "primary"} disabled={cur || !i.online} onClick={() => selectInstance(i.kind === "self" ? "" : i.id)}>{cur ? "Shown" : "Show"}</button>
                      {i.kind === "remote" && <button class="ghost" onClick={() => rename(i)}>Rename</button>}
                      {i.kind === "remote" && <button class="ghost danger" onClick={() => remove(i)}>Remove</button>}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </section>
      <section class="card pad">
        <h2>Add a remote instance</h2>
        <form class="actions" onSubmit={add}>
          <input style="flex:2;min-width:220px" placeholder="https://claw.example.net" value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} required />
          <input style="flex:1;min-width:120px" placeholder="Name (optional)" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <button class="primary" disabled={busy || !url.trim()}>Pair</button>
        </form>
        {pairing && (
          <div style="margin-top:12px">
            {pairing.status === "pending" && <>
              <p class="small">Approve this hub on <span class="mono">{pairing.url}</span>: <code>uniqlaw console approve {pairing.code}</code>, <code>/pair approve {pairing.code}</code> in an operator chat there, or from a console already paired with it. Expires {fmtTime(pairing.expiresAt)}.</p>
              <div class="code">{prettyCode(pairing.code)}</div>
              <p class="muted small">Waiting for approval…</p>
            </>}
            {pairing.status === "approved" && <p class="notice">Paired. It is in the list above.</p>}
            {pairing.status !== "pending" && pairing.status !== "approved" && <p class="notice warn">The request {pairing.status === "denied" ? "was denied" : "expired or is gone"}. Pair again to retry.</p>}
          </div>
        )}
        <p class="muted small" style="margin-bottom:0">Use https for anything outside your own network: the hub sends its device token to that address on every request.</p>
      </section>
    </div>
  );
}
