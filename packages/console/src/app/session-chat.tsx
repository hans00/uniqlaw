// Chat with one session (docs §17 M2), shared by the Sessions page and the office's side panel: the live
// transcript, the reply being written, open permission choices, and a box to send a message.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, fmtTime } from "./api.ts";
import { Md } from "./md.tsx";
import { onEvent } from "./shell.tsx";

interface Entry { id: number; kind: string; text: string; at: number }
interface Choice { id: string; title: string; body?: string; options: string[]; expiresAt?: number }

export function SessionChat({ channelKey, disabled, compact }: { channelKey: string; disabled?: boolean; compact?: boolean }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const lastId = useRef(0);
  const listRef = useRef<HTMLOListElement>(null);
  /** Live reply to a console message (id → text), until the transcript has it. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Choice[]>([]);
  const [msg, setMsg] = useState("");
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  const loadTranscript = async (reset = false) => {
    if (reset) { lastId.current = 0; setEntries([]); }
    const r = await api<{ entries: Entry[] }>(`/api/sessions/${encodeURIComponent(channelKey)}/transcript?after=${lastId.current}`);
    const fresh = r.entries.filter((e) => e.id > lastId.current);
    if (!fresh.length) return;
    lastId.current = fresh.at(-1)!.id;
    const el = listRef.current;
    const stick = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setEntries((prev) => (reset ? fresh : [...prev, ...fresh]).slice(compact ? -60 : -500));
    if (stick) requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; });
  };

  useEffect(() => onEvent((ev) => {
    if ((ev.type === "transcript" || ev.type === "turn_end") && ev.channelKey === channelKey) void loadTranscript();
    if (ev.type === "turn_end" && ev.channelKey === channelKey) setDrafts({});
    if (ev.type === "transcript" && ev.channelKey === channelKey && ev.entry.kind === "assistant") setDrafts({});
    if (ev.type === "console" && ev.channelKey === channelKey) {
      if (ev.op === "send" || ev.op === "edit") setDrafts((d) => ({ ...d, [ev.id]: ev.text ?? "" }));
      else if (ev.op === "delete") setDrafts((d) => { const { [ev.id]: _, ...rest } = d; return rest; });
      else if (ev.op === "choice") setChoices((c) => [...c.filter((x) => x.id !== ev.id), { id: ev.id, title: ev.title ?? "", options: ev.options ?? [], ...(ev.text ? { body: ev.text } : {}), ...(ev.expiresAt ? { expiresAt: ev.expiresAt } : {}) }]);
      else if (ev.op === "choice_done") setChoices((c) => c.filter((x) => x.id !== ev.id));
    }
  }), [channelKey]);
  useEffect(() => {
    setDrafts({}); setChoices([]); setErr("");
    void loadTranscript(true).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
    void api<{ choices: Choice[] }>(`/api/sessions/${encodeURIComponent(channelKey)}/choices`).then((r) => setChoices(r.choices)).catch(() => {});
  }, [channelKey]);

  const send = async () => {
    if (!msg.trim() || sending) return;
    setSending(true); setErr("");
    try { await api(`/api/sessions/${encodeURIComponent(channelKey)}/send`, { text: msg }); setMsg(""); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSending(false); }
  };
  const answer = async (c: Choice, index: number) => {
    try { await api("/api/console/choice", { id: c.id, index }); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setChoices((cs) => cs.filter((x) => x.id !== c.id));
  };

  return (
    <>
      <ol class={`transcript ${compact ? "compact" : ""}`} ref={listRef}>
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
        <textarea rows={2} value={msg} placeholder={`Message ${channelKey} — the reply shows here only`} disabled={disabled}
          onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }} />
        <button class="primary" type="submit" disabled={sending || !msg.trim() || disabled}>{sending ? "Sending…" : "Send"}</button>
      </form>
      {err && <p class="error small">{err}</p>}
    </>
  );
}
