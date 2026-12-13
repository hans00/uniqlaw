// An inbound A2A session (the read-only default tool policy, native memory off as core decides) → the claude launch
// command: only the granted built-in tools, only UniQlaw's MCP server, no reads of .uniqlaw; otherwise like a chat
// (the project path), except that it loads none of the operator's settings files or extraArgs. Uses a fake tmux.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PERMISSIONS_FILE, parsePermissionsFile, resolvePermissions, silentLogger, toolPolicyOf, type PermissionPolicy, type SessionSpec,
} from "@uniqlaw/core";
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

/** The permissions core resolves from the default permissions.json for a chat (level strict) or an inbound A2A call. */
function perms(isolated: boolean, o: { level?: PermissionPolicy["level"]; judge?: "off" | "shadow" } = {}): PermissionPolicy {
  const f = parsePermissionsFile({ ...DEFAULT_PERMISSIONS_FILE, level: o.level ?? "strict" });
  const p = resolvePermissions(f, { channelKey: isolated ? "a2a:alice:c" : "tg:1", kind: isolated ? "a2a" : "chat", profile: "main" });
  return { ...p, ...(o.judge ? { judge: { provider: "fake", mode: o.judge, allowAbove: 0.8, timeoutMs: 5000, audit: true } } : {}) };
}

async function launch(isolated: boolean, judge?: "off" | "shadow", keepState?: string, attached = false, level?: PermissionPolicy["level"]) {
  const state = keepState ?? mkdtempSync(join(tmpdir(), "uq-tmux-iso-"));
  if (!keepState) dirs.push(state);
  const tmux = new FakeTmux();
  const p = new ClaudeTmuxProvider({ claudePath: "claude", readyTimeoutMs: 2000, width: 100, height: 30, takeOverLegacy: false }, { log: silentLogger, stateDir: state });
  p.tmuxFor = () => tmux as unknown as Tmux;
  provs.push(p);
  const spec: SessionSpec = { sessionId: isolated ? "a2a:alice:c" : "tg:1", cwd: "/home/op/project", instanceId: "t", env: { CLAUDE_CONFIG_DIR: state },
    profile: { name: "main", provider: "claude-tmux", options: { extraArgs: ["--add-dir", "/home/op"] },
      permissions: perms(isolated, { ...(judge ? { judge } : {}), ...(level ? { level } : {}) }) },
    systemPrompt: { fragments: [{ id: "p", text: "PUBLIC PROMPT" }] },
    mcp: { url: "http://127.0.0.1:1/mcp/x", token: "x", toolNames: [], permissionHookUrl: "http://127.0.0.1:1/hook/x/permission" },
    nativeMemory: !isolated, ...(isolated ? { toolPolicy: toolPolicyOf(perms(true).rules)!, remote: true } : {}) };
  const s = await p.open(spec);
  sessionsOpen.push(s);
  if (!attached) s.detach?.();
  const flag = (f: string) => tmux.argv[tmux.argv.indexOf(f) + 1];
  const prompt = readFileSync(flag("--append-system-prompt-file")!, "utf8");
  const settings = () => JSON.parse(readFileSync(flag("--settings")!, "utf8")) as { hooks?: Record<string, { matcher?: string; hooks: { type?: string; command?: string; url?: string; timeout?: number }[] }[]> } & Record<string, unknown>;
  return { argv: tmux.argv, flag, prompt, state, session: s, settings };
}

test("A2A default policy: read-only built-in tools, --strict-mcp-config, no .uniqlaw reads, memory off; no operator settings files or extraArgs", async () => {
  const { argv, flag, prompt, settings } = await launch(true);
  expect(flag("--tools")!.split(",").sort()).toEqual(["Glob", "Grep", "LSP", "NotebookRead", "Read", "WebFetch", "WebSearch"]);
  expect(argv).toContain("--strict-mcp-config");
  expect(argv).toContain("--mcp-config");
  expect(flag("--setting-sources")).toBe("");
  expect(flag("--disallowedTools") ?? "").not.toContain(".uniqlaw");
  const st = settings(); // memory off, and the rules hook
  expect(st).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
  expect(Object.keys(st.hooks!)).toEqual(["PreToolUse"]);
  expect(argv).not.toContain("--add-dir");
  expect(prompt).toContain("PUBLIC PROMPT");
});

test("not isolated: chats keep the operator's settings sources, extraArgs and native memory setting", async () => {
  const { argv, prompt, settings } = await launch(false);
  for (const f of ["--tools", "--setting-sources", "--strict-mcp-config"]) expect(argv).not.toContain(f);
  expect(settings()).toEqual({ hooks: { PreToolUse: expect.any(Array) } }); // the strict preset's rules, checked live
  expect(argv).toContain("--add-dir");
  expect(prompt).toContain("/home/op/project");
  // No rules at all (unrestricted, no table rules for a chat): no hook, no --settings.
  expect((await launch(false, undefined, undefined, false, "unrestricted")).argv).not.toContain("--settings");
});

test("rules hook: a PreToolUse command hook reading the session's rules file; the file follows the rules on every open", async () => {
  const a = await launch(false);
  const st = a.settings();
  const h = st.hooks!.PreToolUse![0]!;
  expect(h).toMatchObject({ matcher: "*", hooks: [{ type: "command", timeout: 30 }] });
  const cmd = h.hooks[0]!.command!;
  expect(cmd).toContain("pretool-hook.ts");
  const rulesFile = join(a.state, "claude-tmux", "tg-1", "rules.json");
  expect(cmd).toContain(rulesFile);
  const r = JSON.parse(readFileSync(rulesFile, "utf8"));
  expect(r.cwd).toBe("/home/op/project");
  expect(r.rules.map((x: { source: string }) => x.source)).toContain("deny Bash");
  // Same session dir, no rules now: the rules file and the settings file go.
  await launch(false, undefined, a.state, false, "unrestricted");
  expect(existsSync(rulesFile)).toBe(false);
  expect(existsSync(a.flag("--settings")!)).toBe(false);
});

test("approval judge on: one --settings naming a 0600 file with the PermissionRequest HTTP hook (also A2A); off: no hook", async () => {
  const hook = { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http", url: "http://127.0.0.1:1/hook/x/permission", timeout: 10 }] }] };
  const chat = await launch(false, "shadow");
  expect(chat.argv.filter((a) => a === "--settings")).toHaveLength(1);
  const file = chat.flag("--settings")!;
  expect(file).toEndWith("settings.json");
  expect(chat.argv.join(" ")).not.toContain("/hook/"); // the hook token never sits in argv
  expect(chat.settings().hooks!.PermissionRequest).toEqual(hook.PermissionRequest);
  expect(chat.settings().hooks!.PreToolUse).toHaveLength(1);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const iso = await launch(true, "shadow");
  expect(iso.settings()).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false, hooks: hook });
  expect((await launch(false, "off")).settings().hooks!.PermissionRequest).toBeUndefined();
  expect((await launch(true, "off")).settings().hooks!.PermissionRequest).toBeUndefined();
  expect((await launch(false, "shadow", undefined, false, "unrestricted")).settings()).toEqual({ hooks: hook });
});

test("the hook settings file (it holds a token) is deleted on a hook-less relaunch and when the session closes for good", async () => {
  const on = await launch(false, "shadow", undefined, false, "unrestricted");
  const file = on.flag("--settings")!;
  expect(existsSync(file)).toBe(true);
  await launch(false, "off", on.state, false, "unrestricted"); // same session dir, judge now off, no rules
  expect(existsSync(file)).toBe(false);
  await launch(false, "off", on.state); // rules but no judge: the file holds no token any more
  expect(readFileSync(file, "utf8")).not.toContain("/hook/");
  const again = await launch(false, "shadow", on.state, true);
  expect(existsSync(file)).toBe(true);
  await again.session.close();
  expect(existsSync(file)).toBe(false);
});
