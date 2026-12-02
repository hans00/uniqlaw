// Scheduled jobs (docs §17 M9): what runs when, where it runs and where its answer goes, in words; run one now,
// pause it, edit it (schedule presets with the next runs previewed, targets picked from known chats or typed),
// or delete it. Jobs are the files in the cron jobs directory, so agents' cron_save and hand edits show up here.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, fmtTime } from "../api.ts";
import { buildCron, describeCron, presetOf, weekdayName, type Preset } from "../cron-text.ts";
import { N, t } from "../i18n.ts";
import { ago, chatLabel, keyLabel, type AgentRow, type ChatInfo } from "../labels.ts";
import { Md } from "../md.tsx";

interface Job { name: string; schedule: string; recurring: boolean; target: string; ownSession: boolean; replyTo: string | null; timezone: string | null;
  profile: string | null; model: string | null; paused: boolean; next: string | null; lastRun: number | null; prompt: string }
interface JobsData { jobs: Job[]; invalid: { file: string; error: string }[]; timezone: string; canRun: boolean }

const CUSTOM = "__custom";
const PRESETS: { id: Preset; label: string }[] = [
  { id: "daily", label: N("Every day") }, { id: "weekdays", label: N("Weekdays") }, { id: "weekly", label: N("Every week") },
  { id: "monthly", label: N("Every month") }, { id: "hourly", label: N("Every hour") }, { id: "custom", label: N("Custom (cron)") },
];

/** Known places a job can run in or reply to: chats by name, then other sessions. */
function useDestinations() {
  const [chats, setChats] = useState<ChatInfo[]>([]);
  const [agents, setAgents] = useState<AgentRow[]>([]);
  useEffect(() => {
    void api<{ chats: ChatInfo[] }>("/api/chats").then((r) => setChats(r.chats)).catch(() => {});
    void api<{ agents: AgentRow[] }>("/api/agents").then((r) => setAgents(r.agents)).catch(() => {});
  }, []);
  return useMemo(() => {
    const chatOpts = chats.map((c) => ({ value: c.channelKey, label: chatLabel(c) }));
    const known = new Set(chatOpts.map((o) => o.value));
    const sessions = agents.filter((a) => a.role !== "remote" && a.role !== "a2a" && a.role !== "worker" && !known.has(a.name) && !a.name.startsWith("cron:"))
      .map((a) => ({ value: a.name, label: keyLabel(a.name, chats) }));
    const profiles = [...new Set(agents.map((a) => a.profile).filter((p) => p && p !== "?" && p !== "remote"))];
    return { chats, chatOpts, sessions, profiles };
  }, [chats, agents]);
}

export function Jobs() {
  const [data, setData] = useState<JobsData | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<Job | "new" | null>(null);
  const [note, setNote] = useState("");
  const dest = useDestinations();

  const load = () => api<JobsData>("/api/jobs").then(setData).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  useEffect(() => { void load(); const iv = setInterval(load, 30_000); return () => clearInterval(iv); }, []);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setErr(""); setNote("");
    try { await fn(); if (done) setNote(done); await load(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const run = (j: Job) => act(() => api(`/api/jobs/${encodeURIComponent(j.name)}/run`, {}), t("{name} started. Its answer goes where the job's replies go.", { name: j.name }));
  const togglePause = (j: Job) => act(() => api(`/api/jobs/${encodeURIComponent(j.name)}`, { ...toBody(j), paused: !j.paused }, "PUT"));
  const remove = (j: Job) => { if (confirm(t("Delete the job {name}? Its file is removed.", { name: j.name }))) void act(() => api(`/api/jobs/${encodeURIComponent(j.name)}`, undefined, "DELETE")); };

  const where = (key: string) => keyLabel(key, dest.chats);
  if (!data) return <div class="card pad">{err ? <p class="error">{err}</p> : <p class="muted">{t("Loading…")}</p>}</div>;
  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">{t("Jobs")}</h1>
        <span class="muted small">{t("Times are in {tz} unless a job says otherwise.", { tz: data.timezone })}</span>
        <span class="spacer" />
        <button class="primary" onClick={() => setEditing("new")}>{t("New job")}</button>
      </div>
      {err && <p class="error">{err}</p>}
      {note && <p class="notice">{note}</p>}
      {data.invalid.map((b) => <p class="notice warn">{t("{file} is not a valid job: {error}", { file: b.file, error: b.error })}</p>)}
      {!data.jobs.length && <div class="card pad empty-state"><p>{t("No scheduled jobs yet.")}</p><p class="muted small">{t("Create one here, or ask an agent: it can manage jobs with its cron tools.")}</p></div>}
      <div class="job-list">
        {data.jobs.map((j) => (
          <article class={`card job ${j.paused ? "paused" : ""}`} key={j.name}>
            <header class="job-head">
              <div class="job-title">
                <h2>{j.name}</h2>
                <div class="chips">
                  {j.paused && <span class="chip-static warn">{t("Paused")}</span>}
                  {!j.recurring && <span class="chip-static">{t("Runs once")}</span>}
                  {j.profile && <span class="chip-static">{j.profile}{j.model ? ` · ${j.model}` : ""}</span>}
                  {!j.profile && j.model && <span class="chip-static">{j.model}</span>}
                </div>
              </div>
              <div class="actions">
                {data.canRun && <button onClick={() => run(j)} title={t("Run it now, outside its schedule")}>▶ {t("Run now")}</button>}
                <button onClick={() => togglePause(j)}>{j.paused ? t("Resume") : t("Pause")}</button>
                <button onClick={() => setEditing(j)}>{t("Edit")}</button>
                <button class="ghost danger" onClick={() => remove(j)}>{t("Delete")}</button>
              </div>
            </header>
            <dl class="facts">
              <div><dt>{t("When")}</dt><dd>{describeCron(j.schedule) ?? j.schedule} <span class="muted mono small">{j.schedule}{j.timezone ? ` · ${j.timezone}` : ""}</span></dd></div>
              <div><dt>{t("Next run")}</dt><dd title={j.next ? fmtTime(Date.parse(j.next)) : undefined}>{j.paused ? t("paused") : j.next ? fmtTime(Date.parse(j.next)) : "—"}</dd></div>
              <div><dt>{t("Last run")}</dt><dd title={j.lastRun ? fmtTime(j.lastRun) : undefined}>{j.lastRun ? ago(j.lastRun) : t("never")}</dd></div>
              <div><dt>{t("Runs in")}</dt><dd>{j.ownSession ? t("its own session") : where(j.target)}</dd></div>
              <div><dt>{t("Answer goes to")}</dt><dd>{j.replyTo === "none" ? t("nowhere (the agent sends what it wants itself)") : j.replyTo ? where(j.replyTo) : t("default (background notices)")}</dd></div>
            </dl>
            <details class="job-prompt"><summary>{firstLine(j.prompt)}</summary><Md text={j.prompt} /></details>
          </article>
        ))}
      </div>
      {editing && <JobEditor job={editing === "new" ? undefined : editing} tz={data.timezone} dest={dest} onClose={() => setEditing(null)}
        onSaved={(name) => { setEditing(null); setNote(t("Saved {name}.", { name })); void load(); }} />}
    </div>
  );
}

const firstLine = (s: string) => { const l = s.trim().split("\n")[0] ?? ""; return l.length > 120 ? l.slice(0, 119) + "…" : l || "—"; };
const toBody = (j: Job) => ({ schedule: j.schedule, prompt: j.prompt, recurring: j.recurring, target: j.ownSession ? "own" : j.target, replyTo: j.replyTo ?? "",
  timezone: j.timezone ?? "", profile: j.profile ?? "", model: j.model ?? "", paused: j.paused });

/** A select of known places plus "type your own". */
function PlacePicker({ value, onChange, options, extra, id }: { value: string; onChange: (v: string) => void; id: string;
  options: { value: string; label: string }[][]; extra: { value: string; label: string }[] }) {
  const all = [...extra, ...options.flat()];
  const known = all.some((o) => o.value === value);
  const [custom, setCustom] = useState(!known);
  return (
    <div class="place-picker">
      <select id={id} value={custom ? CUSTOM : value} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; if (v === CUSTOM) { setCustom(true); } else { setCustom(false); onChange(v); } }}>
        {extra.map((o) => <option value={o.value}>{o.label}</option>)}
        {options[0]!.length > 0 && <optgroup label={t("Chats")}>{options[0]!.map((o) => <option value={o.value}>{o.label}</option>)}</optgroup>}
        {options[1] && options[1].length > 0 && <optgroup label={t("Sessions")}>{options[1].map((o) => <option value={o.value}>{o.label}</option>)}</optgroup>}
        <option value={CUSTOM}>{t("Other (type it)…")}</option>
      </select>
      {custom && <input value={value} placeholder="telegram:123456789" onInput={(e) => onChange((e.target as HTMLInputElement).value)} />}
    </div>
  );
}

function JobEditor({ job, tz, dest, onClose, onSaved }: { job?: Job; tz: string; dest: ReturnType<typeof useDestinations>; onClose: () => void; onSaved: (name: string) => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const start = presetOf(job?.schedule ?? "0 9 * * *");
  const [name, setName] = useState(job?.name ?? "");
  const [preset, setPreset] = useState<Preset>(start.preset);
  const [time, setTime] = useState(start.time);
  const [day, setDay] = useState(start.day);
  const [schedule, setSchedule] = useState(job?.schedule ?? "0 9 * * *");
  const [f, setF] = useState(() => (job ? toBody(job) : { schedule: "", prompt: "", recurring: true, target: "own", replyTo: "", timezone: "", profile: "", model: "", paused: false }));
  const [runs, setRuns] = useState<string[]>([]);
  const [schedErr, setSchedErr] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  useEffect(() => { dlg.current?.showModal(); }, []);
  useEffect(() => { const c = buildCron(preset, time, day); if (c) setSchedule(c); }, [preset, time, day]);
  useEffect(() => {
    const h = setTimeout(() => {
      api<{ runs: string[] }>("/api/jobs/preview", { schedule, timezone: f.timezone }).then((r) => { setRuns(r.runs); setSchedErr(""); })
        .catch((e) => { setRuns([]); setSchedErr(e instanceof Error ? e.message : String(e)); });
    }, 250);
    return () => clearTimeout(h);
  }, [schedule, f.timezone]);

  const save = async (e: Event) => {
    e.preventDefault(); setErr(""); setBusy(true);
    try {
      await api(`/api/jobs/${encodeURIComponent(name.trim())}`, { ...f, schedule, ...(job ? { renameFrom: job.name } : { create: true }) }, "PUT");
      onSaved(name.trim());
    } catch (x) { setErr(x instanceof Error ? x.message : String(x)); }
    finally { setBusy(false); }
  };

  return (
    <dialog ref={dlg} class="card job-editor" onClose={onClose} onCancel={onClose}>
      <form onSubmit={save} class="form">
        <h2>{job ? t("Edit {name}", { name: job.name }) : t("New job")}</h2>
        <label class="field"><span>{t("Name")}</span>
          <input value={name} required pattern="[A-Za-z0-9._\-]+" maxLength={80} placeholder="daily-summary" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <span class="hint">{t("Letters, digits, dot, dash and underscore. It is also the file name.")}</span></label>

        <fieldset class="field"><legend>{t("When")}</legend>
          <div class="row-fields">
            <select value={preset} onChange={(e) => setPreset((e.target as HTMLSelectElement).value as Preset)}>{PRESETS.map((p) => <option value={p.id}>{t(p.label)}</option>)}</select>
            {preset === "weekly" && <select value={day} onChange={(e) => setDay(Number((e.target as HTMLSelectElement).value))}>{[1, 2, 3, 4, 5, 6, 0].map((d) => <option value={d}>{weekdayName(d)}</option>)}</select>}
            {preset === "monthly" && <select value={day} onChange={(e) => setDay(Number((e.target as HTMLSelectElement).value))}>{Array.from({ length: 28 }, (_, i) => <option value={i + 1}>{t("day {d}", { d: i + 1 })}</option>)}</select>}
            {preset !== "custom" && (preset === "hourly"
              ? <label class="inline">{t("at minute")} <input type="number" min={0} max={59} value={Number(time.split(":")[1])} onInput={(e) => setTime(`00:${String((e.target as HTMLInputElement).value).padStart(2, "0")}`)} /></label>
              : <input type="time" value={time} onInput={(e) => setTime((e.target as HTMLInputElement).value)} />)}
            <input class="mono cron-input" value={schedule} aria-label={t("Cron expression")} onInput={(e) => { setSchedule((e.target as HTMLInputElement).value); setPreset("custom"); }} />
          </div>
          <span class={`hint ${schedErr ? "error" : ""}`}>{schedErr || (runs.length ? `${describeCron(schedule) ?? schedule} · ${t("next: {runs}", { runs: runs.map((r) => fmtTime(Date.parse(r))).join(" · ") })}` : "")}</span>
          <label class="inline small"><input type="checkbox" checked={!f.recurring} onChange={(e) => set("recurring", !(e.target as HTMLInputElement).checked)} /> {t("Run once, then delete the job")}</label>
        </fieldset>

        <div class="grid2 tight">
          <label class="field"><span>{t("Time zone")}</span>
            <input value={f.timezone} placeholder={tz} list="tz-list" onInput={(e) => set("timezone", (e.target as HTMLInputElement).value)} />
            <datalist id="tz-list">{["UTC", "Asia/Taipei", "Asia/Tokyo", "Asia/Shanghai", "Europe/London", "America/New_York", "America/Los_Angeles", "+08:00"].map((z) => <option value={z} />)}</datalist></label>
          <label class="field"><span>{t("Profile")}</span>
            <input value={f.profile} placeholder={t("the session's own")} list="profile-list" onInput={(e) => set("profile", (e.target as HTMLInputElement).value)} />
            <datalist id="profile-list">{dest.profiles.map((p) => <option value={p} />)}</datalist></label>
        </div>

        <label class="field"><span>{t("Runs in")}</span>
          <PlacePicker id="job-target" value={f.target} onChange={(v) => set("target", v)} extra={[{ value: "own", label: t("Its own session (clean context, no chat)") }]} options={[dest.chatOpts, dest.sessions]} />
          <span class="hint">{t("The session whose agent does the work. A chat's session keeps that chat's context.")}</span></label>
        <label class="field"><span>{t("Answer goes to")}</span>
          <PlacePicker id="job-reply" value={f.replyTo} onChange={(v) => set("replyTo", v)} extra={[{ value: "", label: t("Default (background notices)") }, { value: "none", label: t("Nowhere (the agent sends what it wants itself)") }]} options={[dest.chatOpts]} />
        </label>
        <label class="field"><span>{t("Model")}</span>
          <input value={f.model} placeholder={t("the profile's own")} onInput={(e) => set("model", (e.target as HTMLInputElement).value)} /></label>
        <label class="field"><span>{t("Prompt")}</span>
          <textarea rows={6} required value={f.prompt} placeholder={t("What the agent should do each time.")} onInput={(e) => set("prompt", (e.target as HTMLTextAreaElement).value)} /></label>
        <label class="inline small"><input type="checkbox" checked={f.paused} onChange={(e) => set("paused", (e.target as HTMLInputElement).checked)} /> {t("Paused (kept, but not run on schedule)")}</label>

        {err && <p class="error">{err}</p>}
        <div class="actions end">
          <button type="button" onClick={() => dlg.current?.close()}>{t("Cancel")}</button>
          <button class="primary" disabled={busy || !!schedErr || !name.trim()}>{busy ? t("Saving…") : t("Save")}</button>
        </div>
      </form>
    </dialog>
  );
}
