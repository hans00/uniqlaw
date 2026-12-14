// Permissions (docs §10.5): `.uniqlaw/permissions.json`, the one rule table that decides what agents may do. Of the
// rules that apply to a session the last one matching a request decides; what no rule decides goes to the judge (if
// set), then the operator. A form for the table and the common settings, or the raw JSON (judge and per-scope
// overrides live there). The daemon reads the file once: a save applies on reload.
import { useEffect, useState } from "preact/hooks";
import { api, ApiError, fmtTime } from "../api.ts";
import { N, t } from "../i18n.ts";

type Obj = Record<string, unknown>;
interface Rule { rule: string; action: "allow" | "deny" | "default"; scope?: { channels?: string[]; kinds?: string[]; profiles?: string[] }; strict?: boolean }
interface Loaded { path: string; exists: boolean; raw: Obj; etag: string; mtime: number | null; profiles: string[] }

const LEVELS: { id: string; label: string; desc: string }[] = [
  { id: "unrestricted", label: N("Unrestricted"), desc: N("No preset: only the rules below apply.") },
  { id: "moderate", label: N("Moderate"), desc: N("Edits outside the workspace are denied; edits inside it are decided by the judge or the operator.") },
  { id: "strict", label: N("Strict"), desc: N("Also denies shell commands and web access, except what a rule below allows.") },
  { id: "locked", label: N("Locked"), desc: N("Denies editing, shell, web, MCP and agent tools, except what a rule below allows.") },
];
const ACTIONS: { id: Rule["action"]; label: string }[] = [{ id: "allow", label: N("Allow") }, { id: "deny", label: N("Deny") }, { id: "default", label: N("Ask (judge, then operator)") }];
const KINDS: { id: string; label: string }[] = [{ id: "chat", label: N("Chats") }, { id: "a2a", label: N("A2A") }, { id: "a2a-trusted", label: N("A2A (trusted)") }, { id: "cron", label: N("Cron & heartbeat") }, { id: "worker", label: N("Workers") }];
const EXAMPLES = ["Bash(git status)", "Bash(bash scripts/run.sh)", "Bash(npm run *)", "Edit(:workspace/**)", "Read(~/notes/**)", "WebFetch(domain:github.com)", "Mcp(server/tool)", "Agent"];

const rulesOf = (o: Obj): Rule[] => (Array.isArray(o.rules) ? o.rules as Rule[] : []);
const split = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

export function Permissions() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [obj, setObj] = useState<Obj>({});
  const [mode, setMode] = useState<"form" | "json">("form");
  const [text, setText] = useState("");
  const [jsonErr, setJsonErr] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = async () => {
    const r = await api<Loaded>("/api/permissions");
    setLoaded(r); setObj(r.raw); setText(JSON.stringify(r.raw, null, 2)); setJsonErr(""); setErrors([]);
  };
  useEffect(() => { load().catch((e) => setErrors([String(e instanceof Error ? e.message : e)])); }, []);

  const dirty = !!loaded && JSON.stringify(obj) !== JSON.stringify(loaded.raw);
  const set = (next: Obj) => { setObj(next); setNote(null); };
  const setRules = (rules: Rule[]) => set({ ...obj, rules });
  const patchRule = (i: number, p: Partial<Rule>) => setRules(rulesOf(obj).map((r, k) => (k === i ? { ...r, ...p } : r)));
  const move = (i: number, d: -1 | 1) => { const a = [...rulesOf(obj)]; const j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j]!, a[i]!]; setRules(a); };
  const setScope = (i: number, key: "kinds" | "channels" | "profiles", v: string[]) => {
    const r = rulesOf(obj)[i]!; const scope = { ...r.scope, [key]: v };
    if (!v.length) delete (scope as Obj)[key];
    const { scope: _old, ...rest } = r;
    setRules(rulesOf(obj).map((x, k) => (k === i ? { ...rest, ...(Object.keys(scope).length ? { scope } : {}) } : x)));
  };

  const switchMode = (m: "form" | "json") => {
    if (m === mode) return;
    if (m === "form") {
      try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(t("permissions must be a JSON object")); setObj(v); setJsonErr(""); }
      catch (e) { setJsonErr(e instanceof Error ? e.message : String(e)); return; }
    } else setText(JSON.stringify(obj, null, 2));
    setMode(m);
  };
  const editJson = (tx: string) => {
    setText(tx); setNote(null);
    try { const v = JSON.parse(tx); if (v && typeof v === "object" && !Array.isArray(v)) { setObj(v); setJsonErr(""); } else setJsonErr(t("permissions must be a JSON object")); }
    catch (e) { setJsonErr(`JSON: ${e instanceof Error ? e.message : String(e)}`); }
  };

  const validate = async () => {
    if (jsonErr) return;
    setBusy(true); setNote(null);
    try {
      const r = await api<{ errors: string[]; warnings: string[] }>("/api/permissions/validate", { permissions: obj }).catch((e) => {
        if (e instanceof ApiError && e.body) return e.body as unknown as { errors: string[]; warnings: string[] };
        throw e;
      });
      setErrors(r.errors ?? []);
      if (!r.errors?.length) setNote({ kind: r.warnings?.length ? "warn" : "ok", text: r.warnings?.length ? r.warnings.join("; ") : t("Valid.") });
    } finally { setBusy(false); }
  };
  const save = async () => {
    if (!loaded || jsonErr) return;
    setBusy(true); setNote(null); setErrors([]);
    try {
      const r = await api<{ etag: string; warnings?: string[] }>("/api/permissions", { permissions: obj, etag: loaded.etag }, "PUT");
      setSaved(true);
      await load();
      setNote({ kind: r.warnings?.length ? "warn" : "ok", text: t("Saved. The running daemon still uses the old rules until you reload it.") + (r.warnings?.length ? ` ${r.warnings.join("; ")}` : "") });
    } catch (e) {
      const body = e instanceof ApiError ? e.body : undefined;
      if (Array.isArray(body?.errors)) setErrors(body.errors as string[]);
      else setErrors([e instanceof Error ? e.message : String(e)]);
    } finally { setBusy(false); }
  };
  const reload = async () => {
    if (!confirm(t("Reload the daemon in-process with the saved settings? Running turns finish first."))) return;
    try {
      await api("/api/reload", { reason: "permissions edited in the web console", fromLabel: "console" });
      setNote({ kind: "ok", text: t("Reloading… the live pill goes offline for a moment.") }); setSaved(false);
    } catch (e) { setErrors([e instanceof Error ? e.message : String(e)]); }
  };

  if (!loaded) return <div class="card pad">{errors.length ? <p class="error">{errors[0]}</p> : <p class="muted">{t("Loading…")}</p>}</div>;
  const rules = rulesOf(obj);
  const level = (obj.level as string | undefined) ?? "moderate";
  const extra = Object.keys(obj).filter((k) => !["$schema", "level", "dirScope", "timeoutSec", "rules"].includes(k));

  return (
    <div class="stack">
      <section class="card pad">
        <div class="toolbar">
          <h1 style="margin:0">{t("Permissions")}</h1>
          <div class="seg" role="tablist" aria-label={t("Editor")}>
            <button role="tab" aria-selected={mode === "form"} class={mode === "form" ? "on" : ""} onClick={() => switchMode("form")}>{t("Form")}</button>
            <button role="tab" aria-selected={mode === "json"} class={mode === "json" ? "on" : ""} onClick={() => switchMode("json")}>JSON</button>
          </div>
          <span class="muted small mono" title={loaded.path}>{loaded.path.split("/").slice(-2).join("/")}</span>
          <span class="muted small">{loaded.exists && loaded.mtime ? t("modified {time}", { time: fmtTime(loaded.mtime) }) : t("no file yet: these are the defaults")}</span>
          <span class="spacer" />
          {dirty && <span class="pill warn-pill">{t("unsaved")}</span>}
          <button onClick={validate} disabled={busy || !!jsonErr}>{t("Validate")}</button>
          <button class="primary" onClick={save} disabled={busy || (!dirty && loaded.exists) || !!jsonErr}>{t("Save")}</button>
          <button onClick={() => load()} disabled={busy}>{dirty ? t("Discard") : t("Refresh")}</button>
        </div>
        <p class="muted small">{t("Of the rules that apply to a session, the last one matching a request decides. What no rule decides goes to the judge when one is set, then to the operator.")}</p>
        {errors.length > 0 && <ul class="errors">{errors.map((e) => <li>{e}</li>)}</ul>}
        {note && <p class={`notice ${note.kind === "warn" ? "warn" : ""}`}>{note.text}</p>}
        {saved && <div class="actions" style="margin-top:8px"><span class="small">{t("Apply the saved rules:")}</span><button onClick={reload}>{t("Reload")}</button></div>}
      </section>

      {mode === "json" ? (
        <section class="card pad">
          <textarea class="json editor" spellcheck={false} value={text} onInput={(e) => editJson((e.target as HTMLTextAreaElement).value)} />
          {jsonErr && <p class="error small">{jsonErr}</p>}
        </section>
      ) : (<>
        <section class="card pad">
          <h2 style="margin-top:0">{t("Level")}</h2>
          <div class="field">
            <select value={level} onChange={(e) => set({ ...obj, level: (e.target as HTMLSelectElement).value })}>
              {LEVELS.map((l) => <option value={l.id}>{t(l.label)}</option>)}
            </select>
            <p class="muted small">{t(LEVELS.find((l) => l.id === level)?.desc ?? "")}</p>
          </div>
          <div class="field">
            <label>{t("Seconds to wait for the operator before denying (0 = wait indefinitely)")}
              <input type="number" min="0" value={String(obj.timeoutSec ?? 300)} onInput={(e) => set({ ...obj, timeoutSec: Math.max(0, Math.round(Number((e.target as HTMLInputElement).value) || 0)) })} />
            </label>
          </div>
          <div class="field">
            <label>{t("Extra workspace directories (one per line; `:workspace` stands for the session's directory and these)")}
              <textarea rows={2} value={((obj.dirScope as string[] | undefined) ?? []).join("\n")} onInput={(e) => set({ ...obj, dirScope: split((e.target as HTMLTextAreaElement).value) })} />
            </label>
          </div>
          {extra.length > 0 && <p class="muted small">{t("Also in the file, edited as JSON: {keys}", { keys: extra.join(", ") })}</p>}
        </section>

        <section class="card pad">
          <div class="toolbar"><h2 style="margin:0">{t("Rules")}</h2><span class="spacer" />
            <button onClick={() => setRules([...rules, { rule: "", action: "allow" }])}>{t("Add rule")}</button></div>
          {rules.length === 0 ? <p class="muted">{t("No rules: the level's preset and the judge decide.")}</p> : (
            <table>
              <thead><tr><th>#</th><th>{t("Rule")}</th><th>{t("Action")}</th><th>{t("Applies to")}</th><th /></tr></thead>
              <tbody>
                {rules.map((r, i) => (
                  <tr>
                    <td class="num muted">{i + 1}</td>
                    <td><input class="mono" list="rule-examples" placeholder="Bash(git status)" value={r.rule} onInput={(e) => patchRule(i, { rule: (e.target as HTMLInputElement).value })} />
                      <label class="inline small" title={t("Refuse to open a session whose provider cannot enforce this rule")}><input type="checkbox" checked={!!r.strict} onChange={(e) => patchRule(i, { strict: (e.target as HTMLInputElement).checked || undefined })} /> {t("strict")}</label></td>
                    <td><select value={r.action} onChange={(e) => patchRule(i, { action: (e.target as HTMLSelectElement).value as Rule["action"] })}>{ACTIONS.map((a) => <option value={a.id}>{t(a.label)}</option>)}</select></td>
                    <td>
                      <div class="small">{KINDS.map((k) => (
                        <label class="inline" style="margin-right:8px"><input type="checkbox" checked={!!r.scope?.kinds?.includes(k.id)}
                          onChange={(e) => { const on = (e.target as HTMLInputElement).checked; const cur = r.scope?.kinds ?? []; setScope(i, "kinds", on ? [...cur, k.id] : cur.filter((x) => x !== k.id)); }} /> {t(k.label)}</label>))}
                        {!r.scope?.kinds?.length && <span class="muted">{t("everything")}</span>}</div>
                      <input class="small" placeholder={t("channel prefixes, e.g. slack:, a2a:anonymous")} value={(r.scope?.channels ?? []).join(", ")} onInput={(e) => setScope(i, "channels", split((e.target as HTMLInputElement).value))} />
                      {loaded.profiles.length > 0 && <input class="small" placeholder={t("profiles: {names}", { names: loaded.profiles.join(", ") })} value={(r.scope?.profiles ?? []).join(", ")} onInput={(e) => setScope(i, "profiles", split((e.target as HTMLInputElement).value))} />}
                    </td>
                    <td style="white-space:nowrap">
                      <button class="ghost" onClick={() => move(i, -1)} disabled={i === 0} title={t("Move up")}>↑</button>
                      <button class="ghost" onClick={() => move(i, 1)} disabled={i === rules.length - 1} title={t("Move down")}>↓</button>
                      <button class="ghost danger" onClick={() => setRules(rules.filter((_, k) => k !== i))} title={t("Remove")}>✕</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <datalist id="rule-examples">{EXAMPLES.map((e) => <option value={e} />)}</datalist>
        </section>
      </>)}
    </div>
  );
}
