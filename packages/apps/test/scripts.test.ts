// An app's own logic (design §4.12): logic.js in the sandbox, the script action, the tick source. The engine is
// the real one (QuickJS in WebAssembly, in a thread); only the clock of the sources is moved by hand.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Scripts, appTools, diffPatch, scriptAnswer } from "../src/index.ts";
import { applyPatch, clone, type Json } from "@uniqlaw/console/apps-model";
import { TEXT, rig, type Rig } from "./helpers.ts";

const ME = { device: { id: "dev1", name: "Laptop" } };
const ROOT = [{ id: "root", component: "Column", children: ["t"] }, TEXT("t", { "@path": "/n" })];
const scripts = new Scripts();
afterAll(() => scripts.stop());
const call = (code: string, fn: string, data: Json = {}, o: { ms?: number; context?: Json; seed?: number } = {}) =>
  scripts.run({ code, fn, data, context: o.context ?? {}, now: Date.parse("2026-12-27T00:00:00Z"), seed: o.seed ?? 7, ...(o.ms ? { timeoutMs: o.ms } : {}) });
const until = async (ok: () => boolean, ms = 3000): Promise<void> => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error("waited too long"); await new Promise((r) => setTimeout(r, 5)); } };
const scripted = (r: Rig, id: string, logic: string, extra: { actions?: Record<string, Json>; sources?: Record<string, Json>; data?: Json } = {}) =>
  r.store.save(id, { manifest: { name: id, actions: { step: { type: "script", function: "step" }, ...extra.actions }, ...(extra.sources ? { sources: extra.sources } : {}) }, ui: ROOT, data: extra.data ?? { n: 0 }, files: { "logic.js": logic } });

test("a function gets the data and a context, and answers; nothing of one call is there in the next", async () => {
  const code = `let calls = 0;
    function play(data, c) { calls++; return { data: { ...data, n: data.n + c.params.by, calls } }; }
    const arrow = () => ({ patch: [{ op: "add", path: "/x", value: 1 }] });
    function nothing() {}`;
  expect(await call(code, "play", { n: 1 }, { context: { params: { by: 2 } } })).toMatchObject({ ok: true, value: { data: { n: 3, calls: 1 } }, logs: [] });
  expect(await call(code, "play", { n: 1 }, { context: { params: { by: 2 } } })).toMatchObject({ ok: true, value: { data: { n: 3, calls: 1 } } });
  expect(await call(code, "arrow")).toMatchObject({ ok: true, value: { patch: [{ op: "add", path: "/x", value: 1 }] } });
  expect(await call(code, "nothing")).toMatchObject({ ok: true, value: null });
});

test("the clock and the dice are the caller's: the same call gives the same answer", async () => {
  const code = `function f() { return { data: { now: Date.now(), iso: new Date().toISOString(), given: new Date(0).getTime(), text: typeof Date(), r: [Math.random(), Math.random()], isDate: new Date() instanceof Date } }; }`;
  const a = await call(code, "f"), b = await call(code, "f"), c = await call(code, "f", {}, { seed: 8 });
  expect(a).toMatchObject({ ok: true, value: { data: { now: Date.parse("2026-12-27T00:00:00Z"), iso: "2026-12-27T00:00:00.000Z", given: 0, text: "string", isDate: true } } });
  if (!a.ok || !b.ok || !c.ok) throw new Error("failed");
  expect(b.value).toEqual(a.value);
  const ra = (a.value as { data: { r: number[] } }).data.r, rc = (c.value as { data: { r: number[] } }).data.r;
  expect(ra[0]).not.toBe(ra[1]);
  expect(ra.every((x) => x >= 0 && x < 1)).toBe(true);
  expect(rc).not.toEqual(ra);
});

test("a script has nothing of the host: no network, files, timers, modules or process", async () => {
  const code = `function f() { return { data: { has: ["fetch", "setTimeout", "setInterval", "require", "process", "Bun", "globalThis.WebAssembly", "XMLHttpRequest", "queueMicrotask", "os", "std"].filter((n) => { try { return typeof (0, eval)(n) !== "undefined"; } catch (e) { return false; } }) } }; }
    function imp() { return import("node:fs"); }`;
  expect(await call(code, "f")).toMatchObject({ ok: true, value: { data: { has: [] } } });
  expect(await call(code, "imp")).toMatchObject({ ok: false });
  expect(await call(`import fs from "node:fs"; function f() {}`, "f")).toMatchObject({ ok: false });
  // The data is data: a key called __proto__ stays a key.
  expect(await call(`function f(d) { return { data: { own: Object.keys(d), polluted: ({}).a === 1 } }; }`, "f", JSON.parse('{"__proto__": {"a": 1}, "b": 2}') as Json)).toMatchObject({ ok: true, value: { data: { own: ["__proto__", "b"], polluted: false } } });
});

test("errors say what and where; console.log comes back with them", async () => {
  const code = `function ok() {}
function boom(d) {
  console.log("got", d);
  return d.nope.x;
}
async function later() { return {}; }
function loop() { const a = {}; a.a = a; return { data: a }; }
function thrower() { throw "plain text"; }`;
  expect(await call(code, "boom", { a: 1 })).toMatchObject({ ok: false, error: "TypeError: cannot read property 'x' of undefined (logic.js line 4)", line: 4, logs: ['got {"a":1}'] });
  expect(await call(code, "later")).toMatchObject({ ok: false, error: expect.stringContaining("returned a promise") });
  expect(await call(code, "missing")).toMatchObject({ ok: false, error: expect.stringContaining("logic.js has no function missing") });
  expect(await call(code, "loop")).toMatchObject({ ok: false, error: expect.stringContaining("circular") });
  expect(await call(code, "thrower")).toMatchObject({ ok: false, error: expect.stringContaining("plain text") });
  expect(await call(code, "x; fetch")).toMatchObject({ ok: false, error: expect.stringContaining("not a function's name") });
  expect(await call("function (", "f")).toMatchObject({ ok: false, line: 1, error: expect.stringContaining("SyntaxError") });
  expect(await scripts.check(code, ["ok", "boom", "nope", "not a name"])).toEqual({ ok: true, missing: ["nope", "not a name"] });
  expect(await scripts.check("function (", ["f"])).toMatchObject({ ok: false, line: 1 });
  // Code at the top of the file runs on every call, under the same limits.
  expect(await scripts.check("while (true) {}", ["f"])).toMatchObject({ ok: false, error: expect.stringContaining("took too long") });
});

test("the walls: time, memory, depth and the size of the answer; the daemon keeps running, and so does the next script", async () => {
  const code = `function spin() { while (true) {} }
    function hog() { const a = []; while (true) a.push(new Uint8Array(1 << 20)); }
    function strings() { let s = "x"; while (true) s += s; }
    function deep() { return deep(); }
    function regex() { return { data: /^(a+)+$/.test("a".repeat(40) + "b") }; }
    function big() { return { data: "x".repeat(3 * 1024 * 1024) }; }
    function swallow() { for (;;) { try { while (true) {} } catch (e) {} } }
    function fine(d) { return { data: { n: d.n + 1 } }; }`;
  let beats = 0;
  const heart = setInterval(() => { beats++; }, 10);
  const t0 = Date.now();
  expect(await call(code, "spin", {}, { ms: 100 })).toMatchObject({ ok: false, error: expect.stringContaining("took too long and was stopped") });
  expect(Date.now() - t0).toBeLessThan(450);
  expect(beats).toBeGreaterThan(3);
  expect(await call(code, "hog", {}, { ms: 1000 })).toMatchObject({ ok: false, error: expect.stringContaining("ran out of memory") });
  expect(await call(code, "strings", {}, { ms: 1000 })).toMatchObject({ ok: false });
  expect(await call(code, "deep", {}, { ms: 1000 })).toMatchObject({ ok: false, error: expect.stringContaining("called itself too deep") });
  expect(await call(code, "regex", {}, { ms: 100 })).toMatchObject({ ok: false, error: expect.stringContaining("took too long") });
  expect(await call(code, "big")).toMatchObject({ ok: false, error: expect.stringContaining("the most is") });
  expect(await call(code, "swallow", {}, { ms: 100 })).toMatchObject({ ok: false, error: expect.stringContaining("took too long") });
  clearInterval(heart);
  expect(await call(code, "fine", { n: 1 })).toMatchObject({ ok: true, value: { data: { n: 2 } } });
  expect(process.memoryUsage().rss).toBeLessThan(1024 * 1024 * 1024);
}, 20_000);

test("a script the interrupt can't stop is ended with its thread, and the next call gets a new one", async () => {
  const own = new Scripts();
  // A stack that overflows inside catch, again and again: QuickJS asks its interrupt too rarely here.
  const code = `function stuck() { try { return stuck(); } catch (e) { return stuck(); } }
    function fine() { return { data: 1 }; }`;
  expect(await own.run({ code, fn: "fine", data: {}, context: {}, now: 0, seed: 0 })).toMatchObject({ ok: true });
  const t0 = Date.now();
  const [stuck, queued] = await Promise.all([own.run({ code, fn: "stuck", data: {}, context: {}, now: 0, seed: 0, timeoutMs: 50 }), own.run({ code, fn: "fine", data: {}, context: {}, now: 0, seed: 0 })]);
  expect(stuck).toMatchObject({ ok: false, error: expect.stringContaining("took too long and was stopped") });
  expect(Date.now() - t0).toBeLessThan(2000);
  // The one waiting behind it was not lost with the thread.
  expect(queued).toMatchObject({ ok: true, value: { data: 1 } });
  own.stop();
  expect(await own.run({ code, fn: "fine", data: {}, context: {}, now: 0, seed: 0 })).toMatchObject({ ok: false, error: "the daemon is stopping" });
}, 20_000);

test("an answer becomes a small patch: what changed, not the whole model", () => {
  const before = { score: 1, board: [[0, 0, 0], [0, 1, 0], [0, 0, 0]], keep: { a: 1 }, gone: true, "a/b": 1 } as Json;
  const after = { score: 2, board: [[0, 0, 0], [0, 1, 2], [0, 0, 0]], keep: { a: 1 }, "a/b": 2, fresh: [1] } as Json;
  const patch = diffPatch(before, after);
  expect(patch).toEqual([{ op: "remove", path: "/gone" }, { op: "replace", path: "/score", value: 2 }, { op: "replace", path: "/board/1/2", value: 2 }, { op: "replace", path: "/a~1b", value: 2 }, { op: "add", path: "/fresh", value: [1] }]);
  expect(applyPatch(clone(before), patch)).toEqual(after);
  // A list that changed in most places, or in length, goes whole.
  expect(diffPatch({ l: [1, 2, 3, 4] }, { l: [9, 8, 7, 4] })).toEqual([{ op: "replace", path: "/l", value: [9, 8, 7, 4] }]);
  expect(diffPatch({ l: [1, 2] }, { l: [1, 2, 3] })).toEqual([{ op: "replace", path: "/l", value: [1, 2, 3] }]);
  expect(diffPatch({ a: 1 }, { a: 1 })).toEqual([]);
  expect(diffPatch({ a: 1 }, [1])).toEqual([{ op: "replace", path: "", value: [1] }]);
  for (const [b, a] of [[{ a: [{ x: 1 }, { x: 2 }, { x: 3 }] }, { a: [{ x: 1 }, { x: 5, y: 1 }, { x: 3 }] }], [{ a: null }, { a: { b: null } }], [[], {}], [{ a: { b: { c: [] } } }, { a: { b: { c: [[]] } } }]] as [Json, Json][])
    expect(applyPatch(clone(b), diffPatch(b, a))).toEqual(a);

  expect(scriptAnswer(null, {}, "f")).toEqual({ patch: [], actions: [] });
  expect(scriptAnswer({ data: { n: 1 }, actions: ["a", { name: "b", params: { x: 1 } }], toast: "Done" }, { n: 0 }, "f")).toEqual({ patch: [{ op: "replace", path: "/n", value: 1 }], actions: [{ name: "a", params: {} }, { name: "b", params: { x: 1 } }], toast: "Done" });
  expect(scriptAnswer([1], {}, "f")).toEqual({ error: expect.stringContaining("it answered a list") });
  expect(scriptAnswer({ n: 1 }, {}, "f")).toEqual({ error: expect.stringContaining('f answered "n"') });
  expect(scriptAnswer({ data: {}, patch: [] }, {}, "f")).toEqual({ error: expect.stringContaining("give one") });
  expect(scriptAnswer({ patch: [{ path: "/x" }] }, {}, "f")).toEqual({ error: expect.stringContaining("JSON Patch") });
  expect(scriptAnswer({ actions: Array.from({ length: 9 }, () => "a") }, {}, "f")).toEqual({ error: expect.stringContaining("the most is 8") });
  expect(scriptAnswer({ actions: [1] }, {}, "f")).toEqual({ error: expect.stringContaining("must be names") });
});

test("a script action: the data it answers is saved and sent on as a patch; its errors reach whoever pressed", async () => {
  const r = rig();
  scripted(r, "game", `function step(data, c) { return { data: { ...data, n: data.n + (c.params.by ?? 1), who: c.source ?? "person", at: c.now, action: c.action }, toast: data.n >= 1 ? "Two!" : undefined }; }
function bad(data) { return data.nope.x; }
function wrong() { return { score: 1 }; }
function huge() { return { data: { s: "x".repeat(1100 * 1024) } }; }`, { actions: { bad: { type: "script", function: "bad" }, wrong: { type: "script", function: "wrong" }, huge: { type: "script", function: "huge" } } });
  r.events.length = 0;
  expect(await r.apps.run("game", "step", { by: 1 }, ME)).toEqual({ ok: true, run: expect.any(String), seq: 2 });
  expect(r.store.load("game")!.data).toEqual({ n: 1, who: "person", at: r.time.now, action: "step" });
  expect(r.events.filter((e) => e.op === "data")).toMatchObject([{ app: "game", patch: [{ op: "replace", path: "/n", value: 1 }, { op: "add", path: "/who", value: "person" }, { op: "add", path: "/at", value: r.time.now }, { op: "add", path: "/action", value: "step" }] }]);
  expect(await r.apps.run("game", "step", {}, ME)).toMatchObject({ ok: true, toast: "Two!" });
  expect(await r.apps.run("game", "bad", {}, ME)).toMatchObject({ ok: false, error: expect.stringContaining("bad: TypeError: cannot read property 'x' of undefined (logic.js line 2)") });
  expect(await r.apps.run("game", "wrong", {}, ME)).toMatchObject({ ok: false, error: expect.stringContaining('wrong answered "score"') });
  // More data than an app may hold: refused by the store, nothing changed.
  expect(await r.apps.run("game", "huge", {}, ME)).toMatchObject({ ok: false });
  expect(r.store.load("game")!.data).toMatchObject({ n: 2 });
  expect(JSON.parse(readFileSync(join(r.dir, "apps", "game", "data.json"), "utf8"))).toMatchObject({ n: 2 });
  r.apps.stop();
});

test("presses that come together run one after the other: none is lost", async () => {
  const r = rig();
  scripted(r, "count", `function step(data) { return { data: { n: data.n + 1 } }; }`);
  const all = await Promise.all(Array.from({ length: 12 }, () => r.apps.run("count", "step", {}, ME)));
  expect(all.every((x) => x.ok)).toBe(true);
  expect(r.store.load("count")!.data).toEqual({ n: 12 });
  r.apps.stop();
});

test("what changes while a script runs is kept: its answer is held against what it was given", async () => {
  const r = rig();
  // Slow enough for something else to write meanwhile (the clock inside is the caller's, so it counts instead).
  const slow = `for (let i = 0; i < 6000000; i++) {}`;
  scripted(r, "mix", `function step(data) { ${slow} return { data: { ...data, n: data.n + 1, saw: data.note } }; }
function first(data) { ${slow} data.list[0].done = true; data.runs = (data.runs || 0) + 1; return { data }; }`, { actions: { step: { type: "script", function: "step", timeoutMs: 2000 }, first: { type: "script", function: "first", timeoutMs: 2000 } }, data: { n: 0, note: "old", list: [{ done: false }, { done: false }, { done: false }, { done: false }] } });
  const state = (): Record<string, Json> => r.store.load("mix")!.data as Record<string, Json>;
  // app_data (or a state action, or a poll's answer) lands while the script is at work.
  let run = r.apps.run("mix", "step", {}, ME);
  await new Promise((x) => setTimeout(x, 15));
  r.store.data("mix", [{ op: "replace", path: "/note", value: "new" }, { op: "add", path: "/extra", value: 1 }]);
  expect(await run).toMatchObject({ ok: true });
  // It was given the old note, and answered it back with the rest; the new one stays all the same.
  expect(state()).toMatchObject({ n: 1, saw: "old", note: "new", extra: 1 });
  // The place the script changed is gone by then: it is asked again, with the data as it is.
  run = r.apps.run("mix", "first", {}, ME);
  await new Promise((x) => setTimeout(x, 15));
  r.store.data("mix", [{ op: "replace", path: "/list", value: { now: "an object" } }]);
  expect(await run).toMatchObject({ ok: false, error: expect.stringContaining("first: TypeError") });
  expect(state()).toMatchObject({ n: 1, note: "new", list: { now: "an object" } });
  expect(state().runs).toBeUndefined();
  // ... and when the second try fits, that is what is kept.
  r.store.data("mix", [{ op: "replace", path: "/list", value: [{ done: false }, { done: false }, { done: false }, { done: false }] }]);
  run = r.apps.run("mix", "first", {}, ME);
  await new Promise((x) => setTimeout(x, 15));
  r.store.data("mix", [{ op: "replace", path: "/list", value: [{ done: false }] }, { op: "replace", path: "/note", value: "newer" }]);
  expect(await run).toMatchObject({ ok: true });
  expect(state()).toMatchObject({ list: [{ done: true }], note: "newer", runs: 1 });
  r.apps.stop();
});

test("script actions that wait their turn when the runtime stops neither run nor write, and no engine is started for them", async () => {
  const r = rig();
  scripted(r, "slow", `function step(data) { for (let i = 0; i < 6000000; i++) {} return { data: { n: data.n + 1 }, actions: ["mark"] }; }`,
    { actions: { step: { type: "script", function: "step", timeoutMs: 2000 }, mark: { type: "state", patch: [{ op: "add", path: "/mark", value: true }] } } });
  const first = r.apps.run("slow", "step", {}, ME), second = r.apps.run("slow", "step", {}, ME), third = r.apps.run("slow", "step", {}, ME);
  await new Promise((x) => setTimeout(x, 15));
  r.apps.stop();
  for (const done of await Promise.all([first, second, third])) expect(done).toMatchObject({ ok: false, error: expect.stringContaining("the daemon is stopping") });
  expect(r.store.load("slow")!.data).toEqual({ n: 0 });
  // Whoever asks afterwards gets the same answer, not a new thread.
  expect(await r.apps.scripts.run({ code: "function f() {}", fn: "f", data: {}, context: {}, now: 0, seed: 0 })).toMatchObject({ ok: false, error: "the daemon is stopping" });
  expect(await r.apps.run("slow", "step", {}, ME)).toMatchObject({ ok: false, error: "the daemon is stopping" });
});

test("a script that hands the agent a prompt: the answer names the session, as an agent action's own does", async () => {
  const r = rig();
  scripted(r, "quiz", `function step(data) { return { data: { n: data.n + 1 }, actions: data.n >= 1 ? [{ name: "judge", params: { score: data.n + 1 } }] : [] }; }`,
    { actions: { judge: { type: "agent", prompt: "The game is over: say something about the score.", session: "telegram:9" } } });
  expect(await r.apps.run("quiz", "step", {}, ME)).toEqual({ ok: true, run: expect.any(String), seq: 2 });
  expect(await r.apps.run("quiz", "step", {}, ME)).toEqual({ ok: true, run: expect.any(String), session: "telegram:9", seq: 3 });
  expect(r.sent).toMatchObject([{ app: "quiz", action: "judge", channelKey: "telegram:9", deviceId: "dev1", text: expect.stringContaining('{"params":{"score":2}}') }]);
  r.apps.stop();
});

test("calls that wait when the engine is stopped are refused, and no new thread is started for them", async () => {
  let made = 0;
  const workers: { onmessage: ((ev: { data: unknown }) => void) | null; terminated: boolean }[] = [];
  const own = new Scripts({ make: () => {
    made++;
    // A thread that never answers.
    const w = { onmessage: null as ((ev: { data: unknown }) => void) | null, onerror: null as ((ev: unknown) => void) | null, terminated: false, postMessage() {}, terminate() { w.terminated = true; } };
    workers.push(w);
    return w;
  } });
  const ask = () => own.run({ code: "function f() {}", fn: "f", data: {}, context: {}, now: 0, seed: 0 });
  const a = ask(), b = ask(), c = ask();
  await new Promise((x) => setTimeout(x, 10));
  expect(made).toBe(1);
  own.stop();
  for (const r of await Promise.all([a, b, c])) expect(r).toEqual({ ok: false, error: "the daemon is stopping", logs: [], ms: 0 });
  expect(made).toBe(1);
  expect(workers[0]!.terminated).toBe(true);
});

test("a script may ask for the app's other actions, a bounded number of them", async () => {
  const r = rig();
  scripted(r, "chain", `function step(data) { return { data: { ...data, n: data.n + 1 }, actions: [{ name: "mark", params: { v: "done" } }, "tell"] }; }
function forever(data) { return { data: { ...data, n: data.n + 1 }, actions: ["forever"] }; }
function unknown() { return { actions: ["nope"] }; }`, { actions: { mark: { type: "state", patch: [{ op: "add", path: "/mark", value: "{{params.v}}" }] }, tell: { type: "http", url: "http://x.test/tell", method: "POST", body: { n: "{{data.n}}" } },
    forever: { type: "script", function: "forever" }, unknown: { type: "script", function: "unknown" } } });
  expect(await r.apps.run("chain", "step", {}, ME)).toMatchObject({ ok: true });
  expect(r.store.load("chain")!.data).toMatchObject({ n: 1, mark: "done" });
  expect(r.requests.map((q) => [q.url, q.body])).toEqual([["http://x.test/tell", '{"n":1}']]);
  expect(await r.apps.run("chain", "forever", {}, ME)).toMatchObject({ ok: false, error: expect.stringContaining("started too many actions") });
  expect((r.store.load("chain")!.data as { n: number }).n).toBeLessThan(8);
  expect(await r.apps.run("chain", "unknown", {}, ME)).toMatchObject({ ok: false, error: expect.stringContaining('asked for the action "nope"') });
  r.apps.stop();
});

test("a tick source runs its action on a beat while somebody has the app open, and not otherwise", async () => {
  const r = rig();
  scripted(r, "sim", `function step(data, c) { return { data: { n: data.n + 1, source: c.source } }; }`, { sources: { clock: { type: "tick", every: 100, action: "step" } } });
  const n = (): number => (r.store.load("sim")!.data as { n: number }).n;
  await r.time.advance(1000);
  expect(n()).toBe(0);
  const lease = r.apps.open("sim")!;
  await r.time.advance(100);
  await until(() => n() === 1);
  expect(r.store.load("sim")!.data).toEqual({ n: 1, source: "clock" });
  for (let i = 2; i <= 5; i++) { await r.time.advance(100); await until(() => n() === i); }
  r.apps.close("sim", lease.sub);
  await r.time.advance(1000);
  expect(n()).toBe(5);
  r.apps.stop();
});

test("a poll's `into` is for the action it runs: a script's follow-up actions put their answers where they say themselves", async () => {
  const r = rig();
  r.respond(() => Response.json({ temp: 21 }));
  scripted(r, "room", `function step(data) { return { data: { ...data, n: data.n + 1 }, actions: ["read", "ping"] }; }`,
    { actions: { read: { type: "http", url: "http://x.test/read", into: "/reading" }, ping: { type: "http", url: "http://x.test/ping" } } });
  expect(await r.apps.run("room", "step", {}, { source: "poll", into: "/polled" })).toMatchObject({ ok: true });
  expect(r.requests.map((q) => q.url)).toEqual(["http://x.test/read", "http://x.test/ping"]);
  expect(r.store.load("room")!.data).toEqual({ n: 1, reading: { temp: 21 } });
  r.apps.stop();
});

test("from a clock, a script can't start actions that reach outside faster than once a second", async () => {
  const r = rig();
  scripted(r, "sim", `function step(data) { return { data: { n: data.n + 1 }, actions: data.n % 2 ? ["mark"] : ["tell"] }; }`,
    { actions: { tell: { type: "http", url: "http://x.test/tell", method: "POST" }, mark: { type: "state", patch: [{ op: "add", path: "/mark", value: true }] } } });
  const clock = { source: "clock" };
  expect(await r.apps.run("sim", "step", {}, clock)).toMatchObject({ ok: true });
  expect(await r.apps.run("sim", "step", {}, clock)).toMatchObject({ ok: true });   // a change of its own data: as often as it likes
  expect(await r.apps.run("sim", "step", {}, clock)).toMatchObject({ ok: false, error: expect.stringContaining("once a second at most") });
  expect(r.requests.length).toBe(1);
  r.time.now += 1000;
  r.store.data("sim", [{ op: "replace", path: "/n", value: 0 }]);
  expect(await r.apps.run("sim", "step", {}, clock)).toMatchObject({ ok: true });
  expect(r.requests.length).toBe(2);
  // A person's presses are not a clock.
  r.store.data("sim", [{ op: "replace", path: "/n", value: 0 }]);
  expect(await r.apps.run("sim", "step", {}, ME)).toMatchObject({ ok: true });
  expect(r.requests.length).toBe(3);
  r.apps.stop();
});

test("a tick whose script fails is told once, slows down, and goes on when it works again", async () => {
  const r = rig();
  scripted(r, "sim", `function step(data) { if (data.broken) throw new Error("no"); return { data: { ...data, n: data.n + 1 } }; }`, { sources: { clock: { type: "tick", every: 50, action: "step" } }, data: { n: 0, broken: true } });
  r.apps.open("sim");
  const failed = () => r.events.filter((e) => e.op === "action" && e.state === "error").length;
  await r.time.advance(50);
  await until(() => failed() === 1);
  // Not every 50 ms while it fails: the next try is a second later.
  await r.time.advance(900);
  await new Promise((x) => setTimeout(x, 50));
  expect(failed()).toBe(1);
  r.store.data("sim", [{ op: "replace", path: "/broken", value: false }]);
  await r.time.advance(100);
  await until(() => (r.store.load("sim")!.data as { n: number }).n === 1);
  r.apps.stop();
});

test("what a manifest may say about scripts and ticks", () => {
  const r = rig();
  const save = (manifest: Json, files?: Record<string, string | null>) => r.store.save("a", { manifest, ui: ROOT, data: { n: 0 }, ...(files ? { files } : {}) });
  const logic = { "logic.js": "function step() {}" };
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "step" } } })).toThrow("/files/logic.js: is missing");
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "a.b" } } }, logic)).toThrow("a function's name");
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "step", timeoutMs: 5000 } } }, logic)).toThrow("/manifest/actions/step/timeoutMs");
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "step" } }, sources: { c: { type: "tick", every: 10, action: "step" } } }, logic)).toThrow("/manifest/sources/c/every");
  expect(() => save({ name: "A", actions: { get: { type: "http", url: "http://x.test/", into: "/v" } }, sources: { c: { type: "tick", every: 100, action: "get" } } }, logic)).toThrow('a tick runs a "script" or a "state" action');
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "step" } }, sources: { c: { type: "tick", every: 100, action: "nope" } } }, logic)).toThrow('the action "nope" is not defined');
  expect(() => save({ name: "A", actions: { step: { type: "nope" } } }, logic)).toThrow('must be "state", "http", "command", "tool", "script" or "agent"');
  expect(() => save({ name: "A", sources: { c: { type: "nope" } } }, logic)).toThrow('must be "poll", "tick" or "command"');
  expect(save({ name: "A", actions: { step: { type: "script", function: "step", timeoutMs: 500 }, bump: { type: "state", patch: [{ op: "replace", path: "/n", value: 1 }] } }, sources: { c: { type: "tick", every: 50, action: "step" }, d: { type: "tick", every: 1000, action: "bump" }, p: { type: "poll", every: 5, action: "step" } } }, logic).rev).toBe(1);
  // Taking logic.js away while an action still uses it is refused; the file stays.
  expect(() => save({ name: "A", actions: { step: { type: "script", function: "step" } } }, { "logic.js": null })).toThrow("/files/logic.js: is missing");
  expect(r.store.logic("a")).toBe("function step() {}");
});

test("the tools read logic.js before saving it; a revision brings its own logic back", async () => {
  const r = rig();
  const tools = Object.fromEntries(appTools(r.store, { scripts: () => scripts }).map((t) => [t.name, (args: Record<string, unknown>) => t.handler(args, "telegram:1")]));
  const manifest = { name: "Game", actions: { step: { type: "script", function: "step" }, reset: { type: "script", function: "reset" } } };
  await expect(tools.app_save!({ id: "g", manifest, ui: ROOT, data: { n: 0 }, files: { "logic.js": "function ( {}" } })).rejects.toThrow(/\/files\/logic\.js: SyntaxError.*line 1/);
  await expect(tools.app_save!({ id: "g", manifest, ui: ROOT, data: { n: 0 }, files: { "logic.js": "function step() {}" } })).rejects.toThrow('/manifest/actions/reset/function: logic.js has no function "reset"');
  expect(r.store.load("g")).toBeUndefined();
  // A logic.js no script action runs is not the sandbox's business: an HTML app's own browser script of that name
  // is changed, and so is the rest of the app later with the file left as it is.
  const page = { id: "page", manifest: { name: "Page", tier: "html" }, html: "<!doctype html><script src=\"logic.js\"></script>" };
  r.store.save("page", page);
  expect(await tools.app_save!({ ...page, files: { "logic.js": "document.querySelector('body').textContent = 'hi';" } })).toMatchObject({ saved: "page", rev: 2 });
  expect(await tools.app_save!({ ...page, manifest: { name: "Page 2", tier: "html" } })).toMatchObject({ saved: "page", rev: 3 });
  const v1 = "function step(d) { return { data: { n: d.n + 1 } }; }\nfunction reset() { return { data: { n: 0 } }; }";
  expect(await tools.app_save!({ id: "g", manifest, ui: ROOT, data: { n: 0 }, files: { "logic.js": v1 } })).toEqual({ saved: "g", rev: 1, created: true });
  expect(await tools.app_get!({ id: "g" })).toMatchObject({ files: [{ path: "logic.js", bytes: v1.length }] });
  // The manifest alone, later: checked against the logic the app has.
  await expect(tools.app_save!({ id: "g", manifest: { ...manifest, actions: { ...manifest.actions, more: { type: "script", function: "more" } } }, ui: ROOT })).rejects.toThrow('logic.js has no function "more"');
  expect(await tools.app_patch!({ id: "g", file: "app.json", ops: [{ op: "add", path: "/actions/more", value: { type: "script", function: "more" } }] })).toEqual({ saved: "g", rev: 2, warnings: ['/manifest/actions/more/function: logic.js has no function "more" (write it as `function more(data, context) { … }` at the top of the file)'] });
  const v3 = `${v1}\nfunction more(d) { return { data: { n: d.n + 10 } }; }`;
  expect(await tools.app_save!({ id: "g", manifest: r.store.load("g")!.manifest, ui: ROOT, files: { "logic.js": v3 } })).toMatchObject({ rev: 3 });
  expect(readdirSync(join(r.dir, "apps", "g", ".history")).length).toBe(2);
  expect(await tools.app_rollback!({ id: "g", rev: 1 })).toEqual({ app: "g", rev: 4, restored: 1 });
  expect(r.store.logic("g")).toBe(v1);
  expect(existsSync(join(r.dir, "apps", "g", "logic.js"))).toBe(true);
  expect(await tools.app_rollback!({ id: "g", rev: 3 })).toMatchObject({ rev: 5 });
  expect(r.store.logic("g")).toBe(v3);
});
