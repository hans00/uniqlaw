// M1.5 behaviours: external (native peer socket) turns, steer/turn-end race, rate-limit retry.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.UNIQLAW_RATE_LIMIT_BACKOFF_MS = "20";
const core = await import("../src/index.ts");
const { FakePlatform, FakeProvider, CAPS } = await import("./fakes.ts");
type Script = import("./fakes.ts").Script;

let dir: string;
let store: InstanceType<typeof core.StateStore>;
let managers: InstanceType<typeof core.ChannelManager>[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uq-m15-")); store = new core.StateStore(join(dir, "state.db")); });
afterEach(async () => { for (const m of managers) await m.stop(); managers = []; store.close(); rmSync(dir, { recursive: true, force: true }); });

function setup(script: Script, settings: Record<string, unknown> = {}, permissions: Partial<import("../src/index.ts").PermissionPolicy> = {}) {
  const s = core.parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 }, ...settings });
  const provider = new FakeProvider(script);
  const platform = new FakePlatform();
  const mgr = new core.ChannelManager({ log: core.silentLogger, settings: s, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]),
    profiles: new Map([["main", { name: "main", provider: "fake", permissions: { ...core.DEFAULT_PERMISSIONS, ...permissions }, options: {} }]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  managers.push(mgr);
  return { mgr, provider, platform };
}
const inbound = (text: string, chatId = "100") => ({ platform: "tg", channelKey: "global", replyTarget: { platform: "tg", chatId },
  ref: { platform: "tg", chatId, messageId: "m" }, sender: { id: "7", name: "Hans" }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
const until = async (c: () => boolean, ms = 3000) => { const e = Date.now() + ms; while (!c()) { if (Date.now() > e) throw new Error("timeout"); await Bun.sleep(5); } };

test("external (native peer) turn goes to operators only, with a warning", async () => {
  const { mgr, provider, platform } = setup((_i, s) => s.emit({ type: "text", segmentId: "a", final: "hi" }, { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  await mgr.handleInbound(inbound("hello", "100"));
  await until(() => platform.sent.length === 1);
  provider.sessions.get("global")!.emit({ type: "unsolicited_turn", source: "external" }, { type: "turn_start", turnId: "x" },
    { type: "text", segmentId: "x", final: "secret reply" }, { type: "turn_end", turnId: "x", reason: "done" });
  await until(() => platform.sent.length === 2);
  expect(platform.sent[1]!.target).toEqual({ platform: "tg", chatId: "1" }); // operator, not chat 100
  expect(platform.sent[1]!.text).toContain("outside UniQlaw");
});

test("external input mid-turn taints only the rest of that turn", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("work", "100"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", final: "part 1" });
  await until(() => platform.sent.length === 1);
  s.emit({ type: "unsolicited_turn", source: "external" }, { type: "text", segmentId: "b", final: "part 2" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.sent.length === 2);
  expect(platform.sent[0]!.target.chatId).toBe("100");
  expect(platform.sent[1]!.target.chatId).toBe("1");
});

test("steer that races the turn end: the fallback turn still answers the steering human", async () => {
  let release!: () => void;
  const { mgr, provider, platform } = setup(async (_i, s) => { await new Promise<void>((r) => (release = r)); s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" }); },
    { queue: { mode: "steer", debounceMs: 0 } });
  await mgr.handleInbound(inbound("first", "100"));
  await until(() => !!release);
  await mgr.handleInbound(inbound("late steer", "200"));   // steered into the running turn…
  release();                                              // …but the turn ends right away
  const s = provider.sessions.get("global")!;
  await Bun.sleep(10);
  // Adapter fell back to a new turn for the steered text:
  s.emit({ type: "turn_start", turnId: "fallback" }, { type: "text", segmentId: "f", final: "answer to late steer" }, { type: "turn_end", turnId: "fallback", reason: "done" });
  await until(() => platform.sent.some((m) => m.text === "answer to late steer"));
  const m = platform.sent.find((x) => x.text === "answer to late steer")!;
  expect(m.target).toEqual({ platform: "tg", chatId: "200", replyToMessageId: "m" });
});

test("rate_limit turn_end is retried with the same input, then succeeds", async () => {
  let calls = 0;
  const { mgr, provider, platform } = setup((_i, s) => {
    calls++;
    if (calls < 3) s.emit({ type: "turn_end", turnId: s.turnId(), reason: "error", error: "rate_limit" });
    else s.emit({ type: "text", segmentId: "a", final: "finally" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  await mgr.handleInbound(inbound("hi"));
  await until(() => platform.sent.some((m) => m.text === "finally"));
  const sess = provider.sessions.get("global")!;
  expect(sess.sent).toHaveLength(3);
  expect(sess.sent[2]!.text).toBe(sess.sent[0]!.text);
  expect(platform.sent.filter((m) => m.text.includes("Rate limited"))).toHaveLength(1);
});

test("rate_limit gives up after 3 retries and tells the human", async () => {
  const { mgr, platform } = setup((_i, s) => s.emit({ type: "turn_end", turnId: s.turnId(), reason: "error", error: "rate_limit" }));
  await mgr.handleInbound(inbound("hi"));
  await until(() => platform.sent.some((m) => m.text.includes("Still rate limited")), 5000);
});

test("usage_limit tells the human and fails pending peer asks", async () => {
  const { mgr, platform } = setup((_i, s) => s.emit({ type: "turn_end", turnId: s.turnId(), reason: "error", error: "usage_limit" }));
  mgr.runtime("helper"); // internal sessions are reachable once they exist
  const r = await mgr.ask("tg:-1", "helper", "q", true);
  expect(r.result).toEqual({ ok: false, text: "usage limit reached" });
  void platform; void CAPS;
});

test("remote agents appear in agents_list and agent_ask reaches them with the hop", async () => {
  const { mgr } = setup((_i, s) => s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" }));
  const seen: { from: string; hop: number }[] = [];
  mgr.addRemoteAgents([{ name: "a2a:research", description: "remote researcher", ask: async (o) => { seen.push(o); return { ok: true, text: `remote says: ${o.message}` }; } }]);
  expect(mgr.listAgents().find((a) => a.name === "a2a:research")).toMatchObject({ state: "remote", provider: "a2a" });
  const r = await mgr.ask("global", "a2a:research", "find X", true);
  expect(r.result).toEqual({ ok: true, text: "remote says: find X" });
  expect(seen[0]).toMatchObject({ from: "global", hop: 1 });
  await expect(mgr.trigger("global", "a2a:research", "x")).rejects.toThrow(/remote agent/);
});

test("inbound A2A request runs as channel a2a:<caller>:<contextId> and returns the answer (no platform output)", async () => {
  const { mgr, platform } = setup((input, s) => s.emit({ type: "text", segmentId: "a", final: `local answer to: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  const r = await mgr.runInbound({ caller: "peer-claw", remote: "peer-claw", contextId: "ctx1", taskId: "t-1", text: "hello from afar", hop: 1 });
  expect(r).toEqual({ ok: true, text: "local answer to: hello from afar" });
  expect(platform.sent).toHaveLength(0);
  expect(store.getSession("a2a:peer-claw:ctx1")).toBeDefined();
  expect(await mgr.runInbound({ caller: "x", remote: "x", contextId: "c", taskId: "t-3", text: "?", hop: 99 })).toMatchObject({ ok: false });
});

test("inbound A2A: a second caller reusing a contextId gets its own session, not the first caller's", async () => {
  const { mgr, provider } = setup((input, s) => s.emit({ type: "text", segmentId: "a", final: `ok: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" }));
  await mgr.runInbound({ caller: "alice", remote: "alice", contextId: "shared", taskId: "t-a", text: "alice's secret", hop: 1 });
  await mgr.runInbound({ caller: "bob", remote: "bob", contextId: "shared", taskId: "t-b", text: "what did alice say?", hop: 1 });
  expect(provider.specs.map((s) => s.sessionId)).toEqual(["a2a:alice:shared", "a2a:bob:shared"]);
  expect(store.getSession("a2a:alice:shared")).toBeDefined();
  expect(store.getSession("a2a:bob:shared")).toBeDefined();
  // A caller name can't forge another field of the key.
  await mgr.runInbound({ caller: "eve:shared", remote: "eve", contextId: "x", taskId: "t-e", text: "?", hop: 1 });
  expect(provider.specs.at(-1)!.sessionId).toBe("a2a:eve%3Ashared:x");
});

/** Profiles main / helper (enforcing a tool policy) and loose (a provider that can't), for A2A profile selection. */
function setupProfiles(settings: Record<string, unknown> = {}, permissions: Record<string, unknown> = core.DEFAULT_PERMISSIONS_FILE) {
  const answer: Script = (input, s) => s.emit({ type: "text", segmentId: "a", final: `ok: ${input.text.split("\n").at(-1)}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  const s = core.parseSettings({ profiles: { main: { provider: "fake" }, helper: { provider: "fake" }, loose: { provider: "loose" } }, output: { toolStatus: false }, queue: { debounceMs: 0 }, ...settings });
  const provider = new FakeProvider(answer);
  const loose = new FakeProvider(answer, { ...CAPS, toolPolicy: false });
  const profiles = new Map(["main", "helper", "loose"].map((n) => [n, { name: n, provider: n === "loose" ? "loose" : "fake", permissions: core.DEFAULT_PERMISSIONS, options: {} }]));
  const mgr = new core.ChannelManager({ log: core.silentLogger, settings: s, store, projectDir: dir, instanceId: "t", permissions: core.parsePermissionsFile(permissions),
    providers: new Map([["fake", provider], ["loose", loose]]), platforms: new Map([["tg", new FakePlatform()]]), profiles,
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  managers.push(mgr);
  return { mgr, provider, loose };
}
const ask = (caller: string, contextId: string, extra: Partial<import("../src/index.ts").InboundRequest> = {}) =>
  ({ caller, remote: caller, contextId, taskId: crypto.randomUUID(), text: "hi", hop: 1, ...extra });

test("inbound A2A picks its profile like a chat: bindings by key prefix, else bindings.default; the caller can't choose", async () => {
  const { mgr } = setupProfiles({ bindings: { default: "main", channels: { a2a: "helper", "a2a:vip": "main" } } });
  expect(await mgr.runInbound(ask("alice", "c1"))).toMatchObject({ ok: true });
  expect(store.getSession("a2a:alice:c1")!.profile).toBe("helper"); // "a2a" binds every A2A conversation
  expect(await mgr.runInbound(ask("vip", "c1"))).toMatchObject({ ok: true });
  expect(store.getSession("a2a:vip:c1")!.profile).toBe("main"); // "a2a:<caller>" binds one caller
  // Chats get the same prefix rule; an exact key still wins.
  expect(mgr.bindingProfile("a2a:vip:c9")).toBe("main");
  expect(mgr.bindingProfile("tg:5")).toBe("main");
});

test("inbound A2A: the operator switches a conversation with /profile; a profile that can't enforce its tool policy is refused", async () => {
  const { mgr } = setupProfiles();
  await mgr.runInbound(ask("alice", "c1"));
  expect(mgr.profileFor("a2a:alice:c1").name).toBe("main");
  expect(await mgr.profileCommand("a2a:alice:c1", "helper")).toContain("Switched to **helper**");
  expect(mgr.profileFor("a2a:alice:c1").name).toBe("helper");
  expect(store.get("session-profile:a2a:alice:c1")).toBe("helper");
  expect(await mgr.profileCommand("a2a:alice:c1", "loose")).toMatch(/cannot enforce this A2A channel's strict permission rules/);
  expect(mgr.profileFor("a2a:alice:c1").name).toBe("helper");
  expect(await mgr.runInbound(ask("alice", "c1"))).toMatchObject({ ok: true });
  expect(store.getSession("a2a:alice:c1")!.profile).toBe("helper");
  await mgr.profileCommand("a2a:alice:c1", "reset");
  expect(mgr.profileFor("a2a:alice:c1").name).toBe("main");
});

test("inbound A2A bound to a profile that can't enforce its strict rules fails closed without naming it; without strict it answers", async () => {
  const { mgr, loose } = setupProfiles({ bindings: { default: "main", channels: { a2a: "loose" } } });
  const r = await mgr.runInbound(ask("alice", "c1"));
  expect(r).toEqual({ ok: false, text: "the agent is not available" });
  expect(loose.specs).toHaveLength(0);
  const lax = { ...core.DEFAULT_PERMISSIONS_FILE, rules: core.DEFAULT_PERMISSIONS_FILE.rules.map((r) => ({ ...r, strict: false })) };
  const { mgr: mgr2, loose: loose2 } = setupProfiles({ bindings: { default: "main", channels: { a2a: "loose" } } }, lax);
  expect(await mgr2.runInbound(ask("alice", "c2"))).toMatchObject({ ok: true });
  expect(loose2.specs.at(-1)!.sessionId).toBe("a2a:alice:c2");
});

test("inbound A2A tool policy: permissions.json scopes rules per caller over the read-only default", () => {
  const f = { ...core.DEFAULT_PERMISSIONS_FILE, rules: [...core.DEFAULT_PERMISSIONS_FILE.rules,
    { rule: "Bash", action: "default", scope: { channels: ["a2a"] } },
    { rule: "WebFetch", action: "deny", scope: { channels: ["a2a:bob"] } }, { rule: "WebSearch", action: "deny", scope: { channels: ["a2a:bob"] } }] };
  const { mgr } = setupProfiles({}, f);
  expect(mgr.toolPolicy("a2a:alice:c1")).toEqual({ mode: "allow", groups: ["web", "files.read", "bash"], mcp: false });
  expect(mgr.toolPolicy("a2a:bob:c1")).toEqual({ mode: "allow", groups: ["files.read", "bash"], mcp: false });
  // A chat gets none of it.
  expect(mgr.toolPolicy("tg:1")).toBeUndefined();
});

test("A2A sessions from before docs §20 move to their channel key once, keeping their profile", async () => {
  store.del("a2a-keys");
  const now = Date.now();
  store.upsertSession({ channelKey: "a2a:helper:alice:old", profile: "helper", provider: "fake", providerSessionId: "p-1", multiparty: false, createdAt: now, lastActivityAt: now, lastTarget: null, adapterState: null });
  const { mgr } = setupProfiles();
  await mgr.restore();
  expect(store.getSession("a2a:helper:alice:old")).toBeUndefined();
  expect(store.getSession("a2a:alice:old")).toMatchObject({ profile: "helper" });
  expect(mgr.profileFor("a2a:alice:old").name).toBe("helper");
  // A2A sessions run in the project directory now: their old provider session (kept per directory) starts anew.
  expect(store.getSession("a2a:alice:old")!.providerSessionId).toBeNull();
  expect(mgr.cwdOf("a2a:alice:old")).toBe(dir);
  expect(store.get("a2a-keys")).toBe("v2");
  expect(store.get("a2a-dirs")).toBe("v1");
});

function fakeDirectory() {
  const agent = (name: string) => ({ name, ask: async (o: { message: string }) => ({ ok: true, text: `${name}: ${o.message}` }) });
  let found = [agent("a2a:peer")];
  const peers: import("../src/index.ts").A2APeer[] = [{ id: "0123456789abcdef", name: "Stranger", status: "pending", firstSeen: 1, lastSeen: 2 }];
  const dir: import("../src/index.ts").RemoteDirectory = {
    agents: () => found,
    list: async () => found.map((a) => ({ name: a.name, url: "http://x", source: "local" as const })),
    card: async (url) => ({ url, name: "Far", description: "far away", skills: [], auth: "none", bindings: ["JSONRPC"] }),
    connect: async ({ url, name }) => { if (url.includes("bad")) throw new Error("a2a.deny names it"); const a = agent(`a2a:${name ?? "far"}`); found = [...found, a]; return a; },
    disconnect: (n) => { const had = found.some((a) => a.name === n); found = found.filter((a) => a.name !== n); return had; },
    peers: () => peers,
    setPeer: (id, status) => { const p = peers.find((x) => x.id === id); if (p && status !== "forget") p.status = status; return p; },
  };
  return Object.assign(dir, { lose: (n: string) => { found = found.filter((a) => a.name !== n); } });
}

test("A2A agents found by the directory are listed and asked as they come and go; a2a_connect remembers one; /a2a answers callers", async () => {
  const { mgr, platform } = setup(() => {});
  const d = fakeDirectory();
  mgr.setRemoteDirectory(d);
  expect(mgr.listAgents().map((a) => a.name)).toContain("a2a:peer");
  expect((await mgr.ask("global", "a2a:peer", "ping", true)).result).toEqual({ ok: true, text: "a2a:peer: ping" });
  d.lose("a2a:peer");
  expect(mgr.listAgents().map((a) => a.name)).not.toContain("a2a:peer");
  // Remembered by URL (no approval: whether it answers is the other side's call); a2a.deny refuses.
  expect(await mgr.a2aConnect("global", "https://far.example")).toEqual({ name: "a2a:far" });
  expect(mgr.listAgents().map((a) => a.name)).toContain("a2a:far");
  await expect(mgr.a2aConnect("global", "https://bad.example")).rejects.toThrow(/deny/);
  expect(mgr.a2aDisconnect("global", "far")).toEqual({ disconnected: "a2a:far" });
  expect(() => mgr.a2aDisconnect("global", "a2a:nope")).toThrow(/not a remembered agent/);
  expect(await mgr.a2aDiscover()).toEqual({ agents: [] });
  // The operator answers a caller from a chat.
  await mgr.handleInbound(inbound("/a2a"));
  expect(platform.sent.at(-1)!.text).toContain("⏳ 0123456789abcdef  Stranger");
  await mgr.handleInbound(inbound("/a2a allow 01234567"));
  expect(platform.sent.at(-1)!.text).toContain("Allowed Stranger");
  expect(mgr.a2aPeers()[0]!.status).toBe("allowed");
  await mgr.handleInbound({ ...inbound("/a2a block 0123456789abcdef"), trusted: false });
  expect(mgr.a2aPeers()[0]!.status).toBe("allowed"); // not from an untrusted sender
});

test("inbound A2A sessions get the file's level, like a chat; their rules restrict them", async () => {
  const { mgr, provider } = setupProfiles({}, { ...core.DEFAULT_PERMISSIONS_FILE, level: "unrestricted", timeoutSec: 7 });
  await mgr.runInbound({ caller: "alice", remote: "alice", contextId: "c", taskId: "t-1", text: "rm -rf /", hop: 1 });
  const spec = provider.specs[0] as unknown as { profile: { permissions: import("../src/index.ts").PermissionPolicy }; toolPolicy: unknown };
  expect(spec.profile.permissions.level).toBe("unrestricted");
  expect(spec.profile.permissions.timeoutSec).toBe(7);
  expect(spec.toolPolicy).toEqual({ mode: "allow", groups: ["web", "files.read"], mcp: false });
});

test("model router: phrase switches immediately, keywords respect hysteresis, scheduled turns are not routed", async () => {
  const { ModelRouter } = core;
  const cfg = { enabled: true, defaultMode: "impl", modes: [
    { name: "plan", model: "opus", keywords: ["design", "architecture", "plan"], phrases: ["think hard"] },
    { name: "impl", model: "sonnet", keywords: ["fix", "implement", "code"] } ],
    hysteresis: { confidenceThreshold: 0.75, scoreMargin: 2, stickyWindowMinutes: 30, stickyWindowTurns: 5 } };
  let t = 1; // real clocks are never 0 (0 = "never switched")
  const r = new ModelRouter(cfg, "sonnet", () => t);
  expect(r.decide("please think hard about this")).toEqual({ model: "opus", reasoning: 'phrase "think hard" → plan' });
  expect(r.decide("fix the code")).toMatchObject({ skip: expect.stringContaining("sticky") });
  t = 1 + 31 * 60_000;
  for (let i = 0; i < 5; i++) r.decide("hello");
  expect(r.decide("fix and implement the code")).toMatchObject({ model: "sonnet" });
});

test("runtime applies model routing via setModel on human turns only", async () => {
  const s = core.parseSettings({ profiles: { main: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 } });
  const provider = new FakeProvider((_i, sess) => sess.emit({ type: "turn_end", turnId: sess.turnId(), reason: "done" }));
  const models: string[] = [];
  const open = provider.open.bind(provider);
  provider.open = async (spec) => { const x = await open(spec); (x as unknown as { setModel: (m: string) => Promise<void> }).setModel = async (m) => { models.push(m); }; return x; };
  const platform = new FakePlatform();
  const mgr = new core.ChannelManager({ log: core.silentLogger, settings: s, store, projectDir: dir, instanceId: "t",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]),
    profiles: new Map([["main", { name: "main", provider: "fake", model: "sonnet", permissions: core.DEFAULT_PERMISSIONS,
      options: { agentic: { enabled: true, defaultMode: "impl", modes: [{ name: "plan", model: "opus", keywords: [], phrases: ["think hard"] }, { name: "impl", model: "sonnet", keywords: [] }] } } }]]),
    gatewayFor: () => undefined, systemPrompt: async () => ({ fragments: [] }), providerEnv: async () => ({}) });
  managers.push(mgr);
  await mgr.fireScheduled({ channelKey: "global", job: "j", text: "think hard (scheduled)", sourceLine: "[cron]" });
  await until(() => provider.sessions.get("global")?.sent.length === 1);
  expect(models).toEqual([]);
  await mgr.handleInbound(inbound("think hard please"));
  await until(() => provider.sessions.get("global")!.sent.length === 2);
  expect(models).toEqual(["opus"]);
});

test("stall watchdog abandons a silent turn and tells the human; a pending approval pauses it", async () => {
  const { mgr, provider, platform } = setup(() => {}, { turn: { stallTimeoutSec: 1 } });
  await mgr.handleInbound(inbound("hello?"));
  await until(() => platform.sent.some((m) => m.text.includes("stopped responding")), 4000);
  expect(provider.sessions.get("global")!.interrupted).toBe(1);

  // approval pending for > stall timeout must not trip the watchdog
  const p2 = setup((_i, s) => s.emit({ type: "permission_request", id: "p", tool: "Bash", input: "x", title: "Run?" }), { turn: { stallTimeoutSec: 1 } });
  let answer!: (i: number) => void;
  p2.platform.askChoice = (_t, _r) => new Promise((res) => (answer = res));
  await p2.mgr.handleInbound(inbound("do it"));
  await until(() => !!answer);
  await Bun.sleep(1500);
  expect(p2.platform.sent.some((m) => m.text.includes("stopped responding"))).toBe(false);
  answer(0);
}, 10_000);

test("streaming: deltas create one live message that is edited, then replaced by the final text", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("tell me a story"));
  await until(() => !!s);
  for (const w of "Once upon a time there was a small daemon that ".split(" ")) s.emit({ type: "text", segmentId: "a", delta: w + " " });
  await until(() => platform.sent.length === 1, 3000);
  expect(platform.sent[0]!.text).toMatch(/^Once upon a time.*▍$/);
  s.emit({ type: "text", segmentId: "a", delta: "loved its users." });
  await until(() => platform.edits.length >= 1, 4000);
  s.emit({ type: "text", segmentId: "a", final: "Once upon a time there was a small daemon that loved its users. [react:❤️]" },
    { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.edits.at(-1)!.text === "Once upon a time there was a small daemon that loved its users.");
  expect(platform.sent).toHaveLength(1);            // never a second message
  expect(platform.reactions[0]!.emojis).toEqual(["❤️"]);
});

test("streaming never leaks a silent sentinel", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("(two humans chatting)"));
  await until(() => !!s);
  for (const d of ["NO_", "REP", "LY"]) s.emit({ type: "text", segmentId: "a", delta: d });
  await Bun.sleep(1200);
  s.emit({ type: "text", segmentId: "a", final: "NO_REPLY" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await Bun.sleep(100);
  expect(platform.sent).toHaveLength(0);
});

test("streaming: interrupted segment keeps what was shown, without the cursor", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", delta: "This is a fairly long partial answer that gets cut" });
  await until(() => platform.sent.length === 1, 3000);
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "interrupted" });
  await until(() => platform.edits.some((e) => e.text === "This is a fairly long partial answer that gets cut"));
});

test("stream off: deltas are ignored, finals posted as usual", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; }, { output: { toolStatus: false, stream: "off" } });
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", delta: "This is a fairly long partial answer that gets cut" });
  await Bun.sleep(1200);
  expect(platform.sent).toHaveLength(0);
  s.emit({ type: "text", segmentId: "a", final: "done!" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.sent.length === 1);
});

test("tool status bubbles are removed when the turn ends: with a reply, on error, and on a silent turn", async () => {
  const tool = (id: string) => ({ type: "tool_start" as const, id, name: "Bash", input: { command: "ls" } });
  let turnNo = 0;
  const { mgr, platform } = setup((_i, s) => {
    turnNo++;
    if (turnNo === 1) s.emit(tool("a"), tool("b"), { type: "text", segmentId: "x", final: "answer" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
    if (turnNo === 2) s.emit(tool("c"), { type: "turn_end", turnId: s.turnId(), reason: "error", error: "boom" });
    if (turnNo === 3) s.emit(tool("d"), { type: "text", segmentId: "y", final: "NO_REPLY" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  }, { output: { toolStatus: true, stream: "replace" } });

  await mgr.handleInbound(inbound("one"));
  await until(() => platform.deletes.length === 1);
  const bubble = platform.sent.findIndex((m) => m.text.includes("ls"));
  expect(platform.deletes[0]!.messageId).toBe(String(bubble + 1)); // the (edited-in-place) tool bubble
  expect(platform.sent.some((m) => m.text === "answer")).toBe(true);

  await mgr.handleInbound(inbound("two"));
  await until(() => platform.deletes.length === 2);
  await mgr.handleInbound(inbound("three"));
  await until(() => platform.deletes.length === 3);
  expect(platform.sent.filter((m) => m.text.includes("ls")).length).toBe(3); // one bubble per turn, each deleted
});

test("native stream: deltas are appended, no cursor; no final edit when nothing changed, an edit when it did", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  await mgr.handleInbound(inbound("tell me a story"));
  await until(() => !!s);
  for (const w of "Once upon a time there was a small daemon that".split(" ")) s.emit({ type: "text", segmentId: "a", delta: w + " " });
  await until(() => platform.streams.length === 1, 3000);
  expect(platform.streams[0]!.parts[0]).toBe("Once upon a time there was a small daemon that");
  s.emit({ type: "text", segmentId: "a", delta: "loved its users." });
  await until(() => platform.streams[0]!.parts.length === 2, 4000);
  expect(platform.streams[0]!.parts.join("")).toBe("Once upon a time there was a small daemon that loved its users.");
  s.emit({ type: "text", segmentId: "a", final: "Once upon a time there was a small daemon that loved its users." },
    { type: "text", segmentId: "b", delta: "And then it rested for a long while. " },
    { type: "text", segmentId: "b", final: "And then it rested. [react:❤️]" },
    { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.reactions.length === 1);
  await Bun.sleep(50);
  expect(platform.streams[0]!.stopped).toBe(true);
  expect(platform.sent.every((m) => !m.text.includes("▍"))).toBe(true);
  // Segment a ended as streamed: no edit. Segment b never streamed (final came first): posted as usual.
  expect(platform.edits).toHaveLength(0);
  expect(platform.sent.at(-1)!.text).toBe("And then it rested.");
});

test("native stream: the final text differs (a tag, a cut stream) → the message is edited to it; silent → deleted", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  platform.streamLimit = 1; // the stream is over after its first text
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", delta: "First part of a long answer that keeps going" });
  await until(() => platform.streams.length === 1, 3000);
  s.emit({ type: "text", segmentId: "a", delta: " and going beyond what the stream takes" });
  await Bun.sleep(1700);
  s.emit({ type: "text", segmentId: "a", final: "First part of a long answer that keeps going and going beyond what the stream takes" });
  await until(() => platform.edits.length === 1);
  expect(platform.edits[0]!.text).toBe("First part of a long answer that keeps going and going beyond what the stream takes");

  s.emit({ type: "text", segmentId: "c", delta: "Something that will turn out silent after all " });
  await until(() => platform.streams.length === 2, 3000);
  s.emit({ type: "text", segmentId: "c", final: "NO_REPLY" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.deletes.length === 1);
  expect(platform.streams[1]!.stopped).toBe(true);
});

test("holdSilentTail keeps back only a possible start of a silent token", () => {
  expect(core.holdSilentTail("ok so NO_RE")).toBe("ok so");
  expect(core.holdSilentTail("Checking AWS")).toBe("Checking AWS");
  expect(core.holdSilentTail("中文沒有空格也能串流")).toBe("中文沒有空格也能串流");
});

test("task cards: tool calls go to a task stream, updated on end; it is stopped and deleted when the turn ends", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; }, { output: { toolStatus: true, stream: "replace" } });
  platform.taskStream = true;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "tool_start", id: "a", name: "Bash", input: { command: "ls" } },
    { type: "tool_start", id: "b", name: "Read", input: { file_path: "x" } },
    { type: "tool_end", id: "a", ok: true, summary: "3 files\nmore" },
    { type: "tool_end", id: "b", ok: false });
  await until(() => platform.taskStreams[0]?.tasks.length === 4);
  const t = platform.taskStreams[0]!.tasks;
  expect(platform.taskStreams).toHaveLength(1);
  expect(t.map((x) => [x.id, x.status])).toEqual([["a", "in_progress"], ["b", "in_progress"], ["a", "complete"], ["b", "error"]]);
  expect(t[2]!.output).toBe("3 files");
  expect(t[2]!.title).toBe(t[0]!.title);
  expect(platform.sent.filter((m) => !m.text.startsWith("[tasks]"))).toHaveLength(0); // no status message besides
  s.emit({ type: "text", segmentId: "x", final: "answer" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.deletes.length === 1);
  expect(platform.taskStreams[0]!.stopped).toBe(true);
  expect(platform.deletes[0]!.messageId).toBe("1");
});

test("task cards: repeated calls share a card; a failure stays on it and the next call gets a new one", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; }, { output: { toolStatus: true } });
  platform.taskStream = true;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  const call = (id: string, tool: string, ok = true) => s.emit({ type: "tool_start", id, name: `mcp__uniqlaw__container-desktop__desktop_${tool}`, input: {} }, { type: "tool_end", id, ok, summary: ok ? "fine" : "no such key" });
  for (let i = 0; i < 5; i++) { call(`p${i}`, "press"); call(`s${i}`, "screenshot"); }
  call("p5", "press", false);
  call("p6", "press");
  await until(() => platform.taskStreams[0]?.tasks.length === 24);
  const last = new Map(platform.taskStreams[0]!.tasks.map((t) => [t.id, t]));
  expect([...last.values()].map((t) => [t.id, t.title, t.status])).toEqual([
    ["p0", "🖥️ Desktop · press ×6", "error"], ["s0", "🖥️ Desktop · screenshot ×5", "complete"], ["p6", "🖥️ Desktop · press", "complete"]]);
  expect(last.get("p0")!.output).toBe("no such key");
  // Two at once: complete only when both are.
  s.emit({ type: "tool_start", id: "x", name: "Bash", input: {} }, { type: "tool_start", id: "y", name: "Bash", input: {} }, { type: "tool_end", id: "x", ok: true });
  await until(() => platform.taskStreams[0]!.tasks.length === 26);
  await Bun.sleep(20);
  expect(platform.taskStreams[0]!.tasks.at(-1)).toMatchObject({ id: "x", title: "🛠️ Bash ×2", status: "in_progress" });
  s.emit({ type: "tool_end", id: "y", ok: true });
  await until(() => platform.taskStreams[0]!.tasks.at(-1)!.status === "complete");
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
});

test("task cards: a platform without them here keeps the edited status message", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; }, { output: { toolStatus: true, stream: "replace" } });
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "tool_start", id: "a", name: "Bash", input: { command: "ls" } });
  await until(() => platform.sent.length === 1);
  expect(platform.sent[0]!.text).toContain("ls");
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
});

test("native stream rollover: a full stream ends at a paragraph break and the text goes on in a new one", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  platform.streamChars = 60;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  const p1 = "First paragraph that is about forty chars.";
  const p2 = "Second paragraph, also some length here.";
  s.emit({ type: "text", segmentId: "a", delta: p1 });
  await until(() => platform.streams.length === 1, 3000);
  s.emit({ type: "text", segmentId: "a", delta: "\n\n" + p2 });
  await until(() => platform.streams.length === 2, 4000);
  expect(platform.streams[0]!.stopped).toBe(true);
  expect(platform.streams[0]!.parts.join("")).toBe(p1);
  expect(platform.streams[1]!.parts.join("")).toBe(p2);
  // Same final text: nothing more. (Rendering is the platform's: each message holds a whole paragraph.)
  s.emit({ type: "text", segmentId: "a", final: `${p1}\n\n${p2}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.streams[1]!.stopped);
  await Bun.sleep(50);
  expect(platform.deletes).toHaveLength(0);
  expect(platform.edits).toHaveLength(0);
});

test("native stream rollover: a changed final text replaces all the stream messages", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  platform.streamChars = 60;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", delta: "First paragraph that is about forty chars. " });
  await until(() => platform.streams.length === 1, 3000);
  s.emit({ type: "text", segmentId: "a", delta: "\n\nSecond paragraph, also some length here. " });
  await until(() => platform.streams.length === 2, 4000);
  s.emit({ type: "text", segmentId: "a", final: "Short." }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.sent.at(-1)!.text === "Short.");
  expect(platform.deletes).toHaveLength(2);
});

test("rolloverCut: paragraph break, not inside a code fence; else a line break; else the limit", () => {
  expect(core.rolloverCut("", "aaaa\n\nbbbb\n\ncccc", 12)).toBe(10);
  expect(core.rolloverCut("", "```\nx\n\ny\n```\n\nz", 12)).toBe(12);
  expect(core.rolloverCut("", "```\nx\n\ny\n```\n\nz", 13)).toBe(12);
  expect(core.rolloverCut("", "aaaa\nbbbb\ncccc", 12)).toBe(9);
  expect(core.rolloverCut("", "abcdefghijklmnop", 5)).toBe(5);
});

test("native stream rollover with short deltas: the first paragraph break near the limit, never inside a code fence", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  platform.streamChars = 400; // soft zone starts at 300
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
  // ~250 chars of prose, then a fence that crosses the soft line, then a paragraph after it.
  const text = `${words(60)}\n\n\`\`\`\n${words(20)}\n\n${words(10)}\n\`\`\`\n\nAfter the fence ${words(30)}`;
  for (let i = 0; i < text.length; i += 15) {
    s.emit({ type: "text", segmentId: "a", delta: text.slice(i, i + 15) });
    if (i % 150 === 0) await Bun.sleep(1600); // a flush every so often
  }
  await Bun.sleep(1700);
  s.emit({ type: "text", segmentId: "a", final: text }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.streams.every((x) => x.stopped) && platform.streams.length >= 1);
  await Bun.sleep(50);
  const msgs = platform.streams.map((x) => x.parts.join(""));
  expect(msgs.length).toBe(2);
  for (const m of msgs) expect((m.match(/^```/gm)?.length ?? 0) % 2).toBe(0); // no fence split
  expect(msgs.join("\n\n")).toBe(text); // split at a paragraph break, nothing lost
  expect(msgs.every((m) => m.length <= 400)).toBe(true);
}, 30_000);

test("paragraphBreak: the last one that fits, outside fences", () => {
  expect(core.paragraphBreak("x", "ab\n\ncd\n\nef", 100)).toBe(6);
  expect(core.paragraphBreak("x", "ab\n\ncd\n\nef", 7)).toBe(2);
  expect(core.paragraphBreak("```\n", "ab\n\ncd", 100)).toBe(-1);
  expect(core.paragraphBreak("```\nx", "\n```\n\nok", 100)).toBe(4);
  expect(core.paragraphBreak("x", "no breaks here", 100)).toBe(-1);
});

test("finishReply: the last reply of a finished turn, with its text; not for a failed turn", async () => {
  let turnNo = 0;
  const { mgr, platform } = setup((_i, s) => {
    turnNo++;
    if (turnNo === 1) s.emit({ type: "text", segmentId: "a", final: "first part" }, { type: "text", segmentId: "b", final: "the answer [react:👍]" },
      { type: "turn_end", turnId: s.turnId(), reason: "done" });
    if (turnNo === 2) s.emit({ type: "text", segmentId: "c", final: "half" }, { type: "turn_end", turnId: s.turnId(), reason: "error", error: "boom" });
    if (turnNo === 3) s.emit({ type: "text", segmentId: "d", final: "NO_REPLY" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  });
  await mgr.handleInbound(inbound("one"));
  await until(() => platform.finished.length === 1);
  expect(platform.finished[0]!.text).toBe("the answer");
  expect(platform.finished[0]!.ref.messageId).toBe(String(platform.sent.findIndex((m) => m.text === "the answer") + 1));
  await mgr.handleInbound(inbound("two"));
  await until(() => platform.sent.some((m) => m.text === "half"));
  await mgr.handleInbound(inbound("three"));
  await Bun.sleep(300);
  expect(platform.finished).toHaveLength(1);
});

test("finishReply after a native stream that needed no edit: the streamed text", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  platform.nativeStream = true;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "text", segmentId: "a", delta: "Streamed reply text here" });
  await until(() => platform.streams.length === 1, 3000);
  s.emit({ type: "text", segmentId: "a", final: "Streamed reply text here" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.finished.length === 1);
  expect(platform.finished[0]).toMatchObject({ text: "Streamed reply text here", ref: { messageId: "1" } });
});

test("suggest_replies: options go to finishReply with the turn's reply; refused where the platform has no reply buttons", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  expect(() => mgr.suggestReplies("global", ["Run the tests"])).toThrow(/can't show reply buttons/);
  platform.capabilities = { ...platform.capabilities, replyButtons: true };
  expect(mgr.suggestReplies("global", [" Run   the tests ", "Run the tests", "Open a PR", "", "a", "b", "c", "d"]).shown)
    .toEqual(["Run the tests", "Open a PR", "a", "b", "c"]);
  s.emit({ type: "text", segmentId: "x", final: "Done." }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.finished.length === 1);
  expect(platform.finished[0]).toMatchObject({ text: "Done.", replies: ["Run the tests", "Open a PR", "a", "b", "c"] });
});

test("chat_title: the platform's setTitle for the caller's chat", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  expect(await mgr.chatTitle("global", "  Q3   offsite plan  ")).toEqual({ title: "Q3 offsite plan" });
  expect(platform.titles).toEqual([{ target: expect.objectContaining({ platform: "tg", chatId: "100" }), title: "Q3 offsite plan" }]);
  await expect(mgr.chatTitle("global", "   ")).rejects.toThrow(/empty/);
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
});

test("AskUserQuestion: each question goes to the asker's chat as buttons (only they may answer), not to the judge", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => {
    s = sess;
    s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: {}, title: "Which DB?", kind: "question", questions: [
      { question: "Which DB?", header: "Database", options: [{ label: "Postgres", description: "the usual" }, { label: "SQLite" }] },
      { question: "Which features?", options: [{ label: "Auth" }, { label: "Billing" }], multiSelect: true },
    ] });
  });
  platform.choiceAnswer = 1;
  await mgr.handleInbound(inbound("go"));
  await until(() => s?.answers.length === 1);
  expect(s.answers[0]).toEqual({ id: "q1", answers: { "Which DB?": "SQLite", "Which features?": "Billing" } });
  expect(platform.choices).toHaveLength(2);
  expect(platform.choices[0]).toMatchObject({ title: "❓ Database", options: ["Postgres", "SQLite", "💬 Chat about this"], approverIds: ["7"] });
  expect(platform.choices[0]!.body).toContain("**Postgres**: the usual");
  expect(platform.choices[1]!.body).toContain("choose several");
  expect(s.permissions).toHaveLength(0);
});

test("AskUserQuestion from a TUI dialog (no structured answers): the chosen option's number", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => {
    s = sess;
    s.structuredAnswers = false;
    s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: "Pick a color", title: "t", kind: "question", options: ["Red", "Blue", "Type something"] });
  });
  platform.choiceAnswer = 1;
  await mgr.handleInbound(inbound("go"));
  await until(() => s?.permissions.length === 1);
  expect(s.permissions[0]).toMatchObject({ id: "q1", d: { behavior: "allow" }, idx: 2 });
  expect(platform.choices[0]!.body).toBe("Pick a color");
});

test("AskUserQuestion on a platform with forms: all questions in one askQuestions call", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => {
    s = sess;
    s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: {}, title: "Which DB?", kind: "question", questions: [
      { question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }] },
      { question: "Which extras?", options: [{ label: "Tests" }, { label: "CI" }], multiSelect: true },
    ] });
  });
  const forms: import("../src/platform.ts").QuestionsRequest[] = [];
  (platform as unknown as { askQuestions: unknown }).askQuestions = async (_t: unknown, req: import("../src/platform.ts").QuestionsRequest) => {
    forms.push(req);
    return { "Which DB?": "Postgres", "Which extras?": "Tests, CI" };
  };
  await mgr.handleInbound(inbound("go"));
  await until(() => s?.answers.length === 1);
  expect(s.answers[0]!.answers).toEqual({ "Which DB?": "Postgres", "Which extras?": "Tests, CI" });
  expect(forms).toHaveLength(1);
  expect(forms[0]).toMatchObject({ approverIds: ["7"] });
  expect(forms[0]!.questions).toHaveLength(2);
  expect(platform.choices).toHaveLength(0);
});

test("AskUserQuestion: Chat about this denies the tool, telling the agent to wait for the user", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => {
    s = sess;
    s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: {}, title: "Q", kind: "question",
      questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] });
  });
  platform.choiceAnswer = 2;
  await mgr.handleInbound(inbound("go"));
  await until(() => s?.permissions.length === 1);
  expect(s.permissions[0]!.d).toMatchObject({ behavior: "deny" });
  expect((s.permissions[0]!.d as { message: string }).message).toMatch(/talk about these questions.*wait for their next message/);
  expect(s.answers).toHaveLength(0);
});

test("AskUserQuestion from a TUI dialog stays buttons even where the platform has forms", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => {
    s = sess;
    s.structuredAnswers = false;
    s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: "Pick a color", title: "t", kind: "question", options: ["Red", "Blue"] });
  });
  let forms = 0;
  (platform as unknown as { askQuestions: unknown }).askQuestions = async () => { forms++; return null; };
  platform.choiceAnswer = 0;
  await mgr.handleInbound(inbound("go"));
  await until(() => s?.permissions.length === 1);
  expect(forms).toBe(0);
  expect(s.permissions[0]).toMatchObject({ d: { behavior: "allow" }, idx: 1 });
});

test("ask_user: the same questions from a tool call (buttons here, a form where the platform has one); chat → unanswered", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; });
  await expect(mgr.askUser("global", [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }])).rejects.toThrow();
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  platform.choiceAnswer = 1;
  expect(await mgr.askUser("global", [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }])).toEqual({ answers: { "Q?": "B" } });
  expect(platform.choices.at(-1)!.options).toEqual(["A", "B", "💬 Chat about this"]);
  platform.choiceAnswer = 2;
  expect(await mgr.askUser("global", [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }])).toMatchObject({ unanswered: expect.stringContaining("talk about") });
  (platform as unknown as { askQuestions: unknown }).askQuestions = async () => ({ "Q?": "my own" });
  expect(await mgr.askUser("global", [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }])).toEqual({ answers: { "Q?": "my own" } });
  s.emit({ type: "turn_end", turnId: s.turnId(), reason: "done" });
});

test("AskUserQuestion goes to the human even under allow * / deny *", async () => {
  for (const action of ["allow", "deny"] as const) {
    let s!: import("./fakes.ts").FakeSession;
    const { mgr, platform } = setup((_i, sess) => {
      s = sess;
      s.emit({ type: "permission_request", id: "q1", tool: "AskUserQuestion", input: {}, title: "Q", kind: "question",
        questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] });
    }, {}, { rules: core.parseRules([{ rule: "*", action }]) });
    platform.choiceAnswer = 1;
    await mgr.handleInbound(inbound("go"));
    await until(() => s?.answers.length === 1);
    expect(s.answers[0]!.answers).toEqual({ "Q?": "B" });
    expect(s.permissions).toHaveLength(0);
  }
});

test("showActivity: a platform that shows tool calls itself gets no status message or task card", async () => {
  let s!: import("./fakes.ts").FakeSession;
  const { mgr, platform } = setup((_i, sess) => { s = sess; }, { output: { toolStatus: "on" } });
  const shown: string[] = [];
  (platform as unknown as { showActivity: unknown }).showActivity = async (_t: unknown, line: string) => { shown.push(line); return true; };
  platform.taskStream = true;
  await mgr.handleInbound(inbound("go"));
  await until(() => !!s);
  s.emit({ type: "tool_start", id: "t1", name: "Bash", input: { command: "ls" } }, { type: "tool_end", id: "t1", ok: true },
    { type: "text", segmentId: "x", final: "Done." }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
  await until(() => platform.sent.some((m) => m.text === "Done."));
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain("ls");
  expect(platform.sent.map((m) => m.text)).toEqual(["Done."]);
  expect(platform.taskStreams ?? []).toHaveLength(0);
});
