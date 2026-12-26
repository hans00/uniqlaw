// A worker's own background turns (its agenda / heartbeat wake, a cron job on it, waking by itself) end with output
// that reaches no chat: workers have none. It goes to the worker's owner (the session that called worker_start) as
// a new message, like an async agent_ask result. Was: it stayed in the worker's transcript.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, ChannelManager, StateStore, parseSettings, silentLogger, workerSessionPrompt, type Profile } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

let dir: string;
let store: StateStore;
let mgr: ChannelManager | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-wbg-")));
  mkdirSync(join(dir, "repo"));
  store = new StateStore(join(dir, "state.db"));
});
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const script: Script = (input, s) => {
  const text = input.text.includes("check validation") ? "validation: 98% pass, 2 flaky"
    : input.text.includes("nothing new") ? "NO_REPLY"
    : input.text.includes("from session") ? "done: fixed the bug"
    : "ok";
  s.emit({ type: "text", segmentId: "a", final: text }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
};

function setup() {
  const settings = parseSettings({ profiles: { main: { provider: "fake" }, coder: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 } });
  const provider = new FakeProvider(script, CAPS);
  const platform = new FakePlatform();
  const prof = (name: string): Profile => ({ name, provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} });
  mgr = new ChannelManager({
    log: silentLogger, settings, store, projectDir: dir, instanceId: "test",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]),
    profiles: new Map([["main", prof("main")], ["coder", prof("coder")]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
  });
  return { mgr, provider, platform };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); }
};
const asSession = (key: string) => store.upsertSession({ channelKey: key, profile: "main", provider: "fake", providerSessionId: null, multiparty: false, createdAt: 0, lastActivityAt: 0, lastTarget: null, adapterState: null });
/** Inputs a session received that carry a worker's output. */
const outputs = (provider: FakeProvider, key: string) =>
  (provider.sessions.get(key)?.sent ?? []).filter((i) => i.text.includes("Output of your worker"));

test("a worker's agenda wake output goes to its owner as a new message", async () => {
  const { mgr, provider, platform } = setup();
  asSession("tg:5");
  await mgr.startWorker("tg:5", { name: "jev", profile: "coder", cwd: "repo" });
  await mgr.fireScheduled({ channelKey: "worker:jev", job: "agenda", text: "check validation", raw: true, sourceLine: "[agenda]" });
  await until(() => outputs(provider, "tg:5").length === 1);
  const [got] = outputs(provider, "tg:5");
  expect(got!.text).toContain("[Output of your worker worker:jev from its own turn (agenda wake), not an answer to an agent_ask]");
  expect(got!.text).toContain("validation: 98% pass, 2 flaky");
  await Bun.sleep(50);
  expect(platform.sent.filter((m) => m.text.includes("validation"))).toEqual([]); // not to the operators as well
});

test("a silent or empty background turn sends nothing", async () => {
  const { mgr, provider } = setup();
  asSession("tg:5");
  await mgr.startWorker("tg:5", { name: "jev", profile: "coder", cwd: "repo" });
  await mgr.fireScheduled({ channelKey: "worker:jev", job: "heartbeat", text: "nothing new", raw: true, sourceLine: "[heartbeat]" });
  await until(() => (provider.sessions.get("worker:jev")?.sent.length ?? 0) === 1);
  await Bun.sleep(100);
  expect(outputs(provider, "tg:5")).toEqual([]);
});

test("an answer to the owner's agent_ask is not delivered twice", async () => {
  const { mgr, provider } = setup();
  asSession("tg:5");
  const r = await mgr.startWorker("tg:5", { name: "jev", profile: "coder", cwd: "repo", task: "fix it", wait: true });
  expect(r.result).toEqual({ ok: true, text: "done: fixed the bug" });
  await Bun.sleep(100);
  expect(outputs(provider, "tg:5")).toEqual([]);
});

test("owner gone: the output goes to the operators' chat", async () => {
  const { mgr, provider, platform } = setup();
  await mgr.startWorker("api", { name: "jev", profile: "coder", cwd: "repo" }); // an API caller is no session
  await mgr.fireScheduled({ channelKey: "worker:jev", job: "agenda", text: "check validation", raw: true, sourceLine: "[agenda]" });
  await until(() => platform.sent.some((m) => m.text.includes("validation: 98%")));
  const msg = platform.sent.find((m) => m.text.includes("validation: 98%"))!;
  expect(msg.text).toContain("worker:jev");
  expect(msg.text).toContain("its owner api is gone");
  expect(provider.sessions.has("api")).toBe(false);
});

// The case that was reported: a worker answers its task with "in progress" (the task is completed with that), and
// when its background work comes back it goes on in turns of its own.
const wakes = (provider: FakeProvider, key: string, text: string) => provider.sessions.get(key)!.emit(
  { type: "unsolicited_turn", source: "background" }, { type: "turn_start", turnId: "bg" },
  { type: "text", segmentId: "b", final: text }, { type: "turn_end", turnId: "bg", reason: "done" });

test("after its task is answered, what a worker says in later turns of its own reaches the owner, a turn at a time", async () => {
  const { mgr, provider } = setup();
  asSession("tg:5");
  const r = await mgr.startWorker("tg:5", { name: "jev", profile: "coder", cwd: "repo", task: "fix it", wait: true });
  expect(r.result).toEqual({ ok: true, text: "done: fixed the bug" });
  expect(mgr.taskStatus(r.taskId!)?.state).toBe("completed");
  wakes(provider, "worker:jev", "the PR is open and CI is green");
  await until(() => outputs(provider, "tg:5").length === 1);
  expect(outputs(provider, "tg:5")[0]!.text).toContain("[Output of your worker worker:jev from its own turn (woke by itself), not an answer to an agent_ask]");
  expect(outputs(provider, "tg:5")[0]!.text).toContain("the PR is open and CI is green");
  // A turn with nothing to tell sends nothing; the next one with an answer is one more message.
  wakes(provider, "worker:jev", "NO_REPLY");
  await Bun.sleep(100);
  expect(outputs(provider, "tg:5").length).toBe(1);
  wakes(provider, "worker:jev", "review comments are resolved");
  await until(() => outputs(provider, "tg:5").length === 2);
  expect(outputs(provider, "tg:5")[1]!.text).toContain("review comments are resolved");
});

test("a worker reaches the session that started it as \"owner\": agent_ask, agents_list, notify", async () => {
  const { mgr, provider, platform } = setup();
  asSession("tg:5");
  await mgr.startWorker("tg:5", { name: "jev", profile: "coder", cwd: "repo" });
  const r = await mgr.ask("worker:jev", "owner", "which branch?", true);
  expect(r.result).toEqual({ ok: true, text: "done: fixed the bug" }); // the owner's answer (the script's reply to any ask)
  expect(provider.sessions.get("tg:5")!.sent.at(-1)!.text).toContain("[Agent message from session worker:jev");
  expect(provider.sessions.get("tg:5")!.sent.at(-1)!.text).toContain("which branch?");
  expect(mgr.agentsFor("worker:jev")[0]).toMatchObject({ name: "owner", kind: "owner", is: "tg:5" });
  expect(mgr.agentsFor("worker:jev").some((a) => a.name === "worker:jev")).toBe(false);
  // notify: the owner's chat, when it has one.
  await mgr.notify("worker:jev", "owner", "tests pass");
  expect(platform.sent.at(-1)).toMatchObject({ target: { chatId: "5" }, text: "tests pass" });
  // Only a worker has an owner; a worker that is called "owner" is still reached by its full name.
  await expect(mgr.ask("tg:5", "owner", "hello", true)).rejects.toThrow(/unknown agent "owner"/);
  expect(mgr.agentsFor("tg:5").some((a) => a.name === "owner")).toBe(false);
  await mgr.startWorker("worker:jev", { name: "owner", profile: "coder", cwd: "repo" });
  expect((await mgr.ask("worker:jev", "worker:owner", "you there?", true)).result?.ok).toBe(true);
  expect(provider.sessions.get("worker:owner")!.sent.at(-1)!.text).toContain("you there?");
  // The worker's worker: its owner is the worker that started it.
  expect(mgr.agentsFor("worker:owner")[0]).toMatchObject({ name: "owner", is: "worker:jev" });
  await expect(mgr.notify("worker:owner", "owner", "x")).rejects.toThrow(/without a chat/);
});

test("a worker nobody can be reached for says so (started from the API)", async () => {
  const { mgr } = setup();
  await mgr.startWorker("api", { name: "jev", profile: "coder", cwd: "repo" });
  await expect(mgr.ask("worker:jev", "owner", "hello", true)).rejects.toThrow(/no owner to reach: "api" started you and is no agent session/);
  expect(mgr.agentsFor("worker:jev").some((a) => a.name === "owner")).toBe(false);
});

test("the worker's prompt says how its later turns and questions reach the owner", () => {
  const local = workerSessionPrompt("worker:jev", "/repo", "tg:5");
  expect(local).toContain("the agent session `tg:5` (your owner)");
  expect(local).toContain("delivered to your owner as a new message by itself");
  expect(local).toContain('`agent_ask` with `to: "owner"`');
  // On a computer the owner is a session of the main daemon; the link's name (uplink:<id>) is not shown as one.
  const remote = workerSessionPrompt("worker:jev", "/repo", "uplink:1hw3z5", { ownerOnMain: true });
  expect(remote).not.toContain("uplink");
  expect(remote).toContain("an agent session of the main daemon that started you (your owner)");
  expect(remote).toContain("`main:<name>`");
});
