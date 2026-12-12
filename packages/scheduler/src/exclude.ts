// Quiet hours: is `now` inside one of the windows (local time in tz)?
import { minutesOfDay } from "./time.ts";

export function inExcludeWindow(now: Date, windows: { start: string; end: string }[], tz: string): boolean {
  const cur = minutesOfDay(now, tz);
  for (const w of windows) {
    const [sh, sm] = w.start.split(":").map(Number); const [eh, em] = w.end.split(":").map(Number);
    const s = sh! * 60 + sm!, e = eh! * 60 + em!;
    if (s === e) continue;
    if (s < e ? cur >= s && cur < e : cur >= s || cur < e) return true;
  }
  return false;
}
