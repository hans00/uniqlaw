// Computer nodes (docs §18.4a): which Claude Code permission mode a computer's profiles follow from the main daemon.
import { expect, test } from "bun:test";
import { followedPermissionModes, parseFollowedModes, takesPermissionMode } from "../src/index.ts";

const profile = (provider: string, permissionMode?: unknown) => ({ provider, options: permissionMode === undefined ? {} : { permissionMode } });

test("followedPermissionModes: the main profile of the same name, else the default profile; Claude Code profiles only", () => {
  const profiles = new Map(Object.entries({
    main: profile("claude-sdk", "auto"), planner: profile("claude-tmux", "plan"), quiet: profile("claude-tmux"),
    codex: profile("codex", "auto"), yolo: profile("claude-tmux", "bypassPermissions"), odd: profile("claude-tmux", 7),
  }));
  const offered = [
    { name: "claude", provider: "claude-tmux" }, { name: "planner", provider: "claude-sdk" }, { name: "quiet", provider: "claude-tmux" },
    { name: "codex", provider: "claude-tmux" }, { name: "main", provider: "codex" }, { name: "yolo", provider: "claude-tmux" }, { name: "odd", provider: "claude-tmux" },
  ];
  expect(followedPermissionModes(offered, { profiles, default: "main" })).toEqual({
    claude: "auto",   // no profile of that name here: the default profile's
    planner: "plan",  // the same name
    codex: "auto",    // the name is a codex profile here, which has no mode: the default profile's
    // quiet: the same name sets none; main: codex there; yolo: bypassPermissions is never passed on; odd: not a mode
  });
  // A default profile that is not Claude Code gives none; nor does one that is missing.
  expect(followedPermissionModes(offered, { profiles, default: "codex" })).toEqual({ planner: "plan" });
  expect(followedPermissionModes(offered, { profiles, default: "gone" })).toEqual({ planner: "plan" });
  expect(takesPermissionMode("claude-sdk") && takesPermissionMode("claude-tmux") && !takesPermissionMode("pi")).toBe(true);
});

test("parseFollowedModes: only known modes, never bypassPermissions, whatever the main daemon sent", () => {
  expect(parseFollowedModes({ a: "auto", b: "bypassPermissions", c: "--dangerously-skip-permissions", d: 1, e: "acceptEdits" })).toEqual({ a: "auto", e: "acceptEdits" });
  for (const bad of [undefined, null, "auto", ["auto"], 3]) expect(parseFollowedModes(bad)).toEqual({});
});
