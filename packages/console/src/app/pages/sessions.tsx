// Sessions (docs §17 M2, M7): chats by default; workers, jobs and A2A sessions behind toggles. The header shows who
// the session talks to and its state at a glance; the details (profile, provider, ids) stay one line below.
import { useEffect, useState } from "preact/hooks";
import { api, fmtTime } from "../api.ts";
import { N, t } from "../i18n.ts";
import { ago, chatLabel, chatPicture, keyLabel, platformName, sessionTitle, type AgentRow } from "../labels.ts";
import { Pic } from "../identity.tsx";
import { onEvent, openSession } from "../shell.tsx";
import { SessionChat } from "../session-chat.tsx";

type Extra = "worker" | "job" | "a2a";
const EXTRAS: { id: Extra; label: string }[] = [{ id: "worker", label: N("Workers") }, { id: "job", label: N("Cron & heartbeat") }, { id: "a2a", label: N("A2A") }];
const FILTER_KEY = "uq.sessions.show";
const loadShown = (): Extra[] => { try { return JSON.parse(localStorage.getItem(FILTER_KEY) ?? "[]") as Extra[]; } catch { return []; } };

export const roleOf = (a: AgentRow): string => a.role ?? (a.kind === "chat" ? "channel" : a.kind === "internal" ? "job" : a.kind ?? "channel");
const STATE_LABEL: Record<string, string> = { running: N("working"), interrupting: N("stopping"), idle: N("idle"), closed: N("asleep"), starting: N("starting"), remote: N("remote") };
export const stateLabel = (s: string) => t(STATE_LABEL[s] ?? s);

export function Sessions() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [shown, setShown] = useState<Extra[]>(loadShown);
  const [selected, setSelected] = useState<string | null>(() => { const k = openSession.value; openSession.value = null; return k; });

  const loadAgents = async () => {
    const r = await api<{ agents: AgentRow[] }>("/api/agents");
    setAgents(r.agents.filter((a) => roleOf(a) !== "remote").sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)));
  };
  useEffect(() => { void loadAgents(); const iv = setInterval(loadAgents, 15_000); return () => clearInterval(iv); }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return onEvent((ev) => {
      if (ev.type === "state" || ev.type === "turn_start" || ev.type === "turn_end") { clearTimeout(timer); timer = setTimeout(loadAgents, 300); }
    });
  }, []);
  const toggle = (x: Extra) => {
    const next = shown.includes(x) ? shown.filter((s) => s !== x) : [...shown, x];
    setShown(next);
    try { localStorage.setItem(FILTER_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };

  const visible = agents.filter((a) => roleOf(a) === "channel" || shown.includes(roleOf(a) as Extra) || a.name === selected);
  const counts = (x: Extra) => agents.filter((a) => roleOf(a) === x).length;
  const cur = agents.find((a) => a.name === selected);

  return (
    <div class="split">
      <aside class="card list">
        <div class="list-filter" role="group" aria-label={t("Also show")}>
          {EXTRAS.map((x) => (
            <button class={`chip ${shown.includes(x.id) ? "on" : ""}`} aria-pressed={shown.includes(x.id)} onClick={() => toggle(x.id)} disabled={!counts(x.id) && !shown.includes(x.id)}>
              {t(x.label)} <span class="muted">{counts(x.id)}</span>
            </button>
          ))}
        </div>
        {visible.length === 0 && <p class="muted pad">{t("No chats yet.")}</p>}
        {visible.map((a) => (
          <button class={`row ${a.name === selected ? "sel" : ""}`} onClick={() => setSelected(a.name)}>
            <span class="row-pic"><Pic src={chatPicture(a.chat)} name={sessionTitle(a)} seed={a.name} icon={roleOf(a) === "worker" ? "🛠" : roleOf(a) === "job" ? "⏰" : undefined} class="sm" /><span class={`dot s-${a.state}`} aria-hidden="true" /></span>
            <span class="row-main">
              <span class="name">{sessionTitle(a)}</span>
              <span class="muted small">{roleOf(a) !== "channel" ? `${t(EXTRAS.find((x) => x.id === roleOf(a))?.label ?? roleOf(a))} · ` : ""}{ago(a.lastActivityAt)}</span>
            </span>
            {(a.state === "running" || a.state === "interrupting" || a.queue) ? <span class={`state ${a.state}`}>{stateLabel(a.state)}{a.queue ? ` +${a.queue}` : ""}</span> : null}
          </button>
        ))}
      </aside>
      <article class="card detail">
        {!cur ? <p class="muted">{t("Select a chat.")}</p> : <SessionDetail key={cur.name} a={cur} reload={loadAgents} />}
      </article>
    </div>
  );
}

function SessionDetail({ a, reload }: { a: AgentRow; reload: () => void }) {
  const [copied, setCopied] = useState(false);
  const busy = a.state === "running" || a.state === "interrupting";
  const stop = () => api(`/api/sessions/${encodeURIComponent(a.name)}/stop`, {});
  const reset = async () => {
    if (!confirm(t("Start a fresh agent session for {name}? The current conversation context is dropped.", { name: sessionTitle(a) }))) return;
    await api(`/api/sessions/${encodeURIComponent(a.name)}/reset`, {}); reload();
  };
  const copyId = async () => { if (!a.providerSessionId) return; try { await navigator.clipboard.writeText(a.providerSessionId); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* no clipboard */ } };
  const title = sessionTitle(a);
  const role = roleOf(a);
  // Where replies go, when it is not the session itself (a named session like "main" bound to a chat).
  const replyTo = a.lastTarget && !(a.chat && a.chat.channelKey === a.name)
    ? (a.chat && a.chat.platform === a.lastTarget.platform && a.chat.chatId === a.lastTarget.chatId ? chatLabel(a.chat) : keyLabel(`${a.lastTarget.platform}:${a.lastTarget.chatId}`))
    : undefined;

  return (
    <>
      <header class="session-head">
        <div class="session-title">
          <h2><Pic src={chatPicture(a.chat)} name={title} seed={a.name} class="sm" />{title}</h2>
          <div class="chips">
            <span class={`state ${a.state}`}><span class={`dot s-${a.state}`} aria-hidden="true" />{stateLabel(a.state)}{a.queue ? ` · ${t("{n} queued", { n: a.queue })}` : ""}</span>
            {role === "channel" && a.chat && <span class="chip-static">{platformName(a.chat.platform)} · {a.chat.dm ? t("Direct message") : t("Group")}</span>}
            {role !== "channel" && <span class="chip-static">{t(EXTRAS.find((x) => x.id === role)?.label ?? role)}</span>}
            {!!a.pending && <span class="chip-static warn" title={t("Messages waiting for the next turn")}>{t("{n} waiting", { n: a.pending })}</span>}
          </div>
        </div>
        <div class="actions">
          {busy && <button onClick={stop}>{t("Stop")}</button>}
          <button class="ghost danger" onClick={reset} title={t("Drop the conversation context and start over")}>{t("New session")}</button>
        </div>
      </header>
      <dl class="facts">
        {title !== a.name && <div><dt>{t("Session")}</dt><dd class="mono">{a.name}</dd></div>}
        {replyTo && <div><dt>{t("Replies to")}</dt><dd>{replyTo}</dd></div>}
        <div><dt>{t("Agent")}</dt><dd>{role === "channel" || role === "a2a"
          ? <ProfilePicker a={a} busy={busy} reload={reload} />
          : <>{a.profile} <span class="muted">· {a.provider}</span></>}</dd></div>
        <div><dt>{t("Last active")}</dt><dd title={fmtTime(a.lastActivityAt)}>{ago(a.lastActivityAt)}</dd></div>
        {a.cwd && <div><dt>{t("Directory")}</dt><dd class="mono">{a.cwd}</dd></div>}
        <div><dt>{t("Conversation")}</dt><dd>{a.providerSessionId
          ? <button class="linkish mono" onClick={copyId} title={a.providerSessionId}>{a.providerSessionId.slice(0, 8)}… <span class="muted">{copied ? t("copied") : t("copy")}</span></button>
          : <span class="muted">{t("not started")}</span>}</dd></div>
      </dl>
      <SessionChat key={a.name} channelKey={a.name} profile={a.profile} busy={busy} />
    </>
  );
}

type Choices = { profile: string; default: string; profiles: { name: string; provider: string }[] };

/** The operator's /profile for a chat or an inbound A2A conversation (docs §20): which agent profile answers it. */
function ProfilePicker({ a, busy, reload }: { a: AgentRow; busy: boolean; reload: () => void }) {
  const [c, setC] = useState<Choices | null>(null);
  const [msg, setMsg] = useState("");
  const url = `/api/sessions/${encodeURIComponent(a.name)}/profile`;
  useEffect(() => { void api<Choices & { ok: boolean }>(url).then((r) => r.ok && setC(r)).catch(() => setC(null)); }, [url, a.profile]);
  if (!c || c.profiles.length < 2) return <>{a.profile} <span class="muted">· {a.provider}</span></>;
  const pick = async (name: string) => {
    const r = await api<Choices & { ok: boolean; text?: string; error?: string }>(url, { name: name === c.default ? "reset" : name });
    setMsg(r.ok ? "" : String(r.error ?? ""));
    if (r.ok) { setC(r); if (r.profile !== name) setMsg(String(r.text ?? "")); reload(); }
  };
  return (
    <>
      <select value={c.profile} disabled={busy} title={busy ? t("Stop the agent to switch") : t("Which profile answers this conversation")}
        onChange={(e) => void pick((e.target as HTMLSelectElement).value)}>
        {c.profiles.map((p) => <option value={p.name}>{p.name} · {p.provider}{p.name === c.default ? ` (${t("default")})` : ""}</option>)}
      </select>
      {msg && <span class="muted small"> {msg}</span>}
    </>
  );
}
