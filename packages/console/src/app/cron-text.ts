// Cron expressions in words (docs §17 M9): the common shapes ("every day at 09:00", "weekdays at 18:30", "every
// 15 minutes"); anything else is shown as the expression itself.
import { t } from "./i18n.ts";

const two = (n: number) => String(n).padStart(2, "0");
const weekday = (d: number) => new Date(2024, 0, 7 + (d % 7)).toLocaleDateString(document.documentElement.lang || undefined, { weekday: "long" });
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

export function describeCron(expr: string): string | undefined {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return undefined;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  if (mon !== "*") return undefined;
  const every = mi.match(/^\*\/(\d+)$/);
  if (every && h === "*" && dom === "*" && dow === "*") return t("Every {n} minutes", { n: every[1]! });
  if (mi === "*" && h === "*" && dom === "*" && dow === "*") return t("Every minute");
  const m = num(mi);
  if (isNaN(m)) return undefined;
  const everyH = h.match(/^\*\/(\d+)$/);
  if (h === "*" && dom === "*" && dow === "*") return t("Every hour at :{m}", { m: two(m) });
  if (everyH && dom === "*" && dow === "*") return t("Every {n} hours at :{m}", { n: everyH[1]!, m: two(m) });
  const hours = h.split(",").map(num);
  if (hours.some(isNaN)) return undefined;
  const at = hours.map((x) => `${two(x)}:${two(m)}`).join(", ");
  if (dom === "*" && dow === "*") return t("Every day at {time}", { time: at });
  if (dom === "*" && (dow === "1-5" || dow === "MON-FRI")) return t("Weekdays at {time}", { time: at });
  if (dom === "*" && (dow === "0,6" || dow === "6,0" || dow === "SAT,SUN")) return t("Weekends at {time}", { time: at });
  if (dom === "*" && /^\d(,\d)*$/.test(dow)) return t("Every {days} at {time}", { days: dow.split(",").map((d) => weekday(Number(d))).join(", "), time: at });
  if (dow === "*" && /^\d+$/.test(dom)) return t("Monthly on day {d} at {time}", { d: dom, time: at });
  return undefined;
}

/** Schedule presets for the job editor: a label and how to build the expression from a time. */
export type Preset = "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "custom";
export function buildCron(p: Preset, time: string, day: number): string | undefined {
  const [h, m] = time.split(":").map(Number) as [number, number];
  if (p === "custom" || isNaN(h) || isNaN(m)) return undefined;
  switch (p) {
    case "hourly": return `${m} * * * *`;
    case "daily": return `${m} ${h} * * *`;
    case "weekdays": return `${m} ${h} * * 1-5`;
    case "weekly": return `${m} ${h} * * ${day % 7}`;
    case "monthly": return `${m} ${h} ${Math.min(Math.max(day, 1), 28)} * *`;
  }
}
/** The preset (and its time / day) an expression was built from, if any. */
export function presetOf(expr: string): { preset: Preset; time: string; day: number } {
  const f = expr.trim().split(/\s+/);
  const custom = { preset: "custom" as const, time: "09:00", day: 1 };
  if (f.length !== 5 || f[3] !== "*" || !/^\d+$/.test(f[0]!)) return custom;
  const m = two(Number(f[0])), [, h, dom, , dow] = f as [string, string, string, string, string];
  if (h === "*" && dom === "*" && dow === "*") return { preset: "hourly", time: `00:${m}`, day: 1 };
  if (!/^\d+$/.test(h)) return custom;
  const time = `${two(Number(h))}:${m}`;
  if (dom === "*" && dow === "*") return { preset: "daily", time, day: 1 };
  if (dom === "*" && dow === "1-5") return { preset: "weekdays", time, day: 1 };
  if (dom === "*" && /^\d$/.test(dow)) return { preset: "weekly", time, day: Number(dow) };
  if (dow === "*" && /^\d+$/.test(dom) && Number(dom) <= 28) return { preset: "monthly", time, day: Number(dom) };
  return custom;
}
export const weekdayName = weekday;
