// What UniQlaw knows about a GUI driver (docs §18.5): the agent sees the driver's own tools; the descriptor turns each
// call and result into the one form the permission request and the action log use. A new driver needs only this.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TaskSupport } from "./screen.ts";

export type Args = Record<string, unknown>;
export type StepKind = "read" | "input";

/** One thing a call does. A batch has one per entry. */
export interface Step {
  tool: string;
  args: Args;
  kind: StepKind;
  /** The driver's element handle (a ref, a token). */
  handle?: string;
  /** An element named by role / name only (looked up by the driver when its turn comes). */
  named?: { role?: string; name?: string };
  /** Input at a point, with no element. */
  point?: string;
  app?: string;
  window?: string;
}

export interface ElementInfo { role?: string; name?: string; app?: string; window?: string; /** A password field. */ secure?: boolean }

/** What is in front, for an action that names no element. `focus`: where keys go, when the driver tells. */
export interface Front { app?: string; window?: string; focus?: ElementInfo }

/** Elements as the last reads showed them, to say in words what an action on a handle is about. */
export class SeenElements {
  private snapshots = new Map<string, Map<string, ElementInfo>>();
  constructor(private keep = 40) {}
  put(snapshot: string, elements: Iterable<[string, ElementInfo]>) {
    this.snapshots.delete(snapshot);
    this.snapshots.set(snapshot, new Map(elements));
    while (this.snapshots.size > this.keep) this.snapshots.delete(this.snapshots.keys().next().value!);
  }
  get empty() { return this.snapshots.size === 0; }
  get(handle: string): ElementInfo | undefined {
    for (const m of this.snapshots.values()) { const e = m.get(handle); if (e) return e; }
    return undefined;
  }
}

/** What the driver says became of a call, in short, for the action log. */
export interface Outcome { ok: boolean; code?: string; delivery?: string }

export type Send = (tool: string, args: Args) => Promise<CallToolResult>;
export interface RunResult { result: CallToolResult; /** Clicks repeated as accessibility actions. */ fallbacks?: number }

export interface DriverDescriptor {
  name: string;
  /** The program, unless settings name another. */
  program: string[];
  args(o: { headed: boolean }): string[];
  env?: Record<string, string>;
  /** Tools the agent gets. Everything else the driver has is left out. */
  tools: Record<string, StepKind | "batch">;
  /** Arguments left out of the tools: they write files where the driver runs, which a "read" must not. */
  hiddenArgs: Record<string, string[]>;
  /** Arguments a step of a batch may have besides its tool's own. */
  batchArgs?: string[];
  /** For the system prompt of a session that has the tools (their names there are `<driver>__<tool>`). */
  prompt: string;
  /** Throws when a batch can't be read, or names a tool the agent doesn't have. */
  steps(tool: string, args: Args): Step[];
  learn(tool: string, args: Args, result: CallToolResult, seen: SeenElements): void;
  outcome(result: CallToolResult): Outcome;
  /** The call that takes a picture of the whole screen. */
  screenshot?: { tool: string; args: Args };
  /** The window in front. `read` calls the driver's reading tools. */
  front?(read: Send): Promise<Front | undefined>;
  /** For the task runner; without it the driver has none. */
  task?: TaskSupport;
  /** Send the call. `semantic`: the same driver, acting through the accessibility tree only (headed drivers).
   *  `own`: the screen is the agents' alone, so a click at a place can't hit anything of a person's. `role`: an element's, from the last readings. */
  run?(tool: string, args: Args, send: Send, semantic: Send | undefined, o?: { own?: boolean; role?: (handle: string) => string | undefined }): Promise<RunResult>;
}

export const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
export const textOf = (r: CallToolResult): string => { const c = r.content.find((x) => x.type === "text"); return c?.type === "text" ? c.text : ""; };
