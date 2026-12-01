// Dreams (docs §17 M2): the dream diary, MEMORY.md against an earlier version, and the sweep (dry run or real).
import { useEffect, useState } from "preact/hooks";
import { api, lineDiff } from "../api.ts";

interface DreamsData { diary: string; memory: string; history: string[]; dreaming: boolean }
interface Candidate { key: string; path: string; day: string; text: string; score: number; recallCount: number; uniqueQueries: number; recurrence: number;
  importance: number | null; origin: string; passed: string[]; excluded?: string }
interface Report { day: string; dryRun: boolean; considered: number; candidates: Candidate[]; rejected?: Candidate[];
  deep: { mode: string; added: number; merged: number; superseded: number; skipped: number; reason?: string }; memoryBytes?: number; memoryEntries?: number; diary?: string }

const stamp = (name: string) => name.replace(/^MEMORY-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-\d+Z\.md$/, "$1 $2:$3:$4 UTC");

export function Dreams() {
  const [data, setData] = useState<DreamsData | null>(null);
  const [error, setError] = useState("");
  const [against, setAgainst] = useState("");
  const [older, setOlder] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => api<DreamsData>("/api/dreams").then(setData).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!against) { setOlder(null); return; }
    void api<{ text: string }>(`/api/dreams/history/${encodeURIComponent(against)}`).then((r) => setOlder(r.text)).catch((e) => setError(String(e)));
  }, [against]);

  const sweep = async (dryRun: boolean) => {
    if (!dryRun && !confirm("Run a dreaming sweep now? It may rewrite MEMORY.md (the old version is kept) and adds a diary entry.")) return;
    setBusy(true); setError("");
    try { setReport((await api<{ report: Report }>("/api/dream", { dryRun })).report); if (!dryRun) await load(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  if (error && !data) return <div class="card pad"><p class="error">{error}</p></div>;
  if (!data) return <div class="card pad"><p class="muted">Loading…</p></div>;
  const rows = report ? [...report.candidates, ...(report.rejected ?? [])] : [];
  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">Dreams</h1>
        <span class="spacer" />
        <button onClick={() => sweep(true)} disabled={busy}>Dry run</button>
        <button class="primary" onClick={() => sweep(false)} disabled={busy || !data.dreaming} title={data.dreaming ? "" : "dreaming is not enabled in settings"}>Dream now</button>
      </div>
      {error && <p class="error">{error}</p>}
      {report && (
        <section class="card pad">
          <h2>{report.dryRun ? "Dry run" : "Sweep"} · {report.day}</h2>
          <p class="muted small">
            {report.considered} entries considered · {report.candidates.length} candidate{report.candidates.length === 1 ? "" : "s"}
            {report.dryRun ? "" : ` · long-term memory: ${report.deep.added} added, ${report.deep.merged} merged, ${report.deep.superseded} superseded, ${report.deep.skipped} skipped (${report.deep.mode}${report.deep.reason ? `: ${report.deep.reason}` : ""})`}
          </p>
          {rows.length > 0 && (
            <div class="scroll-x">
              <table>
                <thead><tr><th>Score</th><th>Entry</th><th>Day</th><th>Recalls</th><th>Queries</th><th>Days seen</th><th>Imp.</th><th>Origin</th><th>Gate</th></tr></thead>
                <tbody>{rows.map((c) => (
                  <tr key={c.key} class={c.passed.length ? "" : "muted"}>
                    <td class="num">{c.score.toFixed(2)}</td><td class="prompt">{c.text}</td><td>{c.day}</td>
                    <td class="num">{c.recallCount}</td><td class="num">{c.uniqueQueries}</td><td class="num">{c.recurrence}</td><td class="num">{c.importance ?? "—"}</td>
                    <td>{c.origin}</td><td>{c.passed.length ? c.passed.join(", ") : c.excluded ?? "—"}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          {report.diary && <p class="prose" style="margin-top:10px">{report.diary}</p>}
        </section>
      )}
      <div class="grid2">
        <section class="card pad">
          <h2>Dream diary</h2>
          {data.diary ? <pre class="prose">{data.diary}</pre> : <p class="muted small">No dreams yet (memory/DREAMS.md).</p>}
        </section>
        <section class="card pad">
          <div class="toolbar">
            <h2 style="margin:0">MEMORY.md</h2>
            <span class="spacer" />
            <select value={against} onChange={(e) => setAgainst((e.target as HTMLSelectElement).value)} disabled={!data.history.length}>
              <option value="">{data.history.length ? "Compare with an earlier version…" : "No earlier versions"}</option>
              {data.history.map((h) => <option value={h}>{stamp(h)}</option>)}
            </select>
          </div>
          {older === null ? (data.memory ? <pre class="prose">{data.memory}</pre> : <p class="muted small">Empty.</p>) : (
            <pre class="diff">{lineDiff(older, data.memory).map((d) => <span class={d.op === "+" ? "add" : d.op === "-" ? "del" : "same"}>{d.op} {d.line}</span>)}</pre>
          )}
        </section>
      </div>
    </div>
  );
}
