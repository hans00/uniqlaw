// One desktop and nothing else, for the phone app's web view (docs §22): #screen?desktop=…&computer=… or
// #screen?driver=… (a driver's, as pictures). Fingers: touch.ts.
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { api, routed, subscribe } from "../api.ts";
import { typeText } from "../remote-text.ts";
import { TouchView, type Pt } from "../touch.ts";
import { VIEWER, at, screenUrl, type DeskState, type State } from "./agent-desktop.tsx";

export const screenParams = (): URLSearchParams | undefined => { const m = location.hash.match(/^#screen(?:\?(.*))?$/); return m ? new URLSearchParams(m[1] ?? "") : undefined; };

type Rfb = import("@novnc/novnc").default;
const KEYS: [string, number][] = [["⏎", 0xff0d], ["⌫", 0xff08], ["Esc", 0xff1b], ["Tab", 0xff09], ["←", 0xff51], ["↑", 0xff52], ["↓", 0xff54], ["→", 0xff53]];

/** Fingers on `box` move `inner` in it, or act on noVNC's canvas as a mouse does. */
function useTouch(box: { current: HTMLDivElement | null }, inner: { current: HTMLDivElement | null }, control: boolean) {
  const view = useRef<TouchView>();
  useEffect(() => {
    const el = box.current, pic = inner.current;
    if (!el || !pic) return;
    const mouse = (to: EventTarget, type: string, p: Pt, buttons: number) => {
      const r = el.getBoundingClientRect();
      to.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: r.left + p.x, clientY: r.top + p.y, buttons }));
    };
    const canvas = () => pic.querySelector("canvas");
    const press = (p: Pt, buttons: number) => { const c = canvas(); if (c) { mouse(c, "mousemove", p, 0); mouse(c, "mousedown", p, buttons); } };
    const v = view.current = new TouchView({
      view: ({ z, x, y }) => { Object.assign(pic.style, { width: `${z * 100}%`, height: `${z * 100}%`, left: `${x}px`, top: `${y}px` });
        // noVNC draws the pointer over the page, where it was last: gone until the next touch.
        canvas()?.dispatchEvent(new MouseEvent("mouseleave")); },
      // From the press on noVNC listens on the window, and lets go there.
      click: (p, button) => { press(p, button); mouse(window, "mouseup", p, 0); },
      drag: (p, phase) => { if (phase === "down") press(p, 1); else if (phase === "move") mouse(window, "mousemove", p, 1); else mouse(window, "mouseup", p, 0); },
      wheel: (p, dx, dy) => { const c = canvas(), r = el.getBoundingClientRect(); c?.dispatchEvent(new WheelEvent("wheel", { cancelable: true, clientX: r.left + p.x, clientY: r.top + p.y, deltaX: dx, deltaY: dy })); },
    }, { w: el.clientWidth, h: el.clientHeight });
    const fingers = (e: TouchEvent) => { const r = el.getBoundingClientRect(); return [...e.touches].map((f) => ({ x: f.clientX - r.left, y: f.clientY - r.top })); };
    // Before noVNC's own touch handling, which knows no zoom.
    const on = (e: TouchEvent) => {
      e.preventDefault(); e.stopPropagation();
      const l = fingers(e);
      if (e.type === "touchstart") v.start(l); else if (e.type === "touchmove") v.move(l); else v.end(l, e.type === "touchcancel");
    };
    const types = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
    for (const type of types) el.addEventListener(type, on, { capture: true, passive: false });
    const size = new ResizeObserver(() => v.resize(el.clientWidth, el.clientHeight));
    size.observe(el);
    return () => { v.stop(); size.disconnect(); for (const type of types) el.removeEventListener(type, on, { capture: true }); };
  }, []);
  useEffect(() => { const v = view.current; if (!v) return; if (!control) v.stop(); v.control = control; }, [control]);
}

function Vnc({ mine, computer, desktop, rfb, onLive, onGone }: { mine: boolean; computer?: string; desktop?: string; rfb: { current: Rfb | null }; onLive: () => void; onGone: () => void }) {
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  const now = useRef(mine);
  now.current = mine;
  // First, so that a finger's button is let go while noVNC still sends it.
  useTouch(box, inner, mine);
  useEffect(() => {
    let gone = false;
    void import("@novnc/novnc").then(({ default: RFB }) => {
      if (gone || !inner.current) return;
      const r = new RFB(inner.current, screenUrl(computer, desktop));
      r.scaleViewport = true; r.viewOnly = !now.current; r.focusOnClick = false;
      r.addEventListener("connect", onLive);
      r.addEventListener("disconnect", () => { if (!gone) onGone(); });
      rfb.current = r;
    }, () => { if (!gone) onGone(); });
    return () => { gone = true; rfb.current?.disconnect(); rfb.current = null; };
  }, []);
  useEffect(() => { if (rfb.current) rfb.current.viewOnly = !mine; }, [mine]);
  return <div class="fs-view" ref={box}><div class="fs-inner" ref={inner} /></div>;
}

function Frames({ driver }: { driver: string }) {
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(0);
  const [bad, setBad] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  useTouch(box, inner, false);
  const next = (ok: boolean) => { setBad(!ok); clearTimeout(timer.current); timer.current = setTimeout(() => setN((x) => x + 1), ok ? 1000 : 3000); };
  return <><div class="fs-view" ref={box}><div class="fs-inner" ref={inner}><img src={routed(`/api/computer/frame?desktop=${encodeURIComponent(driver)}&n=${n}`)} alt="" onLoad={() => next(true)} onError={() => next(false)} /></div></div>
    {bad && <p class="fs-bar muted">{t("No picture right now.")}</p>}</>;
}

export function ScreenPage({ params }: { params: URLSearchParams }) {
  const computer = params.get("computer") ?? undefined, desktop = params.get("desktop") ?? undefined, driver = params.get("driver") ?? undefined;
  const [s, setS] = useState<State | null>(null);
  const [err, setErr] = useState("");
  const [live, setLive] = useState(false);
  /** Counts up for a new connection. */
  const [turn, setTurn] = useState(0);
  const [keys, setKeys] = useState(false);
  const [text, setText] = useState("");
  const [typing, setTyping] = useState(false);
  // In the background nothing is watched.
  const [front, setFront] = useState(!document.hidden);
  const rfb = useRef<Rfb | null>(null), mineNow = useRef(false);
  const load = async () => { try { setS(await api<State & Record<string, unknown>>(at(`/api/computer?viewer=${VIEWER}`, computer))); setErr(""); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } };
  useEffect(() => {
    const seen = () => { setFront(!document.hidden); setLive(false); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => {
    if (!front) return;
    void load();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const off = subscribe((e) => { if (e.type === "computer") { clearTimeout(soon); soon = setTimeout(load, 200); } }, () => {});
    const i = setInterval(load, 5000);
    return () => { off(); clearInterval(i); clearTimeout(soon); };
  }, [front]);
  const again = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(again.current), []);
  const gone = () => { setLive(false); void load(); clearTimeout(again.current); again.current = setTimeout(() => setTurn((x) => x + 1), 2000); };
  const act = async (action: string) => {
    setErr("");
    try { setS(await api<State & Record<string, unknown>>(at("/api/computer/control", computer), { action, viewer: VIEWER, ...(desktop ? { desktop } : {}) })); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const type = async () => {
    setTyping(true);
    try { await typeText((k) => rfb.current?.sendKey(k, null), text, () => mineNow.current && !!rfb.current); if (mineNow.current) setText(""); } finally { setTyping(false); }
  };

  const d: DeskState | null | undefined = desktop ? s?.workers?.find((w) => w.desktop === desktop) : s?.desktop;
  const mine = live && !!d?.hold?.mine;
  mineNow.current = mine;
  const running = d?.state === "running";
  return (
    <div class="fs" data-testid="phone-screen">
      {driver ? front && <Frames driver={driver} />
        : running && front ? <Vnc key={turn} mine={mine} rfb={rfb} onLive={() => setLive(true)} onGone={gone} {...(computer ? { computer } : {})} {...(desktop ? { desktop } : {})} />
        : <div class="fs-view center">{!s ? <p class="muted">{t("Connecting…")}</p> : !d ? <p class="muted">{t("This desktop is not there any more.")}</p>
          : d.state === "starting" ? <p class="muted">{t("Starting… the first time takes some minutes.")}</p>
          : d.state !== "error" && <button class="primary" onClick={() => act("start")}>{t("Start")}</button>}</div>}
      {(err || d?.error) && <p class="fs-bar error">{err || d?.error}</p>}
      {s?.halted && <p class="fs-bar warn">{t("Stopped by {name}: agents can look at a screen but not act on it.", { name: s.halted.by })} {s.halted.elsewhere ? t("Only there can they be let act again.") : <button onClick={() => act("resume")}>{t("Let agents act again")}</button>}</p>}
      {mine && keys && <div class="fs-keys">
        <textarea rows={2} autocapitalize="none" value={text} disabled={typing} aria-label={t("Text for the desktop")} placeholder={t("Text for the desktop")} onInput={(e) => setText(e.currentTarget.value)} />
        <button class="primary" disabled={!text || typing} onClick={() => void type()}>{typing ? t("Typing…") : t("Type it there")}</button>
        <div>{KEYS.map(([label, k]) => <button key={label} onClick={() => rfb.current?.sendKey(k, null)}>{label}</button>)}</div>
      </div>}
      {s && ((running && !driver) || !s.halted) && <div class="fs-bar fs-actions">
        {driver || !running ? null : !live ? <span class="muted">{t("Connecting…")}</span>
          : mine ? <><button class="primary" onClick={() => act("release")}>{t("Give it back to the agent")}</button><button aria-pressed={keys} onClick={() => setKeys(!keys)}>⌨ {t("Keyboard")}</button></>
          : <button class="primary" disabled={!!d?.hold} onClick={() => act("take")}>{t("Take over")}</button>}
        {!driver && !mine && d?.hold && <span class="muted">{t("{name} operates it.", { name: d.hold.by })}</span>}
        <span class="spacer" />
        {/* Whatever is shown: agents may be acting on it, or elsewhere. */}
        {!s.halted && <button class="danger" title={t("Stop all computer use")} aria-label={t("Stop all computer use")} onClick={() => act("halt")}>{t("Stop agents")}</button>}
      </div>}
    </div>
  );
}
