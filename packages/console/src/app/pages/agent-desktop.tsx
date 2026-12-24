// Computer use on the Computers page (docs §18.6): stop it, watch the agent's own desktop and take it over, and what
// was done with its screenshots. The screen is the desktop's VNC stream over a WebSocket; the daemon decides whose
// input reaches it.
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { typeText } from "../remote-text.ts";
import { api, fmtTime, hubMode, instance, routed, subscribe } from "../api.ts";

export interface DeskState { state: "none" | "running" | "stopped" | "starting" | "error"; error?: string; outdated?: string; hold: { by: string; mine: boolean } | null; viewers: number }
export interface State {
  halted: { by: string; at: number; /** A paired computer's, stopped there: only there can it be undone. */ elsewhere?: boolean } | null; drivers: string[]; /** Drivers whose desktop may be watched here. */ live?: string[]; active: { desktop: string; caller: string }[];
  desktop: DeskState | null;
  /** Workers' own desktops. */
  workers?: (DeskState & { worker: string; desktop: string })[];
}
interface Action { id: string; ts: string; driver: string; caller: string; tool: string; decision: string; task?: string; shots?: boolean; steps: { tool: string; element?: string; app?: string; chars?: number; command?: string }[]; outcome?: { ok: boolean; code?: string } }

/** Known to this page only: what it takes over, only it can give back. (No randomUUID on plain http.) */
export const VIEWER = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function actionText(a: Action): string {
  const s = a.steps[0];
  if (!s) return a.tool;
  const what = s.command ?? [s.element, s.app].filter(Boolean).join(" · ");
  return `${a.task ? "desktop_task › " : ""}${a.tool.replace(/^desktop_/, "")}${a.steps.length > 1 ? ` ×${a.steps.length}` : ""}${what ? `: ${what}` : ""}${s.chars !== undefined ? ` (${t("{n} characters", { n: s.chars })})` : ""}`;
}

/** `path` for a paired computer's desktop, or this machine's own. */
export const at = (path: string, computer?: string) => (computer ? `${path}${path.includes("?") ? "&" : "?"}computer=${encodeURIComponent(computer)}` : path);
/** The WebSocket with a desktop's VNC stream. */
export const screenUrl = (computer?: string, desktop?: string) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${at(`${routed("/api/computer/screen")}?viewer=${VIEWER}${desktop ? `&desktop=${encodeURIComponent(desktop)}` : ""}`, computer)}`;

function Screen({ mine, computer, desktop, onGone }: { mine: boolean; computer?: string; desktop?: string; onGone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const rfb = useRef<import("@novnc/novnc").default | null>(null);
  const [live, setLive] = useState(false);
  const [text, setText] = useState("");
  const [typing, setTyping] = useState(false);
  /** What was last copied in the desktop. */
  const [clip, setClip] = useState("");
  const [copied, setCopied] = useState(false);
  const mineNow = useRef(mine);
  mineNow.current = mine;
  useEffect(() => {
    let gone = false;
    void import("@novnc/novnc").then(({ default: RFB }) => {
      if (gone || !box.current) return;
      const r = new RFB(box.current, screenUrl(computer, desktop));
      r.scaleViewport = true; r.viewOnly = true; r.focusOnClick = true;
      r.addEventListener("connect", () => setLive(true));
      r.addEventListener("clipboard", (e) => { setClip((e as CustomEvent<{ text: string }>).detail.text); setCopied(false); });
      r.addEventListener("disconnect", () => { if (!gone) onGone(); });
      rfb.current = r;
    }, () => { if (!gone) onGone(); });
    return () => { gone = true; rfb.current?.disconnect(); rfb.current = null; };
  }, []);
  useEffect(() => { const r = rfb.current; if (!r) return; r.viewOnly = !mine; if (mine) r.focus(); }, [mine, live]);
  const type = async () => {
    setTyping(true);
    try { await typeText((k) => rfb.current?.sendKey(k, null), text, () => mineNow.current && !!rfb.current); if (mineNow.current) setText(""); } finally { setTyping(false); }
  };
  // Without the clipboard (plain http): into the field, to copy from there.
  const copy = async () => { try { await navigator.clipboard.writeText(clip); setCopied(true); } catch { setText(clip); } };
  return <><div class={`screen${mine ? " mine" : ""}`} data-testid="screen">{!live && <p class="muted pad">{t("Connecting…")}</p>}<div class="screen-view" ref={box} /></div>
    {mine && live && <div class="screen-text">
      <textarea rows={2} value={text} disabled={typing} aria-label={t("Text for the desktop")} placeholder={t("Text for the desktop: write it here with any input method, or paste it")} onInput={(e) => setText(e.currentTarget.value)} />
      <button disabled={!text || typing} onClick={() => void type()}>{typing ? t("Typing…") : t("Type it there")}</button>
      <button disabled={!clip} title={clip.slice(0, 200)} onClick={() => void copy()}>{copied ? t("copied") : t("Copy what was copied there")}</button>
    </div>}</>;
}

/** A driver's desktop, a picture at a time: the next once this one is there. */
function Live({ driver }: { driver: string }) {
  const [show, setShow] = useState(false);
  const [n, setN] = useState(0);
  const [bad, setBad] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), [show]);
  const next = (ok: boolean) => { setBad(!ok); clearTimeout(timer.current); timer.current = setTimeout(function again() { if (document.hidden) timer.current = setTimeout(again, 1000); else setN((x) => x + 1); }, ok ? 1000 : 3000); };
  return <>
    <h3>{t("This computer's screen ({driver})", { driver })}</h3>
    <p class="actions"><button onClick={() => { setShow(!show); setBad(false); }}>{show ? t("Hide the screen") : t("Show the screen")}</button>
      {show && <span class="muted small">{bad ? t("No picture right now.") : t("About a picture a second. To act on it, use the computer itself.")}</span>}</p>
    {show && <div class="screen"><img class="screen-live" src={routed(`/api/computer/frame?desktop=${encodeURIComponent(driver)}&n=${n}`)} alt="" onLoad={() => next(true)} onError={() => next(false)} /></div>}
  </>;
}

/** A desktop of an agent's own: look at it, take it over. desktop: a worker's, not the one they share. */
function Desk({ d, title, desktop, computer, act, reload }: { d: DeskState; title: string; desktop?: string; computer?: string; act: (action: string) => Promise<void>; reload: () => Promise<void> }) {
  const [show, setShow] = useState(false);
  const mine = !!d.hold?.mine;
  return <>
    <h3>{title}</h3>
    {d.error && <p class="error">{d.error}</p>}
    {d.outdated && !desktop && <p class="notice warn small">{t("Its settings or image changed. To use them, run:")} <code>uniqlaw desktop reset</code></p>}
    <p class="actions">
      {d.state === "starting" ? <span class="muted">{t("Starting… the first time takes some minutes.")}</span>
        : d.state === "running" ? <button onClick={() => { if (show && mine) void act("release"); setShow(!show); }}>{show ? t("Hide the screen") : t("Show the screen")}</button>
        : d.state !== "error" && <button onClick={() => act("start")}>{t("Start")}</button>}
      {show && d.state === "running" && (mine ? <button class="primary" onClick={() => act("release")}>{t("Give it back to the agent")}</button>
        : <button class="primary" disabled={!!d.hold} onClick={() => act("take")}>{t("Take over")}</button>)}
      {mine ? <span class="small">{t("You operate it; the agent waits.")}</span> : d.hold && <span class="muted small">{t("{name} operates it.", { name: d.hold.by })}</span>}
    </p>
    {show && d.state === "running" && <Screen mine={mine} {...(computer ? { computer } : {})} {...(desktop ? { desktop } : {})} onGone={() => { setShow(false); void reload(); }} />}
  </>;
}

/** computer: a paired one (docs §18.6j); its log and pictures are only on it. */
export function AgentDesktop({ computer }: { computer?: string }) {
  const [s, setS] = useState<State | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [err, setErr] = useState("");
  const load = async () => {
    try { setS(await api<State & Record<string, unknown>>(at(`/api/computer?viewer=${VIEWER}`, computer))); if (!computer) setActions((await api<{ actions: Action[] }>("/api/computer/actions?limit=15")).actions); } catch { setS(null); }
  };
  useEffect(() => {
    void load();
    let soon: ReturnType<typeof setTimeout> | undefined;
    // Screenshots from after an action come half a second later.
    const off = subscribe((e) => { if (e.type === "computer") { clearTimeout(soon); soon = setTimeout(load, 200); } }, () => {});
    const i = setInterval(load, 5000);
    return () => { off(); clearInterval(i); clearTimeout(soon); };
  }, [hubMode.value, instance.value, computer]);
  const act = async (action: string, desktop?: string) => { setErr(""); try { setS(await api<State & Record<string, unknown>>(at("/api/computer/control", computer), { action, viewer: VIEWER, ...(desktop ? { desktop } : {}) })); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } };
  if (!s || (!s.desktop && !s.drivers.length)) return null;
  return (
    <section class="card pad">
      <h2>{computer ? t("Computer use on {name}", { name: computer }) : t("Computer use")}</h2>
      {err && <p class="error">{err}</p>}
      {s.halted
        ? <p class="notice warn">{t("Stopped by {name}: agents can look at a screen but not act on it.", { name: s.halted.by })} {s.halted.elsewhere ? t("Only there can they be let act again.") : <button onClick={() => act("resume")}>{t("Let agents act again")}</button>}</p>
        : <p class="actions"><button class="danger" onClick={() => act("halt")}>{t("Stop all computer use")}</button>
          <span class="muted small">{s.active.length ? s.active.map((a) => t("{name} is acting on {desktop}", { name: a.caller || t("Another session"), desktop: a.desktop })).join(" · ") : t("No agent is acting right now.")}</span></p>}
      {s.live?.map((x) => <Live key={x} driver={x} />)}
      {s.desktop && <Desk d={s.desktop} title={t("The agent's own desktop")} act={(a) => act(a)} reload={load} {...(computer ? { computer } : {})} />}
      {s.workers?.map((w) => <Desk key={w.desktop} d={w} desktop={w.desktop} title={t("The desktop of worker {name}", { name: w.worker })} act={(a) => act(a, w.desktop)} reload={load} {...(computer ? { computer } : {})} />)}
      {actions.length > 0 && <details>
        <summary>{t("Recent actions")}</summary>
        <table>
          <thead><tr><th>{t("Time")}</th><th>{t("Session")}</th><th>{t("Action")}</th><th>{t("Result")}</th><th>{t("Before / after")}</th></tr></thead>
          <tbody>{actions.map((a) => (
            <tr key={a.id ?? a.ts}><td>{fmtTime(Date.parse(a.ts))}</td><td class="mono small">{a.caller}</td><td class="small">{actionText(a)}</td>
              <td>{a.decision !== "allow" ? a.decision : a.outcome?.ok ? "✓" : a.outcome?.code ?? "—"}</td>
              <td class="shots">{a.shots && ["before", "after"].map((w) => { const u = routed(`/api/computer/shots/${a.id}-${w}.png`); return <a href={u} target="_blank" rel="noreferrer"><img src={u} alt={w === "before" ? t("Before") : t("After")} loading="lazy" onError={(e) => { (e.currentTarget as HTMLElement).style.visibility = "hidden"; }} /></a>; })}</td></tr>
          ))}</tbody>
        </table>
      </details>}
    </section>
  );
}
