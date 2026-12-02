// Pixel office page (docs §17 M6): the scene, plus a chat panel for the agent you click.
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api.ts";
import { OfficeEngine, type OfficeAgent } from "../office/engine.ts";
import { SessionChat } from "../session-chat.tsx";
import { onEvent } from "../shell.tsx";
import { localTheme, officePalette, scheme, serverTheme } from "../theme.ts";

export function Office() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<OfficeEngine>();
  const [agents, setAgents] = useState<OfficeAgent[]>([]);
  const [sel, setSel] = useState<string | null>(null);

  const load = () => api<{ agents: OfficeAgent[] }>("/api/agents").then((r) => { setAgents(r.agents); engine.current?.setAgents(r.agents); }).catch(() => {});

  useEffect(() => {
    const e = new OfficeEngine(canvas.current!, officePalette(scheme.value), scheme.value);
    engine.current = e;
    e.start();
    void load();
    const t = setInterval(load, 15_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onEvent((ev) => {
      e.event(ev);
      if (ev.type === "state") { clearTimeout(timer); timer = setTimeout(load, 400); }
    });
    const ro = new ResizeObserver(() => e.refit());
    ro.observe(canvas.current!.parentElement!);
    return () => { off(); clearInterval(t); clearTimeout(timer); ro.disconnect(); e.stop(); };
  }, []);

  // Day and night follow the theme.
  const sch = scheme.value;
  useEffect(() => { const e = engine.current; if (e) { e.scheme = sch; e.palette = officePalette(sch); } }, [sch, localTheme.value, serverTheme.value]);
  useEffect(() => { if (engine.current) engine.current.selected = sel ?? undefined; }, [sel]);

  const pos = (ev: MouseEvent) => { const r = canvas.current!.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top] as const; };
  const cur = agents.find((a) => a.name === sel);
  const busy = agents.filter((a) => a.state === "running" || a.state === "interrupting").length;

  return (
    <div class="stack">
      <div class="toolbar">
        <h1 style="margin:0">Office</h1>
        <span class="muted small">{agents.filter((a) => a.kind !== "remote").length} desks · {busy} working</span>
        <span class="spacer" />
        <span class="muted small">Click someone to talk to them.</span>
      </div>
      <div class={`office-wrap ${cur ? "with-side" : ""}`}>
        <section class="card office-card">
          <canvas ref={canvas} class="office" role="img" aria-label="Pixel office: one desk per agent"
            onMouseMove={(e) => { const [x, y] = pos(e as unknown as MouseEvent); const id = engine.current?.hit(x, y); engine.current?.setHover(id); canvas.current!.style.cursor = id ? "pointer" : "default"; }}
            onMouseLeave={() => engine.current?.setHover(undefined)}
            onClick={(e) => { const [x, y] = pos(e as unknown as MouseEvent); const id = engine.current?.hit(x, y); setSel(id ?? null); }} />
          <ul class="office-key small muted">
            <li>⌨ typing</li><li>🖥 using a tool</li><li>✋ waiting for permission</li><li>💤 idle a while</li><li>🪑 empty chair: no open session</li><li>📄 a message walked over</li><li>⛑ a subagent helping</li>
          </ul>
        </section>
        {cur && (
          <aside class="card pad office-side">
            <div class="toolbar"><h2 style="margin:0;overflow-wrap:anywhere">{cur.name}</h2><span class="spacer" /><button class="ghost" onClick={() => setSel(null)} aria-label="Close">✕</button></div>
            <p class="muted small" style="margin:4px 0 0">{cur.kind} · {cur.profile} · {cur.provider} · {cur.state}</p>
            <SessionChat key={cur.name} channelKey={cur.name} compact agentName={cur.profile} busy={cur.state === "running" || cur.state === "interrupting"} />
          </aside>
        )}
      </div>
    </div>
  );
}
