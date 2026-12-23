// The agent's own desktop over a stand-in podman: what is made, when it is reused, what is never shared with it.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, DESKTOP_NAME, DesktopContainer, Guard, type ActionRecord, type DesktopSettings, type PermissionRequest } from "../src/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "uq-box-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home"), projectDir = join(home, "proj"), stateDir = join(projectDir, ".uniqlaw"), fake = join(dir, "fake");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(join(home, "docs")); mkdirSync(fake);
  const box = (s: Partial<DesktopSettings> = {}) => new DesktopContainer({ settings: { mounts: [], packages: [], size: "1280x800", network: "internet", ...s }, projectDir, stateDir, home, instanceId: "My Bot!", log: silentLogger,
    podman: [process.execPath, join(import.meta.dir, "fake-podman.ts"), fake] });
  const calls = () => (existsSync(join(fake, "calls.jsonl")) ? readFileSync(join(fake, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);
  const made = () => calls().filter((c) => !["image", "container"].includes(c[0]!)).map((c) => (c[0] === "run" ? (c.includes("-d") ? "create" : "prepare") : c[0]!));
  return { dir, home, projectDir, stateDir, fake, box, calls, made };
}

test("made once, then reused; started again after a stop", async () => {
  const { box, made } = setup();
  await box().ensure(); await box().ensure();
  expect(made()).toEqual(["build", "prepare", "create"]);
  await box().stop(); await box().ensure();
  expect(made().slice(3)).toEqual(["stop", "start"]);
  expect(box().name).toMatch(/^uniqlaw-desktop-my-bot-[0-9a-f]{6}$/);
});

test("runs as the user with a home of its own; UniQlaw's data in a shared project is covered", async () => {
  const { box, calls, projectDir, home, stateDir } = setup();
  await box({ mounts: [".", "~/docs"], network: "none" }).ensure();
  const c = calls().find((x) => x[0] === "run" && x.includes("-d"))!;
  expect(c).toContain("--userns=keep-id");
  expect(c).toContain("--network=none");
  expect(c).toContain(`${projectDir}:${projectDir}:z`);
  expect(c).toContain(`${join(home, "docs")}:${join(home, "docs")}:z`);
  expect(c).toContain(`${box().volume}:${home}`);
  expect(c).toContain(`type=tmpfs,destination=${stateDir},ro=true,tmpfs-mode=0555,notmpcopyup`);
  expect(c.join(" ")).not.toContain("--privileged");
});

test("the home directory, what is around it, and UniQlaw's data are never shared, also not through a link", () => {
  const { box, home, dir } = setup();
  symlinkSync(home, join(dir, "link"));
  for (const m of ["~", "~/", "/", dir, join(dir, "link"), ".uniqlaw", "~/nope"]) expect(() => box({ mounts: [m] }).mounts()).toThrow("computers.desktop.mounts");
  expect(box({ mounts: ["~/docs", "~/docs/"] }).mounts()).toEqual([join(home, "docs")]);
});

test("changed settings: the old desktop isn't used, and isn't thrown away; another image is only reported", async () => {
  const { box, made } = setup();
  await box({ mounts: ["~/docs"] }).ensure();
  await expect(box().ensure()).rejects.toThrow("uniqlaw desktop reset");
  expect(await box().status()).toMatchObject({ state: "running", outdated: "settings" });
  await box({ mounts: ["~/docs"], packages: ["gimp"] }).ensure();
  expect(await box({ mounts: ["~/docs"], packages: ["gimp"] }).status()).toMatchObject({ outdated: "image" });
  expect(made()).toEqual(["build", "prepare", "create"]);
  await box().remove(); await box().ensure();
  expect((await box().status()).outdated).toBeUndefined();
});

test("commands: output, exit code, time limit, background", async () => {
  const { box, home } = setup();
  const b = box(); await b.ensure();
  expect(await b.shell("pwd; echo oops >&2; exit 3", { timeoutMs: 5000 })).toEqual({ code: 3, out: `${home}\noops` });
  const long = await b.shell("seq 1 20000", { timeoutMs: 5000 });
  expect(long.out.length).toBeLessThan(30_000);
  expect(long.out).toStartWith("1\n2\n"); expect(long.out).toEndWith("20000");
  expect((await b.shell("sleep 20", { timeoutMs: 1000 })).out).toContain("stopped after 1 s");
  const t = performance.now();
  const bg = await b.shell("echo up; sleep 3", { background: true, timeoutMs: 5000 });
  expect(performance.now() - t).toBeLessThan(2500);
  const log = /goes to (\S+)/.exec(bg.out)![1]!;
  cleanups.push(() => rmSync(log, { force: true }));
  for (let i = 0; i < 50 && !readFileSync(log, "utf8"); i++) await Bun.sleep(20);
  expect(readFileSync(log, "utf8")).toBe("up\n");
});

test("desktop_exec asks like every other tool, under the desktop's own name, and is logged", async () => {
  const { box, dir, calls } = setup();
  const b = box(), asked: PermissionRequest[] = [], records: ActionRecord[] = [];
  let allow = false;
  const g = new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, settings: { command: [...b.exec(), process.execPath, join(import.meta.dir, "fake-driver.ts")], headed: true, env: { FAKE_LOG: join(dir, "driver.jsonl") } }, local: [b.tool()],
    before: (signal) => b.ensure({ signal }), log: silentLogger, ask: async (_c, r) => { asked.push(r); return allow ? { behavior: "allow" } : { behavior: "deny", message: "no" }; }, record: (r) => records.push(r) });
  cleanups.push(() => g.close());
  await g.start(() => undefined);
  expect(g.tools.map((t) => t.name)).toContain("desktop_exec");
  const n = calls().length;
  expect((await g.call("tg:1", "desktop_exec", { cmd: "echo hi" })).isError).toBe(true);
  expect(calls()).toHaveLength(n);
  allow = true;
  expect((await g.call("tg:1", "desktop_exec", { cmd: "echo hi" })).content).toEqual([{ type: "text", text: "hi" }]);
  await g.call("tg:1", "desktop_click", { ref_id: "@s1:ok" });
  expect(asked.map((a) => a.tool)).toEqual(["mcp__container-desktop__desktop_exec", "mcp__container-desktop__desktop_exec", "mcp__container-desktop__desktop_click"]);
  expect(asked[0]!.input).toMatchObject({ args: { cmd: "echo hi" } });
  expect(records.map((r) => [r.driver, r.decision, r.steps[0]!.command])).toEqual([["container-desktop", "deny", "echo hi"], ["container-desktop", "allow", "echo hi"], ["container-desktop", "allow", undefined]]);
});

test("shutting down doesn't wait for an image build", async () => {
  const { box, fake } = setup();
  writeFileSync(join(fake, "slow-build"), "");
  const b = box();
  const g = new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, settings: { command: b.exec() }, before: (signal) => b.ensure({ signal }), log: silentLogger, ask: async () => ({ behavior: "allow" }) });
  const started = g.start(() => undefined);
  await Bun.sleep(500);
  const t = performance.now();
  await g.close(); await started;
  expect(performance.now() - t).toBeLessThan(3000);
});
