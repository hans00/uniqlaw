// Console theme (docs §17 M3): a preset palette in a light and a dark variant, light/dark/system, and an optional
// accent colour. Each browser keeps its own choice in localStorage; what it leaves unset comes from the server
// default (`web.theme`). Tokens are set as inline custom properties on <html>, over the defaults in styles.css.
import { signal } from "@preact/signals";
import { N } from "./i18n.ts";

export type Mode = "system" | "light" | "dark";
export type Scheme = "light" | "dark";
export const PRESETS = ["stone", "slate", "forest", "plum", "ember", "mono"] as const;
export type Preset = (typeof PRESETS)[number];
export interface Theme { mode: Mode; preset: Preset; accent?: string }

type Tokens = Record<"bg" | "fg" | "muted" | "line" | "card" | "chip" | "accent" | "danger" | "warn", string>;

const P: Record<Preset, { label: string; light: Tokens; dark: Tokens }> = {
  stone: { label: N("Stone"),
    light: { bg: "#f7f7f5", fg: "#1c1917", muted: "#78716c", line: "#e7e5e4", card: "#ffffff", chip: "#f2f1ef", accent: "#0f766e", danger: "#b91c1c", warn: "#b45309" },
    dark: { bg: "#121110", fg: "#e7e5e4", muted: "#a8a29e", line: "#2c2826", card: "#1b1917", chip: "#262321", accent: "#2dd4bf", danger: "#f87171", warn: "#fbbf24" } },
  slate: { label: N("Slate"),
    light: { bg: "#f6f7f9", fg: "#0f172a", muted: "#64748b", line: "#e2e8f0", card: "#ffffff", chip: "#eef2f6", accent: "#2563eb", danger: "#dc2626", warn: "#b45309" },
    dark: { bg: "#0d1117", fg: "#e2e8f0", muted: "#94a3b8", line: "#1f2937", card: "#141a23", chip: "#1c2430", accent: "#60a5fa", danger: "#f87171", warn: "#fbbf24" } },
  forest: { label: N("Forest"),
    light: { bg: "#f5f7f2", fg: "#1a2318", muted: "#6b7a64", line: "#dfe6d8", card: "#fcfdfa", chip: "#eaf0e4", accent: "#3f7d20", danger: "#b42318", warn: "#a15c07" },
    dark: { bg: "#0f140e", fg: "#dfe8d8", muted: "#93a58a", line: "#253023", card: "#151c14", chip: "#1e281c", accent: "#86c95a", danger: "#f97066", warn: "#fdb022" } },
  plum: { label: N("Plum"),
    light: { bg: "#f8f6fa", fg: "#21172b", muted: "#7a6b87", line: "#e8e1ee", card: "#ffffff", chip: "#f1ecf5", accent: "#7c3aed", danger: "#c0262d", warn: "#b45309" },
    dark: { bg: "#141019", fg: "#ebe4f2", muted: "#a898b6", line: "#2d2536", card: "#1b1622", chip: "#251e2e", accent: "#c4a1ff", danger: "#ff7a85", warn: "#fbbf24" } },
  ember: { label: N("Ember"),
    light: { bg: "#fbf7f3", fg: "#2a1a10", muted: "#8a6f5c", line: "#efe2d6", card: "#fffdfb", chip: "#f6ebe1", accent: "#c2410c", danger: "#b91c1c", warn: "#a16207" },
    dark: { bg: "#16110d", fg: "#f0e4d8", muted: "#b39b88", line: "#33271f", card: "#1d1612", chip: "#2a2019", accent: "#fb923c", danger: "#f87171", warn: "#facc15" } },
  mono: { label: N("Mono"),
    light: { bg: "#ffffff", fg: "#000000", muted: "#525252", line: "#d4d4d4", card: "#ffffff", chip: "#f0f0f0", accent: "#000000", danger: "#b00000", warn: "#8a5300" },
    dark: { bg: "#000000", fg: "#ffffff", muted: "#b0b0b0", line: "#404040", card: "#0a0a0a", chip: "#1a1a1a", accent: "#ffffff", danger: "#ff6b6b", warn: "#ffc94d" } },
};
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

/** Text colour that reads on top of `hex`. */
export function onColour(hex: string): string {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  return lum > 0.4 ? "#0b0b0b" : "#ffffff";
}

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
