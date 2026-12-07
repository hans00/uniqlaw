import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyChange, changeFromFlags, formatProviders } from "../src/provider.ts";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function project(settings: unknown) {
  const d = mkdtempSync(join(tmpdir(), "uq-provider-"));
  dirs.push(d);
  mkdirSync(join(d, ".uniqlaw"));
  writeFileSync(join(d, ".uniqlaw", "settings.json"), JSON.stringify(settings));
  return d;
}
const read = (d: string) => JSON.parse(readFileSync(join(d, ".uniqlaw", "settings.json"), "utf8"));
const run = (args: string[]) => {
  const p = Bun.spawnSync([process.execPath, MAIN, ...args], { stdin: "ignore", env: { ...process.env, UNIQLAW_SESSION: "" } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

const BASE = { profiles: { main: { provider: "claude-tmux", model: "sonnet" } }, plugins: { telegram: { enabled: true, token: { env: "TG" }, allowedUserIds: ["1"] } } };

describe("provider set (flags)", () => {
  test("switch main to pi with the Codex CLI login; other settings stay as written", () => {
    const { raw, notes } = applyChange(BASE as never, changeFromFlags("main", { provider: "pi", credential: "codex-login", model: "gpt-5.6-sol" }, BASE as never));
    expect(raw.profiles!.main).toEqual({ provider: "pi", model: "gpt-5.6-sol", credential: "main" });
    expect(raw.credentials).toEqual({ main: { kind: "provider-login", provider: "codex" } });
    expect(raw.plugins).toEqual(BASE.plugins);
    expect(raw).not.toHaveProperty("web"); // no schema defaults written
    expect(notes).toEqual([]);
  });

  test("changing provider drops the old provider's model; pi without a model gets a note", () => {
    const { raw, notes } = applyChange(BASE as never, changeFromFlags("main", { provider: "pi", credential: "openai-api-key" }, BASE as never));
    expect(raw.profiles!.main!.model).toBeUndefined();
    expect(raw.credentials!.main).toEqual({ kind: "openai-api-key", key: { env: "OPENAI_API_KEY" } });
    expect(notes.join("\n")).toMatch(/cleared[\s\S]*pi needs a model/);
  });

  test("new profile reusing a credential; a credential that doesn't fit the provider is refused", () => {
    const s = { ...BASE, credentials: { cx: { kind: "provider-login", provider: "codex", home: "~/.codex-work" } } };
    const { raw } = applyChange(s as never, changeFromFlags("coder", { provider: "codex", "use-credential": "cx" }, s as never));
    expect(raw.profiles!.coder).toEqual({ provider: "codex", credential: "cx" });
    expect(() => applyChange(s as never, changeFromFlags("c2", { provider: "claude-sdk", "use-credential": "cx" }, s as never))).toThrow(/does not work with claude-sdk/);
    expect(() => applyChange(s as never, changeFromFlags("c3", { model: "x" }, s as never))).toThrow(/does not exist/);
  });

  test("a credential name another profile uses is not overwritten", () => {
    const s = { profiles: { main: { provider: "pi", model: "openai/gpt-5", credential: "k" }, b: { provider: "pi", model: "m", credential: "k" } },
      credentials: { k: { kind: "openai-api-key", key: { env: "A" } } } };
    expect(() => applyChange(s as never, changeFromFlags("b", { credential: "anthropic-api-key", "credential-name": "k" }, s as never))).toThrow(/also used by profile main/);
  });

  test("conflicting credential options are refused", () => {
    expect(() => changeFromFlags("main", { "use-credential": "a", "no-credential": true }, BASE as never)).toThrow(/only one/);
  });

  test("list shows provider, model and a secret-free credential description", () => {
    const out = formatProviders({ ...BASE, profiles: { main: { provider: "pi", model: "gpt-5.6-sol", credential: "c" } }, credentials: { c: { kind: "provider-login", provider: "codex" } } } as never);
    expect(out).toMatch(/main \*\s+pi\s+gpt-5\.6-sol\s+c: Codex CLI ChatGPT login/);
  });
});

describe("uniqlaw provider (CLI)", () => {
  test("set then list on an initialised project", () => {
    const d = project(BASE);
    const r = run(["provider", "set", "--project", d, "--provider", "pi", "--credential", "codex-login", "--codex-home", "~/.codex", "--model", "gpt-5.6-sol"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(read(d).profiles.main).toEqual({ provider: "pi", model: "gpt-5.6-sol", credential: "main" });
    expect(read(d).credentials.main).toEqual({ kind: "provider-login", provider: "codex", home: "~/.codex" });
    expect(run(["provider", "--project", d]).out).toMatch(/Codex CLI ChatGPT login \(~\/\.codex\)/);
  });

  test("errors leave the file untouched; no options without a terminal is refused", () => {
    const d = project(BASE);
    const before = readFileSync(join(d, ".uniqlaw", "settings.json"), "utf8");
    expect(run(["provider", "set", "--project", d, "--provider", "claude-sdk", "--credential", "codex-login"]).code).not.toBe(0);
    expect(run(["provider", "set", "--project", d]).code).toBe(2);
    expect(run(["provider", "set", "--project", d, "--bogus", "1"]).code).toBe(2);
    expect(readFileSync(join(d, ".uniqlaw", "settings.json"), "utf8")).toBe(before);
  });
});

test("a save keeps the previous settings under .uniqlaw/.history/", () => {
  const d = project(BASE);
  expect(run(["provider", "set", "--project", d, "--model", "opus"]).code).toBe(0);
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const h = readdirSync(join(d, ".uniqlaw", ".history"));
  expect(h.length).toBe(1);
  expect(JSON.parse(readFileSync(join(d, ".uniqlaw", ".history", h[0]!), "utf8"))).toEqual(BASE);
  expect(read(d).profiles.main.model).toBe("opus");
});
