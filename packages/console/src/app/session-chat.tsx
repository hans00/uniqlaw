// Chat with one session (docs §17 M2, M8), shared by the Sessions page and the office's side panel. The transcript
// reads like a chat: senders with avatars, the agent's replies as markdown, its tool calls folded under them (each
// with the agent's reason, its input and what came back), open permission choices, and a box to send a message.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, routed } from "./api.ts";
import { sameTool, toChat, type Entry, type From, type Item, type SentFile, type ToolCall } from "./chat-model.ts";
import { t } from "./i18n.ts";
import { AgentFace, Pic, identity } from "./identity.tsx";
import { keyLabel, pictureUrl, platformName } from "./labels.ts";
import { Md } from "./md.tsx";
import { onEvent } from "./shell.tsx";

interface Choice { id: string; title: string; body?: string; options: string[]; expiresAt?: number }

const GROUP_MS = 5 * 60_000;
const timeOf = (ms: number) => new Date(ms).toLocaleTimeString(document.documentElement.lang || undefined, { hour: "2-digit", minute: "2-digit" });
const dayOf = (ms: number) => new Date(ms).toLocaleDateString(document.documentElement.lang || undefined, { year: "numeric", month: "long", day: "numeric", weekday: "short" });
const fullTime = (ms: number) => new Date(ms).toLocaleString(document.documentElement.lang || undefined);

/** Name, secondary line and avatar seed for whoever sent a message. */
function who(f: From): { name: string; sub?: string; icon?: string; seed: string; pic?: string } {
  switch (f.kind) {
    case "human":
      return f.platform === "console"
        ? { name: f.name, sub: t("Console"), icon: "🖥", seed: `console:${f.name}` }
        : { name: f.name, sub: [f.username ? `@${f.username}` : "", platformName(f.platform)].filter(Boolean).join(" · "), seed: `${f.platform}:${f.id ?? f.name}`, pic: pictureUrl(f.platform, "user", f.id) };
    case "peer": {
      const worker = f.session.startsWith("worker:");
      const what = f.mode === "trigger" ? t("triggered this chat") : f.mode === "result" ? t("answered a question") : t("asked a question");
      return { name: worker ? f.session.slice(7) : keyLabel(f.session), sub: worker ? `${t("Worker")} · ${what}` : what, icon: "🤖", seed: f.session };
    }
    case "scheduler": return f.job === "heartbeat" ? { name: t("Heartbeat"), icon: "💓", seed: "heartbeat" } : { name: f.job.replace(/^dreaming:/, ""), sub: t("Scheduled job"), icon: "⏰", seed: f.job };
    case "a2a": return { name: f.remote, sub: t("A2A agent"), icon: "🌐", seed: f.remote };
    default: return { name: "UniQlaw", sub: f.label, icon: "⚙️", seed: "system" };
  }
}
function hue(seed: string) { let h = 0; for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; }
function Avatar({ seed, name, icon, agent, pic }: { seed: string; name: string; icon?: string; agent?: boolean; pic?: string }) {
  if (agent) return <AgentFace />;
  if (pic) return <Pic src={pic} name={name} seed={seed} icon={icon} />;
  const letter = [...name.replace(/^[^\p{L}\p{N}]+/u, "")][0]?.toUpperCase() ?? "?";
  return <span class={`avatar ${agent ? "agent" : ""}`} style={agent ? undefined : `--h:${hue(seed)}`} aria-hidden="true">{icon ?? letter}</span>;
}

function ToolRow({ c, live, working }: { c: ToolCall; live?: { ok: boolean; summary?: string }; working: boolean }) {
  const ok = live?.ok ?? c.ok;
  // No result yet: running only while its turn still is.
  const running = ok === undefined && !c.ended && working;
  const result = live?.summary ?? c.result;
  const [emoji, ...rest] = c.line.split(" ");
  return (
    <details class={`tool-call ${ok === false ? "failed" : running ? "running" : ""}`}>
      <summary>
        <span class="tool-emoji" aria-hidden="true">{emoji}</span>
        <span class="tool-line">{rest.join(" ")}</span>
        <span class="tool-state">{running ? <span class="spinner" aria-label={t("running")} /> : ok === false ? t("failed") : ""}</span>
      </summary>
      <div class="tool-detail">
        {c.reason && <p class="tool-reason">{c.reason}</p>}
        <div class="small muted">{c.name} · {timeOf(c.at)}{c.allowed && <> · {t("Allowed by {rule}", { rule: c.allowed })}</>}</div>
        {c.input && <><div class="tool-label">{t("Input")}</div><pre>{c.input}</pre></>}
        {result && <><div class="tool-label">{t("Result")}</div><pre>{result}</pre></>}
        {!c.input && !result && <p class="small muted">{t("No details.")}</p>}
      </div>
    </details>
  );
}

function Tools({ calls, live, working }: { calls: ToolCall[]; live: Record<string, { ok: boolean; summary?: string }>; working: boolean }) {
  if (calls.length === 1) return <div class="tools">{<ToolRow c={calls[0]!} live={live[calls[0]!.id]} working={working} />}</div>;
  const failed = calls.filter((c) => (live[c.id]?.ok ?? c.ok) === false).length;
  const running = working && calls.some((c) => (live[c.id]?.ok ?? c.ok) === undefined && !c.ended);
  const [emoji, ...same] = sameTool(calls)?.split(" ") ?? ["🧰"];
  return (
    <details class="tools group">
      <summary>
        <span class="tool-emoji" aria-hidden="true">{emoji}</span>
        <span class="tool-line">{same.length ? same.join(" ") : <>{t("{n} tool calls", { n: calls.length })}<span class="muted"> · {calls.at(-1)!.line}</span></>}</span>
        <span class="tool-state">{running ? <span class="spinner" aria-label={t("running")} /> : failed ? t("{n} failed", { n: failed }) : ""}</span>
      </summary>
      <div class="tool-list">{calls.map((c) => <ToolRow key={c.key} c={c} live={live[c.id]} working={working} />)}</div>
    </details>
  );
}

export function SessionChat({ channelKey, disabled, compact, profile, busy: busyAtStart, sendText, placeholder, fill }: { channelKey: string; disabled?: boolean; compact?: boolean; profile?: string; busy?: boolean;
  /** Send what was typed some other way than as a console message to the session (an app's page: POST …/say). */
  sendText?: (text: string) => Promise<unknown>; placeholder?: string;
  /** Text to put in the box (an example the person picked); a new object each time. */
  fill?: { text: string } }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const lastId = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  /** Live reply to a console message (id → text), until the transcript has it. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Choice[]>([]);
  const [toolEnds, setToolEnds] = useState<Record<string, { ok: boolean; summary?: string }>>({});
  const [working, setWorking] = useState(!!busyAtStart);
  const [msg, setMsg] = useState("");
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  const nearBottom = () => { const el = listRef.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 60; };
  const toBottom = () => requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; });

  const loadTranscript = async (reset = false) => {
    if (reset) { lastId.current = 0; setEntries([]); }
    const r = await api<{ entries: Entry[] }>(`/api/sessions/${encodeURIComponent(channelKey)}/transcript?after=${lastId.current}`);
    const fresh = r.entries.filter((e) => e.id > lastId.current);
    if (!fresh.length) return;
    lastId.current = fresh.at(-1)!.id;
    const stick = reset || nearBottom();
    setEntries((prev) => (reset ? fresh : [...prev, ...fresh]).slice(compact ? -120 : -500));
    if (stick) toBottom();
  };
  // A finished tool call: re-read its row (result and state), unless it is already gone from the window.
  const refreshTools = async () => {
    const first = entries[0]?.id ?? 0;
    const r = await api<{ entries: Entry[] }>(`/api/sessions/${encodeURIComponent(channelKey)}/transcript?after=${Math.max(0, first - 1)}`);
    setEntries((prev) => prev.map((e) => (e.kind === "tool" ? r.entries.find((x) => x.id === e.id) ?? e : e)));
  };

  useEffect(() => onEvent((ev) => {
    if ("channelKey" in ev && ev.channelKey !== channelKey) return;
    if (ev.type === "transcript" || ev.type === "turn_end") void loadTranscript();
    if (ev.type === "turn_start") setWorking(true);
    if (ev.type === "turn_end") { setWorking(false); setDrafts({}); }
    if (ev.type === "transcript" && ev.entry.kind === "assistant") setDrafts({});
    if (ev.type === "tool" && ev.op === "end") setToolEnds((m) => ({ ...m, [ev.id]: { ok: ev.ok !== false, ...(ev.summary ? { summary: ev.summary } : {}) } }));
    if (ev.type === "console") {
      if (ev.op === "send" || ev.op === "edit") { const stick = nearBottom(); setDrafts((d) => ({ ...d, [ev.id]: ev.text ?? "" })); if (stick) toBottom(); }
      else if (ev.op === "delete") setDrafts((d) => { const { [ev.id]: _, ...rest } = d; return rest; });
      else if (ev.op === "choice") setChoices((c) => [...c.filter((x) => x.id !== ev.id), { id: ev.id, title: ev.title ?? "", options: ev.options ?? [], ...(ev.text ? { body: ev.text } : {}), ...(ev.expiresAt ? { expiresAt: ev.expiresAt } : {}) }]);
      else if (ev.op === "choice_done") setChoices((c) => c.filter((x) => x.id !== ev.id));
    }
  }), [channelKey]);
  useEffect(() => {
    setDrafts({}); setChoices([]); setErr(""); setToolEnds({});
    void loadTranscript(true).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
    void api<{ choices: Choice[] }>(`/api/sessions/${encodeURIComponent(channelKey)}/choices`).then((r) => setChoices(r.choices)).catch(() => {});
  }, [channelKey]);
  useEffect(() => { setWorking(!!busyAtStart); }, [busyAtStart]);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (fill) { setMsg(fill.text); box.current?.focus(); } }, [fill]);
  // Pick up tool results once a turn is over (the live events carry them only while the page is open).
  useEffect(() => { if (!working && entries.some((e) => e.kind === "tool" && e.meta?.ok === undefined)) void refreshTools().catch(() => {}); }, [working]);

  const send = async () => {
    if (!msg.trim() || sending) return;
    setSending(true); setErr("");
    try { await (sendText ? sendText(msg) : api(`/api/sessions/${encodeURIComponent(channelKey)}/send`, { text: msg })); setMsg(""); toBottom(); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSending(false); }
  };
  const answer = async (c: Choice, index: number) => {
    try { await api("/api/console/choice", { id: c.id, index }); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setChoices((cs) => cs.filter((x) => x.id !== c.id));
  };

  const items = useMemo(() => toChat(entries), [entries]);
  const agent = identity.value?.name ?? t("Agent");
  const rows: preact.JSX.Element[] = [];
  let prevDay = "", prevSender = "", prevAt = 0;
  const header = (sender: string, at: number) => {
    const day = dayOf(at);
    if (day !== prevDay) { rows.push(<li class="day" key={`day-${day}`}><span>{day}</span></li>); prevDay = day; prevSender = ""; }
    const first = sender !== prevSender || at - prevAt > GROUP_MS;
    prevSender = sender; prevAt = at;
    return first;
  };
  for (const it of items) rows.push(...render(it));
  function render(it: Item): preact.JSX.Element[] {
    if (it.type === "note") { header("note", it.at); prevSender = ""; return [<li class={`note ${it.tone}`} key={it.key} title={fullTime(it.at)}><span>{t(it.text)}</span></li>]; }
    if (it.type === "msg") {
      const w = who(it.from);
      const first = header(`msg:${w.seed}`, it.at);
      return [
        <li class={`msg ${first ? "first" : "cont"}`} key={it.key}>
          {first ? <Avatar seed={w.seed} name={w.name} icon={w.icon} pic={w.pic} /> : <span class="avatar-gap" />}
          <div class="msg-body">
            {first && <div class="msg-head"><strong>{w.name}</strong>{w.sub && <span class="muted small">{w.sub}</span>}<time class="muted small" title={fullTime(it.at)}>{timeOf(it.at)}</time></div>}
            {it.reply && <blockquote class="reply-to"><span class="muted small">{it.reply.fromBot ? t("Replying to {name}", { name: agent }) : t("Replying to {name}", { name: it.reply.author })}</span><span>{it.reply.snippet}</span></blockquote>}
            {it.text.trim() ? <Md text={it.text} /> : null}
            {it.files?.length ? <div class="files">{it.files.map((f) => <span class="chip-static">📎 {f.name ?? f.kind}</span>)}</div> : null}
          </div>
        </li>,
      ];
    }
    const first = header("agent", it.at);
    const head = first && <div class="msg-head"><strong>{agent}</strong>{profile && <span class="muted small">{profile}</span>}<time class="muted small" title={fullTime(it.at)}>{timeOf(it.at)}</time></div>;
    const body = it.type === "agent"
      ? (it.silent ? <p class="muted small silent">{t("(chose not to reply)")}</p> : <>{it.file ? <SentFileCard file={it.file} /> : null}{it.text ? <Md text={it.text} /> : null}</>)
      : it.type === "tools" ? <Tools calls={it.calls} live={toolEnds} working={working} />
      : <details class="thinking"><summary>💭 {t("Thinking")}</summary><Md text={it.text} /></details>;
    return [
      <li class={`msg agent ${first ? "first" : "cont"}`} key={it.key}>
        {first ? <Avatar seed="agent" name={agent} agent /> : <span class="avatar-gap" />}
        <div class="msg-body">{head}{body}</div>
      </li>,
    ];
  }
  const draftList = Object.entries(drafts);
  if (draftList.length) {
    const first = header("agent", Date.now());
    for (const [id, text] of draftList) {
      rows.push(<li class={`msg agent draft ${first ? "first" : "cont"}`} key={`draft-${id}`}>
        {first ? <Avatar seed="agent" name={agent} agent /> : <span class="avatar-gap" />}
        <div class="msg-body">{first && <div class="msg-head"><strong>{agent}</strong><span class="muted small">{t("writing…")}</span></div>}<Md text={text} /></div>
      </li>);
    }
  }

  return (
    <div class={`chat ${compact ? "compact" : ""}`}>
      <div class="chat-scroll" ref={listRef}>
        {!items.length && !draftList.length ? <p class="muted chat-empty">{t("No messages yet.")}</p> : <ol class="chat-list">{rows}</ol>}
        {working && !draftList.length && <div class="typing" aria-live="polite"><span class="dots"><i /><i /><i /></span> {t("{name} is working…", { name: agent })}</div>}
      </div>
      {choices.map((c) => (
        <div class="choice card" key={c.id}>
          <strong>{c.title}</strong>
          {c.body && <div class="choice-body"><Md text={c.body} /></div>}
          <div class="actions">
            {c.options.map((o, i) => <button class={/^(no|deny|cancel|reject)/i.test(o) ? "danger" : i === 0 ? "primary" : ""} onClick={() => answer(c, i)}>{o}</button>)}
            {c.expiresAt && <span class="muted small">{t("expires {time}", { time: new Date(c.expiresAt).toLocaleTimeString(document.documentElement.lang || undefined) })}</span>}
          </div>
        </div>
      ))}
      <form class="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea ref={box} rows={2} value={msg} placeholder={placeholder ?? t("Message {name} — the reply shows here only", { name: agent })} disabled={disabled}
          onInput={(e) => setMsg((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }} />
        <button class="primary" type="submit" disabled={sending || !msg.trim() || disabled}>{sending ? t("Sending…") : t("Send")}</button>
      </form>
      {err && <p class="error small">{err}</p>}
    </div>
  );
}

/** A file the agent sent (send_file): a download link; a picture is shown too. */
function SentFileCard({ file }: { file: SentFile }) {
  const url = routed(`/api/files/${encodeURIComponent(file.id)}`);
  const picture = file.kind === "image" && /\.(png|jpe?g|gif|webp)$/i.test(file.name);
  return (
    <div class="sent-file">
      {picture && <a href={url} download={file.name}><img src={`${url}?inline=1`} alt={file.name} loading="lazy" /></a>}
      <a class="chip-static" href={url} download={file.name}>📎 {file.name} <span class="muted small">{fileSize(file.size)}</span></a>
    </div>
  );
}

const fileSize = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
