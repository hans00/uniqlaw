// A2A agents on the local network (docs §20.5): DNS-SD service `_a2a._tcp` over mDNS (@fugood/dns-sd: Avahi /
// Bonjour, else a built-in responder). TXT: `path` (the agent's base path, "/" here), `fp` (its key fingerprint, so a
// browser can skip itself and check the card it reads), `v` (A2A protocol version).
import type { Logger } from "@uniqlaw/core";

export const SERVICE_TYPE = "_a2a._tcp";

export interface LanService { name: string; host: string; addresses: string[]; port: number; path: string; fp?: string }

export interface Lan { stop(): void }

/** Browse (and optionally advertise) A2A agents on the LAN. Missing native support only disables it, with a warning. */
export async function startLan(o: {
  browse: boolean; advertise?: { name: string; port: number; fp: string };
  onFound(s: LanService): void; onLost(s: LanService): void; log: Logger;
}): Promise<Lan> {
  let DnsSd: typeof import("@fugood/dns-sd").default;
  try { DnsSd = (await import("@fugood/dns-sd")).default; } catch (e) {
    o.log.warn("a2a: LAN discovery unavailable (@fugood/dns-sd did not load)", { e: String(e) });
    return { stop() {} };
  }
  const stops: (() => void)[] = [];
  if (o.advertise) {
    // An instance name must be unique on the network; DNS-SD renames on a clash (registered gives the final name).
    const ad = DnsSd.advertise({ name: o.advertise.name.slice(0, 63) || "UniQlaw agent", type: SERVICE_TYPE, port: o.advertise.port,
      txt: { path: "/", fp: o.advertise.fp, v: "1.0" } });
    ad.on("registered", (n) => o.log.info("a2a: advertised on the LAN", { name: n, port: o.advertise!.port }));
    ad.on("error", (e) => o.log.warn("a2a: LAN advertise failed", { e: e.message }));
    ad.unref();
    stops.push(() => ad.stop());
  }
  if (o.browse) {
    const b = DnsSd.search(SERVICE_TYPE);
    const of = (s: import("@fugood/dns-sd").Service): LanService => ({ name: s.name, host: s.hostName, addresses: s.addresses, port: s.port,
      path: s.txt?.path || "/", ...(s.txt?.fp ? { fp: s.txt.fp } : {}) });
    b.on("serviceFound", (s) => o.onFound(of(s)));
    b.on("serviceLost", (s) => o.onLost(of(s)));
    b.on("error", (e) => o.log.warn("a2a: LAN browse error", { e: e.message }));
    b.unref();
    stops.push(() => b.stop());
  }
  return { stop: () => { for (const s of stops.splice(0)) { try { s(); } catch { /* already stopped */ } } } };
}

/** URLs to try for a found service, most likely first: IPv4 before IPv6 link-local, loopback last. */
export function candidateUrls(s: LanService): string[] {
  const path = s.path === "/" ? "" : `/${s.path.replace(/^\/+|\/+$/g, "")}`;
  const rank = (a: string) => (a.startsWith("127.") || a === "::1" ? 3 : a.includes(":") ? (a.toLowerCase().startsWith("fe80") ? 2 : 1) : 0);
  const addrs = [...new Set(s.addresses)].filter((a) => !a.includes("%") && !a.toLowerCase().startsWith("fe80")).sort((a, b) => rank(a) - rank(b));
  return addrs.map((a) => `http://${a.includes(":") ? `[${a}]` : a}:${s.port}${path}`);
}
