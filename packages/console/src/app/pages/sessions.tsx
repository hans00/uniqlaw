import { useEffect, useRef, useState } from "preact/hooks";
import { api, fmtTime } from "../api.ts";
import { onEvent, openSession } from "../shell.tsx";
import { Md } from "../md.tsx";

interface Agent { name: string; profile: string; provider: string; state: string; kind?: string; queue?: number; lastActivityAt?: number;
  providerSessionId: string | null; lastTarget: { platform: string; chatId: string } | null; pending: number }
interface Entry { id: number; kind: string; text: string; at: number }
interface Choice { id: string; title: string; body?: string; options: string[]; expiresAt?: number }

export function Sessions() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [selected, setSelected] = useState<string | null>(() => { const k = openSession.value; openSession.value = null; return k; });
  const [entries, setEntries] = useState<Entry[]>([]);
  const lastId = useRef(0);
  const listRef = useRef<HTMLOListElement>(null);
  /** Live reply to a console message (id → text), until the transcript has it. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Choice[]>([]);
  const [msg, setMsg] = useState("");
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  const loadAgents = async () => {
    const r = await api<{ agents: Agent[] }>("/api/agents");
    setAgents(r.agents.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)));
  };
  const loadTranscript = async (key: string, reset = false) => {
    if (reset) { lastId.current = 0; setEntries([]); }
    const r = await api<{ entries: Entry[] }>(`/api/sessions/${encodeURIComponent(key)}/transcript?after=${lastId.current}`);
    const fresh = r.entries.filter((e) => e.id > lastId.current);
    if (!fresh.length) return;
    lastId.current = fresh.at(-1)!.id;
    const el = listRef.current;
    const stick = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setEntries((prev) => (reset ? fresh : [...prev, ...fresh]));
    if (stick) requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; });
  };

  useEffect(() => { void loadAgents(); const t = setInterval(loadAgents, 15_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return onEvent((ev) => {
      if (ev.type === "state" || ev.type === "turn_start" || ev.type === "turn_end") { clearTimeout(timer); timer = setTimeout(loadAgents, 300); }
      if ((ev.type === "transcript" || ev.type === "turn_end") && ev.channelKey === selected) void loadTranscript(ev.channelKey);
      if (ev.type === "turn_end" && ev.channelKey === selected) setDrafts({});
      if (ev.type === "transcript" && ev.channelKey === selected && ev.entry.kind === "assistant") setDrafts({});
      if (ev.type === "console" && ev.channelKey === selected) {
        if (ev.op === "send" || ev.op === "edit") setDrafts((d) => ({ ...d, [ev.id]: ev.text ?? "" }));
        else if (ev.op === "delete") setDrafts((d) => { const { [ev.id]: _, ...rest } = d; return rest; });
        else if (ev.op === "choice") setChoices((c) => [...c.filter((x) => x.id !== ev.id), { id: ev.id, title: ev.title ?? "", options: ev.options ?? [], ...(ev.text ? { body: ev.text } : {}), ...(ev.expiresAt ? { expiresAt: ev.expiresAt } : {}) }]);
        else if (ev.op === "choice_done") setChoices((c) => c.filter((x) => x.id !== ev.id));
      }
    });
  }, [selected]);
  useEffect(() => {
    setDrafts({}); setChoices([]); setErr("");
    if (!selected) return;
    void loadTranscript(selected, true);
    void api<{ choices: Choice[] }>(`/api/sessions/${encodeURIComponent(selected)}/choices`).then((r) => setChoices(r.choices)).catch(() => {});
  }, [selected]);

  const send = async () => {
    if (!selected || !msg.trim() || sending) return;
    setSending(true); setErr("");
    try { await api(`/api/sessions/${encodeURIComponent(selected)}/send`, { text: msg }); setMsg(""); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSending(false); }
  };
  const answer = async (c: Choice, index: number) => {
    try { await api("/api/console/choice", { id: c.id, index }); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setChoices((cs) => cs.filter((x) => x.id !== c.id));
  };

  const cur = agents.find((a) => a.name === selected);
  const stop = () => selected && api(`/api/sessions/${encodeURIComponent(selected)}/stop`, {});
  const reset = async () => {
    if (!selected || !confirm(`Start a fresh agent session for ${selected}? The current conversation context is dropped.`)) return;
    await api(`/api/sessions/${encodeURIComponent(selected)}/reset`, {}); void loadAgents();
  };

  return (
    <div class="split">
      <aside class="card list">
        {agents.length === 0 && <p class="muted pad">No sessions yet.</p>}
        {agents.map((a) => (
          <button class={`row ${a.name === selected ? "sel" : ""}`} disabled={a.state === "remote"} onClick={() => setSelected(a.name)}>
            <span class="row-main"><span class="name">{a.name}</span><span class="muted small">{a.profile} · {a.provider}{a.kind === "worker" ? " · worker" : ""}</span></span>
            <span class={`state ${a.state}`}>{a.state}{a.queue ? ` +${a.queue}` : ""}</span>
          </button>
        ))}
      </aside>
      <article class="card detail">
        {!cur ? <p class="muted">Select a session.</p> : (
          <>
            <div class="detail-head">
              <div>
                <h2>{cur.name}</h2>
                <div class="muted small">{cur.profile} · {cur.provider} · {cur.state} · session {cur.providerSessionId ?? "(new)"} · last chat {cur.lastTarget ? `${cur.lastTarget.platform}:${cur.lastTarget.chatId}` : "—"} · pending {cur.pending} · active {fmtTime(cur.lastActivityAt)}</div>
              </div>
              <div class="actions"><button onClick={stop}>Stop turn</button><button class="danger" onClick={reset}>New session</button></div>
            </div>
            <ol class="transcript" ref={listRef}>
              {entries.map((e) => <li key={e.id} class={e.kind}><span class="meta">{e.kind} · {fmtTime(e.at)}</span>{e.text}</li>)}
              {Object.entries(drafts).map(([id, text]) => <li key={id} class="assistant draft"><span class="meta">replying…</span>{text}</li>)}
            </ol>
            {choices.map((c) => (
              <div class="choice card" key={c.id}>
                <strong>{c.title}</strong>
                {c.body && <div class="choice-body"><Md text={c.body} /></div>}
                <div class="actions">
                  {c.options.map((o, i) => <button class={/^(no|deny|cancel|reject)/i.test(o) ? "danger" : i === 0 ? "primary" : ""} onClick={() => answer(c, i)}>{o}</button>)}
                  {c.expiresAt && <span class="muted small">expires {new Date(c.expiresAt).toLocaleTimeString()}</span>}
                </div>
              </div>
            ))}
            <form class="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
              <textarea rows={2} value={msg} placeholder={`Message ${cur.name} — the reply shows here only`} disabled={cur.state === "remote"}
                onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }} />
              <button class="primary" type="submit" disabled={sending || !msg.trim()}>{sending ? "Sending…" : "Send"}</button>
            </form>
            {err && <p class="error small">{err}</p>}
          </>
        )}
      </article>
    </div>
  );
}
