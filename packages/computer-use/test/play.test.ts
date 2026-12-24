import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, Guard, HaltSwitch, Hold, parsePlay, play, playTool, type ActionRecord, type PermissionRequest, type Watcher } from "../src/index.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const answer = (choice: string, over = 0) => ({ key: { type: "choice", choice, probabilities: { [choice]: 0.9 } }, over: { type: "noul", noul: over } });
const CHOICES = [{ name: "go_left", when: "the gap is left", keys: ["left"] }, { name: "jump_right", when: "a pit", keys: ["right", "space"] }, { name: "stay", when: "else", keys: [] }];

function setup(see: (n: number, signal: AbortSignal, x: { images: Record<string, Uint8Array>; questions: any }) => Promise<Record<string, unknown>>, allow = true, mode = "") {
  const dir = mkdtempSync(join(tmpdir(), "uq-play-")), file = join(dir, "sent");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0;
  const asked: PermissionRequest[] = [], records: ActionRecord[] = [], halt = new HaltSwitch(), hold = new Hold(), active: boolean[] = [];
  const watcher: Watcher = { name: "Jev", see: (images, questions, signal) => see(n++, signal, { images, questions }) };
  const g = new Guard({ descriptor: agentDesktop, name: "container-desktop", settings: { command: [process.execPath, join(import.meta.dir, "fake-driver.ts")], own: true }, log: silentLogger, halt, hold, record: (r) => records.push(r),
    onActive: (_c, _t, a) => active.push(a), ask: async (_c, r) => { asked.push(r); return allow ? { behavior: "allow" } : { behavior: "deny", message: "no" }; },
    local: [playTool({ watcher, connect: async () => [process.execPath, join(import.meta.dir, "fake-rfb.ts"), file, mode] })] });
  cleanups.push(() => g.close());
  /** Key events the screen got: +ff51 down, -ff51 up. */
  const keys = () => {
    const b = existsSync(file) ? readFileSync(file) : Buffer.alloc(0), out: string[] = [];
    for (let i = 14; i < b.length;) { const t = b[i]; if (t === 4) out.push(`${b[i + 1] ? "+" : "-"}${b.readUInt32BE(i + 4).toString(16)}`); i += t === 0 ? 20 : t === 2 ? 4 + 4 * b.readUInt16BE(i + 2) : t === 3 ? 10 : 8; }
    return out;
  };
  const run = async (o: Record<string, unknown> = {}) => {
    await g.start(() => {});
    const r = await g.call("s", "desktop_play", { question: "Where is the gap in `screen`?", choices: CHOICES, seconds: 3, ...o });
    await Bun.sleep(100); // the last keys are on their way
    const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { r, text, json: () => JSON.parse(text.slice(text.indexOf("{"))) };
  };
  return { run, keys, asked, records, halt, hold, active, calls: () => n };
}
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(10); expect(f()).toBe(true); };

test("asks one question about the newest picture and holds the keys of its answer; ends when it is over", async () => {
  const s = setup(async (n, _s, x) => {
    expect([...x.images.screen!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    if (!n) { expect(x.questions.key.criteria).toEqual({ go_left: "the gap is left", jump_right: "a pit", stay: "else" }); expect(x.questions.over.instructions).toContain("GAME OVER"); return answer("go_left"); }
    await Bun.sleep(20);
    return n < 8 ? answer("go_left") : n < 16 ? answer("jump_right") : answer("stay", n < 24 ? 0 : 0.95);
  });
  const { r, json } = await s.run({ start: ["enter"], finish: ["p"], over: "the words GAME OVER" });
  // The answer to the trial question before the clock presses nothing.
  expect(s.keys()).toEqual(["+ff0d", "-ff0d", "+ff51", "-ff51", "+ff53", "+20", "-ff53", "-20", "+70", "-70"]);
  const j = json();
  expect(j.status).toBe("over");
  expect(Object.keys(j.chosen)).toEqual(["go_left", "jump_right", "stay"]);
  expect(j.last[0]).toMatch(/^0(\.\d)? s go_left \(0\.90\)$/);
  expect(r.content.filter((c) => c.type === "image").length).toBe(j.pictures.length);
  // One request for all of it, which says what is sent where.
  expect(s.asked.map((a) => a.tool)).toEqual(["mcp__container-desktop__desktop_play"]);
  expect(s.asked[0]!.input).toMatchObject({ kind: "input", args: { seconds: 3 }, sends: expect.stringContaining("Jev") });
  expect(s.records.at(-1)).toMatchObject({ tool: "desktop_play", decision: "allow", outcome: { ok: true } });
  expect(s.active).toEqual([true, false]);
}, 20_000);

test("an answer older than one already used moves nothing", async () => {
  // The second request after the trial takes longer than those begun after it.
  const s = setup(async (n) => { if (n === 1) { await Bun.sleep(400); return answer("go_left"); } await Bun.sleep(20); return answer("stay"); });
  const { json } = await s.run();
  expect(s.keys()).toEqual([]);
  const j = json();
  expect(j.status).toBe("time");
  expect(j.unused).toBeGreaterThan(0);
  expect(j.chosen.go_left).toBeUndefined();
}, 20_000);

for (const how of ["stop", "takeover"] as const) test(`${how}: the keys go up at once, and nothing is pressed after`, async () => {
  const s = setup(async (_n, signal) => { await Bun.sleep(20); signal.throwIfAborted(); return answer("go_left"); });
  const run = s.run({ seconds: 60, finish: ["p"] });
  await until(() => s.keys().length > 0);
  if (how === "stop") s.halt.halt("ana"); else s.hold.take("v1", "ana");
  const t = performance.now();
  await until(() => s.keys().length > 1);
  expect(performance.now() - t).toBeLessThan(300);
  const { text, json } = await run;
  expect(text).toContain(how === "stop" ? "The user stopped computer use" : "ana has taken over");
  expect(json().status).toBe("stopped");
  expect(s.keys()).toEqual(["+ff51", "-ff51"]);
}, 20_000);

test("when the answers stop coming, the keys are not held on", async () => {
  const s = setup((n, signal) => (n < 5 ? Promise.resolve(answer("go_left")) : new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("late"))))));
  const run = s.run({ seconds: 4 });
  await until(() => s.keys().length > 1);
  expect(s.keys()).toEqual(["+ff51", "-ff51"]);
  await run;
}, 20_000);

test("a screen that stops answering lets go of the keys; one where nothing changes doesn't", async () => {
  const see = async () => { await Bun.sleep(20); return answer("go_left"); };
  const stalled = setup(see, true, "stall"), still = setup(see, true, "still");
  const runs = [stalled.run({ seconds: 3 }), still.run({ seconds: 3 })];
  await until(() => stalled.keys().length > 0);
  const t = performance.now();
  await until(() => stalled.keys().length > 1);
  expect(performance.now() - t).toBeLessThan(1500);
  await until(() => still.keys().length > 0);
  await Bun.sleep(1000);
  expect(still.keys()).toEqual(["+ff51"]);
  const [a, b] = await Promise.all(runs);
  expect(stalled.keys()).toEqual(["+ff51", "-ff51"]);
  expect(a!.json().unused).toBeGreaterThan(20);
  expect(b!.json().unused).toBeLessThan(b!.json().answers);
}, 20_000);

test("tap: pressed once, then again after a while", async () => {
  const s = setup(async () => { await Bun.sleep(20); return answer("go_left"); });
  await s.run({ mode: "tap" });
  const downs = s.keys().filter((k) => k === "+ff51").length;
  expect(downs).toBeGreaterThan(5);
  expect(downs).toBeLessThanOrEqual(10);
  expect(s.keys().at(-1)).toBe("-ff51");
}, 20_000);

test("no time left in the call: nothing is pressed, also when the start of the desktop took it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-play-")), file = join(dir, "sent");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const p = parsePlay({ question: "Which?", choices: CHOICES, start: ["enter"] }), watcher: Watcher = { name: "Jev", see: async () => answer("go_left") };
  const command = [process.execPath, join(import.meta.dir, "fake-rfb.ts"), file];
  let connected = 0;
  await expect(play(p, { watcher, connect: async () => { connected++; return command; } }, { timeoutMs: 0 })).rejects.toThrow("no time left");
  expect(connected).toBe(0);
  await expect(play(p, { watcher, connect: async () => { await Bun.sleep(600); return command; } }, { timeoutMs: 8500 })).rejects.toThrow("No key was pressed");
  await Bun.sleep(100);
  expect(readFileSync(file).includes(Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]))).toBe(false);
}, 20_000);

test("a refused question, a denial and wrong arguments press nothing", async () => {
  const bad = setup(async () => { throw Object.assign(new Error("HTTP 422"), { status: 422 }); });
  expect((await bad.run({ start: ["enter"] })).text).toContain("HTTP 422. No key was pressed");
  expect(bad.keys()).toEqual([]);
  const no = setup(async () => answer("stay"), false);
  expect((await no.run()).text).toContain("no");
  expect(no.calls()).toBe(0);
  const s = setup(async () => answer("stay"));
  expect((await s.run({ start: ["super"] })).text).toContain('there is no key "super"');
  expect((await s.run({ choices: [CHOICES[0]] })).text).toContain("2 to 20");
  expect((await s.run({ seconds: 900 })).text).toContain("3 to 180");
  expect(s.asked).toEqual([]);
  expect((await s.run({ area: { x: 0, y: 0, width: 64, height: 64 } })).text).toContain("which is 3x2");
}, 20_000);
