// The desktops agents use, on an instance's own machine and on the computers paired with it (docs §18, §22).
import type { Instance } from "./api.ts";
import { t } from "./i18n.ts";

interface Desk { state: string }
export interface ComputerState { live?: string[]; desktop: Desk | null; workers?: (Desk & { worker: string; desktop: string })[] }
interface Node { computer: string; online: boolean; access?: string }
export interface Desktop { key: string; instance: Instance; title: string; computer?: string; state?: string; /** The console's page that shows it. */ page: string }

/** What there is to watch in one answer of `/api/computer`. */
export function desktopsIn(instance: Instance, s: ComputerState, computer?: string): Desktop[] {
  const one = (title: string, q: Record<string, string>, state?: string): Desktop => {
    const page = `screen?${Object.entries({ ...q, ...(computer ? { computer } : {}) }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
    return { key: `${instance.id}\n${page}`, instance, title, page, ...(computer ? { computer } : {}), ...(state ? { state } : {}) };
  };
  return [
    ...(s.desktop ? [one(t("The agent's own desktop"), {}, s.desktop.state)] : []),
    ...(s.workers ?? []).map((w) => one(t("The desktop of worker {name}", { name: w.worker }), { desktop: w.desktop }, w.state)),
    // Pictures of a desktop somebody uses; only on the instance's own machine.
    ...(computer ? [] : s.live ?? []).map((d) => one(t("This computer's screen ({driver})", { driver: d }), { driver: d })),
  ];
}

/** `call`: GET from the server. */
export async function desktopsOf(call: <T>(path: string) => Promise<T>, instance: Instance): Promise<Desktop[]> {
  const get = (q = "") => call<ComputerState>(`${instance.prefix}/api/computer${q}`);
  const [own, nodes] = await Promise.all([get(), call<{ computers: Node[] }>(`${instance.prefix}/api/nodes`).catch(() => ({ computers: [] }))]);
  // A computer that doesn't answer takes nothing from the others.
  const theirs = await Promise.all(nodes.computers.filter((n) => n.online && n.access !== "disconnected")
    .map((n) => get(`?computer=${encodeURIComponent(n.computer)}`).then((s) => desktopsIn(instance, s, n.computer), () => [])));
  return [...desktopsIn(instance, own), ...theirs.flat()];
}
