// An inbound A2A session (the read-only default tool policy, native memory off as core decides) → the claude launch
// command: only the granted built-in tools, only UniQlaw's MCP server, no reads of .uniqlaw; otherwise like a chat
// (the project path), except that it loads none of the operator's settings files or extraArgs. Uses a fake tmux.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2A_DEFAULT_TOOL_POLICY, DEFAULT_PERMISSIONS, silentLogger, type SessionSpec } from "@uniqlaw/core";
import { ClaudeTmuxProvider } from "../src/provider.ts";
import type { Tmux } from "../src/tmux.ts";

const READY = ["", "─".repeat(60), "❯ ", "─".repeat(60), "  ? for shortcuts", ""].join("\n");
class FakeTmux {
  argv: string[] = [];
  cwd = "";
  async newSession(_n: string, o: { cwd: string; argv: string[] }) { this.argv = o.argv; this.cwd = o.cwd; }
  async capture() { return READY; }
  async paneDead() { return false; }
  async hasSession() { return false; }
  async sendKeys() {}
  async typeLiteral() {}
  async paste() {}
  async killSession() {}
}

const dirs: string[] = [];
const sessionsOpen: { close(): Promise<void> }[] = [];
const provs: ClaudeTmuxProvider[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function launch(isolated: boolean, judge?: "off" | "shadow", keepState?: string, attached = false) {
  const state = keepState ?? mkdtempSync(join(tmpdir(), "uq-tmux-iso-"));
  if (!keepState) dirs.push(state);
  const tmux = new FakeTmux();
  const p = new ClaudeTmuxProvider({ claudePath: "claude", readyTimeoutMs: 2000, width: 100, height: 30, takeOverLegacy: false }, { log: silentLogger, stateDir: state });
  p.tmuxFor = () => tmux as unknown as Tmux;
  provs.push(p);
  const spec: SessionSpec = { sessionId: isolated ? "a2a:alice:c" : "tg:1", cwd: "/home/op/project", instanceId: "t", env: { CLAUDE_CONFIG_DIR: state },
    profile: { name: "main", provider: "claude-tmux", options: { extraArgs: ["--add-dir", "/home/op"] },
      permissions: { ...DEFAULT_PERMISSIONS, level: "strict", approval: { ...DEFAULT_PERMISSIONS.approval,
        ...(judge ? { judge: { provider: "fake", mode: judge, allowAbove: 0.8, timeoutMs: 5000, audit: true } } : {}) } } },
    systemPrompt: { fragments: [{ id: "p", text: "PUBLIC PROMPT" }] },
    mcp: { url: "http://127.0.0.1:1/mcp/x", token: "x", toolNames: [], permissionHookUrl: "http://127.0.0.1:1/hook/x/permission" },
    nativeMemory: !isolated, ...(isolated ? { toolPolicy: A2A_DEFAULT_TOOL_POLICY, remote: true } : {}) };
  const s = await p.open(spec);
  sessionsOpen.push(s);
  if (!attached) s.detach?.();
  const flag = (f: string) => tmux.argv[tmux.argv.indexOf(f) + 1];
  const prompt = readFileSync(flag("--append-system-prompt-file")!, "utf8");
  return { argv: tmux.argv, flag, prompt, state, session: s };
}

test("A2A default policy: read-only built-in tools, --strict-mcp-config, no .uniqlaw reads, memory off; no operator settings files or extraArgs", async () => {
  const { argv, flag, prompt } = await launch(true);
  expect(flag("--tools")!.split(",").sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
  expect(argv).toContain("--strict-mcp-config");
  expect(argv).toContain("--mcp-config");
  expect(flag("--setting-sources")).toBe("");
  expect(flag("--disallowedTools")!.split(" ")).toEqual(expect.arrayContaining(["Read(./.uniqlaw/**)"]));
  expect(flag("--settings")).toBe('{"autoMemoryEnabled":false,"autoDreamEnabled":false}');
  expect(argv).not.toContain("--add-dir");
  expect(prompt).toContain("PUBLIC PROMPT");
});

test("not isolated: chats keep the operator's settings sources, extraArgs and native memory setting", async () => {
  const { argv, prompt } = await launch(false);
  for (const f of ["--tools", "--setting-sources", "--strict-mcp-config", "--settings"]) expect(argv).not.toContain(f);
  expect(argv).toContain("--add-dir");
  expect(prompt).toContain("/home/op/project");
});

test("approval judge on: one --settings naming a 0600 file with the PermissionRequest HTTP hook (also A2A); off: no hook", async () => {
  const hook = { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http", url: "http://127.0.0.1:1/hook/x/permission", timeout: 10 }] }] };
  const chat = await launch(false, "shadow");
  expect(chat.argv.filter((a) => a === "--settings")).toHaveLength(1);
  const file = chat.flag("--settings")!;
  expect(file).toEndWith("settings.json");
  expect(chat.argv.join(" ")).not.toContain("/hook/"); // the hook token never sits in argv
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: hook });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const iso = await launch(true, "shadow");
  expect(JSON.parse(readFileSync(iso.flag("--settings")!, "utf8"))).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false, hooks: hook });
  expect((await launch(false, "off")).argv).not.toContain("--settings");
  expect((await launch(true, "off")).flag("--settings")).toBe('{"autoMemoryEnabled":false,"autoDreamEnabled":false}');
});

test("the hook settings file (it holds a token) is deleted on a judge-off relaunch and when the session closes for good", async () => {
  const on = await launch(false, "shadow");
  const file = on.flag("--settings")!;
  expect(existsSync(file)).toBe(true);
  await launch(false, "off", on.state); // same session dir, judge now off
  expect(existsSync(file)).toBe(false);
  const again = await launch(false, "shadow", on.state, true);
  expect(existsSync(file)).toBe(true);
  await again.session.close();
  expect(existsSync(file)).toBe(false);
});
