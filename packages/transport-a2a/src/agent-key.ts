// Agent keys (docs §20.5): every instance has an Ed25519 key. Its public half is in the Agent Card (an extension); a
// call to another agent carries a short self-signed JWT as its bearer token, so the receiver knows who calls without
// any token having been handed out first. The identity is the key itself (its fingerprint), like an SSH host key: the
// name in the token is only a label.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

/** Agent Card extension carrying the agent's public key ({ kty, crv, x } as JWK). */
export const AGENT_KEY_EXTENSION = "https://uniqlaw.dev/a2a/agent-key/v1";
/** Short: a token handed to an agent that is not who its card says could be replayed to the real one meanwhile. */
const TTL_S = 60;
const SKEW_S = 60;

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

/** Fingerprint of a public key (JWK `x`): 16 hex characters of its SHA-256. */
export const fingerprintOf = (x: string) => createHash("sha256").update(unb64u(x)).digest("hex").slice(0, 16);

export interface AgentKey { fp: string; x: string; private: KeyObject }

/** The instance's key, created once and kept where `load` / `save` put it (state.db). */
export function loadAgentKey(load: () => string | undefined, save: (jwk: string) => void): AgentKey {
  const raw = load();
  let jwk: { kty: string; crv: string; x: string; d: string };
  if (raw) jwk = JSON.parse(raw) as typeof jwk;
  else {
    jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as typeof jwk;
    save(JSON.stringify(jwk));
  }
  return { fp: fingerprintOf(jwk.x), x: jwk.x, private: createPrivateKey({ key: jwk, format: "jwk" }) };
}

/** The card extension for a key. */
export const keyExtension = (k: AgentKey) => ({ uri: AGENT_KEY_EXTENSION, description: "UniQlaw agent key (Ed25519)", required: false,
  params: { kty: "OKP", crv: "Ed25519", x: k.x } });

/** The key in a card, if it has one: its fingerprint. */
export function cardKey(card: Record<string, unknown>): string | undefined {
  const exts = ((card.capabilities as { extensions?: { uri?: string; params?: { x?: unknown } }[] } | undefined)?.extensions ?? []);
  const x = exts.find((e) => e.uri === AGENT_KEY_EXTENSION)?.params?.x;
  return typeof x === "string" && /^[\w-]{43}$/.test(x) ? fingerprintOf(x) : undefined;
}

export interface CallerClaims { fp: string; name: string; url?: string }

/** A token for one call to the agent whose key is `aud` (its fingerprint). */
export function signCall(k: AgentKey, aud: string, o: { name: string; url?: string }, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const head = b64u(JSON.stringify({ alg: "EdDSA", typ: "JWT", jwk: { kty: "OKP", crv: "Ed25519", x: k.x } }));
  const body = b64u(JSON.stringify({ sub: k.fp, aud, iat, exp: iat + TTL_S, name: o.name.slice(0, 80), ...(o.url ? { url: o.url } : {}) }));
  return `${head}.${body}.${b64u(sign(null, Buffer.from(`${head}.${body}`), k.private))}`;
}

/** Is it one of our tokens at all (three parts, EdDSA with a key)? Other bearer tokens go to the token check. */
export function looksSigned(token: string): boolean {
  const p = token.split(".");
  if (p.length !== 3) return false;
  try { const h = JSON.parse(unb64u(p[0]!).toString()) as { alg?: string; jwk?: unknown }; return h.alg === "EdDSA" && !!h.jwk; } catch { return false; }
}

/** Verify a call token meant for `me` (our fingerprint). Throws with the reason. */
export function verifyCall(token: string, me: string, now = Date.now()): CallerClaims {
  const [h, b, s] = token.split(".");
  if (!h || !b || !s) throw new Error("malformed token");
  const head = JSON.parse(unb64u(h).toString()) as { alg?: string; jwk?: { kty?: string; crv?: string; x?: string } };
  if (head.alg !== "EdDSA" || head.jwk?.kty !== "OKP" || head.jwk.crv !== "Ed25519" || typeof head.jwk.x !== "string") throw new Error("unsupported token");
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: head.jwk.x }, format: "jwk" });
  if (!verify(null, Buffer.from(`${h}.${b}`), pub, unb64u(s))) throw new Error("bad signature");
  const c = JSON.parse(unb64u(b).toString()) as { sub?: string; aud?: string; iat?: number; exp?: number; name?: unknown; url?: unknown };
  const fp = fingerprintOf(head.jwk.x);
  if (c.sub !== fp) throw new Error("token subject is not its key");
  if (c.aud !== me) throw new Error("token is for another agent");
  const t = now / 1000;
  if (typeof c.exp !== "number" || typeof c.iat !== "number" || c.exp < t - SKEW_S || c.iat > t + SKEW_S || c.exp - c.iat > TTL_S + SKEW_S) throw new Error("token expired");
  const url = typeof c.url === "string" && /^https?:\/\//i.test(c.url) ? c.url.slice(0, 300) : undefined;
  return { fp, name: String(c.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || fp, ...(url ? { url } : {}) };
}
