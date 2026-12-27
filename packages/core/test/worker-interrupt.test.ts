// agent_ask / worker_start with `interrupt` (docs §8.6): a chat's session cuts off the running turn of a worker it
// started, with a message that the worker does next. Nothing that was waiting is lost, and nobody else may do it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, ChannelManager, StateStore, parseSettings, silentLogger, type Profile, type ProviderCapabilities } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

let dir: string;
let store: StateStore;
let managers: ChannelManager[] = [];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-int-")));
  mkdirSync(join(dir, "repo"));
  store = new StateStore(join(dir, "state.db"));
});
afterEach(async () => {
  for (const m of managers) await m.stop();
  managers = [];
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// The last line of the message decides: "hang <x>" says "partial <x>" and stays in the turn (until interrupted, or
// the test ends it); "perm <x>" asks a permission and stays; anything else is answered at once.
const script: Script = (input, s) => {
  const line = input.text.split("\n").at(-1) ?? "";
  if (line.startsWith("hang ")) { s.emit({ type: "text", segmentId: "a", final: `partial ${line.slice(5)}` }); return; }
  if (line.startsWith("stream ")) { for (const d of ["writing ", line.slice(7), " now"]) s.emit({ type: "text", segmentId: "a", delta: d }); return; }
  if (line.startsWith("perm ")) { s.emit({ type: "permission_request", id: `p-${s.turnId()}`, tool: "Bash", input: { command: "rm -rf build" }, title: "Run a command" }); return; }
  s.emit({ type: "text", segmentId: "a", final: `did ${line}` }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
};

function setup(caps: ProviderCapabilities = CAPS, settings: Record<string, unknown> = {}) {
  const s = parseSettings({ profiles: { main: { provider: "fake" }, coder: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 }, ...settings });
  const provider = new FakeProvider(script, caps);
  const platform = new FakePlatform();
  const prof = (name: string): Profile => ({ name, provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} });
  const mgr = new ChannelManager({
    log: silentLogger, settings: s, store, projectDir: dir, instanceId: "test",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", platform]]),
    profiles: new Map([["main", prof("main")], ["coder", prof("coder")]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
  });
  managers.push(mgr);
  return { mgr, provider, platform };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); }
};
const dm = (chatId: string, text: string) => ({ platform: "tg", channelKey: `tg:${chatId}`, replyTarget: { platform: "tg", chatId }, ref: { platform: "tg", chatId, messageId: "m" },
  sender: { id: chatId, name: "u" + chatId }, trusted: true, multiparty: false, text, attachments: [], receivedAt: Date.now() });
const state = (mgr: ChannelManager, taskId: string) => mgr.taskStatus(taskId)!;

/** A chat (tg:100) with a worker of its own in a turn that does not end by itself. */
async function busyWorker(x: ReturnType<typeof setup>, first = "hang A") {
  await x.mgr.handleInbound(dm("100", "hi"));
  const a = await x.mgr.startWorker("tg:100", { name: "w", profile: "coder", cwd: "repo", task: first });
  await until(() => x.provider.sessions.get("worker:w")?.sent.length === 1);
  return { a: a.taskId!, w: x.provider.sessions.get("worker:w")! };
}

test("the owner's interrupt cuts the running turn off, runs next as a turn of its own, and keeps what was waiting for the turn after", async () => {
  const x = setup();
  const { mgr } = x;
  const { a, w } = await busyWorker(x);
  // Two messages already wait behind the running turn (one from somebody else).
  const b = await mgr.ask("tg:100", "worker:w", "task B", false);
  const b2 = await mgr.ask("global", "worker:w", "task B2", false);
  expect(mgr.runtimes.get("worker:w")!.queueLength).toBe(2);

  const c = await mgr.ask("tg:100", "worker:w", "task C", false, "ask", { interrupt: true });
  expect(w.interrupted).toBe(1);
  expect(c.interrupt).toContain("interrupted worker:w's running turn");
  expect(c.interrupt).toContain("what its tools had already done stays");

  // The asker of the turn that was cut off is told who did it, with the output up to then.
  await until(() => state(mgr, a).state === "failed");
  expect(state(mgr, a).result).toContain("Interrupted by tg:100 with new instructions");
  expect(state(mgr, a).result).toContain("partial A");

  // The interrupting message is the next turn, alone; the two that waited are the turn after it, in their order.
  await until(() => state(mgr, b.taskId).state === "completed" && state(mgr, b2.taskId).state === "completed");
  expect(w.sent.length).toBe(3);
  expect(w.sent[1]!.text).toContain("task C");
  expect(w.sent[1]!.text).toContain("interrupted the turn you were in");
  expect(w.sent[1]!.text).not.toContain("task B");
  expect(w.sent[2]!.text).toContain("Queued #1");
  expect(w.sent[2]!.text.indexOf("task B")).toBeLessThan(w.sent[2]!.text.indexOf("task B2"));
  expect(w.sent[2]!.text).not.toContain("task C");
  expect(state(mgr, c.taskId)).toMatchObject({ state: "completed", result: "did task C" });
});

test("a blocking interrupt returns the new task's answer, and worker_start takes the option too", async () => {
  const x = setup();
  const { mgr } = x;
  const { a, w } = await busyWorker(x);
  const r = await mgr.startWorker("tg:100", { name: "w", task: "task C", wait: true, interrupt: true });
  expect(r.result).toEqual({ ok: true, text: "did task C" });
  expect(r.interrupt).toContain("interrupted worker:w's running turn");
  expect(w.interrupted).toBe(1);
  expect(state(mgr, a).result).toContain("Interrupted by tg:100");
  // A worker that is in no turn: nothing to interrupt, and the answer says so.
  const idle = await mgr.ask("tg:100", "worker:w", "task D", true, "ask", { interrupt: true });
  expect(idle.result).toEqual({ ok: true, text: "did task D" });
  expect(idle.interrupt).toContain("was not in a turn");
  expect(w.interrupted).toBe(1);
  await expect(mgr.startWorker("tg:100", { name: "w", interrupt: true })).rejects.toThrow("interrupt needs a task");
});

test("anybody but the chat that started the worker is refused, and nothing is queued or interrupted", async () => {
  const x = setup();
  const { mgr } = x;
  const { a, w } = await busyWorker(x);
  await mgr.handleInbound(dm("200", "hi"));
  // A worker of the worker's own (a session that is no chat), kept busy too.
  await mgr.startWorker("worker:w2", { name: "sub", profile: "coder", cwd: "repo", task: "hang S" });
  await until(() => x.provider.sessions.get("worker:sub")?.sent.length === 1);
  const rt = mgr.runtimes.get("worker:w")!;
  const refused = async (p: Promise<unknown>, why: string) => {
    await expect(p).rejects.toThrow("interrupt refused");
    await expect(p).rejects.toThrow(why);
  };
  // Another chat (a peer): not its worker.
  await refused(mgr.ask("tg:200", "worker:w", "stop that", false, "ask", { interrupt: true }), "worker:w is not yours (\"tg:100\" started it)");
  await refused(mgr.startWorker("tg:200", { name: "w", task: "stop that", interrupt: true }), "is not yours");
  // A scheduled job, the CLI, an A2A session: no chat's session.
  for (const from of ["cron:nightly", "cli", "global", "a2a:peer:ctx"]) await refused(mgr.ask(from, "worker:w", "stop that", false, "ask", { interrupt: true }), "is not a chat's session");
  // A worker: not its owner, not a worker it started itself.
  await refused(mgr.ask("worker:w", "owner", "stop that", false, "ask", { interrupt: true }), "a worker can't interrupt its owner");
  await refused(mgr.ask("worker:w2", "worker:sub", "stop that", false, "ask", { interrupt: true }), "\"worker:w2\" is not a chat's session");
  // The owner, but the target is a chat (a peer), not a worker.
  await refused(mgr.ask("tg:100", "tg:200", "stop that", false, "ask", { interrupt: true }), "\"tg:200\" is not a worker");
  // What a computer's link sets is no way round it on a daemon whose workers are its own.
  await refused(mgr.ask("tg:200", "worker:w", "stop that", false, "ask", { interrupt: true, interruptBy: "tg:100" }), "is not that main daemon's worker");
  expect(w.interrupted).toBe(0);
  expect(x.provider.sessions.get("worker:sub")!.interrupted).toBe(0);
  expect(rt.queueLength).toBe(0);
  expect(rt.state).toBe("running");
  expect(state(mgr, a).state).toBe("working");
});

test("an agent that can't be interrupted: the answer says it was queued instead, and it still runs before what waited", async () => {
  const x = setup({ ...CAPS, interrupt: false });
  const { mgr } = x;
  const { a, w } = await busyWorker(x);
  const b = await mgr.ask("tg:100", "worker:w", "task B", false);
  const c = await mgr.ask("tg:100", "worker:w", "task C", false, "ask", { interrupt: true });
  expect(c.interrupt).toContain("NOT interrupted (its agent (fake) can't be interrupted)");
  expect(c.interrupt).toContain("queued instead");
  expect(w.interrupted).toBe(0);
  expect(state(mgr, a).state).toBe("working");
  // The running turn ends by itself: its asker gets its own answer, not an interruption.
  w.emit({ type: "text", segmentId: "b", final: "finished A" }, { type: "turn_end", turnId: w.turnId(), reason: "done" });
  await until(() => state(mgr, b.taskId).state === "completed");
  expect(state(mgr, a)).toMatchObject({ state: "completed" });
  expect(state(mgr, a).result).toContain("finished A");
  expect(w.sent[1]!.text).toContain("task C");
  expect(w.sent[1]!.text).not.toContain("interrupted the turn");
  expect(w.sent[2]!.text).toContain("task B");
});

test("a permission prompt of the turn that is cut off is withdrawn at once", async () => {
  const x = setup();
  const { mgr, platform } = x;
  platform.holdChoices = true;
  const { a, w } = await busyWorker(x, "perm A");
  await until(() => platform.choices.length === 1);
  const asked = platform.choices[0]!;
  expect(asked.signal?.aborted).toBe(false);
  const c = await mgr.ask("tg:100", "worker:w", "task C", true, "ask", { interrupt: true });
  expect(asked.signal?.aborted).toBe(true);
  expect(w.permissions).toEqual([]); // nothing is answered for a request that is gone
  expect(c.result).toEqual({ ok: true, text: "did task C" });
  expect(state(mgr, a).result).toContain("It had produced no output yet.");
  expect(platform.choices.length).toBe(1);
});

test("while UniQlaw drains for a restart nothing is interrupted: the message waits like any other", async () => {
  const x = setup();
  const { mgr } = x;
  const { a, w } = await busyWorker(x);
  mgr.beginDrain();
  const c = await mgr.ask("tg:100", "worker:w", "task C", false, "ask", { interrupt: true });
  expect(c.interrupt).toContain("NOT interrupted (UniQlaw is restarting");
  expect(w.interrupted).toBe(0);
  expect(state(mgr, a).state).toBe("working");
});

test("held over a restart, the interrupting message is still first and a turn of its own", async () => {
  const x = setup();
  const { mgr } = x;
  const { w } = await busyWorker(x);
  mgr.beginDrain();
  // An ordinary message is held first, then the interrupting one.
  const b = await mgr.ask("tg:100", "worker:w", "task B", false);
  const c = await mgr.ask("tg:100", "worker:w", "task C", false, "ask", { interrupt: true });
  expect(c.interrupt).toContain("before what else waits");
  expect(mgr.runtimes.get("worker:w")!.queueLength).toBe(0);
  // "After the restart": both are replayed, C first although it was held last.
  await mgr.endDrain();
  w.emit({ type: "turn_end", turnId: w.turnId(), reason: "done" });
  await until(() => state(mgr, b.taskId).state === "completed" && state(mgr, c.taskId).state === "completed");
  expect(w.sent.length).toBe(3);
  expect(w.sent[1]!.text).toContain("task C");
  expect(w.sent[1]!.text).not.toContain("task B");
  expect(w.sent[2]!.text).toContain("task B");
  expect(w.interrupted).toBe(0);
});

test("the output up to the interrupt includes text that streamed without a final, though a worker's turn streams to no chat", async () => {
  const x = setup();
  const { mgr } = x;
  const { a } = await busyWorker(x, "stream the report");
  await Bun.sleep(20);
  await mgr.ask("tg:100", "worker:w", "task C", true, "ask", { interrupt: true });
  expect(state(mgr, a).result).toContain("Its output up to then:\n\nwriting the report now");
});

test("a full queue: refused instead of pushing a waiting message out", async () => {
  const x = setup(CAPS, { queue: { debounceMs: 0, cap: 2 } });
  const { mgr } = x;
  const { w } = await busyWorker(x);
  await mgr.ask("tg:100", "worker:w", "task B", false);
  await mgr.ask("tg:100", "worker:w", "task B2", false);
  await expect(mgr.ask("tg:100", "worker:w", "task C", false, "ask", { interrupt: true })).rejects.toThrow("already has 2 messages waiting");
  expect(w.interrupted).toBe(0);
  expect(mgr.runtimes.get("worker:w")!.queueLength).toBe(2);
});
