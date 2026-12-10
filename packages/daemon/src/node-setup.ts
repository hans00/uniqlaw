// First run of a packaged install (docs §18.6d): the node project the desktop app uses when it is opened from the
// menu, and the settings it starts with. Workers may run anywhere under workers.roots (default: the home directory;
// a node is meant for a computer that is not shared); profiles for the coding agents found on this computer.
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseSettings } from "@uniqlaw/core";

/** `$XDG_DATA_HOME/uniqlaw/node` (default `~/.local/share/uniqlaw/node`). */
export function defaultNodeProject(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  const data = env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : join(env.HOME || home, ".local", "share");
  return join(data, "uniqlaw", "node");
}

export const nodeSettingsPath = (dir: string) => join(dir, ".uniqlaw", "settings.json");

/** The coding agents a node offers its workers, as profiles (the CLI on PATH decides whether one is there). */
export const NODE_AGENTS = [
  { profile: "claude", provider: "claude-tmux", bin: "claude" },
  { profile: "codex", provider: "codex", bin: "codex" },
] as const;
export type NodeAgent = (typeof NODE_AGENTS)[number]["profile"];

export function detectNodeAgents(which: (bin: string) => string | null = Bun.which): NodeAgent[] {
  return NODE_AGENTS.filter((a) => !!which(a.bin)).map((a) => a.profile);
}

/** Folders from a text field: one per line or comma separated; `~` stays (the daemon expands it). */
export function parseRoots(text: string): string[] {
  return [...new Set(text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
}

const expand = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);

/** Settings of a new node project. Every agent gets a profile when none was found, so installing one later is
 *  enough (and a restart). Throws when a folder is not an existing absolute directory. */
export function nodeSettings(o: { roots: string[]; agents: readonly NodeAgent[] }, home = homedir()): Record<string, unknown> {
  if (!o.roots.length) throw new Error("give at least one folder workers may use");
  for (const r of o.roots) {
    const p = expand(r, home);
    if (!p.startsWith("/")) throw new Error(`"${r}" is not a full path (start it with / or ~)`);
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`no folder ${p}`);
  }
  const agents = NODE_AGENTS.filter((a) => !o.agents.length || o.agents.includes(a.profile));
  const settings = {
    profiles: Object.fromEntries(agents.map((a) => [a.profile, { provider: a.provider }])),
    bindings: { default: agents[0]!.profile },
    workers: { roots: o.roots },
    web: { enabled: true },
  };
  parseSettings(settings);
  return settings;
}

/** Writes `<dir>/.uniqlaw/settings.json`; never over an existing one. Returns its path. */
export function writeNodeProject(dir: string, o: { roots: string[]; agents: readonly NodeAgent[] }, home = homedir()): string {
  const path = nodeSettingsPath(resolve(dir));
  if (existsSync(path)) throw new Error(`${path} already exists`);
  const settings = nodeSettings(o, home);
  mkdirSync(join(resolve(dir), ".uniqlaw"), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  return path;
}
