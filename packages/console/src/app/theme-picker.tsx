// Theme picker in the header (docs §17 M3): mode, preset and accent for this browser, or save them as the
// server default (web.theme) for browsers that have not picked their own.
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api.ts";
import { PRESETS, effective, localTheme, presetLabel, presetSwatch, scheme, serverTheme, setLocal, setServerTheme, type Mode, type Theme } from "./theme.ts";

const MODES: { id: Mode; label: string }[] = [{ id: "system", label: "System" }, { id: "light", label: "Light" }, { id: "dark", label: "Dark" }];

export function ThemePicker() {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const click = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("mousedown", click); addEventListener("keydown", key);
    return () => { removeEventListener("mousedown", click); removeEventListener("keydown", key); };
  }, [open]);

  const t = effective();
  const own = localTheme.value;
  const custom = Object.keys(own).length > 0;
  const s = scheme.value;

  const makeDefault = async () => {
    setNote("");
    try {
      const r = await api<{ theme: Theme }>("/api/console/theme", { theme: t }, "PUT");
      setServerTheme(r.theme); setLocal(null);
      setNote("Saved as the default (web.theme).");
    } catch (e) { setNote(e instanceof Error ? e.message : String(e)); }
  };

  return (
    <div class="theme-picker" ref={box}>
      <button class="ghost" aria-expanded={open} aria-haspopup="dialog" onClick={() => { setOpen(!open); setNote(""); }} title="Theme">
        <span class="swatch-dot" style={`background:${t.accent ?? presetSwatch(t.preset, s).accent}`} /> Theme
      </button>
      {open && (
        <div class="card pad theme-panel" role="dialog" aria-label="Theme">
          <div class="seg" role="group" aria-label="Light or dark">
            {MODES.map((m) => <button aria-pressed={t.mode === m.id} class={t.mode === m.id ? "on" : ""} onClick={() => setLocal({ mode: m.id })}>{m.label}</button>)}
          </div>
          <div class="presets">
            {PRESETS.map((p) => {
              const sw = presetSwatch(p, s);
              return (
                <button class={`preset ${t.preset === p ? "on" : ""}`} aria-pressed={t.preset === p} onClick={() => setLocal({ preset: p })}
                  style={`background:${sw.bg};color:${sw.fg};border-color:${t.preset === p ? sw.accent : sw.line}`}>
                  <span class="swatch-dot" style={`background:${sw.accent}`} />{presetLabel(p)}
                </button>
              );
            })}
          </div>
          <label class="accent-row">
            <span>Accent</span>
            <input type="color" value={t.accent ?? presetSwatch(t.preset, s).accent} onInput={(e) => setLocal({ accent: (e.target as HTMLInputElement).value })} />
            {own.accent && <button class="ghost small" onClick={() => setLocal({ accent: undefined })}>{serverTheme.value.accent ? "Default colour" : "Preset colour"}</button>}
          </label>
          <p class="muted small" style="margin:0">
            {custom ? "This browser has its own theme." : "This browser follows the server default."}
          </p>
          <div class="actions">
            {custom && <button class="small" onClick={() => setLocal(null)}>Use the server default</button>}
            <button class="small" onClick={makeDefault} title="Save as web.theme in settings.json">Make this the default</button>
          </div>
          {note && <p class="small" style="margin:0">{note}</p>}
        </div>
      )}
    </div>
  );
}
