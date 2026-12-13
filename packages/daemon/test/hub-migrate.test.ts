// Remote instances paired when the hub lived in a daemon's console move to `uniqlaw hub` (docs §21).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@uniqlaw/core";
import { migrateHubRemotes } from "../src/hub.ts";

test("a daemon's old hub-remotes.json moves to the hub's list once, merged, 0600; the old file goes", () => {
  const root = mkdtempSync(join(tmpdir(), "uq-hubmig-"));
  try {
    const daemon = join(root, "project", ".uniqlaw"), hub = join(root, "hub");
    mkdirSync(daemon, { recursive: true });
    mkdirSync(hub, { recursive: true });
    writeFileSync(join(hub, "hub-remotes.json"), JSON.stringify([{ id: "b", url: "http://b", name: "B (hub)", token: "uqd_hub", addedAt: 1 }]));
    writeFileSync(join(daemon, "hub-remotes.json"), JSON.stringify([
      { id: "a", url: "http://a", name: "A", token: "uqd_a", addedAt: 2 },
      { id: "b", url: "http://b", name: "B (old)", token: "uqd_old", addedAt: 3 },
    ]));
    migrateHubRemotes(daemon, silentLogger, hub);
    const list = JSON.parse(readFileSync(join(hub, "hub-remotes.json"), "utf8")) as { id: string; token: string }[];
    expect(list.map((r) => [r.id, r.token])).toEqual([["b", "uqd_hub"], ["a", "uqd_a"]]); // the hub's own entry wins
    expect(statSync(join(hub, "hub-remotes.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(daemon, "hub-remotes.json"))).toBe(false);
    migrateHubRemotes(daemon, silentLogger, hub); // nothing left to move
    expect(JSON.parse(readFileSync(join(hub, "hub-remotes.json"), "utf8"))).toHaveLength(2);
    // Unreadable: left alone.
    writeFileSync(join(daemon, "hub-remotes.json"), "{oops");
    migrateHubRemotes(daemon, silentLogger, hub);
    expect(existsSync(join(daemon, "hub-remotes.json"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
