// The level → what a session's provider does by itself (docs §10.5 "Levels and native modes"), as a session of the
// file resolves it: by level, and kept at "ask" by a `default` table rule in scope or a remote caller (not by a judge).
import { expect, test } from "bun:test";
import { DEFAULT_PERMISSIONS, DEFAULT_PERMISSIONS_FILE, nativeAutonomy, parsePermissionsFile, resolvePermissions } from "../src/index.ts";

const session = (file: Record<string, unknown>, s: { kind?: "chat" | "a2a" | "cron" | "worker"; profile?: string } = {}) =>
  resolvePermissions(parsePermissionsFile(file), { channelKey: "", kind: s.kind ?? "worker", profile: s.profile ?? "main" });

test("the level picks it: moderate and unrestricted are auto, strict and locked ask", () => {
  expect((["locked", "strict", "moderate", "unrestricted"] as const).map((level) => nativeAutonomy(session({ level }))))
    .toEqual(["ask", "ask", "auto", "auto"]);
  expect(nativeAutonomy(DEFAULT_PERMISSIONS)).toBe("auto");
  // allow / deny rules decide requests themselves and leave the rest as it was.
  expect(nativeAutonomy(session({ rules: [{ rule: "Bash", action: "allow" }, { rule: "Bash(rm *)", action: "deny" }] }))).toBe("auto");
});

test("a judge leaves the level's mode as it is: it reviews what that mode still asks about", () => {
  for (const judge of [{ provider: "x" }, { provider: "x", shadow: true }]) {
    expect((["locked", "strict", "moderate", "unrestricted"] as const).map((level) => nativeAutonomy(session({ level, judge }))))
      .toEqual(["ask", "ask", "auto", "auto"]);
    // What keeps a session at ask does so with a judge too.
    expect(nativeAutonomy(session({ judge, rules: [{ rule: "Bash(git push *)", action: "default" }] }))).toBe("ask");
    expect(nativeAutonomy(session({ judge }), { remote: true })).toBe("ask");
  }
});

test("somebody else is to decide: a `default` rule in scope, a remote caller; per session, by overrides and scopes", () => {
  expect(nativeAutonomy(session({ rules: [{ rule: "Bash", action: "allow" }, { rule: "Bash(git push *)", action: "default" }] }))).toBe("ask");
  expect(nativeAutonomy(session({}), { remote: true })).toBe("ask");
  // The file `uniqlaw init` writes: its `default` rules are for A2A callers only.
  expect(nativeAutonomy(session(DEFAULT_PERMISSIONS_FILE, { kind: "chat" }))).toBe("auto");
  expect(nativeAutonomy(session(DEFAULT_PERMISSIONS_FILE, { kind: "a2a" }))).toBe("ask");
  // An override's level, and a rule scoped to another profile.
  const file = { level: "strict", overrides: [{ scope: { profiles: ["dev"] }, level: "moderate" }],
    rules: [{ rule: "Bash(git push *)", action: "default", scope: { profiles: ["ops"] } }] };
  expect(nativeAutonomy(session(file))).toBe("ask");
  expect(nativeAutonomy(session(file, { profile: "dev" }))).toBe("auto");
  expect(nativeAutonomy(session({ ...file, level: "moderate" }, { profile: "ops" }))).toBe("ask");
});
