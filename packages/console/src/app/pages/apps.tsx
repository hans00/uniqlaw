/** @jsxImportSource preact */
// The Apps page (docs/design/apps.md §5.1, §5.2): `#apps` lists the instance's apps, `#apps/<id>` shows one. The page
// names an app, an action and its parameters; what an action is and what it reaches stay in the daemon. On the hub
// every call goes to the instance picked in the header (api.ts routes it).
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, fmtTime, routed } from "../api.ts";
import { AppFrame, type FrameHost } from "../apps-frame.tsx";
import { AppSurface, Icon, type AppHost } from "../apps-render.tsx";
import { AppState, renewEvery, type AppDoc, type AppSummary, type RunResult } from "../apps-state.ts";
import { OSM_CREDIT, OSM_TILES, accentFor } from "../apps-geometry.ts";
import { iconPath } from "../apps-icons.ts";
import type { Json } from "../apps-model.ts";
import { t } from "../i18n.ts";
import { identity } from "../identity.tsx";
import { SessionChat } from "../session-chat.tsx";
import { live, onEvent } from "../shell.tsx";

const appFromHash = (): string | null => { const [tab, id] = location.hash.slice(1).split("/"); return tab === "apps" && id ? decodeURIComponent(id) : null; };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const embedded = (): boolean => !!document.documentElement.dataset.embed;

export function Apps() {
  const [id, setId] = useState(appFromHash());
  useEffect(() => { const f = () => setId(appFromHash()); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  return id ? <AppScreen key={id} id={id} /> : <AppList />;
}

/** An app's icon: an emoji as it is, a name of the icon set drawn, else the first letter. */
/** An app's own colour for both themes; the stylesheet takes the one in use. */
function accentStyle(accent: string | undefined): string | undefined {
  const light = accentFor(accent, false), dark = accentFor(accent, true);
  return light && dark ? `--al:${light.accent};--alf:${light.fg};--ad:${dark.accent};--adf:${dark.fg}` : undefined;
}

function AppIcon({ app }: { app: { name: string; icon?: string } }) {
  if (app.icon && iconPath(app.icon)) return <span class="app-icon"><Icon name={app.icon} size={26} /></span>;
  return <span class="app-icon" aria-hidden="true">{app.icon || [...app.name][0]?.toUpperCase() || "?"}</span>;
}

// ── the list ───────────────────────────────────────────────────────────────

const EXAMPLES = () => [
  t("A remote for the lights and the TV in my living room"),
  t("A habit tracker with a chart of this week"),
  t("A board with today's weather and my next reminders"),
];

function AppList() {
  const [apps, setApps] = useState<AppSummary[] | null>(null);
  const [err, setErr] = useState("");
  const [menu, setMenu] = useState<{ app: AppSummary; x: number; y: number } | null>(null);
  const [history, setHistory] = useState<AppSummary | null>(null);
  const [fill, setFill] = useState<{ text: string } | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const load = () => api<{ apps: AppSummary[] }>("/api/apps").then((r) => { setApps(r.apps); setErr(""); }).catch((e) => setErr(message(e)));
  useEffect(() => { void load(); }, []);
  // A tile's status line follows the app's data, a little behind so a stream of changes is one fetch.
  const soon = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => onEvent((ev) => {
    if (ev.type !== "app") return;
    if (ev.op === "def" || ev.op === "removed") void load();
    else if (ev.op === "data" && soon.current === undefined) soon.current = setTimeout(() => { soon.current = undefined; void load(); }, 1500);
  }), []);
  useEffect(() => () => { if (soon.current !== undefined) clearTimeout(soon.current); }, []);
  useEffect(() => { if (live.value) void load(); }, [live.value]);
  useEffect(() => { if (!menu) return; const f = () => setMenu(null); addEventListener("click", f); addEventListener("scroll", f, true); return () => { removeEventListener("click", f); removeEventListener("scroll", f, true); }; }, [menu]);

  const act = async (f: () => Promise<unknown>) => { try { await f(); await load(); } catch (e) { setErr(message(e)); } };
  const remove = (a: AppSummary) => { if (confirm(t("Delete the app “{name}”? It is kept in the project's apps/.history folder.", { name: a.name }))) void act(() => api(`/api/apps/${a.id}`, undefined, "DELETE")); };
  const agent = identity.value?.name ?? t("Agent");
  const ask = (
    <SessionChat channelKey="app:new" compact fill={fill} placeholder={t("Describe the app you want {name} to make", { name: agent })}
      sendText={(text) => api("/api/apps", { text })} />
  );

  if (!apps) return <div class="center muted">{err ? <p class="error">{err}</p> : t("Loading…")}</div>;
  return (
    <div class="apps-page">
      {err && <p class="error">{err}</p>}
      {!apps.length ? (
        <div class="card empty-state apps-empty">
          <h2>{t("No apps yet")}</h2>
          <p class="muted">{t("Ask {name} in a chat to make one, or start from one of these:", { name: agent })}</p>
          <div class="chips">{EXAMPLES().map((x) => <button type="button" class="chip" onClick={() => setFill({ text: x })}>{x}</button>)}</div>
          {ask}
        </div>
      ) : (
        <>
          <ul class="apps-grid">
            {apps.map((a) => (
              <li key={a.id}>
                <a class={`card app-cell ${a.error ? "broken" : ""} ${a.accent ? "app-accent" : ""}`} style={accentStyle(a.accent)} href={`#apps/${a.id}`} onContextMenu={(e) => { e.preventDefault(); setMenu({ app: a, x: e.clientX, y: e.clientY }); }}>
                  <AppIcon app={a} />
                  <span class="app-cell-text">
                    <strong>{a.name}{a.pinned && <span class="app-pin" title={t("Pinned")} aria-label={t("Pinned")}>📌</span>}{a.tier === "html" && <span class="chip-static">HTML</span>}</strong>
                    <span class={`small ${a.error ? "error" : "muted"}`}>{a.error ?? a.status ?? a.description ?? ""}</span>
                  </span>
                </a>
                <button type="button" class="ghost app-cell-more" aria-label={t("More for {name}", { name: a.name })} aria-haspopup="menu"
                  onClick={(e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenu({ app: a, x: r.right, y: r.bottom }); }}>⋯</button>
              </li>
            ))}
          </ul>
          <details class="card apps-ask" open={asking} onToggle={(e) => setAsking((e.currentTarget as HTMLDetailsElement).open)}>
            <summary>{t("Ask for a new app")}</summary>
            {asking && ask}
          </details>
        </>
      )}
      {menu && (
        <div class="card app-menu" role="menu" style={`left:${Math.max(8, Math.min(menu.x, innerWidth - 200))}px;top:${Math.min(menu.y, innerHeight - 140)}px`}>
          <button type="button" role="menuitem" class="ghost" onClick={() => void act(() => api(`/api/apps/${menu.app.id}/pin`, { pinned: !menu.app.pinned }, "PUT"))}>{menu.app.pinned ? t("Unpin") : t("Pin to the top")}</button>
          <button type="button" role="menuitem" class="ghost" onClick={() => setHistory(menu.app)}>{t("Version history")}</button>
          <button type="button" role="menuitem" class="ghost danger" onClick={() => remove(menu.app)}>{t("Delete")}</button>
        </div>
      )}
      {history && <History app={history} onClose={() => setHistory(null)} onChanged={() => void load()} />}
    </div>
  );
}

/** The kept revisions of an app, each of which can be brought back (as a new revision, so that can be undone too). */
function History({ app, onClose, onChanged }: { app: { id: string; name: string }; onClose: () => void; onChanged: () => void }) {
  const [state, setState] = useState<{ rev: number; kept: { rev: number; at: string; name?: string; components?: number }[] } | null>(null);
  const [err, setErr] = useState("");
  const load = () => api<{ rev: number; kept: { rev: number; at: string; name?: string; components?: number }[] }>(`/api/apps/${app.id}/history`).then(setState).catch((e) => setErr(message(e)));
  useEffect(() => { void load(); }, [app.id]);
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const back = async (rev: number) => {
    if (!confirm(t("Bring back version {rev} of “{name}”? Its data stays as it is now.", { rev, name: app.name }))) return;
    try { await api(`/api/apps/${app.id}/rollback`, { rev }); onChanged(); await load(); } catch (e) { setErr(message(e)); }
  };
  return (
    <div class="a-modal-back" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="card a-modal app-history" role="dialog" aria-modal="true" aria-label={t("Version history")}>
        <button type="button" class="ghost a-modal-close" aria-label={t("Close")} onClick={onClose}>✕</button>
        <h3>{t("Version history")} · {app.name}</h3>
        {err && <p class="error small">{err}</p>}
        {!state ? <p class="muted">{t("Loading…")}</p> : (
          <ul>
            <li><strong>{t("Version {rev}", { rev: state.rev })}</strong><span class="muted small">{t("in use")}</span></li>
            {state.kept.filter((k) => k.rev !== state.rev).map((k) => (
              <li key={k.rev}><strong>{t("Version {rev}", { rev: k.rev })}</strong>
                <span class="muted small">{fmtTime(Date.parse(k.at))}{k.components !== undefined ? ` · ${t("{n} components", { n: k.components })}` : ""}</span>
                <button type="button" class="small" onClick={() => void back(k.rev)}>{t("Bring back")}</button></li>
            ))}
            {state.kept.filter((k) => k.rev !== state.rev).length === 0 && <li class="muted small">{t("No earlier versions are kept.")}</li>}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── one app ────────────────────────────────────────────────────────────────

interface Toast { id: number; text: string; tone: "info" | "error" }
let toastId = 0;

function AppScreen({ id }: { id: string }) {
  const [state, setState] = useState<AppState | null>(null);
  const [, setTick] = useState(0);
  const [err, setErr] = useState("");
  const [gone, setGone] = useState(false);
  const [panel, setPanel] = useState(false);
  // The session the panel shows: the app's own, or the one an agent action was sent to instead.
  const [other, setOther] = useState<string | undefined>(undefined);
  const otherRef = useRef<string | undefined>(undefined);
  otherRef.current = other;
  const [menu, setMenu] = useState(false);
  const [history, setHistory] = useState(false);
  const [running, setRunning] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [fill, setFill] = useState<{ text: string } | undefined>(undefined);
  // An HTML app's page: its address while this screen has the app open, and a count that reloads it.
  const [view, setView] = useState<{ ticket: string; url: string } | undefined>(undefined);
  const [reloads, setReloads] = useState(0);
  const ref = useRef<AppState | null>(null);
  const redraw = () => setTick((x) => x + 1);
  const toast = (text: string, tone: Toast["tone"] = "info") => {
    const mine = ++toastId;
    setToasts((l) => [...l.slice(-3), { id: mine, text, tone }]);
    setTimeout(() => setToasts((l) => l.filter((x) => x.id !== mine)), tone === "error" ? 7000 : 3500);
  };
  const take = (doc: AppDoc) => { if (ref.current) ref.current.load(doc); else { ref.current = new AppState(doc); setState(ref.current); } setErr(""); redraw(); };
  const fetchApp = () => api<{ app: AppDoc }>(`/api/apps/${id}`).then((r) => take(r.app)).catch((e) => { if ((e as { status?: number }).status === 404) setGone(true); else setErr(message(e)); });

  // The daemon runs the app's sources while a screen says it shows it: said again before the time is up, and taken
  // back when the page is left or hidden.
  useEffect(() => {
    let sub: string | undefined, ticket: string | undefined, timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const open = async () => {
      if (stopped || document.visibilityState === "hidden") return;
      try {
        const r = await api<{ sub: string; ttlMs: number; app: AppDoc; view?: { ticket: string; url: string } }>(`/api/apps/${id}/open`, { ...(sub ? { sub } : {}), ...(ticket ? { ticket } : {}) });
        if (stopped) { void api(`/api/apps/${id}/close`, { sub: r.sub }).catch(() => {}); return; }
        sub = r.sub;
        // The same address as before keeps the page that is shown; another one loads it anew.
        ticket = r.view?.ticket;
        setView((v) => (v?.url === r.view?.url ? v : r.view));
        // The answer is the app as it is now: catches up with anything the event stream missed.
        if (!ref.current || r.app.seq !== ref.current.doc.seq || r.app.rev !== ref.current.doc.rev) take(r.app);
        timer = setTimeout(() => void open(), renewEvery(r.ttlMs));
      } catch (e) {
        if ((e as { status?: number }).status === 404) { setGone(true); return; }
        setErr(message(e));
        timer = setTimeout(() => void open(), 5000);
      }
    };
    const close = () => { clearTimeout(timer); if (sub) { void fetch(routed(`/api/apps/${id}/close`), { method: "POST", credentials: "same-origin", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ sub }) }).catch(() => {}); sub = undefined; } };
    const seen = () => { if (document.visibilityState === "hidden") close(); else { clearTimeout(timer); void open(); } };
    void open();
    document.addEventListener("visibilitychange", seen);
    addEventListener("pagehide", close);
    return () => { stopped = true; document.removeEventListener("visibilitychange", seen); removeEventListener("pagehide", close); close(); };
  }, [id]);

  useEffect(() => onEvent((ev) => {
    const s = ref.current;
    if (ev.type === "app" && ev.app === id) {
      if (ev.op === "action") { if (ev.state === "start") setRunning((n) => n + 1); else setRunning((n) => Math.max(0, n - 1)); return; }
      if (!s) return;
      const r = s.apply(ev);
      if (r === "data") redraw(); else if (r === "reload") { setReloads((n) => n + 1); void fetchApp(); } else if (r === "removed") setGone(true);
    }
    // The agent asks something about this app (a permission, a choice): show where it can be answered.
    if (s && ev.type === "console" && ev.op === "choice" && (ev.channelKey === s.doc.session || ev.channelKey === otherRef.current)) { if (ev.channelKey === s.doc.session) setOther(undefined); setPanel(true); }
  }), [id]);
  // The stream came back: what it missed is not coming again.
  useEffect(() => { if (live.value && ref.current) { setRunning(0); void fetchApp(); } }, [live.value]);

  const host = useMemo<AppHost | null>(() => state && {
    state,
    write: (node, prop, value) => { const at = state.write(node, prop, value); redraw(); return at; },
    image: (url) => (/^data:image\/(png|jpeg|gif|webp|avif|bmp);/i.test(url) ? url : /^https?:\/\//i.test(url) ? routed(`/api/apps/${id}/image?url=${encodeURIComponent(url)}`) : undefined),
    media: (url) => (/^https?:\/\//i.test(url) ? routed(`/api/apps/${id}/media?url=${encodeURIComponent(url)}`) : undefined),
    upload: async (file) => {
      const r = await fetch(routed(`/api/apps/${id}/files?name=${encodeURIComponent(file.name)}`), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: file });
      const b = (await r.json().catch(() => ({}))) as { ok?: boolean; file?: Json; error?: string };
      if (!r.ok || !b.ok || b.file === undefined) throw new Error(b.error ?? `HTTP ${r.status}`);
      return b.file;
    },
    tiles: state.doc.tiles ?? { url: OSM_TILES, credit: OSM_CREDIT },
    act: async (node, action, more, o) => {
      const req = state.request(node, action, more);
      if (!req) return false;
      if ("openUrl" in req) { window.open(req.openUrl, "_blank", "noopener,noreferrer"); return true; }
      if ("local" in req) { redraw(); return true; }
      let r: RunResult;
      try { r = await api<RunResult>(`/api/apps/${id}/actions/${encodeURIComponent(req.name)}`, { params: req.params }); }
      catch (e) { r = { ok: false, error: message(e) }; }
      if (r.ok) {
        if (r.toast) toast(r.toast);
        if (o?.revert !== undefined) state.sent(o.revert);
        // An agent action may name another session than the app's: its reply and its questions are there. A script
        // may have handed the agent a prompt too (an agent action among those it asked for): the answer says so.
        if (req.agent || r.session) { const to = r.session && r.session !== state.doc.session ? r.session : undefined; setOther(to); otherRef.current = to; setPanel(true); }
        return true;
      }
      if (o?.revert !== undefined) { state.revert(o.revert); redraw(); }
      toast(r.error, "error");
      return false;
    },
  }, [state]);

  const page = useMemo<FrameHost | null>(() => state && {
    data: () => state.doc.data,
    action: async (name, args) => {
      let r: RunResult;
      try { r = await api<RunResult>(`/api/apps/${id}/actions/${encodeURIComponent(name)}`, { params: args }); }
      catch (e) { r = { ok: false, error: message(e) }; }
      if (!r.ok) return { ok: false, error: r.error };
      if (r.toast) toast(r.toast);
      // An agent action: its reply and its questions are in the panel.
      if (r.session) { const to = r.session !== state.doc.session ? r.session : undefined; setOther(to); otherRef.current = to; setPanel(true); }
      // The page is answered with the data: wait for what this action changed, which comes by the stream.
      if (r.seq !== undefined) await state.reached(r.seq);
      return { ok: true, ...(r.toast ? { toast: r.toast } : {}) };
    },
    message: async (text) => { await api(`/api/apps/${id}/message`, { text }); setOther(undefined); otherRef.current = undefined; setPanel(true); },
    setState: async (data) => { await api(`/api/apps/${id}/state`, { data }); },
  }, [state]);

  if (gone) return <div class="center"><p class="muted">{t("This app is not there any more.")}</p>{!embedded() && <a href="#apps">{t("All apps")}</a>}</div>;
  if (!state || !host || !page) return <div class="center muted">{err ? <><p class="error">{err}</p><button onClick={() => void fetchApp()}>{t("Retry")}</button></> : t("Loading…")}</div>;
  const doc = state.doc, agent = identity.value?.name ?? t("Agent");
  const tell = () => { setMenu(false); setOther(undefined); setPanel(true); setFill({ text: "" }); };
  const pin = () => { setMenu(false); void api(`/api/apps/${id}/pin`, { pinned: !doc.pinned }, "PUT").then(fetchApp).catch((e) => toast(message(e), "error")); };
  const remove = () => {
    setMenu(false);
    if (!confirm(t("Delete the app “{name}”? It is kept in the project's apps/.history folder.", { name: doc.name }))) return;
    void api(`/api/apps/${id}`, undefined, "DELETE").then(() => { if (embedded()) setGone(true); else location.hash = "#apps"; }).catch((e) => toast(message(e), "error"));
  };
  return (
    <div class={`app-screen ${panel ? "with-panel" : ""}`}>
      <div class={`app-main ${doc.accent ? "app-accent" : ""} ${doc.tier === "html" ? "app-html" : ""}`} style={accentStyle(doc.accent)}>
        <header class="app-bar">
          {!embedded() && <a class="app-back" href="#apps" aria-label={t("All apps")} title={t("All apps")}>←</a>}
          <AppIcon app={doc} />
          <h2>{doc.name}</h2>
          {running > 0 && <span class="spinner" aria-label={t("running")} />}
          <span class="spacer" />
          <button type="button" class="ghost" title={t("Refresh")} aria-label={t("Refresh")} onClick={() => { setReloads((n) => n + 1); void fetchApp(); }}>⟳</button>
          <button type="button" class={`ghost ${panel ? "on" : ""}`} title={t("{name}'s replies", { name: agent })} aria-label={t("{name}'s replies", { name: agent })} aria-pressed={panel} onClick={() => { if (panel) setOther(undefined); setPanel(!panel); }}>💬</button>
          <span class="app-more">
            <button type="button" class="ghost" aria-haspopup="menu" aria-expanded={menu} aria-label={t("More")} onClick={() => setMenu(!menu)}>⋯</button>
            {menu && <div class="card app-menu" role="menu">
              <button type="button" role="menuitem" class="ghost" onClick={tell}>{t("Tell {name} what to change", { name: agent })}</button>
              <button type="button" role="menuitem" class="ghost" onClick={() => { setMenu(false); setHistory(true); }}>{t("Version history")}</button>
              <button type="button" role="menuitem" class="ghost" onClick={pin}>{doc.pinned ? t("Unpin") : t("Pin to the top")}</button>
              <button type="button" role="menuitem" class="ghost danger" onClick={remove}>{t("Delete")}</button>
            </div>}
          </span>
        </header>
        {err && <p class="error small">{err}</p>}
        {doc.error ? <div class="a-banner tone-error" role="alert"><div><strong>{t("This app can't be shown as it is.")}</strong><p>{doc.error}</p></div></div>
          : doc.tier === "html" ? (view ? <AppFrame key={`${view.url} ${reloads}`} url={routed(view.url)} title={doc.name} host={page} seq={doc.seq} /> : <p class="muted a-empty">{t("Loading…")}</p>)
          : <AppSurface host={host} />}
      </div>
      {panel && (
        <aside class="card app-panel" aria-label={t("{name}'s replies", { name: agent })}>
          <div class="app-panel-head"><strong>{agent}</strong><span class="spacer" /><button type="button" class="ghost" aria-label={t("Close")} onClick={() => { setPanel(false); setOther(undefined); }}>✕</button></div>
          {other && other !== doc.session
            ? <SessionChat key={other} channelKey={other} compact />
            : <SessionChat key={doc.session} channelKey={doc.session} compact fill={fill} placeholder={t("Tell {name} what to change in this app", { name: agent })}
                sendText={(text) => api(`/api/apps/${id}/say`, { text })} />}
        </aside>
      )}
      {history && <History app={doc} onClose={() => setHistory(false)} onChanged={() => void fetchApp()} />}
      <div class="app-toasts" aria-live="polite">{toasts.map((x) => <div key={x.id} class={`app-toast tone-${x.tone}`} role={x.tone === "error" ? "alert" : "status"}>{x.text}</div>)}</div>
    </div>
  );
}
