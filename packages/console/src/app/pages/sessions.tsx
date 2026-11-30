import { useEffect, useRef, useState } from "preact/hooks";
import { api, fmtTime } from "../api.ts";
import { onEvent } from "../shell.tsx";

interface Agent { name: string; profile: string; provider: string; state: string; kind?: string; queue?: number; lastActivityAt?: number;
  providerSessionId: string | null; lastTarget: { platform: string; chatId: string } | null; pending: number }
interface Entry { id: number; kind: string; text: string; at: number }

export function Sessions() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const lastId = useRef(0);
  const listRef = useRef<HTMLOListElement>(null);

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
    });
  }, [selected]);
  useEffect(() => { if (selected) void loadTranscript(selected, true); }, [selected]);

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
            </ol>
          </>
        )}
      </article>
    </div>
  );
}
