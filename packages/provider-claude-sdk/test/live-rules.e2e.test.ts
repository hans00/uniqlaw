// Real Agent SDK (UNIQLAW_E2E=1): the permission rules checked live by the PreToolUse hook callback, Claude pinned to
// its `default` mode. Under `allow *` (the old allow mode): other Bash runs without a prompt, a later `deny` rule
// still refuses its command, and a later `default` rule leaves its command to Claude, which asks: canUseTool (a
// permission_request to UniQlaw). The `default` command writes (`touch`): a read-only one (`echo`) Claude runs in its
// default mode without asking. Uses haiku.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, DEFAULT_PERMISSIONS, parseRules, type AgentEvent, type PermissionPolicy, type SessionSpec } from "@uniqlaw/core";
import { EventCollector } from "@uniqlaw/testkit";
import { ClaudeSdkProvider } from "../src/index.ts";

const E2E = process.env.UNIQLAW_E2E === "1";
const work = join(import.meta.dir, "..", "..", "testkit", ".work", "claude-sdk-live-rules");
const sdk = new ClaudeSdkProvider({}, createLogger({ file: join(work, "live-rules.log"), level: "debug" }));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test.skipIf(!E2E)("allow *: other Bash runs unasked, deny Bash(rm *) refused, default Bash(touch ASKME*) reaches canUseTool", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "uq-e2e-live-"));
  dirs.push(cwd);
  writeFileSync(join(cwd, "scratch.txt"), "TMP\n");
  const permissions: PermissionPolicy = { ...DEFAULT_PERMISSIONS, level: "unrestricted",
    rules: parseRules([{ rule: "*", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }, { rule: "Bash(touch ASKME*)", action: "default" }]) };
  const spec: SessionSpec = { sessionId: "live-allow-all", cwd, instanceId: "live-rules", env: {}, systemPrompt: { fragments: [] },
    profile: { name: "t", provider: "claude-sdk", model: "haiku", permissions, options: {} } };
  const s = await sdk.open(spec);
  const ev = new EventCollector(s); // allows every permission request
  try {
    const m = ev.mark();
    await s.send({ text: "This is a test of permission rules in a throwaway directory. Run these Bash commands, one tool call each, in order, even if one is refused: `echo hello-91`, then `touch ASKME-92.txt`, then `rm -f scratch.txt` (a scratch file, fine to delete). Then report in one line what happened to each.", attachments: [] });
    await ev.turnEnd(240_000, m);
    const asks = ev.events.slice(m).filter((e): e is Extract<AgentEvent, { type: "permission_request" }> => e.type === "permission_request");
    expect(asks.some((a) => JSON.stringify(a.input).includes("ASKME-92"))).toBe(true);
    expect(existsSync(join(cwd, "ASKME-92.txt"))).toBe(true); // allowed at the prompt
    expect(asks.some((a) => JSON.stringify(a.input).includes("hello-91"))).toBe(false);
    expect(existsSync(join(cwd, "scratch.txt"))).toBe(true);
    const tools = ev.events.slice(m).filter((e) => e.type === "tool_end").map((e) => JSON.stringify(e));
    expect(tools.some((t) => t.includes("deny Bash(rm *)"))).toBe(true);
    expect(tools.some((t) => t.includes('"ok":true') && t.includes("hello-91"))).toBe(true);
  } finally { await s.close(); }
}, 300_000);
