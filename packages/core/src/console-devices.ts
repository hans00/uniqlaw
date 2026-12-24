// Web console device pairing (docs §17, after OpenClaw): a new browser asks for a code, an operator approves
// it (`uniqlaw console approve <code>`, chat `/pair approve <code>`, or an already paired console), and the
// browser collects its own device token by polling with a secret only it holds. Open requests live in memory
// (a restart drops them; the browser just asks again). Approved devices are kept in state.db with only the
// SHA-256 of their token; the token itself is shown once, to the browser that asked.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Logger } from "./plugin.ts";
import type { StateStore } from "./state.ts";

export interface ConsoleDevice {
  id: string;
  name: string;
  createdAt: number;
  /** Who approved it: "cli", "chat:<platform>:<userId>", "device:<id>", "admin". */
  approvedBy: string;
  lastSeenAt: number;
  lastIp?: string;
  userAgent?: string;
}

interface StoredDevice extends ConsoleDevice { tokenHash: string }

export interface ConsolePairRequest {
  id: string;
  code: string;
  name: string;
  ip?: string;
  userAgent?: string;
  createdAt: number;
  expiresAt: number;
}

interface OpenRequest extends ConsolePairRequest {
  pollHash: string;
  status: "pending" | "approved" | "denied";
  /** Set on approval, handed out once by poll(). */
  token?: string;
  deviceId?: string;
}

export type PollResult =
  | { status: "pending"; expiresAt: number }
  | { status: "approved"; token: string; device: ConsoleDevice }
  | { status: "denied" | "expired" };

// Same alphabet as DM pairing: no 0/O/1/I/L.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** What is paired: a console browser (operator power: `uqd_` tokens) or a computer node (docs §18; `uqn_` tokens,
 *  which only open the node link). Separate store prefixes and token prefixes, so one never verifies as the other. */
export type PairedKind = "console" | "node";
const KINDS: Record<PairedKind, { store: string; token: string; noun: string }> = {
  console: { store: "console:device:", token: "uqd", noun: "web console" },
  node: { store: "node:device:", token: "uqn", noun: "computer" },
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const normalize = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const prettyConsoleCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

export interface ConsoleDevicesOptions {
  store: StateStore;
  log: Logger;
  /** Tell the operators a browser asks to pair (their own chats). */
  notify?: (text: string) => Promise<void> | void;
  ttlMs?: number;
  maxPending?: number;
  /** Default "console". */
  kind?: PairedKind;
  maxPendingPerIp?: number;
}

export class ConsoleDevices {
  private readonly open = new Map<string, OpenRequest>();
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly maxPerIp: number;
  readonly kind: PairedKind;
  private readonly prefix: string;
  private readonly tokenRe: RegExp;

  constructor(private readonly o: ConsoleDevicesOptions) {
    this.kind = o.kind ?? "console";
    this.prefix = KINDS[this.kind].store;
    this.tokenRe = new RegExp(`^${KINDS[this.kind].token}_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$`);
    this.ttlMs = o.ttlMs ?? 10 * 60_000;
    this.maxPending = o.maxPending ?? 5;
    this.maxPerIp = o.maxPendingPerIp ?? 2;
  }

  private sweep(now = Date.now()) {
    for (const [id, r] of this.open) {
      // Approved/denied requests linger briefly so the browser's next poll can see the outcome.
      if (r.expiresAt <= now) this.open.delete(id);
    }
  }

  /** A browser asks to pair. Returns the code to show and the poll secret only that browser keeps. */
  request(o: { name?: string; ip?: string; userAgent?: string; phone?: boolean }): { request: ConsolePairRequest; pollToken: string } {
    this.sweep();
    const pending = [...this.open.values()].filter((r) => r.status === "pending");
    if (pending.length >= this.maxPending) throw new Error(`too many open ${KINDS[this.kind].noun} pairing requests; try again later`);
    if (o.ip && pending.filter((r) => r.ip === o.ip).length >= this.maxPerIp) throw new Error("this address already has open pairing requests; approve or wait for them to expire");
    let code: string;
    do code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    while ([...this.open.values()].some((r) => r.code === code));
    const now = Date.now();
    const pollToken = randomBytes(32).toString("base64url");
    const name = (o.name ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64) || guessName(o.userAgent);
    const r: OpenRequest = { id: randomBytes(8).toString("hex"), code, name, createdAt: now, expiresAt: now + this.ttlMs, pollHash: sha256(pollToken), status: "pending",
      ...(o.ip ? { ip: o.ip } : {}), ...(o.userAgent ? { userAgent: o.userAgent.slice(0, 256) } : {}) };
    this.open.set(r.id, r);
    this.o.log.info(`${this.kind}: pairing request`, { id: r.id, name: r.name, ip: r.ip });
    const where = r.ip ? ` from ${r.ip}` : "";
    const c = prettyConsoleCode(code);
    const text = this.kind === "node"
      ? `💻 Computer pairing request: "${r.name}"${where} wants to become a computer your agents can work on.\nApprove: /pair approve ${c} — or deny: /pair deny ${c}\n(CLI: uniqlaw computers approve ${c})\nOnly approve it if you just ran \`uniqlaw node pair\` on that computer yourself.`
      : o.phone
      ? `📱 Phone pairing request: "${r.name}"${where}. Paired, it can do what the web console can.\nApprove: /pair approve ${c} — or deny: /pair deny ${c}\n(CLI: uniqlaw console approve ${c})\nOnly approve it if you just opened the app yourself and it shows this code.`
      : `🖥️ Web console pairing request: "${r.name}"${where}.\nApprove: /pair approve ${c} — or deny: /pair deny ${c}\n(CLI: uniqlaw console approve ${c})\nOnly approve it if you just opened the console yourself.`;
    void Promise.resolve(this.o.notify?.(text))
      .catch((e) => this.o.log.warn("console: operator notify failed", { e: String(e) }));
    return { request: publicRequest(r), pollToken };
  }

  /** The asking browser polls; an approved request hands its token out exactly once. */
  poll(id: string, pollToken: string): PollResult {
    this.sweep();
    const r = this.open.get(id);
    if (!r || !safeEqualHex(r.pollHash, sha256(pollToken))) return { status: "expired" };
    if (r.status === "pending") return { status: "pending", expiresAt: r.expiresAt };
    this.open.delete(id);
    if (r.status === "denied" || !r.token || !r.deviceId) return { status: "denied" };
    const dev = this.get(r.deviceId);
    return dev ? { status: "approved", token: r.token, device: dev } : { status: "denied" };
  }

  pending(): ConsolePairRequest[] {
    this.sweep();
    return [...this.open.values()].filter((r) => r.status === "pending").map(publicRequest).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** True when `code` names an open console request (lets `/pair approve` route to us). */
  hasCode(code: string): boolean { return !!this.findPending(code); }

  approve(code: string, approvedBy: string): ConsoleDevice {
    const r = this.findPending(code);
    if (!r) throw new Error(`no open ${KINDS[this.kind].noun} pairing request with code ${code}`);
    const id = randomBytes(8).toString("hex");
    const token = `${KINDS[this.kind].token}_${id}_${randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const dev: StoredDevice = { id, name: r.name, createdAt: now, approvedBy, lastSeenAt: now, tokenHash: sha256(token),
      ...(r.ip ? { lastIp: r.ip } : {}), ...(r.userAgent ? { userAgent: r.userAgent } : {}) };
    this.o.store.set(this.prefix + id, JSON.stringify(dev));
    r.status = "approved"; r.token = token; r.deviceId = id;
    r.expiresAt = Math.min(r.expiresAt, now + 2 * 60_000);
    this.o.log.info(`${this.kind}: device approved`, { id, name: dev.name, by: approvedBy });
    return strip(dev);
  }

  deny(code: string): ConsolePairRequest {
    const r = this.findPending(code);
    if (!r) throw new Error(`no open ${KINDS[this.kind].noun} pairing request with code ${code}`);
    r.status = "denied";
    r.expiresAt = Math.min(r.expiresAt, Date.now() + 2 * 60_000);
    this.o.log.info(`${this.kind}: pairing denied`, { id: r.id, name: r.name });
    return publicRequest(r);
  }

  list(): ConsoleDevice[] {
    return this.o.store.entries(this.prefix).map(([, v]) => strip(JSON.parse(v) as StoredDevice)).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): ConsoleDevice | undefined {
    const v = this.o.store.get(this.prefix + id);
    return v ? strip(JSON.parse(v) as StoredDevice) : undefined;
  }

  revoke(id: string): boolean {
    if (!this.o.store.get(this.prefix + id)) return false;
    this.o.store.del(this.prefix + id);
    this.o.log.info(`${this.kind}: device revoked`, { id });
    return true;
  }

  rename(id: string, name: string): ConsoleDevice | undefined {
    const v = this.o.store.get(this.prefix + id);
    if (!v) return undefined;
    const dev = JSON.parse(v) as StoredDevice;
    dev.name = name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64) || dev.name;
    this.o.store.set(this.prefix + id, JSON.stringify(dev));
    return strip(dev);
  }

  /** The device a token belongs to, or undefined. Records last use (at most once a minute). */
  verify(token: string, seen?: { ip?: string }): ConsoleDevice | undefined {
    const m = this.tokenRe.exec(token);
    if (!m) return undefined;
    const v = this.o.store.get(this.prefix + m[1]);
    if (!v) return undefined;
    const dev = JSON.parse(v) as StoredDevice;
    if (!safeEqualHex(dev.tokenHash, sha256(token))) return undefined;
    const now = Date.now();
    if (now - dev.lastSeenAt > 60_000 || (seen?.ip && seen.ip !== dev.lastIp)) {
      dev.lastSeenAt = now;
      if (seen?.ip) dev.lastIp = seen.ip;
      this.o.store.set(this.prefix + dev.id, JSON.stringify(dev));
    }
    return strip(dev);
  }

  private findPending(code: string): OpenRequest | undefined {
    this.sweep();
    const c = normalize(code);
    return [...this.open.values()].find((r) => r.status === "pending" && r.code === c);
  }
}

function strip(d: StoredDevice): ConsoleDevice {
  const { tokenHash: _, ...rest } = d;
  return rest;
}

function publicRequest(r: OpenRequest): ConsolePairRequest {
  return { id: r.id, code: r.code, name: r.name, createdAt: r.createdAt, expiresAt: r.expiresAt,
    ...(r.ip ? { ip: r.ip } : {}), ...(r.userAgent ? { userAgent: r.userAgent } : {}) };
}

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** "Firefox on Linux"-style default name from a User-Agent. */
export function guessName(ua?: string): string {
  if (!ua) return "Browser";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}
