// Web console device pairing (docs §17): code → approve → one-time token pickup, hashed storage,
// caps on open requests, deny/expiry, revoke, and `/pair approve` from chat routed to the console.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, ChannelManager, ConsoleDevices, StateStore, guessName, parseSettings, silentLogger, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider } from "./fakes.ts";

let dir: string;
let store: StateStore;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uq-cdev-")); store = new StateStore(join(dir, "state.db")); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test("request → pending → approve → token handed out once → verify; only the hash is stored", () => {
  const notes: string[] = [];
  const d = new ConsoleDevices({ store, log: silentLogger, notify: (t) => { notes.push(t); } });
  const { request, pollToken } = d.request({ name: "Laptop", ip: "10.0.0.2", userAgent: "x" });
  expect(request.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  expect(notes[0]).toContain(`${request.code.slice(0, 4)}-${request.code.slice(4)}`);
  expect(d.poll(request.id, pollToken).status).toBe("pending");
  expect(d.poll(request.id, "wrong").status).toBe("expired");          // someone else can't collect it
  expect(d.hasCode(request.code.toLowerCase())).toBe(true);

  const dev = d.approve(`${request.code.slice(0, 4)}-${request.code.slice(4)}`, "cli");
  expect(dev).toMatchObject({ name: "Laptop", approvedBy: "cli" });
  const r = d.poll(request.id, pollToken);
  if (r.status !== "approved") throw new Error(r.status);
  expect(r.token).toMatch(/^uqd_[0-9a-f]{16}_/);
  expect(d.poll(request.id, pollToken).status).toBe("expired");        // once only

  expect(d.verify(r.token)?.id).toBe(dev.id);
  expect(d.verify(r.token.slice(0, -1) + (r.token.endsWith("A") ? "B" : "A"))).toBeUndefined();
  const raw = store.entries("console:device:").map(([, v]) => v).join("");
  expect(raw).not.toContain(r.token.slice(r.token.indexOf("_", 4) + 1)); // secret not on disk (it may hold "_" itself)
  expect(JSON.stringify(d.list())).not.toContain("tokenHash");

  expect(d.rename(dev.id, "Work laptop")?.name).toBe("Work laptop");
  expect(d.revoke(dev.id)).toBe(true);
  expect(d.verify(r.token)).toBeUndefined();
});

test("deny, caps on open requests, expiry", async () => {
  const d = new ConsoleDevices({ store, log: silentLogger, maxPending: 3, maxPendingPerIp: 2, ttlMs: 50 });
  const a = d.request({ ip: "1.1.1.1" });
  d.request({ ip: "1.1.1.1" });
  expect(() => d.request({ ip: "1.1.1.1" })).toThrow(/this address/);
  d.request({ ip: "2.2.2.2" });
  expect(() => d.request({ ip: "3.3.3.3" })).toThrow(/too many/);
  d.deny(a.request.code);
  expect(d.poll(a.request.id, a.pollToken).status).toBe("denied");
  expect(() => d.approve(a.request.code, "cli")).toThrow(/no open/);
  await Bun.sleep(60);
  expect(d.pending()).toHaveLength(0);
  expect(() => d.request({ ip: "1.1.1.1" })).not.toThrow();
});

test("default names from the User-Agent", () => {
  expect(guessName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36")).toBe("Chrome on Linux");
  expect(guessName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1")).toBe("Safari on iOS");
  expect(guessName(undefined)).toBe("Browser");
});

test("operators are notified, and /pair approve in chat approves a console code", async () => {
  const s = parseSettings({ profiles: { main: { provider: "fake" } } });
  const platform = new FakePlatform();
  const prof: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  const mgr = new ChannelManager({
    log: silentLogger, settings: s, store, projectDir: dir, instanceId: "test",
    providers: new Map([["fake", new FakeProvider(() => {}, CAPS)]]), platforms: new Map([["tg", platform]]), profiles: new Map([["main", prof]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
  });
  try {
    const { request, pollToken } = mgr.consoleDevices.request({ name: "Phone" });
    await Bun.sleep(10);
    expect(platform.sent.some((m) => m.text.includes("Web console pairing request"))).toBe(true);
    const cmd = (text: string) => mgr.handleInbound({ platform: "tg", channelKey: "tg:1", replyTarget: { platform: "tg", chatId: "1" },
      ref: { platform: "tg", chatId: "1", messageId: "m" }, sender: { id: "1", name: "Op" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
    await cmd("/pair");
    expect(platform.sent.at(-1)!.text).toContain("Web console requests");
    await cmd(`/pair approve ${request.code}`);
    expect(platform.sent.at(-1)!.text).toContain("Web console paired: Phone");
    const r = mgr.consoleDevices.poll(request.id, pollToken);
    expect(r.status).toBe("approved");
    if (r.status === "approved") expect(r.device.approvedBy).toBe("chat:tg:1");
  } finally { await mgr.stop(); }
});
