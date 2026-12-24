// A desktop per worker (`computers.desktop.perWorker`), over a stand-in podman, driver and VNC server.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, DESKTOP_NAME, DesktopContainer, Guard } from "@uniqlaw/computer-use";
import { ComputerUse, WorkerDesktops, type DeskOwner } from "../src/index.ts";

const CU = join(import.meta.dir, "../../computer-use/test");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function setup(o: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "uq-desks-")), fake = join(dir, "fake"), project = join(dir, "home", "proj");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(fake); mkdirSync(project, { recursive: true });
  // The driver in "its" container: which one shows in the log.
  const driver = join(dir, "driver");
  writeFileSync(driver, `#!/bin/sh\nFAKE_LOG='${join(dir, "driver.jsonl")}' exec '${process.execPath}' '${join(CU, "fake-driver.ts")}' "$@"\n`); chmodSync(driver, 0o755);
  let size = "1280x800";
  const container = (worker?: { name: string; created: number }) => Object.assign(new DesktopContainer({ settings: { mounts: [], packages: [], size, network: "none", engine: "podman" }, projectDir: project, stateDir: join(project, ".uniqlaw"), home: join(dir, "home"), instanceId: "bot", log: silentLogger,
    programs: { podman: [process.execPath, join(CU, "fake-engine.ts"), "podman", fake] }, ...(worker ? { worker } : {}) }), { screen: async () => ["cat"] });
  const box = container(), workers: DeskOwner[] = [];
  const computer = new ComputerUse({ dir: join(dir, "computer"), log: silentLogger, drivers: [], emit: () => undefined, box });
  cleanups.push(() => computer.close());
  const make = () => {
    const d = new WorkerDesktops({ on: o.on ?? true, box, computer, log: silentLogger, workers: () => workers, boxFor: (w) => container(w),
      guardFor: (_w, b, desktop) => new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, log: silentLogger, settings: { command: async () => [...await b.exec(), driver] }, before: (signal) => b.ensure({ signal }),
        ask: async () => ({ behavior: "allow" }), ...computer.guard(desktop, { screenshots: false }) }) });
    cleanups.push(() => d.close());
    return d;
  };
  const text = async (d: WorkerDesktops, caller: string, tool = "desktop_click", args: Record<string, unknown> = { ref_id: "@s1:ok" }) => ((await d.call(caller, tool, args, {})).content[0] as { text: string }).text;
  const boxes = () => Object.fromEntries(Object.entries((JSON.parse(readFileSync(join(fake, "podman.json"), "utf8")) as { boxes: Record<string, { running: boolean }> }).boxes).map(([k, v]) => [k, v.running]));
  const calls = () => (existsSync(join(fake, "calls.jsonl")) ? readFileSync(join(fake, "calls.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[])) : []);
  return { box, container, computer, workers, make, text, boxes, calls, size: (v: string) => { size = v; } };
}
const sock = (c: ComputerUse, desktop: string) => { const s = { data: c.socketData("v".repeat(32), "Ann", desktop), closed: "", close(_c?: number, r?: string) { s.closed ||= r ?? "closed"; }, sendBinary: () => 0, getBufferedAmount: () => 0 }; return s; };

test("each worker has its own, made at its first use; only workers do", async () => {
  const { workers, make, text, boxes, container, computer } = setup();
  workers.push({ name: "fix", created: 1, open: true }, { name: "docs", created: 2, open: true });
  const d = make();
  expect([d.has("worker:fix"), d.has("tg:1"), d.has("worker:nope")]).toEqual([true, false, false]);
  expect(await text(d, "worker:fix")).toContain("delivered");
  expect(boxes()).toEqual({ [container(workers[0]).name]: true });
  await Promise.all([text(d, "worker:docs"), text(d, "worker:docs")]);
  expect(Object.keys(boxes()).sort()).toEqual([container(workers[0]).name, container(workers[1]).name].sort());
  expect((await computer.state()).workers.map((w) => [w.worker, w.desktop, w.state])).toEqual([["fix", "container-desktop/fix", "running"], ["docs", "container-desktop/docs", "running"]]);
});

test("taking one over holds up only its worker", async () => {
  const { workers, make, text, computer } = setup();
  workers.push({ name: "fix", created: 1, open: true }, { name: "docs", created: 2, open: true });
  const d = make();
  await text(d, "worker:fix"); await text(d, "worker:docs");
  const s = sock(computer, "container-desktop/fix");
  computer.screen.open(s as never);
  expect(() => computer.control("take", { by: "Ann", viewer: "v".repeat(32) })).toThrow("open the screen first"); // that is the shared one
  computer.control("take", { by: "Ann", viewer: "v".repeat(32), desktop: "container-desktop/fix" });
  expect(await text(d, "worker:fix")).toContain("Ann has taken over");
  expect(await text(d, "worker:docs")).toContain("delivered");
  expect(() => computer.control("take", { by: "Ann", desktop: "container-desktop/nope" })).toThrow("no desktop");
  // A main daemon sees the desktops of its own workers, and no other's name.
  const mine = { id: "uplink:1", nameOf: (c: string) => (c === "worker:docs" ? "docs" : undefined) };
  expect((await computer.remoteState(mine)).workers.map((w) => w.worker)).toEqual(["docs"]);
  expect(() => computer.remoteControl(mine, "release", { by: "Bob", desktop: "container-desktop/fix" })).toThrow("no desktop");
});

test("stopped with its worker, removed with its home when that is forgotten; a new worker of the name starts afresh", async () => {
  const { workers, make, text, boxes, container, computer, calls } = setup();
  workers.push({ name: "fix", created: 1, open: true });
  const d = make(), first = container(workers[0]).name;
  await text(d, "worker:fix");
  const s = sock(computer, "container-desktop/fix");
  computer.screen.open(s as never);
  workers[0]!.open = false;
  await d.sweep();
  expect(boxes()).toEqual({ [first]: false });
  expect(s.closed).toBe("this desktop is gone");
  expect((await computer.state()).workers).toEqual([]);
  workers[0]!.open = true;
  await text(d, "worker:fix");
  expect(boxes()).toEqual({ [first]: true });
  workers.splice(0, 1, { name: "fix", created: 9, open: true });
  expect(await text(d, "worker:fix")).toContain("delivered");
  expect(boxes()).toEqual({ [first]: true, [container(workers[0]).name]: true });
  await d.sweep();
  expect(boxes()).toEqual({ [container(workers[0]).name]: true });
  expect(calls()).toContainEqual(["volume", "rm", "-f", `${first}-home`]);
});

test("ones left from before are tidied up: gone workers' removed, the rest stopped when the setting is off; the shared one stays", async () => {
  const { workers, make, text, boxes, container, box } = setup();
  workers.push({ name: "fix", created: 1, open: true }, { name: "old", created: 2, open: true });
  await box.ensure();
  const d = make();
  await text(d, "worker:fix"); await text(d, "worker:old");
  await d.close();
  workers.pop();
  const off = new WorkerDesktops({ on: false, sweepMs: 30, box, computer: setup().computer, log: silentLogger, workers: () => workers, boxFor: (w) => container(w), guardFor: () => { throw new Error("not used"); } });
  cleanups.push(() => off.close());
  expect(off.has("worker:fix")).toBe(false);
  await off.sweep();
  expect(boxes()).toEqual({ [box.name]: true, [container(workers[0]).name]: false });
  // Forgotten later, with no event of its own.
  workers.pop();
  for (let i = 0; i < 300 && Object.keys(boxes()).length > 1; i++) await Bun.sleep(10);
  expect(boxes()).toEqual({ [box.name]: true });
});

test("changed settings: a worker's is made anew by itself, with its home", async () => {
  const { workers, make, text, boxes, calls, container, size } = setup();
  workers.push({ name: "fix", created: 1, open: true });
  const a = make();
  await text(a, "worker:fix"); await a.close();
  const before = calls().length;
  size("1024x768");
  expect(await text(make(), "worker:fix")).toContain("delivered");
  const since = calls().slice(before).map((x) => x[0]);
  expect(since).toContain("rm");
  expect(since).not.toContain("volume");
  expect(boxes()).toEqual({ [container(workers[0]).name]: true });
});

test("one that can't be started says why, and is tried again", async () => {
  const { workers, make, text, computer } = setup();
  workers.push({ name: "fix", created: 1, open: true });
  let broken = true;
  const d = make(), o = (d as unknown as { o: { boxFor: (w: DeskOwner) => DesktopContainer } }).o, real = o.boxFor;
  o.boxFor = (w) => { const b = real(w); if (broken) b.ensure = async () => { throw new Error("no space left"); }; return b; };
  expect(await text(d, "worker:fix")).toContain("no space left");
  expect((await computer.state()).workers).toEqual([]);
  broken = false;
  expect(await text(d, "worker:fix")).toContain("delivered");
});
