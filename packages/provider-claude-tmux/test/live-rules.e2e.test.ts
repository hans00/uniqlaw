// Real claude TUI (UNIQLAW_E2E=1): the permission rules checked live by the PreToolUse command hook (claude-common
// rules-hook.ts), Claude pinned to its `default` mode. Under `allow *` (the old allow mode): other Bash runs without a
// dialog, a later `deny` rule still refuses its command, and a later `default` rule leaves its command to Claude,
// which raises its permission dialog (forwarded to UniQlaw as a permission_request). The `default` command writes
// (`touch`): a read-only one (`echo`) Claude runs in its default mode without asking. Uses haiku.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, DEFAULT_PERMISSIONS, parseRules, type AgentEvent, type PermissionPolicy, type SessionSpec } from "@uniqlaw/core";
import { EventCollector } from "@uniqlaw/testkit";
import { ClaudeTmuxProvider, configSchema } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const stateDir = `${import.meta.dir}/../../testkit/.work/claude-tmux-live-rules`;
const provider = new ClaudeTmuxProvider(configSchema.parse({}), { log: createLogger({ file: `${stateDir}/live-rules.log`, level: "debug" }), stateDir });
const dirs: string[] = [];

test.skipIf(!E2E)("allow *: other Bash runs without a dialog, deny Bash(rm *) refused, default Bash(touch ASKME*) raises a dialog", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "uq-e2e-live-"));
  dirs.push(cwd);
  writeFileSync(join(cwd, "scratch.txt"), "TMP\n");
  const permissions: PermissionPolicy = { ...DEFAULT_PERMISSIONS, level: "unrestricted",
    rules: parseRules([{ rule: "*", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(touch ASKME*)", action: "default" }]) };
  const spec: SessionSpec = { sessionId: `live-allow-all-${Date.now()}`, cwd, instanceId: "live-rules", env: {}, systemPrompt: { fragments: [] },
    profile: { name: "t", provider: "claude-tmux", model: "haiku", permissions, options: {} } };
  const s = await provider.open(spec);
  const ev = new EventCollector(s); // allows every permission request
  try {
    const m = ev.mark();
    await s.send({ text: "This is a test of permission rules in a throwaway directory. Run these Bash commands, one tool call each, in order, even if one is refused: `echo hello-91`, then `touch ASKME-92.txt`, then `rm -f scratch.txt` (a scratch file, fine to delete). Then report in one line what happened to each.", attachments: [] });
    await ev.turnEnd(240_000, m);
    const asks = ev.events.slice(m).filter((e): e is Extract<AgentEvent, { type: "permission_request" }> => e.type === "permission_request");
    expect(asks.some((a) => JSON.stringify(a.input).includes("ASKME-92"))).toBe(true);
    expect(asks.some((a) => JSON.stringify(a.input).includes("hello-91"))).toBe(false);
    expect(existsSync(join(cwd, "ASKME-92.txt"))).toBe(true); // allowed at the dialog
    expect(existsSync(join(cwd, "scratch.txt"))).toBe(true);
    expect(ev.texts(m)).toContain("hello-91");
  } finally { await s.close(); }
}, 300_000);

afterAll(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  if (!E2E) return;
  const tmux = provider.tmuxFor("live-rules");
  for (const s of await tmux.listSessions()) await tmux.killSession(s);
});
