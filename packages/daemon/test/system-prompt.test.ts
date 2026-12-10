import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERMISSIONS, parseSettings, type Profile } from "@uniqlaw/core";
import { buildSystemPrompt } from "../src/index.ts";

test("a chat session gets its platform's prompt; workers and internal sessions don't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uq-sp-"));
  const settings = parseSettings({ profiles: { main: { provider: "fake" } } });
  const profile: Profile = { name: "main", provider: "fake", permissions: DEFAULT_PERMISSIONS, options: {} };
  const seen: string[] = [];
  const pp = (key: string, tools: string[]) => { seen.push(`${key} ${tools.join(",")}`); return key.startsWith("slack:") ? "## Slack bits" : undefined; };
  const ids = async (key: string, extra = {}) => (await buildSystemPrompt(dir, settings, profile, false, ["suggest_replies"], { channelKey: key, internal: false, ...extra }, undefined, pp)).fragments;
  expect((await ids("slack:dm:U1:1.5")).find((f) => f.id === "platform")?.text).toBe("## Slack bits");
  expect((await ids("tg:100")).some((f) => f.id === "platform")).toBe(false);
  expect((await ids("worker:x", { worker: {} })).some((f) => f.id === "platform")).toBe(false);
  expect((await ids("slack:dm:U1:2.5", { internal: true })).some((f) => f.id === "platform")).toBe(false);
  expect(seen[0]).toBe("slack:dm:U1:1.5 suggest_replies");
});
