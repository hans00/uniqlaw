// The stop switch, taking over and the screenshots, over the stand-in driver.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, Guard, HaltSwitch, Hold, ShotStore, type ActionRecord, type GuardOptions, type PermissionAnswer } from "../src/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function setup(o: Partial<GuardOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-control-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "calls.jsonl"), halt = new HaltSwitch(join(dir, "computer", "control.json")), hold = new Hold(), records: ActionRecord[] = [];
  const g = new Guard({ descriptor: agentDesktop, log: silentLogger, settings: { command: [process.execPath, join(import.meta.dir, "fake-driver.ts")], env: { FAKE_LOG: file } },
    ask: async () => ({ behavior: "allow" }), record: (r) => records.push(r), halt, hold, ...o });
  cleanups.push(() => g.close());
  await g.start(() => undefined);
  const calls = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { tool: string }).tool) : []);
  const call = async (tool: string, args: Record<string, unknown> = {}) => (((await g.call("tg:1", tool, args)).content[0]) as { text: string }).text;
  const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(10); expect(f()).toBe(true); };
  return { dir, g, halt, hold, records, calls, call, until };
}

test("stopped: input is refused without asking, reading works; it stays over a restart until resumed", async () => {
  let asked = 0;
  const { dir, halt, call, calls, records } = await setup({ ask: async () => { asked++; return { behavior: "allow" }; } });
  halt.halt("Ann");
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("The user stopped computer use");
  expect(asked).toBe(0);
  expect(records[0]!.decision).toBe("stopped");
  expect(await call("desktop_snapshot", { app: "Forms" })).toContain("Save");
  const file = join(dir, "computer", "control.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(new HaltSwitch(file).state?.by).toBe("Ann");
  halt.resume();
  expect(new HaltSwitch(file).state).toBeUndefined();
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("delivered");
  expect(calls()).toEqual(["desktop_snapshot", "desktop_click"]);
  writeFileSync(file, "{ cut");
  expect(new HaltSwitch(file).state).toBeDefined(); // unreadable: stopped, not running on
});

test("stopping ends the action under way and withdraws what waits for permission or its turn", async () => {
  let give!: (a: PermissionAnswer) => void, withdrawn = false, interrupted = 0;
  const { halt, call, calls, records, until } = await setup({ onInterrupt: () => { interrupted++; },
    ask: (_c, r, signal) => ((r.input.args as { text?: string }).text === "wait" ? new Promise((res) => { give = res; signal!.addEventListener("abort", () => { withdrawn = true; res({ behavior: "deny" }); }); }) : Promise.resolve({ behavior: "allow" })) });
  const hung = call("desktop_click", { ref_id: "@s1:hang" });
  await until(() => calls().length === 1);
  const queued = call("desktop_click", { ref_id: "@s1:ok" });
  const waiting = call("desktop_type", { ref_id: "@s1:text", text: "wait" });
  await until(() => !!give);
  const t = performance.now();
  halt.halt("Ann");
  expect(await hung).toContain("may or may not have happened");
  expect(await queued).toContain("Nothing was done");
  expect(await waiting).toContain("Nothing was done");
  expect(performance.now() - t).toBeLessThan(1500);
  expect([withdrawn, interrupted]).toEqual([true, 1]);
  expect(calls()).toEqual(["desktop_click"]);
  expect(records.map((r) => r.outcome?.code ?? r.decision).sort()).toEqual(["outcome_unknown", "stopped", "stopped"]);
  halt.resume();
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("delivered"); // a new driver process
});

test("taken over: nothing of the agent's runs; afterwards it has to read the screen before it acts on an element", async () => {
  const { hold, call, calls } = await setup();
  await call("desktop_snapshot", { app: "Forms" });
  hold.take("v1", "Ann");
  expect(() => hold.take("v2", "Bob")).toThrow("Ann is operating it");
  expect(await call("desktop_snapshot", { app: "Forms" })).toContain("Ann has taken over this desktop");
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("Ann has taken over this desktop");
  expect(hold.release("v2")).toBe(false);
  expect(hold.release("v1")).toBe(true);
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("Read the screen again");
  // Something that reads, but not the elements.
  await call("desktop_screenshot");
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("Read the screen again");
  await call("desktop_snapshot", { app: "Forms" });
  expect(await call("desktop_click", { ref_id: "@s1:ok" })).toContain("delivered");
  expect(calls()).toEqual(["desktop_snapshot", "desktop_screenshot", "desktop_snapshot", "desktop_click"]);
});

test("stopped or taken over while the driver starts: the action isn't sent when it is up", async () => {
  for (const how of ["halt", "hold"] as const) {
    let starts = 0, go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    // Closed when idle; the start for the click waits.
    const { g, halt, hold, call, calls, records, until } = await setup({ idleMs: 20, before: async () => { if (++starts > 1) await gate; } });
    await until(() => (g as unknown as { main: { pid?: number } }).main.pid === undefined);
    const click = call("desktop_click", { ref_id: "@s1:ok" });
    await until(() => starts === 2);
    if (how === "halt") halt.halt("Ann"); else hold.take("v1", "Ann");
    go();
    expect(await click).toContain("Nothing was done");
    expect([calls(), records.map((r) => r.decision)]).toEqual([[], ["stopped"]]);
  }
});

test("a picture before and after an action, not around reading; a driver that can't is asked once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-shots-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const shots = new ShotStore(join(dir, "shots"));
  const { call, records, until, calls } = await setup({ shots });
  await call("desktop_snapshot", { app: "Forms" });
  await call("desktop_click", { ref_id: "@s1:ok" });
  const id = records[1]!.id;
  await until(() => !!shots.read(`${id}-after.png`));
  expect(Buffer.from(shots.read(`${id}-before.png`)!).toString()).toBe("hi");
  expect(statSync(join(dir, "shots", `${id}-before.png`)).mode & 0o777).toBe(0o600);
  expect(records.map((r) => !!r.shots)).toEqual([false, true]);
  expect(calls()).toEqual(["desktop_snapshot", "desktop_screenshot", "desktop_click", "desktop_screenshot"]);
  expect(shots.read("../../etc/passwd")).toBeUndefined();
  // Two actions right after each other: the second's "before" is the first's "after".
  await call("desktop_click", { ref_id: "@s1:ok" }); await call("desktop_click", { ref_id: "@s1:ok" });
  expect(shots.read(`${records[2]!.id}-after.png`)).toBeDefined();
  // Looking at the screen right after an action doesn't cost it its picture.
  await call("desktop_snapshot", { app: "Forms" });
  await until(() => !!shots.read(`${records[3]!.id}-after.png`));

  const other = await setup({ shots, descriptor: { ...agentDesktop, screenshot: { tool: "desktop_wait", args: {} } } });
  await other.call("desktop_click", { ref_id: "@s1:ok" }); await other.call("desktop_click", { ref_id: "@s1:ok" });
  expect(other.calls()).toEqual(["desktop_wait", "desktop_click", "desktop_click"]);
  expect(other.records.map((r) => !!r.shots)).toEqual([false, false]);
});

test("old pictures go, then the oldest until the rest fits", () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-shots-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "s"));
  const put = (n: string, ageS: number) => { const f = join(dir, "s", `${n}-0-before.png`); writeFileSync(f, "0123456789"); const at = Date.now() / 1000 - ageS; utimesSync(f, at, at); };
  // Too old to be shown, even before it is gone.
  put("z", 1000);
  const kept = new ShotStore(join(dir, "s"), { keepMs: 2000_000 });
  expect(kept.read("z-0-before.png")).toBeDefined();
  put("z", 3000);
  expect(kept.read("z-0-before.png")).toBeUndefined();
  kept.close();
  put("a", 1000); put("b", 50); put("c", 20); put("d", 1);
  writeFileSync(join(dir, "s", "keep.txt"), "x");
  new ShotStore(join(dir, "s"), { keepMs: 100_000, maxBytes: 25 });
  expect(readdirSync(join(dir, "s")).sort()).toEqual(["c-0-before.png", "d-0-before.png", "keep.txt"]);
});

test("a desktop that gives its own picture: used around actions and when the agent asks for the whole screen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-shots-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const shots = new ShotStore(join(dir, "shots"));
  const { g, call, records, until, calls } = await setup({ shots, picture: async () => Buffer.from("own") });
  await call("desktop_click", { ref_id: "@s1:ok" });
  await until(() => !!shots.read(`${records[0]!.id}-after.png`));
  expect(Buffer.from(shots.read(`${records[0]!.id}-before.png`)!).toString()).toBe("own");
  expect((await g.call("tg:1", "desktop_screenshot", { screen: 0 })).content).toEqual([{ type: "image", mimeType: "image/png", data: Buffer.from("own").toString("base64") }]);
  expect(calls()).toEqual(["desktop_click"]);
  // One window is still the driver's.
  await g.call("tg:1", "desktop_screenshot", { app: "Forms" });
  expect(calls()).toEqual(["desktop_click", "desktop_screenshot"]);
});
