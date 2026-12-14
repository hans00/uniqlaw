// Session titles: Slack threads, A2A conversations and cron jobs read as people would say them.
import { describe, expect, test } from "bun:test";
import { keyLabel, sessionTitle, type AgentRow, type ChatInfo } from "../src/app/labels.ts";

const g = globalThis as { document?: unknown };
g.document ??= { documentElement: { lang: "en" } };
const slackDm: ChatInfo = { channelKey: "slack:dm:U1", platform: "slack", chatId: "D9", dm: true, sender: { id: "U1", name: "Hans" }, updatedAt: 0 };
const slackCh: ChatInfo = { channelKey: "slack:C1", platform: "slack", chatId: "C1", dm: false, title: "#ops", updatedAt: 0 };
const row = (name: string, chat?: ChatInfo): AgentRow => ({ name, profile: "p", provider: "x", state: "idle", ...(chat ? { chat } : {}) });

describe("session titles", () => {
  test("cron jobs and the heartbeat", () => {
    expect(sessionTitle(row("cron:daily-report"))).toBe("Cron: daily-report");
    expect(sessionTitle(row("heartbeat"))).toBe("Heartbeat");
  });
  test("A2A conversations show the caller, not the raw key", () => {
    expect(sessionTitle(row("a2a:anonymous:ctx-12345678-abc"))).toBe("A2A: anonymous caller · ctx-1234");
    expect(sessionTitle(row("a2a:key.abcdef0123456789:c1"))).toBe("A2A: key abcdef01 · c1");
    expect(sessionTitle(row("a2a:my%20token:c1"))).toBe("A2A: my token · c1");
  });
  test("Slack threads name the channel or person and the time", () => {
    expect(keyLabel("slack:C1:1718000000.123", [slackCh])).toMatch(/^Slack: #ops · thread .+/);
    expect(keyLabel("slack:dm:U1:1718000000.123", [slackDm])).toMatch(/^Slack: Hans · thread .+/);
    expect(keyLabel("slack:C7:1718000000.123")).toMatch(/^Slack: C7 · thread /);
    expect(keyLabel("slack:dm:U7")).toBe("Slack: DM U7");
    expect(sessionTitle(row("slack:C1:1718000000.123", slackCh))).toMatch(/^Slack: #ops · thread /);
    expect(sessionTitle(row("slack:C1", slackCh))).toBe("Slack: #ops");
  });
});
