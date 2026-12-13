// Who a request comes from behind reverse proxies.
import { expect, test } from "bun:test";
import { clientAddress, isLoopbackAddr, normalizeAddr, trustedProxiesIssue, trustedProxyMatcher } from "../src/net.ts";

const h = (o: Record<string, string>) => (n: string) => o[n];

test("addresses are normalized; loopback is 127/8 and ::1 (IPv4-mapped too)", () => {
  expect(normalizeAddr("[::1]:443")).toBe("::1");
  expect(normalizeAddr('"10.0.0.1:80"')).toBe("10.0.0.1");
  expect(normalizeAddr("::ffff:127.0.0.2")).toBe("127.0.0.2");
  expect(normalizeAddr("fe80::1%eth0")).toBe("fe80::1");
  expect(normalizeAddr("unknown")).toBeUndefined();
  expect(isLoopbackAddr("127.9.9.9")).toBe(true);
  expect(isLoopbackAddr("::ffff:127.0.0.1")).toBe(true);
  expect(isLoopbackAddr("10.0.0.1")).toBe(false);
  expect(isLoopbackAddr(undefined)).toBe(false);
});

test("trustedProxies: loopback, addresses, CIDRs; anything else is refused", () => {
  const t = trustedProxyMatcher(["loopback", "10.0.0.0/8", "2001:db8::5"]);
  expect(t("127.0.0.1")).toBe(true);
  expect(t("::1")).toBe(true);
  expect(t("10.200.0.1")).toBe(true);
  expect(t("2001:db8::5")).toBe(true);
  expect(t("11.0.0.1")).toBe(false);
  expect(t(undefined)).toBe(false);
  expect(trustedProxiesIssue(["10.0.0.0/33"])).toMatch(/prefix/);
  expect(trustedProxiesIssue(["proxy.example"])).toMatch(/not "loopback"/);
  expect(trustedProxiesIssue([])).toBeUndefined();
});

test("the caller: the connection, or from a trusted proxy the nearest reported hop that is not a trusted proxy", () => {
  const t = trustedProxyMatcher(["loopback", "10.0.0.2"]);
  expect(clientAddress("203.0.113.1", h({ "x-forwarded-for": "127.0.0.1" }), t)).toBe("203.0.113.1"); // not a proxy: ignored
  expect(clientAddress("127.0.0.1", h({}), t)).toBe("127.0.0.1"); // a trusted proxy saying nothing is the caller
  expect(clientAddress("127.0.0.1", h({ "x-forwarded-for": "198.51.100.7" }), t)).toBe("198.51.100.7");
  expect(clientAddress("127.0.0.1", h({ "x-forwarded-for": "6.6.6.6, 198.51.100.7, 10.0.0.2" }), t)).toBe("198.51.100.7"); // spoofed left part ignored
  expect(clientAddress("127.0.0.1", h({ "x-forwarded-for": "127.0.0.1" }), t)).toBe("127.0.0.1");
  expect(clientAddress("127.0.0.1", h({ forwarded: 'for="[2001:db8::1]:4711";proto=https, for=10.0.0.2' }), t)).toBe("2001:db8::1");
  expect(clientAddress("127.0.0.1", h({ forwarded: "for=_hidden" }), t)).toBeUndefined();
  expect(clientAddress("127.0.0.1", h({ "x-real-ip": "198.51.100.8" }), t)).toBe("198.51.100.8");
  expect(clientAddress("127.0.0.1", h({ forwarded: 'for="198.51.100.9"', "x-forwarded-for": "127.0.0.1" }), t)).toBe("198.51.100.9"); // Forwarded first
  expect(clientAddress(undefined, h({}), t)).toBeUndefined();
});
