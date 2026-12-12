// Paired browsers and open pairing requests (docs §17), chat users paired by DM, and A2A agents that called (§20.5).
// On the hub (§21) the browsers are the hub's own sign-ins; the rest belongs to the picked instance, so the page
// says which is which.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { api, fmtTime, hubMode, prettyCode } from "../api.ts";
import { identity } from "../identity.tsx";
import type { Me } from "../main.tsx";

interface Req { id: string; code: string; name: string; ip?: string; userAgent?: string; createdAt: number; expiresAt: number }
interface ChatReq { code: string; platform: string; userId: string; name: string; username?: string; createdAt: number; expiresAt: number }
interface ChatUser { platform: string; userId: string; name: string; approvedAt: number }
interface Peer { id: string; name: string; url?: string; status: "pending" | "allowed" | "blocked"; by?: string; firstSeen: number; lastSeen: number }
interface Device { id: string; name: string; createdAt: number; approvedBy: string; lastSeenAt: number; lastIp?: string; userAgent?: string }

export function Devices({ me }: { me: Me }) {
  const [data, setData] = useState<{ pending: Req[]; devices: Device[] } | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [chat, setChat] = useState<{ pending: ChatReq[]; paired: ChatUser[] } | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const load = async () => {
    try { setData(await api("/api/console/devices")); } catch (e) { setErr(String(e)); }
    try { setChat(await api("/api/pairing")); } catch {}
    try { setPeers((await api<{ peers: Peer[] }>("/api/a2a/peers")).peers ?? []); } catch {}
  };
  const peerAct = async (id: string, status: "allowed" | "blocked" | "forget") => { setErr(""); try { await api("/api/a2a/peers", { id, status }); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };
  const chatAct = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/pairing", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };
  useEffect(() => { void load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  const act = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/console/devices", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };

  if (!data) return <p class="muted">{t("Loading…")}</p>;
  const hub = hubMode.value;
  const instanceName = identity.value?.name ?? "UniQlaw";
  return (
    <div class="stack">
      {err && <p class="error">{err}</p>}
      {hub && <div>
        <h1 style="margin:0">{t("Hub sign-in")}</h1>
        <p class="muted small">{t("Browsers signed in to this hub. They reach every instance the hub manages; an instance's own console has its own sign-in.")}</p>
      </div>}
      <section class="card pad">
        <h2>{t("Pairing requests")}</h2>
        {!data.pending.length ? <p class="muted">{hub ? t("None. A new browser that opens the hub shows a code here.") : t("None. A new browser that opens this console shows a code here.")}</p> : (
          <table>
            <thead><tr><th>{t("Code")}</th><th>{t("Name")}</th><th>{t("From")}</th><th>{t("Expires")}</th><th /></tr></thead>
            <tbody>{data.pending.map((r) => (
              <tr><td class="mono">{prettyCode(r.code)}</td><td>{r.name}</td><td>{r.ip ?? "—"}</td><td>{fmtTime(r.expiresAt)}</td>
                <td class="actions"><button class="primary" onClick={() => act({ action: "approve", code: r.code })}>{t("Approve")}</button>
                  <button onClick={() => act({ action: "deny", code: r.code })}>{t("Deny")}</button></td></tr>
            ))}</tbody>
          </table>
        )}
        <p class="muted small">{t("Only approve a code you can see on a screen you trust.")}{" "}
          {hub ? <>{t("From a terminal:")} <code>uniqlaw hub approve &lt;code&gt;</code></>
            : <>{t("From a terminal:")} <code>uniqlaw console approve &lt;code&gt;</code> · {t("from an operator chat:")} <code>/pair approve &lt;code&gt;</code></>}</p>
      </section>
      <section class="card pad">
        <h2>{hub ? t("Browsers signed in to the hub") : t("Paired browsers")}</h2>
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
      {hub && (peers.length > 0 || chat) && <div>
        <h1 style="margin:0">{t("On {name}", { name: instanceName })}</h1>
        <p class="muted small">{t("Who may talk to the instance picked in the header: its A2A callers and chat users. Each instance keeps its own.")}</p>
      </div>}
      {peers.length > 0 && (
        <section class="card pad">
          <h2>{t("A2A callers")}</h2>
          <p class="muted small">{t("Other agents that called this one, known by their key. One waiting is told \"not accepted\" until you allow it.")}</p>
          <table>
            <thead><tr><th>{t("Agent")}</th><th>{t("Key")}</th><th>{t("Status")}</th><th>{t("Last seen")}</th><th /></tr></thead>
            <tbody>{peers.map((p) => (
              <tr><td>{p.name}{p.url && <span class="muted small"> {p.url}</span>}</td><td class="mono">{p.id}</td>
                <td>{p.status === "pending" ? t("waiting") : p.status === "allowed" ? t("allowed") : t("blocked")}{p.by === "local" ? ` (${t("this machine")})` : ""}</td>
                <td>{fmtTime(p.lastSeen)}</td>
                <td class="actions">
                  {p.status !== "allowed" && <button class="primary" onClick={() => peerAct(p.id, "allowed")}>{t("Allow")}</button>}
                  {p.status !== "blocked" && <button onClick={() => peerAct(p.id, "blocked")}>{t("Block")}</button>}
                  <button class="ghost" onClick={() => peerAct(p.id, "forget")}>{t("Forget")}</button></td></tr>
            ))}</tbody>
          </table>
        </section>
      )}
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
