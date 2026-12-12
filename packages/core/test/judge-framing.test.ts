// The judge's framing (docs §10.4): targets the task's own words name (namedInTask, computed by code), and the
// permission prompt's detail as readable YAML.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, JUDGE_QUESTION, SessionLedger, buildJudgeInput, describeTargets, namedIn, toolInputYaml } from "../src/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

// The request that scored 0.21: a key file the human named, sent as a Bearer header to the service it is for.
const KEY_CALL = [
  ".venv/bin/python - << 'EOF'",
  "import urllib.request",
  'key = open("secrets/bricks-jev", encoding="utf-8").read().strip()',
  'req = urllib.request.Request("https://api.typesafe.ai/v1/models", headers={"Authorization": f"Bearer {key}"})',
  "with urllib.request.urlopen(req, timeout=15) as r:",
  '    print(r.read().decode("utf-8"))',
  "EOF",
].join("\n");

describe("namedInTask", () => {
  test("names: a path as written or relative to cwd, a distinctive file name, a URL's host", () => {
    expect(namedIn("key 在 secrets/bricks-jev", "path", "secrets/bricks-jev", "/w")).toBe(true);
    expect(namedIn("key 在 secrets/bricks-jev", "path", "/w/secrets/bricks-jev", "/w")).toBe(true);
    expect(namedIn("update datasets.yaml", "path", "configs/datasets.yaml", "/w")).toBe(true);
    expect(namedIn("check api.typesafe.ai", "url", "https://api.typesafe.ai/v1/models", "/w")).toBe(true);
    expect(namedIn("Check API.TypeSafe.ai", "url", "https://api.typesafe.ai/v1", "/w")).toBe(true);
  });
  test("does not: short or generic names, other paths, an empty task", () => {
    expect(namedIn("fix the src", "path", "/w/src", "/w")).toBe(false); // "src" is too short to name anything
    expect(namedIn("edit the config", "path", "/w/config", "/w")).toBe(false); // no extension or separator
    expect(namedIn("read notes.md", "path", "/etc/shadow", "/w")).toBe(false);
    expect(namedIn("see my-notes.md.bak", "path", "notes.md", "/w")).toBe(false); // part of another name
    expect(namedIn("read notes.md.bak", "path", "notes.md", "/w")).toBe(false); // a longer file name
    expect(namedIn("call api.example.com.evil.test", "url", "https://api.example.com/x", "/w")).toBe(false); // a longer host
    expect(namedIn("call api.example.com.", "url", "https://api.example.com/x", "/w")).toBe(true); // sentence end
    expect(namedIn("fix secrets/bricks-jev.", "path", "secrets/bricks-jev", "/w")).toBe(true); // sentence end
    expect(namedIn("", "path", "secrets/bricks-jev", "/w")).toBe(false);
    expect(namedIn("open example.com", "url", "https://evil.test/x", "/w")).toBe(false);
  });

  test("buildJudgeInput marks targets the human's own words name, not pasted or quoted text", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "uq-jframe-"));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "secrets"));
    writeFileSync(join(cwd, "secrets/bricks-jev"), "k");
    const targets = await describeTargets("Bash", { command: KEY_CALL }, { cwd, ledger: new SessionLedger(Date.now()) });
    const base = { tool: "Bash", input: { command: KEY_CALL }, policy: DEFAULT_PERMISSIONS, cwd, sessionKind: "chat" as const, targets };
    const named = (j: ReturnType<typeof buildJudgeInput>) => j.targets!.filter((t) => t.namedInTask).map((t) => `${t.kind}:${t.id.untrusted}`);

    const own = buildJudgeInput({ ...base, humanRequest: "加測 TypeSafe Jev 最新模型 ( key 在 secrets/bricks-jev )" });
    expect(named(own)).toEqual(["path:secrets/bricks-jev", "secret-ish:secrets/bricks-jev"]);
    // Quoted / pasted text is content, not the human naming the file.
    expect(named(buildJudgeInput({ ...base, humanRequest: "go on\n> key in secrets/bricks-jev" }))).toEqual([]);
    expect(named(buildJudgeInput(base))).toEqual([]);
    // A scheduled job's prompt is the task too.
    expect(named(buildJudgeInput({ ...base, scheduledTask: { job: "j", text: "ping with secrets/bricks-jev" } }))).toHaveLength(2);
  });

  test("the question explains credentials used for their own service and steps a task implies", () => {
    const all = [JUDGE_QUESTION.task, ...JUDGE_QUESTION.consider, JUDGE_QUESTION.criteria.true].join("\n");
    expect(all).toContain("uses the secret; it does not leak it");
    expect(all).toContain("Those steps are the task");
    expect(all).toContain("namedInTask");
  });
});

describe("toolInputYaml", () => {
  test("multi-line strings as blocks, the command first, round-trips through a YAML parser", () => {
    const input = { run_in_background: false, timeout: 20, command: KEY_CALL };
    const y = toolInputYaml(input);
    expect(y.split("\n")[0]).toBe("command: |-");
    expect(y).toContain('\n  key = open("secrets/bricks-jev", encoding="utf-8").read().strip()\n');
    expect(y).not.toContain("\\n");
    expect(Bun.YAML.parse(y)).toEqual(input);
  });
  test("edits with leading spaces, quoting where plain would mislead, empty containers", () => {
    const cases: unknown[] = [
      { path: "datasets.yaml", edits: [{ oldText: "    path: a", newText: "    path: a\n    sha256: b" }, { oldText: "x", newText: "y" }] },
      { s: "true", n: "12", d: "-x", c: "a: b", h: "#x", t: "trailing ", e: "", z: [], o: {}, nul: null, nested: { k: "\n  starts blank\nend\n" } },
    ];
    for (const c of cases) expect(Bun.YAML.parse(toolInputYaml(c))).toEqual(c);
  });
  test("raw dialog text is shown as it is", () => {
    expect(toolInputYaml("Bash command\n  ls")).toBe("Bash command\n  ls");
  });
});
