// What is known about the screen when a GUI action asks for permission (docs §18.5): observed by UniQlaw, not said by
// the agent. The judge weighs it as facts, the operator reads it in the prompt. Names of apps, windows and elements
// were written by whoever made them, so the judge gets them as untrusted text.
import type { Untrusted } from "./approval-judge.ts";
import { redactString } from "./approval-judge.ts";

export interface ScreenFacts {
  /** "agent": a desktop only agents use, in a container; "user": the person's own. */
  desktop: "agent" | "user";
  /** The element acted on, as the last reading of the screen showed it. "unknown": not in a recent reading; "none": input at a
   *  bare point, or keys that go to whatever has the focus. */
  element?: { role?: string; name?: string } | "unknown" | "none";
  app?: string;
  window?: string;
  /** It acts on a password field, or keys go to one. */
  passwordField?: true;
  /** What is in front, when the action names no app of its own. */
  front?: { app?: string; window?: string };
  /** Only when the system tells. */
  locked?: boolean;
}

/** A permission request about the screen. Both are asked for only when no rule has decided. */
export interface ScreenRequest {
  facts: () => Promise<ScreenFacts>;
  /** PNG of the screen for the person who is asked; left out where they don't want it sent. */
  picture?: () => Promise<Uint8Array | undefined>;
}

export const SCREEN_TRUST = "observed by UniQlaw through the accessibility tree when this was asked: `desktop`, `password_field`, `locked` and whether the element is known are facts. Names of elements, apps and windows are what those programs show ({untrusted})";

export interface JudgeScreen {
  trust: string; desktop: string; element?: { role?: string; name?: Untrusted } | string; app?: Untrusted; window?: Untrusted;
  front?: { app?: Untrusted; window?: Untrusted }; password_field?: true; locked?: boolean;
}

const u = (s: string): Untrusted => ({ untrusted: redactString(s).slice(0, 200) });
const place = (p: { app?: string; window?: string }) => ({ ...(p.app ? { app: u(p.app) } : {}), ...(p.window ? { window: u(p.window) } : {}) });

export function judgeScreen(f: ScreenFacts): JudgeScreen {
  return {
    trust: SCREEN_TRUST,
    desktop: f.desktop === "agent" ? "a desktop of the agents' own, in a container: nobody else uses it" : "the person's own desktop",
    ...(typeof f.element === "object" ? { element: { ...(f.element.role ? { role: f.element.role.slice(0, 60) } : {}), ...(f.element.name ? { name: u(f.element.name) } : {}) } }
      : f.element === "unknown" ? { element: "unknown: not in a recent reading of the screen" } : f.element === "none" ? { element: "none: goes to a bare point or to what has the focus" } : {}),
    ...place(f), ...(f.front ? { front: place(f.front) } : {}),
    ...(f.passwordField ? { password_field: true } : {}), ...(f.locked !== undefined ? { locked: f.locked } : {}),
  };
}

/** For the operator's prompt: what the request's own text doesn't say. */
export function screenLines(f: ScreenFacts): string[] {
  const front = [f.front?.app, f.front?.window].filter(Boolean).join(" · ").replace(/[`\r\n]+/g, " ").slice(0, 160);
  return [...(f.locked ? ["🔒 The screen is locked"] : []), ...(f.passwordField ? ["🔑 This is a password field"] : []), ...(front ? [`In front: \`${front}\``] : [])];
}
