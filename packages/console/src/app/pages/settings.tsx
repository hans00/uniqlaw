// Settings (docs §17 M2, M10): a form built from the settings schema (sections on the left, each plugin with its own
// schema), or the raw JSON. Both edit the same object. Secrets stay masked, a save is validated (core and plugin
// schemas), checked against the file's etag and kept in history, then the daemon is reloaded or restarted.
import { useEffect, useMemo, useState } from "preact/hooks";
import { api, ApiError, fmtTime } from "../api.ts";
import { N, t } from "../i18n.ts";
import { Control, setIn, type Obj, type Schema } from "../settings-form.tsx";
import { identity } from "../identity.tsx";
import { Md } from "../md.tsx";

interface Loaded { settings: Obj; masked: string[]; mask: string; etag: string; path: string; mtime: number }
interface HistoryEntry { name: string; at: string; size: number }

/** Sections of settings.json, grouped as the form shows them. Keys not listed land in "Other". */
const GROUPS: { title: string; sections: { key: string; title: string; desc: string }[] }[] = [
  { title: N("General"), sections: [
    { key: "identity", title: N("Identity"), desc: N("The agent's name, emoji and avatar in the console. Each field here overrides the same field in the identity file: an IDENTITY.md among the prompt files, else CLAUDE.md or AGENTS.md in the project.") },
    { key: "instance", title: N("Instance"), desc: N("This UniQlaw instance's id and name.") },
    { key: "timezone", title: N("Time zone"), desc: N("Used for timestamps in prompts, cron jobs and dreaming (IANA name like Asia/Taipei, or an offset like +08:00).") },
    { key: "web", title: N("Web console"), desc: N("Address, port and access of this console. Changing these can lock you out: saving asks to confirm.") },
  ] },
  { title: N("Agents"), sections: [
    { key: "profiles", title: N("Profiles"), desc: N("Each profile is a provider (claude-tmux, codex, …) with a model, permissions and options. Chats use bindings to pick one.") },
    { key: "bindings", title: N("Bindings"), desc: N("Which profile each chat uses: a default, plus overrides per chat key.") },
    { key: "credentials", title: N("Credentials"), desc: N("API keys and cloud logins that profiles refer to by name. Secrets are stored as references (env, file or command).") },
    { key: "prompts", title: N("Prompts"), desc: N("Prompt files every profile gets (persona, user, soul).") },
    { key: "env", title: N("Environment"), desc: N("Variables for every agent process this instance starts.") },
    { key: "workers", title: N("Workers"), desc: N("Other coding agents a session may start in a chosen directory.") },
    { key: "profileSwitch", title: N("Profile switching"), desc: N("How a chat moves to another profile (/profile, usage-limit fallback).") },
  ] },
  { title: N("Chats"), sections: [
    { key: "channels", title: N("Chat capabilities"), desc: N("Which tool groups each chat's session may use, keyed by chat key; \"defaults\" applies to chats with no entry.") },
    { key: "groups", title: N("Group chats"), desc: N("When the agent wakes up in group chats and what it keeps as context.") },
    { key: "output", title: N("Output"), desc: N("Tool-status messages, thinking and live streaming in chats.") },
    { key: "pairing", title: N("DM pairing"), desc: N("Strangers who DM the bot get a code an operator can approve.") },
    { key: "backgroundNotify", title: N("Background notices"), desc: N("Where replies of turns no human started (cron, results) go by default.") },
    { key: "transcription", title: N("Voice"), desc: N("Transcribing voice messages before the agent sees them.") },
    { key: "files", title: N("Files"), desc: N("Which local files agents may post to a chat (send_file).") },
  ] },
  { title: N("Runtime"), sections: [
    { key: "queue", title: N("Queue"), desc: N("What happens to messages that arrive while the agent is busy.") },
    { key: "turn", title: N("Turns"), desc: N("When a quiet turn counts as stalled.") },
    { key: "sessionCleanup", title: N("Session cleanup"), desc: N("Closing sessions that have been idle for a while.") },
    { key: "restart", title: N("Restart"), desc: N("How long running turns may finish before a restart or reload.") },
    { key: "bus", title: N("Agent bus"), desc: N("Limits on agents asking and triggering each other.") },
    { key: "memory", title: N("Memory"), desc: N("UniQlaw's long-term memory (MEMORY.md and daily notes) and recall hints.") },
    { key: "mcpGateway", title: N("MCP gateway"), desc: N("Where the tool gateway for agents listens.") },
  ] },
];

export function Settings() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [obj, setObj] = useState<Obj>({});
  const [mode, setMode] = useState<"form" | "json">(() => { try { return localStorage.getItem("uq.settings.mode") === "json" ? "json" : "form"; } catch { return "form"; } });
  const [text, setText] = useState("");
  const [jsonErr, setJsonErr] = useState("");
  const [schema, setSchema] = useState<Schema | null>(null);
  const [builtins, setBuiltins] = useState<string[]>([]);
  const [section, setSection] = useState(() => location.hash.split("/")[1] || "identity");
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [versions, setVersions] = useState<HistoryEntry[]>([]);
  const [revealed, setRevealed] = useState(false);

  const load = async (reveal = false) => {
    const r = await api<Loaded>(`/api/settings${reveal ? "?reveal=1" : ""}`);
    setLoaded(r); setObj(r.settings); setText(JSON.stringify(r.settings, null, 2)); setJsonErr(""); setErrors([]); setRevealed(reveal);
    void api<{ entries: HistoryEntry[] }>("/api/settings/history").then((h) => setVersions(h.entries)).catch(() => {});
  };
  useEffect(() => {
    load().catch((e) => setErrors([String(e instanceof Error ? e.message : e)]));
    void api<{ schema: Schema | null; builtinPlugins: string[] }>("/api/settings/schema").then((r) => { setSchema(r.schema); setBuiltins(r.builtinPlugins); }).catch(() => {});
  }, []);

  const dirty = !!loaded && JSON.stringify(obj) !== JSON.stringify(loaded.settings);
  const switchMode = (m: "form" | "json") => {
    if (m === mode) return;
    if (m === "form") {
      try { const v = JSON.parse(text); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(t("settings must be a JSON object")); setObj(v); setJsonErr(""); }
      catch (e) { setJsonErr(e instanceof Error ? e.message : String(e)); return; }
    } else setText(JSON.stringify(obj, null, 2));
    setMode(m);
    try { localStorage.setItem("uq.settings.mode", m); } catch { /* private mode */ }
  };
  const editJson = (tx: string) => {
    setText(tx); setNote(null);
    try { const v = JSON.parse(tx); if (v && typeof v === "object" && !Array.isArray(v)) { setObj(v); setJsonErr(""); } else setJsonErr(t("settings must be a JSON object")); }
    catch (e) { setJsonErr(`JSON: ${e instanceof Error ? e.message : String(e)}`); }
  };
  const edit = (next: unknown) => { setObj(next as Obj); setNote(null); };
  const pick = (key: string) => { setSection(key); history.replaceState(null, "", `#settings/${key}`); };

  const validate = async () => {
    if (jsonErr) return;
    setBusy(true); setNote(null);
    try {
      const r = await api<{ ok: boolean; errors: string[]; risky: string[] }>("/api/settings/validate", { settings: obj }).catch((e) => {
        if (e instanceof ApiError && e.body) return e.body as unknown as { ok: boolean; errors: string[]; risky: string[] };
        throw e;
      });
      setErrors(r.errors ?? []);
      if (!r.errors?.length) setNote({ kind: r.risky?.length ? "warn" : "ok", text: r.risky?.length ? t("Valid. Changes {keys}: saving asks to confirm.", { keys: r.risky.join(", ") }) : t("Valid.") });
    } finally { setBusy(false); }
  };

  const save = async (confirmRisky = false) => {
    if (!loaded || jsonErr) return;
    setBusy(true); setNote(null); setErrors([]);
    try {
      const r = await api<{ etag: string }>("/api/settings", { settings: obj, etag: loaded.etag, confirm: confirmRisky }, "PUT");
      setSaved(true);
      await load();
      setNote({ kind: "ok", text: t("Saved ({etag}). The running daemon still uses the old settings until you reload or restart it.", { etag: r.etag.slice(0, 8) }) });
    } catch (e) {
      const body = e instanceof ApiError ? e.body : undefined;
      if (body?.needsConfirm && !confirmRisky) {
        setBusy(false);
        if (confirm(t("This edit changes {keys}.\nIt can lock this console out (address, port, credentials). Save anyway?", { keys: (body.needsConfirm as string[]).join(", ") }))) return save(true);
        return;
      }
      if (Array.isArray(body?.errors)) setErrors(body.errors as string[]);
      else setErrors([e instanceof Error ? e.message : String(e)]);
    } finally { setBusy(false); }
  };

  const apply = async (kind: "reload" | "restart") => {
    if (!confirm(kind === "reload" ? t("Reload the daemon in-process with the saved settings? Running turns finish first.") : t("Restart the daemon as a new process? Running turns finish first; this page reconnects on its own."))) return;
    try {
      await api(`/api/${kind}`, { reason: "settings edited in the web console", fromLabel: "console" });
      setNote({ kind: "ok", text: kind === "reload" ? t("Reloading… the live pill goes offline for a moment.") : t("Restarting… the live pill goes offline for a moment.") });
      setSaved(false);
    } catch (e) { setErrors([e instanceof Error ? e.message : String(e)]); }
  };

  const loadHistory = async (name: string) => {
    if (!name) return;
    if (dirty && !confirm(t("Replace your unsaved edit with this older version?"))) return;
    const r = await api<{ settings: Obj }>(`/api/settings/history/${encodeURIComponent(name)}`);
    setObj(r.settings); setText(JSON.stringify(r.settings, null, 2));
    setNote({ kind: "warn", text: t("Loaded {name}. Masked values keep what settings.json has now at the same place. Save to restore it.", { name }) });
  };

  // Errors by top-level section ("plugins.telegram: …" → plugins).
  const errorsBy = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of errors) { const k = e.replace(/^[-•\s]*/, "").split(/[.:\s[]/)[0]!; m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
  }, [errors]);

  if (!loaded) return <div class="card pad">{errors.length ? <p class="error">{errors[0]}</p> : <p class="muted">{t("Loading…")}</p>}</div>;
  const props = schema?.properties ?? {};
  const listed = new Set(GROUPS.flatMap((g) => g.sections.map((s) => s.key)).concat("plugins"));
  const other = Object.keys(props).filter((k) => !listed.has(k));
  const meta = GROUPS.flatMap((g) => g.sections).find((s) => s.key === section);

  return (
    <div class="stack">
      <section class="card pad">
        <div class="toolbar">
          <h1 style="margin:0">{t("Settings")}</h1>
          <div class="seg" role="tablist" aria-label={t("Editor")}>
            <button role="tab" aria-selected={mode === "form"} class={mode === "form" ? "on" : ""} onClick={() => switchMode("form")}>{t("Form")}</button>
            <button role="tab" aria-selected={mode === "json"} class={mode === "json" ? "on" : ""} onClick={() => switchMode("json")}>JSON</button>
          </div>
          <span class="muted small mono" title={loaded.path}>{loaded.path.split("/").slice(-2).join("/")}</span>
          <span class="muted small">{t("modified {time}", { time: fmtTime(loaded.mtime) })}</span>
          <span class="spacer" />
          {dirty && <span class="pill warn-pill">{t("unsaved")}</span>}
          <button onClick={validate} disabled={busy || !!jsonErr}>{t("Validate")}</button>
          <button class="primary" onClick={() => save()} disabled={busy || !dirty || !!jsonErr}>{t("Save")}</button>
          <button onClick={() => load(false)} disabled={busy}>{dirty ? t("Discard") : t("Refresh")}</button>
        </div>
        {loaded.masked.length > 0 && !revealed && (
          <p class="muted small">
            {t("{n} plain-text secrets are shown as {mask} ({keys}). Leave them as they are to keep the value; type over one to change it.", { n: loaded.masked.length, mask: loaded.mask, keys: loaded.masked.join(", ") })}{" "}
            <a href="#settings" onClick={(e) => { e.preventDefault(); if (!dirty || confirm(t("Discard your edit and show the secrets?"))) void load(true); }}>{t("Reveal")}</a>
          </p>
        )}
        {revealed && <p class="notice warn">{t("Secrets are shown in plain text.")} <a href="#settings" onClick={(e) => { e.preventDefault(); void load(false); }}>{t("Hide")}</a></p>}
        {errors.length > 0 && <ul class="errors">{errors.map((e) => <li>{e}</li>)}</ul>}
        {note && <p class={`notice ${note.kind === "warn" ? "warn" : ""}`}>{note.text}</p>}
        {saved && (
          <div class="actions" style="margin-top:8px">
            <span class="small">{t("Apply the saved settings:")}</span>
            <button onClick={() => apply("reload")}>{t("Reload")}</button>
            <button onClick={() => apply("restart")}>{t("Restart")}</button>
          </div>
        )}
      </section>

      {mode === "json" || !schema ? (
        <section class="card pad">
          {!schema && mode === "form" && <p class="muted small">{t("This daemon does not describe its settings; edit them as JSON.")}</p>}
          <textarea class="json editor" spellcheck={false} value={text} onInput={(e) => editJson((e.target as HTMLTextAreaElement).value)} />
          {jsonErr && <p class="error small">{jsonErr}</p>}
        </section>
      ) : (
        <div class="settings-layout">
          <nav class="card settings-nav" aria-label={t("Sections")}>
            {GROUPS.map((g) => (
              <div class="nav-group">
                <div class="nav-title">{t(g.title)}</div>
                {g.sections.filter((s) => props[s.key]).map((s) => (
                  <a href={`#settings/${s.key}`} class={section === s.key ? "active" : ""} onClick={(e) => { e.preventDefault(); pick(s.key); }}>
                    {t(s.title)}{obj[s.key] !== undefined && <span class="set-dot" title={t("set in settings.json")} />}{errorsBy.get(s.key) ? <span class="err-count">{errorsBy.get(s.key)}</span> : null}
                  </a>
                ))}
              </div>
            ))}
            <div class="nav-group">
              <div class="nav-title">{t("Plugins")}</div>
              <a href="#settings/plugins" class={section === "plugins" ? "active" : ""} onClick={(e) => { e.preventDefault(); pick("plugins"); }}>
                {t("Plugins")}{errorsBy.get("plugins") ? <span class="err-count">{errorsBy.get("plugins")}</span> : null}</a>
              {other.map((k) => <a href={`#settings/${k}`} class={section === k ? "active" : ""} onClick={(e) => { e.preventDefault(); pick(k); }}>{k}</a>)}
            </div>
          </nav>
          <section class="card pad settings-section">
            {section === "plugins"
              ? <Plugins value={(obj.plugins as Obj | undefined) ?? {}} builtins={builtins} mask={loaded.mask} onChange={(v) => edit(setIn(obj, ["plugins"], v))} />
              : props[section] ? (
                <>
                  <h2>{meta ? t(meta.title) : section} <code class="f-key">{section}</code></h2>
                  {meta && <p class="muted section-desc">{t(meta.desc)}</p>}
                  {section === "identity" && identity.value && (
                    <p class="notice small">{identity.value.file
                      ? t("Now read from {file}: name {name}, emoji {emoji}, avatar {avatar}.", { file: identity.value.file, name: identity.value.name, emoji: identity.value.emoji ?? "—", avatar: identity.value.avatar ? "✓" : "—" })
                      : t("No identity file found: the name is the project folder's ({name}).", { name: identity.value.name })}</p>
                  )}
                  {props[section]!.description && <Md class="f-desc" text={props[section]!.description!} />}
                  <Control schema={props[section]!} value={obj[section]} path={section} mask={loaded.mask} onChange={(v) => edit(setIn(obj, [section], v))} />
                </>
              ) : <p class="muted">{t("Pick a section.")}</p>}
          </section>
        </div>
      )}

      <section class="card pad">
        <h2>{t("Earlier versions")}</h2>
        {versions.length === 0 ? <p class="muted small">{t("None yet: each save keeps the previous file under .uniqlaw/.history/.")}</p> : (
          <div class="actions">
            <select onChange={(e) => { const v = (e.target as HTMLSelectElement).value; (e.target as HTMLSelectElement).value = ""; void loadHistory(v); }}>
              <option value="">{t("Load an earlier version into the editor…")}</option>
              {versions.map((h) => <option value={h.name}>{fmtTime(Date.parse(h.at))} · {h.size} bytes</option>)}
            </select>
          </div>
        )}
        <p class="muted small" style="margin-bottom:0">{t("Reload restarts UniQlaw in-process with the new settings (already loaded code stays). Restart starts a new process (needed after updating UniQlaw itself). Both let running turns finish first.")}</p>
      </section>
    </div>
  );
}

/** settings.plugins: each plugin's switch, module and its own config, with its schema fetched on demand. */
function Plugins({ value, builtins, mask, onChange }: { value: Obj; builtins: string[]; mask: string; onChange: (v: Obj) => void }) {
  const [schemas, setSchemas] = useState<Record<string, Schema | { error: string }>>({});
  const [adding, setAdding] = useState("");
  const names = Object.keys(value);
  useEffect(() => {
    for (const n of names) if (!(n in schemas)) {
      void api<{ schema: Schema | null }>(`/api/settings/schema/plugin/${encodeURIComponent(n)}`)
        .then((r) => setSchemas((m) => ({ ...m, [n]: r.schema ?? { error: t("no schema") } })))
        .catch((e) => setSchemas((m) => ({ ...m, [n]: { error: e instanceof Error ? e.message : String(e) } })));
    }
  }, [names.join(",")]);
  const add = () => { const n = adding.trim(); if (!n || n in value) return; onChange({ ...value, [n]: { enabled: true } }); setAdding(""); };
  return (
    <>
      <h2>{t("Plugins")} <code class="f-key">plugins</code></h2>
      <p class="muted section-desc">{t("Providers, chat platforms, schedulers and other add-ons. Built-ins load by name; others need a module path. Changes apply after a reload.")}</p>
      <div class="f-record">
        {names.map((n) => {
          const cfg = (value[n] && typeof value[n] === "object" ? value[n] : {}) as Obj;
          const sc = schemas[n];
          const enabled = cfg.enabled !== false;
          const { enabled: _e, module: mod, ...rest } = cfg;
          return (
            <details class={`f-entry card ${enabled ? "" : "disabled"}`} data-path={`plugins.${n}`}>
              <summary>
                <strong>{n}</strong>{builtins.includes(n) ? <span class="chip-static">{t("built-in")}</span> : <span class="chip-static">{t("module")}</span>}
                <span class="spacer" />
                <label class="switch" onClick={(e) => e.stopPropagation()}><input type="checkbox" role="switch" checked={enabled} onChange={(e) => onChange({ ...value, [n]: { ...cfg, enabled: (e.target as HTMLInputElement).checked } })} /><span>{enabled ? t("on") : t("off")}</span></label>
                <button type="button" class="ghost small" onClick={(e) => { e.preventDefault(); if (confirm(t("Remove {name}?", { name: n }))) { const { [n]: _, ...others } = value; onChange(others); } }}>✕</button>
              </summary>
              {!builtins.includes(n) && (
                <div class="f-row"><div class="f-head"><span class="f-label">{t("Module")}</span><code class="f-key">module</code></div>
                  <input value={typeof mod === "string" ? mod : ""} placeholder="./plugins/my-plugin.ts" onInput={(e) => { const v = (e.target as HTMLInputElement).value; onChange({ ...value, [n]: v ? { ...cfg, module: v } : (({ module: _m, ...x }) => x)(cfg) }); }} /></div>
              )}
              {!sc ? <p class="muted small">{t("Loading…")}</p> : "error" in sc ? (
                <><p class="notice warn small">{t("No form for this plugin ({error}); edit its settings as JSON.", { error: (sc as { error: string }).error })}</p>
                  <Control schema={{}} value={Object.keys(rest).length ? rest : undefined} path={`plugins.${n}`} onChange={(v) => onChange({ ...value, [n]: { enabled: cfg.enabled, ...(mod ? { module: mod } : {}), ...((v && typeof v === "object") ? v as Obj : {}) } })} /></>
              ) : (
                <Control schema={sc as Schema} value={rest} path={`plugins.${n}`} mask={mask} onChange={(v) => onChange({ ...value, [n]: { ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}), ...(mod ? { module: mod } : {}), ...((v && typeof v === "object") ? v as Obj : {}) } })} />
              )}
            </details>
          );
        })}
        <div class="f-add">
          <input list="plugin-names" value={adding} placeholder={t("plugin name")} onInput={(e) => setAdding((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
          <datalist id="plugin-names">{builtins.filter((b) => !(b in value)).map((b) => <option value={b} />)}</datalist>
          <button type="button" class="small" onClick={add} disabled={!adding.trim() || adding.trim() in value}>+ {t("Add plugin")}</button>
        </div>
      </div>
    </>
  );
}
