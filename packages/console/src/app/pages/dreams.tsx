// Dreams (docs §17 M9, after OpenClaw's Dreams tab): whether dreaming is on and when it runs next, what the
// next sweep will look at (short-term notes, recall signals, recurring entries, ready to promote), what the last
// sweep did, the dream diary as dated entries, and long-term memory with a diff against earlier versions.
// Dreaming runs on its schedule only: there is no button (or command) to start a sweep by hand.
import { useEffect, useState } from "preact/hooks";
import { api, fmtTime, lineDiff } from "../api.ts";
import { describeCron } from "../cron-text.ts";
import { t } from "../i18n.ts";
import { ago } from "../labels.ts";
import { Md } from "../md.tsx";

interface Deep { mode: string; added: number; merged: number; superseded: number; skipped: number; conflict?: number; mergeKept?: number; reason?: string }
interface Status { schedule: string; timezone: string; next?: number; running: boolean; scheduled: boolean; diary: boolean; last?: { at: number; day: string; candidates: number; deep: Deep } }
interface Stats { shortTerm: number; ready: number; recalled: number; recurring: number; reinforced: number }
interface DreamsData { diary: string; memory: string; history: string[]; dreaming: boolean; status?: Status; stats?: Stats }

const stamp = (name: string) => name.replace(/^MEMORY-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-\d+Z\.md$/, "$1 $2:$3:$4 UTC");

/** DREAMS.md as entries, newest first: "## <day>", the prose, then an italic stats line, replaced entries and entries
 *  removed to make room (with their src). */
export function diaryEntries(md: string): { day: string; prose: string; stats?: string; replaced: string[]; removed: string[] }[] {
  const parts = md.split(/^## (.+)$/m).slice(1);
  const out: { day: string; prose: string; stats?: string; replaced: string[]; removed: string[] }[] = [];
  const items = (block: string | undefined) => (block ?? "").split("\n").map((l) => l.replace(/^- ~~/, "").replace(/~~( \(src: [^)]*\))?$/, "$1").trim()).filter(Boolean);
  for (let i = 0; i < parts.length; i += 2) {
    const body = (parts[i + 1] ?? "").trim();
    const [beforeRemoved, removed] = body.split(/\n\nRemoved to make room:\n/);
    const [main, rep] = beforeRemoved!.split(/\n\nReplaced:\n/);
    const stats = main!.match(/(?:^|\n)_((?:Long-term memory|No candidates)[^\n]*)_\s*$/);
    out.push({ day: parts[i]!.trim(), prose: (stats ? main!.slice(0, stats.index) : main!).trim(), ...(stats ? { stats: stats[1] } : {}),
      replaced: items(rep), removed: items(removed) });
  }
  return out.reverse();
}
const entryCount = (md: string) => md.split("\n").filter((l) => /^\s*- \S/.test(l)).length;

function Tile({ n, label, hint, tone }: { n: number | string; label: string; hint: string; tone?: "accent" }) {
  return <div class={`tile ${tone ?? ""}`} title={hint}><strong>{n}</strong><span>{label}</span><small class="muted">{hint}</small></div>;
}

export function Dreams() {
  const [data, setData] = useState<DreamsData | null>(null);
  const [error, setError] = useState("");
  const [against, setAgainst] = useState("");
  const [older, setOlder] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = () => api<DreamsData>("/api/dreams").then(setData).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => { void load(); const iv = setInterval(load, 60_000); return () => clearInterval(iv); }, []);
  useEffect(() => {
    if (!against) { setOlder(null); return; }
    void api<{ text: string }>(`/api/dreams/history/${encodeURIComponent(against)}`).then((r) => setOlder(r.text)).catch((e) => setError(String(e)));
  }, [against]);

  if (error && !data) return <div class="card pad"><p class="error">{error}</p></div>;
  if (!data) return <div class="card pad"><p class="muted">{t("Loading…")}</p></div>;
  const st = data.status, s = data.stats, last = st?.last;
  const entries = diaryEntries(data.diary);
  const shown = showAll ? entries : entries.slice(0, 5);
  const promoted = last ? last.deep.added + last.deep.merged + last.deep.superseded + (last.deep.conflict ?? 0) : 0;

  return (
    <div class="stack">
      <section class={`card dream-hero ${data.dreaming ? "on" : "off"}`}>
        <div class="moon" aria-hidden="true">{data.dreaming ? (st?.running ? "💤" : "🌙") : "☀️"}</div>
        <div class="dream-state">
          <h1>{data.dreaming ? (st?.running ? t("Dreaming now…") : t("Dreaming is on")) : t("Dreaming is off")}</h1>
          {data.dreaming && st ? (
            <p>{t("{when} ({tz})", { when: describeCron(st.schedule) ?? st.schedule, tz: st.timezone })}
              {st.next && !st.running && <> · {t("next dream {time}", { time: fmtTime(st.next) })}</>}</p>
          ) : (
            <p class="muted">{t("Every night it can promote notes that keep coming up into long-term memory and write a diary entry. Turn it on with plugins.dreaming in Settings.")} <a href="#settings/plugins">{t("Open settings")}</a></p>
          )}
          {last && <p class="muted small">{t("Last dream {ago}: {n} candidates; {added} added, {merged} merged, {superseded} superseded, {conflict} conflicting, {skipped} skipped, {kept} merges refused.", {
            ago: ago(last.at), n: last.candidates, added: last.deep.added, merged: last.deep.merged, superseded: last.deep.superseded, conflict: last.deep.conflict ?? 0, skipped: last.deep.skipped, kept: last.deep.mergeKept ?? 0 })}</p>}
        </div>
      </section>

      {s && (
        <section class="tiles" aria-label={t("What the next dream will look at")}>
          <Tile n={s.shortTerm} label={t("Short-term")} hint={t("Notes from the recent days the next dream reads")} />
          <Tile n={s.recalled} label={t("Recalled")} hint={t("Notes agents looked up again (memory search)")} />
          <Tile n={s.recurring} label={t("Recurring")} hint={t("Notes that came up on several days")} />
          <Tile n={s.ready} label={t("Ready to promote")} hint={t("Notes that pass the rules today")} tone="accent" />
          <Tile n={promoted} label={t("Promoted last time")} hint={t("Added, merged, superseded or marked as conflicting in long-term memory")} />
          <Tile n={entryCount(data.memory)} label={t("Long-term")} hint={t("Entries in MEMORY.md")} />
        </section>
      )}

      <div class="grid2">
        <section class="card pad">
          <h2>📔 {t("Dream diary")}</h2>
          {!entries.length ? <p class="muted small">{t("No dreams yet. Entries appear in memory/DREAMS.md after a night's sweep.")}</p> : (
            <ol class="diary">
              {shown.map((e) => (
                <li key={e.day}>
                  <div class="diary-day">{e.day}</div>
                  {e.prose ? <Md text={e.prose} class="diary-prose" /> : <p class="muted small">{t("(no diary text that night)")}</p>}
                  {e.stats && <p class="muted small">{e.stats}</p>}
                  {e.replaced.length > 0 && <details class="small"><summary>{t("{n} replaced entries", { n: e.replaced.length })}</summary><ul>{e.replaced.map((r) => <li><s>{r}</s></li>)}</ul></details>}
                  {e.removed.length > 0 && <details class="small"><summary>{t("{n} entries removed to make room", { n: e.removed.length })}</summary><ul>{e.removed.map((r) => <li>{r}</li>)}</ul></details>}
                </li>
              ))}
            </ol>
          )}
          {entries.length > 5 && <button class="ghost small" onClick={() => setShowAll(!showAll)}>{showAll ? t("Show fewer") : t("Show all {n}", { n: entries.length })}</button>}
        </section>
        <section class="card pad">
          <div class="toolbar">
            <h2 style="margin:0">🧠 {t("Long-term memory")}</h2>
            <span class="spacer" />
            <select value={against} onChange={(e) => setAgainst((e.target as HTMLSelectElement).value)} disabled={!data.history.length}>
              <option value="">{data.history.length ? t("Compare with an earlier version…") : t("No earlier versions")}</option>
              {data.history.map((h) => <option value={h}>{stamp(h)}</option>)}
            </select>
          </div>
          {older === null ? (data.memory ? <Md text={data.memory.replace(/<!--[\s\S]*?-->/g, "")} class="memory-md" /> : <p class="muted small">{t("Empty.")}</p>) : (
            <pre class="diff">{lineDiff(older, data.memory).map((d) => <span class={d.op === "+" ? "add" : d.op === "-" ? "del" : "same"}>{d.op} {d.line}</span>)}</pre>
          )}
        </section>
      </div>
    </div>
  );
}
