// Pixel office (docs §17 M6, M11): a room per agent (instance), with the chats active in the chosen window. Click
// a desk to talk: the main desk lists the agent's chats, a double or a worker desk opens that session.
import { useEffect, useRef, useState } from "preact/hooks";
import { instance, selectInstance } from "../api.ts";
import { activeSessions, avatarOf, isBusy, isWorker, loadWindow, nameOf, peerMap, saveWindow, useFleet, WINDOWS, type FleetInstance } from "../fleet.ts";
import { t } from "../i18n.ts";
import { ago, sessionTitle } from "../labels.ts";
import { DESK_SCREEN, OfficeEngine, type Hit, type OfficeRoomInput } from "../office/engine.ts";
import { SessionChat } from "../session-chat.tsx";
import { openSession } from "../shell.tsx";
import { localTheme, officePalette, scheme, serverTheme } from "../theme.ts";

const roomsOf = (fleet: FleetInstance[], windowMs: number): OfficeRoomInput[] => fleet.map((f) => ({
  id: f.id, name: nameOf(f), online: f.online, ...(avatarOf(f) ? { avatar: avatarOf(f) } : {}), ...(f.identity?.emoji ? { emoji: f.identity.emoji } : {}),
  sessions: activeSessions(f.agents, windowMs).map((a) => ({ key: a.name, label: sessionTitle(a), state: a.state, worker: isWorker(a), lastActivityAt: a.lastActivityAt ?? 0 })),
}));

/** A session on a computer, and which. */
interface Acting { instance: string; session: string; desktop: string; /** When its desk stops showing it: a while after the action, or after the longest one there can be. */ until: number }
/** An agent pauses between two actions: its desk keeps the computer this long after one. */
const COMPUTER_STAYS_MS = 10_000;

export function Office() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<OfficeEngine>();
  const [sel, setSel] = useState<Hit | null>(null);
  const [chat, setChat] = useState<string | null>(null);
  const [windowMs, setWindowMs] = useState(loadWindow);
  const acting = useRef(new Map<string, Acting>());
  const fleet = useFleet((ev) => {
    engine.current?.event(ev.instance, ev);
    if (ev.type === "computer" && ev.op !== "control" && ev.channelKey && ev.desktop) acting.current.set(`${ev.instance}::${ev.channelKey}`, { instance: ev.instance, session: ev.channelKey, desktop: ev.desktop, until: Date.now() + (ev.op === "end" ? COMPUTER_STAYS_MS : 300_000) });
  });
  const bases = useRef(new Map<string, string>());
  bases.current = new Map(fleet.map((f) => [f.id, f.base]));
  // While an agent uses a computer, its desk shows that computer (docs §18.6l).
  useEffect(() => {
    let stop = false, timer: ReturnType<typeof setTimeout>;
    const none = new Set<string>(), asking = new Set<string>();
    const look = async (k: string, a: Acting) => {
      if (asking.has(k)) return;
      asking.add(k);
      try {
        const r = await fetch(`${bases.current.get(a.instance) ?? ""}/api/computer/frame?desktop=${encodeURIComponent(a.desktop)}`);
        if (r.status === 404) none.add(`${a.instance}::${a.desktop}`); // not to be shown
        const p = r.ok ? await createImageBitmap(await r.blob(), { resizeWidth: DESK_SCREEN.w, resizeHeight: DESK_SCREEN.h, resizeQuality: "high" }) : undefined;
        if (p && !stop && acting.current.has(k)) engine.current?.setComputer(a.instance, a.session, p);
      } catch { /* the next round asks again */ } finally { asking.delete(k); }
    };
    // Each desk by itself: a computer that is slow to answer holds up no other.
    const round = () => {
      for (const [k, a] of acting.current) {
        if (none.has(`${a.instance}::${a.desktop}`) || Date.now() > a.until) { acting.current.delete(k); engine.current?.setComputer(a.instance, a.session, undefined); }
        else if (!document.hidden) void look(k, a);
      }
      if (!stop) timer = setTimeout(round, 1000);
    };
    round();
    return () => { stop = true; clearTimeout(timer); };
  }, []);

  useEffect(() => {
    const e = new OfficeEngine(canvas.current!, officePalette(scheme.value), scheme.value);
    engine.current = e;
    e.start();
    const ro = new ResizeObserver(() => e.refit());
    ro.observe(canvas.current!.parentElement!);
    return () => { ro.disconnect(); e.stop(); };
  }, []);
  useEffect(() => { engine.current?.setRooms(roomsOf(fleet, windowMs)); engine.current?.setPeers(peerMap(fleet)); }, [fleet, windowMs]);

  // Day and night follow the theme.
  const sch = scheme.value;
  useEffect(() => { const e = engine.current; if (e) { e.scheme = sch; e.palette = officePalette(sch); } }, [sch, localTheme.value, serverTheme.value]);
  const markOf = (h?: Hit | null) => (h ? (h.kind === "room" ? `room:${h.room}` : h.desk) : undefined);
  useEffect(() => { if (engine.current) engine.current.selected = markOf(sel); }, [sel]);

  const pos = (ev: MouseEvent) => { const r = canvas.current!.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top] as const; };
  const room = sel ? fleet.find((f) => f.id === sel.room) : undefined;
  const sessions = room ? activeSessions(room.agents, windowMs) : [];
  const chats = sessions.filter((a) => !isWorker(a)).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  // The page's API calls go to the instance the header shows; chatting inline needs that to be this room's.
  const shown = room ? (room.kind === "self" ? instance.value === "" || instance.value === room.id : instance.value === room.id) : false;
  const current = chat ?? sel?.session ?? chats[0]?.name ?? null;
  const cur = sessions.find((a) => a.name === current);
  const working = fleet.reduce((n, f) => n + activeSessions(f.agents, windowMs).filter((a) => isBusy(a.state)).length, 0);
  const open = (key: string) => { if (!room) return; selectInstance(room.kind === "self" ? "" : room.id); openSession.value = key; location.hash = "#sessions"; };

  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">{t("Office")}</h1>
        <span class="muted small">{t("{n} agents · {m} working", { n: fleet.filter((f) => f.online).length, m: working })}</span>
        <span class="spacer" />
        <label class="small muted inline">{t("Active within")}
          <select value={windowMs} onChange={(e) => { const v = Number((e.target as HTMLSelectElement).value); setWindowMs(v); saveWindow(v); }}>
            {WINDOWS.map((w) => <option value={w.ms}>{w.ms ? w.label : t("all time")}</option>)}
          </select></label>
        <span class="muted small">{t("Click a desk to talk.")}</span>
      </div>
      <div class={`office-wrap ${sel ? "with-side" : ""}`}>
        <section class="card office-card">
          <canvas ref={canvas} class="office" role="img" aria-label={t("Pixel office: a room per agent")}
            onMouseMove={(e) => { const [x, y] = pos(e as unknown as MouseEvent); const h = engine.current?.hit(x, y); engine.current?.setHover(markOf(h)); canvas.current!.style.cursor = h ? "pointer" : "default"; }}
            onMouseLeave={() => engine.current?.setHover(undefined)}
            onClick={(e) => { const [x, y] = pos(e as unknown as MouseEvent); const h = engine.current?.hit(x, y); setSel(h ?? null); setChat(null); }} />
          <ul class="office-key small muted">
            <li>⌨ {t("typing")}</li><li>🖥 {t("using a tool")}</li><li>✋ {t("waiting for permission")}</li><li>💤 {t("idle a while")}</li>
            <li>✨ {t("a double: another chat working at the same time")}</li><li>📮 {t("mail from a chat platform")}</li><li>📤 {t("replies going out")}</li>
            <li>📄 {t("a message between desks")}</li><li>⛑ {t("a subagent helping")}</li>
          </ul>
        </section>
        {sel && room && (
          <aside class="card pad office-side">
            <div class="toolbar">
              {avatarOf(room) ? <img class="avatar sm" src={avatarOf(room)} alt="" /> : room.identity?.emoji ? <span class="avatar sm emoji">{room.identity.emoji}</span> : null}
              <h2 style="margin:0;overflow-wrap:anywhere">{nameOf(room)}</h2><span class="spacer" />
              <button class="ghost" onClick={() => setSel(null)} aria-label={t("Close")}>✕</button>
            </div>
            {(sel.kind === "main" || sel.kind === "room") && (
              <ul class="side-list">
                {chats.map((a) => (
                  <li class={a.name === current ? "sel" : ""}><button class="linkish" onClick={() => setChat(a.name)}><span class={`dot s-${a.state}`} />{sessionTitle(a)}</button>
                    <span class="muted small">{isBusy(a.state) ? t("working") : ago(a.lastActivityAt)}</span></li>
                ))}
                {!chats.length && <li class="muted small">{t("No chats in this window.")}</li>}
              </ul>
            )}
            {cur && (shown ? (
              <>
                <p class="muted small" style="margin:6px 0 0">{sessionTitle(cur)} · {cur.profile}</p>
                <SessionChat key={`${room.id}:${cur.name}`} channelKey={cur.name} compact profile={cur.profile} busy={isBusy(cur.state)} />
              </>
            ) : (
              <div class="notice small" style="margin-top:8px">
                {t("{name} is another instance. Open it to chat.", { name: nameOf(room) })}{" "}
                <button class="small primary" onClick={() => open(cur.name)}>{t("Open {chat}", { chat: sessionTitle(cur) })}</button>
              </div>
            ))}
          </aside>
        )}
      </div>
    </div>
  );
}
