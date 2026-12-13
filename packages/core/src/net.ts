// Who a request comes from, behind reverse proxies (docs §17, §20.5, §21). A proxy's headers (Forwarded,
// X-Forwarded-For, X-Real-IP) are believed only when the connection comes from a trusted proxy; otherwise the
// connection's own address is the caller. A trusted proxy that sends none of them is taken as the caller itself:
// a proxy on loopback that forwards strangers without saying so makes them look local (configure it to send them).
import { BlockList, isIP } from "node:net";

/** Default `trustedProxies`: a proxy on this machine. */
export const DEFAULT_TRUSTED_PROXIES = ["loopback"];

const LOOPBACK_V4 = ["127.0.0.0", 8] as const;

/** An address without brackets, port, zone or IPv4-mapped prefix; undefined when it is not an IP. */
export function normalizeAddr(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let a = raw.trim().replace(/^"|"$/g, "");
  const br = a.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (br) a = br[1]!;
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(a)) a = a.replace(/:\d+$/, "");
  a = a.replace(/%.*$/, "");
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(a)) a = a.slice(7);
  return isIP(a) ? a.toLowerCase() : undefined;
}

export const isLoopbackAddr = (a: string | undefined) => {
  const n = normalizeAddr(a);
  return !!n && (n === "::1" || (isIP(n) === 4 && n.startsWith("127.")));
};

/** A matcher for `trustedProxies` entries: "loopback", an address, or a CIDR ("10.0.0.0/8", "fd00::/8"). */
export function trustedProxyMatcher(list: readonly string[]): (addr: string | undefined) => boolean {
  const b = new BlockList();
  for (const raw of list) {
    const e = raw.trim();
    if (e === "loopback") { b.addSubnet(LOOPBACK_V4[0], LOOPBACK_V4[1], "ipv4"); b.addAddress("::1", "ipv6"); continue; }
    const [addr, bits] = e.split("/");
    const a = normalizeAddr(addr);
    if (!a) throw new Error(`trustedProxies: "${raw}" is not "loopback", an IP address or a CIDR`);
    const type = isIP(a) === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) { b.addAddress(a, type); continue; }
    const n = Number(bits);
    if (!/^\d+$/.test(bits) || n > (type === "ipv4" ? 32 : 128)) throw new Error(`trustedProxies: "${raw}" has a bad prefix length`);
    b.addSubnet(a, n, type);
  }
  return (addr) => {
    const a = normalizeAddr(addr);
    return !!a && b.check(a, isIP(a) === 4 ? "ipv4" : "ipv6");
  };
}

/** zod check for a `trustedProxies` list. */
export function trustedProxiesIssue(list: readonly string[]): string | undefined {
  try { trustedProxyMatcher(list); return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

/** The hops a proxy reports, nearest last: Forwarded `for=`, else X-Forwarded-For, else X-Real-IP. Unknown or
 *  obfuscated entries stay in as "" (not an address: never trusted, never loopback). */
function reportedHops(get: (name: string) => string | null | undefined): string[] | undefined {
  const fwd = get("forwarded");
  if (fwd) {
    const hops = fwd.split(",").map((el) => {
      const f = el.split(";").map((p) => p.trim()).find((p) => /^for=/i.test(p));
      return f ? (normalizeAddr(f.slice(4)) ?? "") : "";
    });
    if (hops.length) return hops;
  }
  const xff = get("x-forwarded-for");
  if (xff) return xff.split(",").map((h) => normalizeAddr(h) ?? "");
  const real = get("x-real-ip");
  if (real) return [normalizeAddr(real) ?? ""];
  return undefined;
}

/** The caller's address: the connection's, or (from a trusted proxy) the nearest reported hop that is not a trusted
 *  proxy itself. undefined = unknown (no connection address, or the proxy reported an unknown one). */
export function clientAddress(peer: string | undefined, get: (name: string) => string | null | undefined, trusted: (addr: string | undefined) => boolean): string | undefined {
  const p = normalizeAddr(peer);
  if (!p || !trusted(p)) return p;
  const hops = reportedHops(get);
  if (!hops) return p;
  for (let i = hops.length - 1; i >= 0; i--) {
    const h = hops[i]!;
    if (!h) return undefined;
    if (!trusted(h) || i === 0) return h;
  }
  return p;
}
