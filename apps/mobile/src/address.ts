// The server's address as a person types it.

export interface Address { base: string; /** Plain http to another machine: what is sent can be read on the way. */ insecure: boolean }

/** "desk.example.ts.net", "192.168.1.5:4180", "https://x/" → a base URL; undefined when it is none. Without a scheme:
 *  https for a name, http for an address or a name with a port (what `uniqlaw hub --host` serves). */
export function parseAddress(raw: string): Address | undefined {
  let s = raw.trim();
  if (!s || /\s/.test(s)) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `${/^(\d+\.\d+\.\d+\.\d+|\[[\da-f:]+\]|localhost)(:|\/|$)/i.test(s) || /^[^/]+:\d+/.test(s) ? "http" : "https"}://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return undefined; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname || u.username || u.password) return undefined;
  const path = u.pathname.replace(/\/+$/, "");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return { base: `${u.protocol}//${u.host}${path}`, insecure: u.protocol === "http:" && host !== "localhost" && host !== "::1" && !host.startsWith("127.") };
}
