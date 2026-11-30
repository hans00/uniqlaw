// Paired browsers and open pairing requests (docs §17).
import { useEffect, useState } from "preact/hooks";
import { api, fmtTime, prettyCode } from "../api.ts";
import type { Me } from "../main.tsx";

interface Req { id: string; code: string; name: string; ip?: string; userAgent?: string; createdAt: number; expiresAt: number }
interface Device { id: string; name: string; createdAt: number; approvedBy: string; lastSeenAt: number; lastIp?: string; userAgent?: string }

export function Devices({ me }: { me: Me }) {
  const [data, setData] = useState<{ pending: Req[]; devices: Device[] } | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const load = async () => { try { setData(await api("/api/console/devices")); } catch (e) { setErr(String(e)); } };
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  const act = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/console/devices", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };

  if (!data) return <p class="muted">Loading…</p>;
  return (
    <div class="stack">
      {err && <p class="error">{err}</p>}
      <section class="card pad">
        <h2>Pairing requests</h2>
        {!data.pending.length ? <p class="muted">None. A new browser that opens this console shows a code here.</p> : (
          <table>
            <thead><tr><th>Code</th><th>Name</th><th>From</th><th>Expires</th><th /></tr></thead>
            <tbody>{data.pending.map((r) => (
              <tr><td class="mono">{prettyCode(r.code)}</td><td>{r.name}</td><td>{r.ip ?? "—"}</td><td>{fmtTime(r.expiresAt)}</td>
                <td class="actions"><button class="primary" onClick={() => act({ action: "approve", code: r.code })}>Approve</button>
                  <button onClick={() => act({ action: "deny", code: r.code })}>Deny</button></td></tr>
            ))}</tbody>
          </table>
        )}
        <p class="muted small">Only approve a code you can see on a screen you trust.</p>
      </section>
      <section class="card pad">
        <h2>Paired browsers</h2>
        {!data.devices.length ? <p class="muted">None.</p> : (
          <table>
            <thead><tr><th>Name</th><th>Approved by</th><th>Paired</th><th>Last seen</th><th /></tr></thead>
            <tbody>{data.devices.map((d) => (
              <tr>
                <td>{editing?.id === d.id
                  ? <form onSubmit={(e) => { e.preventDefault(); void act({ action: "rename", id: d.id, name: editing.name }); setEditing(null); }}>
                      <input value={editing.name} maxLength={64} onInput={(e) => setEditing({ id: d.id, name: (e.target as HTMLInputElement).value })} autoFocus /></form>
                  : <>{d.name}{me.device?.id === d.id && <span class="pill on">this browser</span>}</>}</td>
                <td>{d.approvedBy}</td><td>{fmtTime(d.createdAt)}</td><td>{fmtTime(d.lastSeenAt)}{d.lastIp ? ` (${d.lastIp})` : ""}</td>
                <td class="actions"><button onClick={() => setEditing({ id: d.id, name: d.name })}>Rename</button>
                  <button class="danger" onClick={() => { if (confirm(`Revoke ${d.name}? It will have to pair again.`)) void act({ action: "revoke", id: d.id }); }}>Revoke</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}
