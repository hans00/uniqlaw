// Computers paired with the shown instance (docs §18): how to connect one (the address and commands), open pairing
// requests to approve, and the paired ones with their workers. On the hub (§21) the address is the instance's
// /i/<id> under the hub, which is how a computer reaches it through the hub.
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { api, fmtTime, hubMode, instance, prettyCode } from "../api.ts";
import { identity } from "../identity.tsx";
import { AgentDesktop } from "./agent-desktop.tsx";

interface Req { id: string; code: string; name: string; ip?: string; createdAt: number; expiresAt: number }
interface Worker { name: string; state: string; cwd: string; profile?: string }
interface Computer { id: string; name: string; computer: string; online: boolean; access?: string; approvedBy: string; lastSeenAt: number; lastIp?: string; workers: Worker[] }

const LOOPBACK = /^(localhost|127\.[\d.]+|\[::1\]|::1)$/;

/** The address a computer pairs with: this console's origin, plus /i/<instance> on the hub. */
export function connectAddress(origin: string, hub: boolean, inst: string): string {
  return hub && inst ? `${origin}/i/${encodeURIComponent(inst)}` : origin;
}

export function Computers() {
  const [data, setData] = useState<{ pending: Req[]; computers: Computer[] } | null>(null);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState("");
  const load = async () => {
    try { setData(await api("/api/nodes")); setErr(""); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  useEffect(() => { void load(); const i = setInterval(load, 3000); return () => clearInterval(i); }, []);
  const act = async (body: Record<string, unknown>) => { setErr(""); try { await api("/api/nodes", body); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } await load(); };
  const copy = async (what: string, text: string) => { try { await navigator.clipboard.writeText(text); setCopied(what); setTimeout(() => setCopied(""), 1500); } catch { /* no clipboard */ } };

  const addr = connectAddress(location.origin, hubMode.value, instance.value);
  const host = location.hostname;
  const local = LOOPBACK.test(host);
  const plain = location.protocol === "http:" && !local;
  const pairCmd = `uniqlaw node pair ${addr}`;
  const name = identity.value?.name ?? "UniQlaw";
  return (
    <div class="stack">
      {err && <p class="error">{err}</p>}
      <AgentDesktop />
      {data?.computers.filter((c) => c.online && c.access !== "disconnected").map((c) => <AgentDesktop key={c.id} computer={c.computer} />)}
      <section class="card pad">
        <h2>{t("Connect a computer")}</h2>
        <p class="muted small">{t("A computer paired with {name} lets its agents run workers there. On that computer, enter this address in the UniQlaw desktop app, or run the command:", { name })}</p>
        <p><code data-testid="connect-address">{addr}</code> <button class="linkish" onClick={() => copy("addr", addr)}>{copied === "addr" ? t("copied") : t("copy")}</button></p>
        <p><code>{pairCmd}</code> <button class="linkish" onClick={() => copy("cmd", pairCmd)}>{copied === "cmd" ? t("copied") : t("copy")}</button></p>
        {local && <p class="notice warn small">{t("This page is open on a loopback address, which works only on this machine. From another computer, use the address it reaches this one at.")}</p>}
        {plain && <p class="notice warn small">{t("This address is plain http: a computer refuses it unless \"allowInsecure\" is set in its node.json. Put TLS in front for anything but a trusted network.")}</p>}
        <p class="muted small">{t("The computer then shows a pairing code; approve it below. One computer can be paired with several instances, each with its own address.")}</p>
      </section>
      <section class="card pad">
        <h2>{t("Pairing requests")}</h2>
        {!data ? <p class="muted">{t("Loading…")}</p> : !data.pending.length ? <p class="muted">{t("None. A computer that asks to pair shows a code here.")}</p> : (
          <table>
            <thead><tr><th>{t("Code")}</th><th>{t("Name")}</th><th>{t("From")}</th><th>{t("Expires")}</th><th /></tr></thead>
            <tbody>{data.pending.map((r) => (
              <tr><td class="mono">{prettyCode(r.code)}</td><td>{r.name}</td><td>{r.ip ?? "—"}</td><td>{fmtTime(r.expiresAt)}</td>
                <td class="actions"><button class="primary" onClick={() => act({ action: "approve", code: r.code })}>{t("Approve")}</button>
                  <button onClick={() => act({ action: "deny", code: r.code })}>{t("Deny")}</button></td></tr>
            ))}</tbody>
          </table>
        )}
        <p class="muted small">{t("Only approve a code you can see on a screen you trust.")} {t("From a terminal:")} <code>uniqlaw computers approve &lt;code&gt;</code></p>
      </section>
      <section class="card pad">
        <h2>{t("Paired computers")}</h2>
        {!data ? null : !data.computers.length ? <p class="muted">{t("None.")}</p> : (
          <table>
            <thead><tr><th>{t("Name")}</th><th>{t("Status")}</th><th>{t("Workers")}</th><th>{t("Approved by")}</th><th>{t("Last seen")}</th><th /></tr></thead>
            <tbody>{data.computers.map((c) => (
              <tr>
                <td>{c.computer}{c.name !== c.computer && <span class="muted small"> {c.name}</span>}</td>
                <td>{!c.online ? t("offline") : c.access === "disconnected" ? t("disconnected by its user") : t("online")}</td>
                <td>{!c.workers.length ? "—" : c.workers.map((w) => <div class="small"><span class="mono">{w.name}</span> <span class="muted">{w.state} · {w.cwd}</span></div>)}</td>
                <td>{c.approvedBy}</td>
                <td>{fmtTime(c.lastSeenAt)}{c.lastIp ? ` (${c.lastIp})` : ""}</td>
                <td class="actions"><button class="danger" onClick={() => { if (confirm(t("Revoke {name}? It will have to pair again.", { name: c.computer }))) void act({ action: "revoke", id: c.id }); }}>{t("Revoke")}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}
