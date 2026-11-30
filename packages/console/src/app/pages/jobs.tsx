import { useEffect, useState } from "preact/hooks";
import { api, fmtTime } from "../api.ts";

interface Job { name: string; schedule: string; recurring: boolean; target: string; replyTo: string | null; timezone: string; next: string | null; prompt: string }

export function Jobs() {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  useEffect(() => { void api<{ jobs: Job[] }>("/api/jobs").then((r) => setJobs(r.jobs)); }, []);
  if (!jobs) return <p class="muted">Loading…</p>;
  if (!jobs.length) return <p class="muted">No scheduled jobs.</p>;
  return (
    <div class="card scroll-x">
      <table>
        <thead><tr><th>Job</th><th>Schedule</th><th>Target</th><th>Reply to</th><th>Next run</th><th>Prompt</th></tr></thead>
        <tbody>{jobs.map((j) => (
          <tr><td>{j.name}{j.recurring ? "" : " (once)"}</td><td>{j.schedule} <span class="muted">({j.timezone})</span></td><td>{j.target}</td>
            <td>{j.replyTo ?? "—"}</td><td>{j.next ? fmtTime(Date.parse(j.next)) : "—"}</td>
            <td class="prompt">{j.prompt.length > 300 ? j.prompt.slice(0, 300) + "…" : j.prompt}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
}
