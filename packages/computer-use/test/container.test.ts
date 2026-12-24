// The agent's own desktop over a stand-in podman: what is made, when it is reused, what is never shared with it.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { agentDesktop, DESKTOP_NAME, DesktopContainer, Guard, type ActionRecord, type DesktopSettings, type PermissionRequest } from "../src/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const script = join(import.meta.dir, "fake-engine.ts");
function setup(...engines: ("podman" | "docker")[]) {
  if (!engines.length) engines = ["podman"];
  const dir = mkdtempSync(join(tmpdir(), "uq-box-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home"), projectDir = join(home, "proj"), stateDir = join(projectDir, ".uniqlaw"), fake = join(dir, "fake");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(join(home, "docs")); mkdirSync(fake);
  const box = (s: Partial<DesktopSettings> = {}) => new DesktopContainer({ settings: { mounts: [], packages: [], size: "1280x800", network: "internet", engine: "auto", ...s }, projectDir, stateDir, home, instanceId: "My Bot!", log: silentLogger,
    programs: { podman: engines.includes("podman") ? [process.execPath, script, "podman", fake] : ["/nonexistent/podman"], docker: engines.includes("docker") ? [process.execPath, script, "docker", fake] : ["/nonexistent/docker"] } });
  const calls = () => (existsSync(join(fake, "calls.jsonl")) ? readFileSync(join(fake, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);
  const made = () => calls().filter((c) => !["image", "container", "info"].includes(c[0]!)).map((c) => (c[0] === "run" ? (c.includes("-d") ? "create" : "prepare") : c[0]!));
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
  expect(c).toContain(`type=tmpfs,destination=${stateDir},readonly,tmpfs-mode=0555,notmpcopyup`);
  expect(c.join(" ")).not.toContain("--privileged");
});

test("docker: root's runs as the user's own ids, rootless docker as the container's root", async () => {
  for (const [options, user, userns] of [["name=seccomp", `${process.getuid!()}:${process.getgid!()}`, undefined], ["name=seccomp name=userns", `${process.getuid!()}:${process.getgid!()}`, "--userns=host"], ["name=rootless", "0:0", undefined]] as const) {
    const { box, calls, fake, stateDir, made } = setup("docker");
    writeFileSync(join(fake, "docker-options"), options);
    await box({ mounts: ["."] }).ensure();
    const c = calls().find((x) => x[0] === "run" && x.includes("-d"))!;
    expect(c[c.indexOf("--user") + 1]).toBe(user);
    expect(c.find((x) => x.startsWith("--userns"))).toBe(userns);
    expect(c).toContain(`type=tmpfs,destination=${stateDir},readonly,tmpfs-mode=0555`); // docker has no notmpcopyup, and copies nothing
    await box({ mounts: ["."] }).ensure();
    expect(made()).toEqual(["build", "prepare", "create"]);
  }
});

test("auto: podman first, docker when it is the one there or has the desktop already; neither is said", async () => {
  expect((await setup("podman", "docker").box().status()).engine).toBe("podman");
  const both = setup("podman", "docker");
  await both.box({ engine: "docker" }).ensure();
  expect(await both.box().status()).toMatchObject({ engine: "docker", state: "running" });
  expect((await setup("docker").box().status()).engine).toBe("docker");
  await expect(setup("docker").box({ engine: "podman" }).ensure()).rejects.toThrow("needs podman or docker (podman:");
  const rootful = setup("podman");
  writeFileSync(join(rootful.fake, "rootful"), "");
  await expect(rootful.box().ensure()).rejects.toThrow("only rootless podman");
});

test("the home directory, what is around it, and UniQlaw's data are never shared, also not through a link", () => {
  const { box, home, dir } = setup();
  symlinkSync(home, join(dir, "link"));
  for (const m of ["~", "~/", "/", dir, join(dir, "link"), ".uniqlaw", "~/nope"]) expect(() => box({ mounts: [m] }).mounts()).toThrow("computers.desktop.mounts");
  expect(box({ mounts: ["~/docs", "~/docs/"] }).mounts()).toEqual([join(home, "docs")]);
});

test("UniQlaw's data is covered in every mount that leads to it, links included", async () => {
  const { box, calls, projectDir, stateDir, home, dir } = setup();
  symlinkSync(projectDir, join(home, "alias"));
  await box({ mounts: [".", "~/alias"] }).ensure();
  const c = calls().find((x) => x[0] === "run" && x.includes("-d"))!;
  expect(c.filter((x) => x.includes("tmpfs-mode=0555")).map((x) => /destination=([^,]+)/.exec(x)![1]!).sort()).toEqual([join(home, "alias", ".uniqlaw"), stateDir].sort());

  // .uniqlaw itself is a link into a shared folder.
  const o = setup(), kept = join(o.home, "docs", "uq-state");
  rmSync(o.stateDir, { recursive: true }); mkdirSync(kept); symlinkSync(kept, o.stateDir);
  await o.box({ mounts: ["~/docs"] }).ensure();
  expect(o.calls().find((x) => x[0] === "run" && x.includes("-d"))!.join(" ")).toContain(`type=tmpfs,destination=${kept},readonly`);
  expect(() => o.box({ mounts: [kept] }).mounts()).toThrow("UniQlaw's own data");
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

test("a snapshot keeps what was installed; the desktop is made anew from it with other settings", async () => {
  const { box, calls } = setup();
  await expect(box().save("latest")).rejects.toThrow("no desktop yet");
  await box().ensure();
  await box().save("latest");
  await expect(box().save("../x")).rejects.toThrow("a-z");
  expect(await box().saved()).toEqual([{ name: "latest", size: "1 GB", created: "1 hour ago" }]);
  const b = box({ mounts: ["~/docs"] });
  await expect(b.hasSaved("other")).rejects.toThrow('no snapshot "other" (latest)');
  await b.remove(); await b.ensure({ from: "latest" });
  expect(calls().filter((x) => x[0] === "run" && x.includes("-d")).at(-1)!.at(-1)).toMatch(/^localhost\/uniqlaw-desktop-saved\/uniqlaw-desktop-.*:latest$/);
  expect((await b.status()).outdated).toBeUndefined();
  expect(await box({ mounts: ["~/docs"], packages: ["gimp"] }).status()).toMatchObject({ outdated: "image" });
  await b.unsave("latest");
  expect(await b.saved()).toEqual([]);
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
  for (let i = 0; i < 400 && !readFileSync(log, "utf8"); i++) await Bun.sleep(20);
  expect(readFileSync(log, "utf8")).toBe("up\n");
});

test("stopped while the desktop's session still starts: the command never runs", async () => {
  const { box, dir, fake } = setup();
  const b = box(); await b.ensure();
  writeFileSync(join(fake, "slow-session"), "");
  for (const background of [false, true]) {
    const stop = new AbortController(), ran = join(dir, `ran-${background}`);
    setTimeout(() => stop.abort(), 300);
    expect((await b.shell(`touch '${ran}'`, { timeoutMs: 5000, signal: stop.signal, background })).out).toContain("stopped before it ended");
    await Bun.sleep(700);
    expect(existsSync(ran)).toBe(false);
  }
  await b.shell(`touch '${join(dir, "ran")}'`, { timeoutMs: 5000 });
  expect(existsSync(join(dir, "ran"))).toBe(true);
}, 15_000);

test("desktop_exec asks like every other tool, under the desktop's own name, and is logged", async () => {
  const { box, dir, calls, fake } = setup();
  const b = box(), asked: PermissionRequest[] = [], records: ActionRecord[] = [];
  let allow = false;
  const before = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = "unix:///elsewhere.sock";
  const settings = b.driver(process.execPath, join(import.meta.dir, "fake-driver.ts"));
  if (before === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = before;
  settings.env.FAKE_LOG = join(dir, "driver.jsonl");
  const g = new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, settings, local: [b.tool()],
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
  // The driver is started through the same engine as the rest.
  expect(readFileSync(join(fake, "driver-host"), "utf8")).toBe("unix:///elsewhere.sock");
  expect(records.map((r) => [r.driver, r.decision, r.steps[0]!.command])).toEqual([["container-desktop", "deny", "echo hi"], ["container-desktop", "allow", "echo hi"], ["container-desktop", "allow", undefined]]);
});

test("shutting down doesn't wait for an image build", async () => {
  const { box, fake } = setup();
  writeFileSync(join(fake, "slow-build"), "");
  const b = box();
  const g = new Guard({ descriptor: agentDesktop, name: DESKTOP_NAME, settings: { command: () => b.exec() }, before: (signal) => b.ensure({ signal }), log: silentLogger, ask: async () => ({ behavior: "allow" }) });
  const started = g.start(() => undefined);
  await Bun.sleep(500);
  const t = performance.now();
  await g.close(); await started;
  expect(performance.now() - t).toBeLessThan(3000);
});

test("a command stopped by a person ends with everything it started", async () => {
  const { box, dir } = setup();
  const b = box();
  await b.ensure();
  const stop = new AbortController(), t = performance.now();
  const run = b.tool().run({ cmd: `(sleep 2; touch ${join(dir, "late")}) & echo on; touch ${join(dir, "started")}; wait`, cwd: dir }, { signal: stop.signal, timeoutMs: 60_000 });
  for (let i = 0; i < 400 && !existsSync(join(dir, "started")); i++) await Bun.sleep(10);
  stop.abort();
  expect(((await run).content[0] as { text: string }).text).toContain("stopped before it ended");
  expect(performance.now() - t).toBeLessThan(2000);
  await Bun.sleep(2300);
  expect(existsSync(join(dir, "late"))).toBe(false);
});

test("a worker's desktop is made with the engine the shared one has", async () => {
  const { projectDir, stateDir, home, fake } = setup();
  const programs = { podman: [process.execPath, script, "podman", fake], docker: [process.execPath, script, "docker", fake] };
  const box = (engine: "auto" | "docker", o: object = {}) => new DesktopContainer({ settings: { mounts: [], packages: [], size: "1280x800", network: "none", engine }, projectDir, stateDir, home, instanceId: "bot", log: silentLogger, programs, ...o });
  await box("docker").ensure();
  const shared = box("auto"), own = box("auto", { worker: { name: "fix", created: 1 }, shared });
  await own.ensure();
  expect((await own.status()).engine).toBe("docker");
  expect(await shared.workers()).toEqual([{ container: own.name, running: true }]);
});

test("a worker's desktop starts from a snapshot of the shared one, when that is set", async () => {
  const { projectDir, stateDir, home, fake, calls } = setup();
  const box = (o: object = {}) => new DesktopContainer({ settings: { mounts: [], packages: [], size: "1280x800", network: "none", engine: "podman", workersFrom: "tools" }, projectDir, stateDir, home, instanceId: "bot", log: silentLogger, programs: { podman: [process.execPath, script, "podman", fake] }, ...o });
  const shared = box(), made = () => calls().filter((x) => x[0] === "run" && x.includes("-d")).at(-1)!.at(-1);
  await shared.ensure();
  expect(made()).not.toContain("saved");
  const worker = (name: string) => box({ worker: { name, created: 1 }, shared });
  await expect(worker("fix").ensure()).rejects.toThrow('no snapshot "tools"');
  await shared.save("tools");
  await worker("fix").ensure();
  expect(made()).toBe(`localhost/uniqlaw-desktop-saved/${shared.name}:tools`);
  expect((await worker("fix").status()).outdated).toBeUndefined();
});
