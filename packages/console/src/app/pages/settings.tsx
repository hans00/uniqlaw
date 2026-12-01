// settings.json editor (docs §17 M2): masked secrets, validation, etag-checked save with history, then reload/restart.
import { useEffect, useState } from "preact/hooks";
import { api, ApiError, fmtTime } from "../api.ts";

interface Loaded { settings: Record<string, unknown>; masked: string[]; mask: string; etag: string; path: string; mtime: number }
interface HistoryEntry { name: string; at: string; size: number }

export function Settings() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [revealed, setRevealed] = useState(false);

  const load = async (reveal = false) => {
    const r = await api<Loaded>(`/api/settings${reveal ? "?reveal=1" : ""}`);
    setLoaded(r); setText(JSON.stringify(r.settings, null, 2)); setErrors([]); setRevealed(reveal);
    void api<{ entries: HistoryEntry[] }>("/api/settings/history").then((h) => setHistory(h.entries)).catch(() => {});
  };
  useEffect(() => { load().catch((e) => setErrors([String(e instanceof Error ? e.message : e)])); }, []);

  const parsed = (): Record<string, unknown> | undefined => {
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== "object" || Array.isArray(v)) { setErrors(["settings must be a JSON object"]); return undefined; }
      return v;
    } catch (e) { setErrors([`JSON: ${e instanceof Error ? e.message : String(e)}`]); return undefined; }
  };
  const dirty = !!loaded && text !== JSON.stringify(loaded.settings, null, 2);

  const validate = async () => {
    const settings = parsed(); if (!settings) return;
    setBusy(true); setNote(null);
    try {
      const r = await api<{ ok: boolean; errors: string[]; risky: string[] }>("/api/settings/validate", { settings }).catch((e) => {
        if (e instanceof ApiError && e.body) return e.body as unknown as { ok: boolean; errors: string[]; risky: string[] };
        throw e;
      });
      setErrors(r.errors ?? []);
      if (!r.errors?.length) setNote({ kind: r.risky?.length ? "warn" : "ok", text: r.risky?.length ? `Valid. Changes ${r.risky.join(", ")}: saving asks to confirm.` : "Valid." });
    } finally { setBusy(false); }
  };

  const save = async (confirmRisky = false) => {
    const settings = parsed(); if (!settings || !loaded) return;
    setBusy(true); setNote(null); setErrors([]);
    try {
      const r = await api<{ etag: string }>("/api/settings", { settings, etag: loaded.etag, confirm: confirmRisky }, "PUT");
      setSaved(true);
      await load();
      setNote({ kind: "ok", text: `Saved (${r.etag.slice(0, 8)}). The running daemon still uses the old settings until you reload or restart it.` });
    } catch (e) {
      const body = e instanceof ApiError ? e.body : undefined;
      if (body?.needsConfirm && !confirmRisky) {
        setBusy(false);
        if (confirm(`This edit changes ${(body.needsConfirm as string[]).join(", ")}.\nIt can lock this console out (address, port, credentials). Save anyway?`)) return save(true);
        return;
      }
      if (Array.isArray(body?.errors)) setErrors(body.errors as string[]);
      else setErrors([e instanceof Error ? e.message : String(e)]);
    } finally { setBusy(false); }
  };

  const apply = async (kind: "reload" | "restart") => {
    if (!confirm(kind === "reload" ? "Reload the daemon in-process with the saved settings? Running turns finish first." : "Restart the daemon as a new process? Running turns finish first; this page reconnects on its own.")) return;
    try {
      await api(`/api/${kind}`, { reason: "settings edited in the web console", fromLabel: "console" });
      setNote({ kind: "ok", text: kind === "reload" ? "Reloading… the live pill goes offline for a moment." : "Restarting… the live pill goes offline for a moment." });
      setSaved(false);
    } catch (e) { setErrors([e instanceof Error ? e.message : String(e)]); }
  };

  const loadHistory = async (name: string) => {
    if (!name) return;
    if (dirty && !confirm("Replace your unsaved edit with this older version?")) return;
    const r = await api<{ settings: Record<string, unknown> }>(`/api/settings/history/${encodeURIComponent(name)}`);
    setText(JSON.stringify(r.settings, null, 2));
    setNote({ kind: "warn", text: `Loaded ${name} into the editor. Masked values keep what settings.json has now at the same place. Save to restore it.` });
  };

  if (!loaded) return <div class="card pad">{errors.length ? <p class="error">{errors[0]}</p> : <p class="muted">Loading…</p>}</div>;
  return (
    <div class="stack">
      <section class="card pad">
        <div class="toolbar">
          <h1 style="margin:0">Settings</h1>
          <span class="muted small mono">{loaded.path}</span>
          <span class="muted small">modified {fmtTime(loaded.mtime)}</span>
          <span class="spacer" />
          <button onClick={validate} disabled={busy}>Validate</button>
          <button class="primary" onClick={() => save()} disabled={busy || !dirty}>Save</button>
          <button onClick={() => load(false)} disabled={busy}>{dirty ? "Discard" : "Refresh"}</button>
        </div>
        {loaded.masked.length > 0 && !revealed && (
          <p class="muted small">
            {loaded.masked.length} plain-text secret{loaded.masked.length > 1 ? "s are" : " is"} shown as <code>{loaded.mask}</code> ({loaded.masked.join(", ")}). Leave it as is to keep the value; type over it to change it.{" "}
            <a href="#settings" onClick={(e) => { e.preventDefault(); if (!dirty || confirm("Discard your edit and show the secrets?")) void load(true); }}>Reveal</a>
          </p>
        )}
        {revealed && <p class="notice warn">Secrets are shown in plain text. <a href="#settings" onClick={(e) => { e.preventDefault(); void load(false); }}>Hide</a></p>}
        <textarea class="json editor" spellcheck={false} value={text} onInput={(e) => { setText((e.target as HTMLTextAreaElement).value); setNote(null); }} />
        {errors.length > 0 && <ul class="errors">{errors.map((e) => <li>{e}</li>)}</ul>}
        {note && <p class={`notice ${note.kind === "warn" ? "warn" : ""}`}>{note.text}</p>}
        {saved && (
          <div class="actions" style="margin-top:8px">
            <span class="small">Apply the saved settings:</span>
            <button onClick={() => apply("reload")}>Reload</button>
            <button onClick={() => apply("restart")}>Restart</button>
          </div>
        )}
      </section>
      <section class="card pad">
        <h2>Earlier versions</h2>
        {history.length === 0 ? <p class="muted small">None yet: each save keeps the previous file under .uniqlaw/.history/.</p> : (
          <div class="actions">
            <select onChange={(e) => { const v = (e.target as HTMLSelectElement).value; (e.target as HTMLSelectElement).value = ""; void loadHistory(v); }}>
              <option value="">Load an earlier version into the editor…</option>
              {history.map((h) => <option value={h.name}>{fmtTime(Date.parse(h.at))} · {h.size} bytes</option>)}
            </select>
          </div>
        )}
        <p class="muted small" style="margin-bottom:0">Reload restarts UniQlaw in-process with the new settings (already loaded code stays). Restart starts a new process (needed after updating UniQlaw itself). Both let running turns finish first.</p>
      </section>
    </div>
  );
}
