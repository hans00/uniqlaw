// Fonts for the window, from fontconfig's command-line tools (none installed: nothing found, the window uses Slint's
// defaults). The colour emoji font goes to the window as SLINT_FONT_PATH so emoji draw in colour; that also makes it
// what the generic sans-serif means, so the window must then always be told a real family to draw text with: the
// system's UI font for the app's language (CJK fonts differ per language), or the one picked in Settings.
import { fcLang, type Lang } from "./i18n.ts";

/** A command's output, or undefined when it is missing, fails or hangs. */
export type Run = (cmd: string[]) => Promise<string | undefined>;

export const runCommand: Run = async (cmd) => {
  if (!Bun.which(cmd[0]!)) return undefined;
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), 3000);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(timer);
    return code === 0 ? out : undefined;
  } catch { return undefined; }
};

const COLOR_NAMES = /Color Emoji|Twemoji|JoyPixels/i;

/** The colour emoji font's file, if there is one (fontconfig falls back to any font when there isn't: checked). */
export async function emojiFontFile(run: Run = runCommand): Promise<string | undefined> {
  const file = (await run(["fc-match", "-f", "%{file}", "emoji:color=true"]))?.trim();
  if (!file) return undefined;
  const q = await run(["fc-query", "-f", "%{color}|%{family}\n", file]);
  const faces = q !== undefined ? q.split("\n").filter(Boolean) : [`|${(await run(["fc-match", "-f", "%{family}", "emoji:color=true"])) ?? ""}`];
  return faces.some((f) => { const [color, family] = f.split("|"); return /^true/i.test(color ?? "") || COLOR_NAMES.test(family ?? ""); }) ? file : undefined;
}

/** The system's UI font for a language (fontconfig's sans-serif for it). */
export async function uiFamily(lang: Lang, run: Run = runCommand): Promise<string | undefined> {
  return (await run(["fc-match", "-f", "%{family[0]}", `sans-serif:lang=${fcLang(lang)}`]))?.trim() || undefined;
}

const NOT_TEXT = /emoji|symbol|math|dingbat/i;
const MAX_FAMILIES = 400;

/** `fc-list family` output as families to pick from: each line's first name, sorted, no emoji / symbol fonts. */
export function parseFamilies(out: string): string[] {
  const names = new Set<string>();
  for (const line of out.split("\n")) {
    const first = line.split(/(?<!\\),/)[0]!.replace(/\\(.)/g, "$1").trim();
    if (first && !NOT_TEXT.test(first)) names.add(first);
  }
  return [...names].sort((a, b) => a.localeCompare(b)).slice(0, MAX_FAMILIES);
}

export async function fontFamilies(run: Run = runCommand): Promise<string[]> {
  return parseFamilies((await run(["fc-list", ":scalable=true", "family"])) ?? "");
}
