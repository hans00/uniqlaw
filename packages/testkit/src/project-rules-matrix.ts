// Project rules (docs §8.6.1), run for one provider: whatever its instruction files are (only CLAUDE.md, only
// AGENTS.md, only GEMINI.md, all three, symlinks, copies), a worker started above the project gets each text once,
// and one started in the project gets what its provider does not load by itself, each text once.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelManager, DEFAULT_PERMISSIONS, StateStore, parseSettings, silentLogger, type Profile, type ProviderCapabilities,
} from "@uniqlaw/core";
import { MockPlatform } from "./mock-platform.ts";
import { MockProvider, type MockBehavior } from "./mock-provider.ts";

export type RuleFile = "AGENTS.md" | "CLAUDE.md" | "GEMINI.md";

export interface RulesMatrixCase {
  name: string;
  files: RuleFile[];
  /** How the files are made: own text each, one real AGENTS.md the others link to, or the same text in each. */
  kind: "distinct" | "symlink" | "copy";
}

export const RULES_MATRIX_CASES: RulesMatrixCase[] = [
  { name: "only CLAUDE.md", files: ["CLAUDE.md"], kind: "distinct" },
  { name: "only AGENTS.md", files: ["AGENTS.md"], kind: "distinct" },
  { name: "only GEMINI.md", files: ["GEMINI.md"], kind: "distinct" },
  { name: "AGENTS.md, CLAUDE.md and GEMINI.md", files: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"], kind: "distinct" },
  { name: "CLAUDE.md and GEMINI.md are symlinks to AGENTS.md", files: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"], kind: "symlink" },
  { name: "the same text in all three", files: ["AGENTS.md", "CLAUDE.md", "GEMINI.md"], kind: "copy" },
];

export interface RulesMatrixProvider {
  name: string;
  /** Of the files present in the project, those the provider loads by itself when started in it (the expectation,
   *  written out per provider, not taken from its capabilities). */
  native(present: RuleFile[]): RuleFile[];
  /** Everything the agent is given when it starts in `cwd` (fresh conversation) and reads `file`, then (a second
   *  time, same conversation) reads `again`. */
  deliver(o: { bounds: string; cwd: string; file: string; again: string; scratch: string }): Promise<string[]>;
}

const textOf = (f: RuleFile) => `Rule from ${f}: commit messages start with "${f.split(".")[0]!.toLowerCase()}:".`;
const SHARED = "Shared rule: every PR fills in the template.";
const count = (all: string, s: string) => all.split(s).length - 1;

export function projectRulesMatrix(p: RulesMatrixProvider): void {
  describe(`project rules: ${p.name}`, () => {
    let dir: string;
    let repo: string;
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "uq-prm-")));
      repo = join(dir, "projects", "repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src", "a.ts"), "");
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const make = (c: RulesMatrixCase) => {
      for (const f of c.files) {
        if (c.kind === "distinct") writeFileSync(join(repo, f), textOf(f));
        else if (c.kind === "copy" || f === "AGENTS.md") writeFileSync(join(repo, f), SHARED);
        else symlinkSync("AGENTS.md", join(repo, f));
      }
    };
    const run = (cwd: string) => p.deliver({ bounds: join(dir, "projects"), cwd, file: join(repo, "src", "a.ts"), again: join(repo, "README.md"), scratch: join(dir, "scratch") });

    for (const c of RULES_MATRIX_CASES) {
      test(`${c.name}: started above the project, each text once`, async () => {
        make(c);
        const all = (await run(join(dir, "projects"))).join("\n");
        if (c.kind === "distinct") for (const f of c.files) expect(count(all, textOf(f))).toBe(1);
        else expect(count(all, SHARED)).toBe(1);
        expect(count(all, `## Project rules: ${repo}`)).toBe(1);
      });
      test(`${c.name}: started in the project, what it does not load itself, once`, async () => {
        make(c);
        const native = p.native(c.files);
        const all = (await run(repo)).join("\n");
        if (c.kind === "distinct") {
          for (const f of c.files) expect([f, count(all, textOf(f))]).toEqual([f, native.includes(f) ? 0 : 1]);
        } else {
          expect(count(all, SHARED)).toBe(native.length ? 0 : 1);
        }
        expect(count(all, "## Project rules:")).toBeLessThanOrEqual(1);
      });
    }
  });
}

/** `deliver` for a provider that gets project rules from core (runtime.ts): a worker on a mock provider with the
 *  provider's capabilities, steered into the running turn or given in front of the next one. */
export function deliverThroughCore(caps: ProviderCapabilities): RulesMatrixProvider["deliver"] {
  return async ({ bounds, cwd, file, again, scratch }) => {
    mkdirSync(scratch, { recursive: true });
    const store = new StateStore(join(scratch, "state.db"));
    const reads = (f: string): MockBehavior => async (_input, s) => {
      const t = s.startTurn();
      s.emit({ type: "tool_start", id: `r${t}`, name: "Read", input: { file_path: f } });
      await Bun.sleep(20);
      s.emit({ type: "tool_end", id: `r${t}`, ok: true });
      s.emit({ type: "text", segmentId: t, final: "done" });
      s.endTurn("done", t);
    };
    const provider = new MockProvider("mock", caps);
    provider.behavior = reads(file);
    const prof = (name: string): Profile => ({ name, provider: "mock", permissions: DEFAULT_PERMISSIONS, options: {} });
    const mgr = new ChannelManager({
      log: silentLogger, settings: parseSettings({ profiles: { main: { provider: "mock" }, coder: { provider: "mock" } }, output: { toolStatus: false }, queue: { debounceMs: 0 } }),
      store, projectDir: bounds, instanceId: "test",
      providers: new Map([["mock", provider]]), platforms: new Map([["tg", new MockPlatform()]]),
      profiles: new Map([["main", prof("main")], ["coder", prof("coder")]]),
      gatewayFor: () => undefined, providerEnv: async () => ({}), systemPrompt: async () => ({ fragments: [] }),
    });
    try {
      await mgr.startWorker("cli", { name: "w", profile: "coder", cwd, task: "one", wait: true });
      const s = provider.bySession("worker:w")!;
      s.setBehavior(reads(again));
      await mgr.ask("cli", "worker:w", "two", true);
      return [...s.steers.map((x) => x.text), ...s.sends.map((x) => x.text)].filter((t) => t.includes("## Project rules"));
    } finally {
      await mgr.stop();
      store.close();
    }
  };
}
