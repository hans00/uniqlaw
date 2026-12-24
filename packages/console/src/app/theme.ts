// Console theme (docs §17 M3): a preset palette in a light and a dark variant, light/dark/system, and an optional
// accent colour. Each browser keeps its own choice in localStorage; what it leaves unset comes from the server
// default (`web.theme`). Tokens are set as inline custom properties on <html>, over the defaults in styles.css.
import { signal } from "@preact/signals";
import { PRESETS, THEME_TOKENS as P, onColour, type Mode, type Preset, type Scheme, type Theme } from "./theme-presets.ts";

export type { Mode, Preset, Scheme, Theme } from "./theme-presets.ts";
export { PRESETS, onColour } from "./theme-presets.ts";
export const presetLabel = (p: Preset) => P[p].label;
export const presetSwatch = (p: Preset, s: Scheme) => P[p][s];

const DEFAULT: Theme = { mode: "system", preset: "stone" };
const KEY = "uq.theme";        // this browser's own choice (a partial Theme)
const CACHE = "uq.theme.vars"; // the last applied tokens, applied by index.html before the app loads (no flash)

const store = {
  get<T>(k: string): T | undefined { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : undefined; } catch { return undefined; } },
  set(k: string, v: unknown) { try { if (v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

/** The server default (from /api/console/me). */
export const serverTheme = signal<Theme>(DEFAULT);
/** What this browser chose; fields it leaves out follow the server. */
export const localTheme = signal<Partial<Theme>>(sanitize(store.get<Partial<Theme>>(KEY)) ?? {});
/** The scheme in effect, for canvases that draw their own colours (the office, the graph). */
export const scheme = signal<Scheme>("light");

function sanitize(t: Partial<Theme> | undefined): Partial<Theme> | undefined {
  if (!t || typeof t !== "object") return undefined;
  const out: Partial<Theme> = {};
  if (t.mode === "system" || t.mode === "light" || t.mode === "dark") out.mode = t.mode;
  if (PRESETS.includes(t.preset as Preset)) out.preset = t.preset;
  if (typeof t.accent === "string" && /^#[0-9a-f]{6}$/i.test(t.accent)) out.accent = t.accent;
  return out;
}

export const effective = (): Theme => ({ ...DEFAULT, ...serverTheme.value, ...localTheme.value });

const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;

export function applyTheme() {
  const t = effective();
  const s: Scheme = t.mode === "system" ? (media?.matches ? "dark" : "light") : t.mode;
  const tokens = { ...P[t.preset][s], ...(t.accent ? { accent: t.accent } : {}) };
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokens)) vars[`--${k}`] = v;
  vars["--accent-fg"] = onColour(tokens.accent);
  const root = document.documentElement;
  root.dataset.theme = s;
  root.style.colorScheme = s;
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  scheme.value = s;
  store.set(CACHE, { scheme: s, vars });
}

export function setLocal(patch: Partial<Theme> | null) {
  const next = patch === null ? {} : { ...localTheme.value, ...patch };
  for (const k of Object.keys(next) as (keyof Theme)[]) if (next[k] === undefined) delete next[k];
  localTheme.value = next;
  store.set(KEY, Object.keys(next).length ? next : undefined);
  applyTheme();
}

export function setServerTheme(t: Partial<Theme> | undefined) {
  serverTheme.value = { ...DEFAULT, ...sanitize(t) };
  applyTheme();
}

media?.addEventListener("change", () => { if (effective().mode === "system") applyTheme(); });
addEventListener("storage", (e: StorageEvent) => { if (e.key === KEY) { localTheme.value = sanitize(store.get(KEY)) ?? {}; applyTheme(); } });

/** Colours for the pixel office (M6): daylight in the light scheme, lamps at night in the dark one. */
export function officePalette(s: Scheme = scheme.value) {
  const t = effective();
  const tok = { ...P[t.preset][s], ...(t.accent ? { accent: t.accent } : {}) };
  return s === "light"
    ? { floor: "#d9c7a7", wall: "#efe6d6", window: "#bfe3ff", desk: "#9a6b43", screen: "#1f2937", glow: tok.accent, shade: "rgba(0,0,0,0.12)", text: tok.fg }
    : { floor: "#3a3027", wall: "#25201c", window: "#1b2a44", desk: "#5d4029", screen: "#0b1220", glow: tok.accent, shade: "rgba(0,0,0,0.35)", text: tok.fg };
}
