// Colours: the console's presets (the server's web.theme), light or dark as the phone or that theme says.
import { createContext, useContext } from "react";
import { THEME_TOKENS, onColour, type Theme } from "./shared.ts";

export type Colors = (typeof THEME_TOKENS)["stone"]["light"] & { accentFg: string; dark: boolean };
export function colorsOf(theme: Partial<Theme> | undefined, systemDark: boolean): Colors {
  const dark = theme?.mode === "dark" || (theme?.mode !== "light" && systemDark);
  const tokens = { ...(THEME_TOKENS[theme?.preset ?? "stone"] ?? THEME_TOKENS.stone)[dark ? "dark" : "light"], ...(theme?.accent ? { accent: theme.accent } : {}) };
  return { ...tokens, accentFg: onColour(tokens.accent), dark };
}
export const ThemeContext = createContext<Colors>(colorsOf(undefined, false));
export const useColors = () => useContext(ThemeContext);
