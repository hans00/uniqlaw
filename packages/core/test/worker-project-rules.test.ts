// Project rules for workers through core (docs §8.6.1): a provider without its own hook (Codex, …) gets a project's
// rules steered into the running turn when a tool call first enters it; a provider with the hook (Claude) gets
// SessionSpec.projectRules instead. Every task to a worker carries the task note.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, ChannelManager, StateStore, parseSettings, silentLogger, type Profile, type ProviderCapabilities } from "../src/index.ts";
import { CAPS, FakePlatform, FakeProvider, type Script } from "./fakes.ts";

let dir: string;
let store: StateStore;
let managers: ChannelManager[] = [];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-wpr-")));
  mkdirSync(join(dir, "repo", ".git"), { recursive: true });
  writeFileSync(join(dir, "repo", "AGENTS.md"), "Commit messages: type(scope): summary.");
  mkdirSync(join(dir, "plain"));
  store = new StateStore(join(dir, "state.db"));
});
afterEach(async () => {
  for (const m of managers) await m.stop();
  managers = [];
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(script: Script, caps: ProviderCapabilities = CAPS, settings: Record<string, unknown> = {}) {
  const s = parseSettings({ profiles: { main: { provider: "fake" }, coder: { provider: "fake" } }, output: { toolStatus: false }, queue: { debounceMs: 0 }, ...settings });
  const provider = new FakeProvider(script, caps);
  const prof = (name: string): Profile => ({ name, provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} });
  const mgr = new ChannelManager({
    log: silentLogger, settings: s, store, projectDir: dir, instanceId: "test",
    providers: new Map([["fake", provider]]), platforms: new Map([["tg", new FakePlatform()]]),
    profiles: new Map([["main", prof("main")], ["coder", prof("coder")]]),
    gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
  });
  managers.push(mgr);
  return { mgr, provider };
}

/** A turn that reads `file` (a tool call) and then answers. */
const reads = (file: string): Script => async (_input, s) => {
  s.emit({ type: "tool_start", id: `r${s.turnId()}`, name: "Read", input: { file_path: file } });
  await Bun.sleep(20);
  s.emit({ type: "tool_end", id: `r${s.turnId()}`, ok: true }, { type: "text", segmentId: "a", final: "done" }, { type: "turn_end", turnId: s.turnId(), reason: "done" });
};

test("steered into the running turn once per project; nothing for a directory without rules", async () => {
  const { mgr, provider } = setup(reads("repo/src/x.ts"));
  // cwd above the repositories (~/Projects style)
  await mgr.startWorker("cli", { name: "w", profile: "coder", cwd: ".", task: "fix it", wait: true });
  const s = provider.sessions.get("worker:w")!;
  expect(s.steered.length).toBe(1);
  expect(s.steered[0]!.text).toContain(`## Project rules: ${join(dir, "repo")}`);
  expect(s.steered[0]!.text).toContain("Commit messages: type(scope): summary.");
  // the task carries the note, under its source line
  expect(s.sent[0]!.text).toContain("that project's own rules (AGENTS.md / CLAUDE.md, its skills, PR and issue templates) take precedence");
  // same project again: nothing more
  await mgr.ask("cli", "worker:w", "and again", true);
  expect(s.steered.length).toBe(1);
  // no rules there: nothing
  provider.script = reads("plain/y.txt");
  await mgr.ask("cli", "worker:w", "elsewhere", true);
  expect(s.steered.length).toBe(1);
  expect(s.sent.every((t) => !t.text.includes("## Project rules"))).toBe(true);
});

test("a provider that can't steer gets them in front of the next turn", async () => {
  const { mgr, provider } = setup(reads("repo/x.ts"), { ...CAPS, steer: false });
  await mgr.startWorker("cli", { name: "w", profile: "coder", cwd: ".", task: "one", wait: true });
  await mgr.ask("cli", "worker:w", "two", true);
  const s = provider.sessions.get("worker:w")!;
  expect(s.steered.length).toBe(0);
  expect(s.sent[1]!.text.startsWith(`## Project rules: ${join(dir, "repo")}`)).toBe(true);
});

test("a provider with its own hook gets SessionSpec.projectRules and no steer; off in settings: neither, no note", async () => {
  const { mgr, provider } = setup(reads("repo/x.ts"), { ...CAPS, projectRulesHook: true });
  await mgr.startWorker("cli", { name: "w", profile: "coder", cwd: ".", task: "one", wait: true });
  const spec = provider.specs.find((x) => x.sessionId === "worker:w") as { projectRules?: { bounds: string[]; maxBytes: number } };
  expect(spec.projectRules).toEqual({ bounds: [dir], maxBytes: 8000 });
  expect(provider.sessions.get("worker:w")!.steered.length).toBe(0);
  // a chat session is no worker: nothing
  expect((provider.specs.find((x) => x.sessionId !== "worker:w") as { projectRules?: unknown } | undefined)?.projectRules).toBeUndefined();

  const off = setup(reads("repo/x.ts"), CAPS, { workers: { projectRules: { enabled: false, taskNote: "" } } });
  await off.mgr.startWorker("cli", { name: "v", profile: "coder", cwd: ".", task: "one", wait: true });
  const s = off.provider.sessions.get("worker:v")!;
  expect(s.steered.length).toBe(0);
  expect(s.sent[0]!.text).not.toContain("take precedence");
});

test("/new starts over: the project's rules are given again", async () => {
  const { mgr, provider } = setup(reads("repo/x.ts"));
  await mgr.startWorker("cli", { name: "w", profile: "coder", cwd: ".", task: "one", wait: true });
  await mgr.runtimes.get("worker:w")!.reset();
  await mgr.ask("cli", "worker:w", "two", true);
  expect(provider.sessions.get("worker:w")!.steered.length).toBe(1);
  expect(store.get("project-rules:worker:w")).toBeTruthy();
});
