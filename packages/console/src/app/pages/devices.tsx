// Paired browsers and open pairing requests (docs §17), and chat users paired by DM.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { api, fmtTime, prettyCode } from "../api.ts";
import type { Me } from "../main.tsx";

interface Req { id: string; code: string; name: string; ip?: string; userAgent?: string; createdAt: number; expiresAt: number }
interface ChatReq { code: string; platform: string; userId: string; name: string; username?: string; createdAt: number; expiresAt: number }
interface ChatUser { platform: string; userId: string; name: string; approvedAt: number }
interface Device { id: string; name: string; createdAt: number; approvedBy: string; lastSeenAt: number; lastIp?: string; userAgent?: string }

export function Devices({ me }: { me: Me }) {
  const [data, setData] = useState<{ pending: Req[]; devices: Device[] } | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [chat, setChat] = useState<{ pending: ChatReq[]; paired: ChatUser[] } | null>(null);
  const load = async () => {
    try { setData(await api("/api/console/devices")); } catch (e) { setErr(String(e)); }
    try { setChat(await api("/api/pairing")); } catch {}
  };
  const chatAct = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/pairing", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  const act = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/console/devices", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };

  if (!data) return <p class="muted">{t("Loading…")}</p>;
  return (
    <div class="stack">
      {err && <p class="error">{err}</p>}
      <section class="card pad">
        <h2>{t("Pairing requests")}</h2>
        {!data.pending.length ? <p class="muted">{t("None. A new browser that opens this console shows a code here.")}</p> : (
          <table>
            <thead><tr><th>{t("Code")}</th><th>{t("Name")}</th><th>{t("From")}</th><th>{t("Expires")}</th><th /></tr></thead>
            <tbody>{data.pending.map((r) => (
              <tr><td class="mono">{prettyCode(r.code)}</td><td>{r.name}</td><td>{r.ip ?? "—"}</td><td>{fmtTime(r.expiresAt)}</td>
                <td class="actions"><button class="primary" onClick={() => act({ action: "approve", code: r.code })}>{t("Approve")}</button>
                  <button onClick={() => act({ action: "deny", code: r.code })}>{t("Deny")}</button></td></tr>
            ))}</tbody>
          </table>
        )}
        <p class="muted small">{t("Only approve a code you can see on a screen you trust.")}</p>
      </section>
      <section class="card pad">
        <h2>{t("Paired browsers")}</h2>
        {!data.devices.length ? <p class="muted">{t("None.")}</p> : (
          <table>
            <thead><tr><th>{t("Name")}</th><th>{t("Approved by")}</th><th>{t("Paired")}</th><th>{t("Last seen")}</th><th /></tr></thead>
            <tbody>{data.devices.map((d) => (
              <tr>
                <td>{editing?.id === d.id
                  ? <form onSubmit={(e) => { e.preventDefault(); void act({ action: "rename", id: d.id, name: editing.name }); setEditing(null); }}>
                      <input value={editing.name} maxLength={64} onInput={(e) => setEditing({ id: d.id, name: (e.target as HTMLInputElement).value })} autoFocus /></form>
                  : <>{d.name}{me.device?.id === d.id && <span class="pill on">{t("this browser")}</span>}</>}</td>
                <td>{d.approvedBy}</td><td>{fmtTime(d.createdAt)}</td><td>{fmtTime(d.lastSeenAt)}{d.lastIp ? ` (${d.lastIp})` : ""}</td>
                <td class="actions"><button onClick={() => setEditing({ id: d.id, name: d.name })}>{t("Rename")}</button>
                  <button class="danger" onClick={() => { if (confirm(t("Revoke {name}? It will have to pair again.", { name: d.name }))) void act({ action: "revoke", id: d.id }); }}>{t("Revoke")}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      {chat && (
        <section class="card pad">
          <h2>{t("Chat pairing")}</h2>
          <p class="muted small">{t("People who DM the bot without being on an allowlist get a code (settings pairing). Paired users can talk to the agent but are never operators.")}</p>
          {chat.pending.length > 0 && (
            <table>
              <thead><tr><th>{t("Code")}</th><th>{t("Who")}</th><th>{t("Platform")}</th><th>{t("Expires")}</th><th /></tr></thead>
              <tbody>{chat.pending.map((r) => (
                <tr><td class="mono">{prettyCode(r.code)}</td><td>{r.name}{r.username ? ` (@${r.username})` : ""} <span class="muted small">{r.userId}</span></td><td>{r.platform}</td><td>{fmtTime(r.expiresAt)}</td>
                  <td class="actions"><button class="primary" onClick={() => chatAct({ action: "approve", code: r.code })}>{t("Approve")}</button>
                    <button onClick={() => chatAct({ action: "deny", code: r.code })}>{t("Deny")}</button></td></tr>
              ))}</tbody>
            </table>
          )}
          {!chat.paired.length ? <p class="muted">{t("No paired chat users.")}</p> : (
            <table>
              <thead><tr><th>{t("Who")}</th><th>{t("Platform")}</th><th>{t("Approved")}</th><th /></tr></thead>
              <tbody>{chat.paired.map((u) => (
                <tr><td>{u.name} <span class="muted small">{u.userId}</span></td><td>{u.platform}</td><td>{fmtTime(u.approvedAt)}</td>
                  <td class="actions"><button class="danger" onClick={() => { if (confirm(t("Revoke {name} on {platform}?", { name: u.name, platform: u.platform }))) void chatAct({ action: "revoke", platform: u.platform, userId: u.userId }); }}>{t("Revoke")}</button></td></tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
