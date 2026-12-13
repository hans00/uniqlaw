// Agent keys and signed calls (docs §20.5).
import { expect, test } from "bun:test";
import { cardKey, keyExtension, loadAgentKey, looksSigned, signCall, verifyCall } from "../src/agent-key.ts";

const fresh = () => { let v: string | undefined; return loadAgentKey(() => v, (x) => { v = x; }); };

test("a key is created once and kept; the card carries it; its fingerprint is the identity", () => {
  let saved: string | undefined;
  let n = 0;
  const a = loadAgentKey(() => saved, (x) => { saved = x; n++; });
  const b = loadAgentKey(() => saved, () => { n++; });
  expect(n).toBe(1);
  expect(b.fp).toBe(a.fp);
  expect(a.fp).toMatch(/^[0-9a-f]{16}$/);
  expect(cardKey({ capabilities: { extensions: [keyExtension(a)] } })).toBe(a.fp);
  expect(cardKey({ capabilities: { extensions: [] } })).toBeUndefined();
});

test("a call token verifies only for its audience, unexpired, untampered; the name is a label", () => {
  const me = fresh(), them = fresh(), other = fresh();
  const t = signCall(them, me.fp, { name: "  Beta\n agent ", url: "http://10.0.0.2:8080" });
  expect(looksSigned(t)).toBe(true);
  expect(looksSigned("plain-token")).toBe(false);
  expect(verifyCall(t, me.fp)).toEqual({ fp: them.fp, name: "Beta agent", url: "http://10.0.0.2:8080" });
  expect(() => verifyCall(t, other.fp)).toThrow(/another agent/);
  expect(() => verifyCall(t, me.fp, Date.now() + 10 * 60_000)).toThrow(/expired/);
  const [h, b, s] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b!, "base64url").toString()), name: "Admin" })).toString("base64url");
  expect(() => verifyCall(`${h}.${forged}.${s}`, me.fp)).toThrow(/bad signature/);
  // Another key's signature over a body that names `them`: the subject is not its key.
  const mine = signCall(other, me.fp, { name: "x" });
  const [oh, , os] = mine.split(".");
  expect(() => verifyCall(`${oh}.${b}.${os}`, me.fp)).toThrow();
  expect(verifyCall(signCall(them, me.fp, { name: "c", url: "file:///etc" }), me.fp).url).toBeUndefined();
});
