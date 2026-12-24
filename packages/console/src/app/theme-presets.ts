// The console's preset palettes (docs §17 M3), as data: the phone app uses them too.
import { N } from "./mark.ts";

export type Mode = "system" | "light" | "dark";
export type Scheme = "light" | "dark";
export const PRESETS = ["stone", "slate", "forest", "plum", "ember", "mono"] as const;
export type Preset = (typeof PRESETS)[number];
export interface Theme { mode: Mode; preset: Preset; accent?: string }

export type Tokens = Record<"bg" | "fg" | "muted" | "line" | "card" | "chip" | "accent" | "danger" | "warn", string>;

export const THEME_TOKENS: Record<Preset, { label: string; light: Tokens; dark: Tokens }> = {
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
/** Text colour that reads on top of `hex`. */
export function onColour(hex: string): string {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  return lum > 0.4 ? "#0b0b0b" : "#ffffff";
}
