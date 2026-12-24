// The task runner (docs §18.5a, B): the agent says what to do in one app, step by step; a decision model (Jev) picks each
// next action out of what is on the screen. It writes no text and grants nothing: every action is the driver's own
// call through the Guard, asked like any other. It hands back rather than guess. The questions and thresholds are the
// spike's (22 tasks, 48 recorded decisions); a change to either needs measuring again.
import type { Args, Outcome } from "./descriptor.ts";
import { clip, type Control, type Screen } from "./screen.ts";

export interface Decider {
  /** Shown to people: who gets the text on the screen. */
  name: string;
  ask(state: unknown, questions: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  /** From this probability a step counts as done. */
  doneAt?: number;
}

export interface TaskStep { do: string; done: string }
export interface Task { goal: string; app: string; values: Record<string, string>; steps: TaskStep[]; actions: number; seconds: number }

export interface TaskAction { ok: boolean; denied?: string; stopped?: string; note?: string; outcome?: Outcome; /** Spent waiting for a permission. */ askedMs: number }
export interface TaskHost {
  screen(): Promise<Screen | undefined>;
  apps(): Promise<string[]>;
  act(tool: string, args: Args): Promise<TaskAction>;
  decider: Decider;
  signal: AbortSignal;
}

export interface TaskResult {
  status: "done" | "stuck" | "denied" | "limit" | "stopped";
  why?: string;
  /** The step it is at (from 1), of how many. */
  step: number; steps: number;
  /** Steps taken as done though nothing on the screen shows it. */
  unverified?: number[];
  actions: string[];
  /** What it was choosing between when it gave up. */
  candidates?: { action: string; p: number }[];
  screen?: Screen;
  decisions: number;
  ms: { read: number; decide: number; act: number; permission: number };
}

export const TASK_TOOL = "desktop_task";
const MAX_ACTIONS = 100, MAX_SECONDS = 200, MAX_STEPS = 30, MAX_VALUES = 40;

export const taskTool = (decider: string, scrolls = false) => ({
  name: TASK_TOOL,
  description: `Hand over a task of several plain steps in one app that is already open, instead of doing each click yourself. A small decision model (${decider}) reads the window and picks each next action; it is sent the text in the window and your values. It can click, choose in lists, fill in fields with your \`values\`, ${scrolls ? "press Enter or Escape, and scroll" : "and press Enter or Escape"}. It can't write, count, compare${scrolls ? "" : ", scroll"} or plan, and it doesn't guess: when a step isn't clear it hands back with what it did and the controls now on the screen, so that you do that step yourself or send the rest as a new task. "done" is its opinion: check the result. Every action is permission-checked as usual.`,
  inputSchema: {
    type: "object" as const, additionalProperties: false, required: ["goal", "app", "steps"],
    properties: {
      goal: { type: "string", description: "What should be true at the end, in one sentence" },
      app: { type: "string", description: "The app's name as the driver lists it" },
      steps: { type: "array", minItems: 1, maxItems: MAX_STEPS, description: "In order, one screen or form each", items: { type: "object", additionalProperties: false, required: ["do", "done"], properties: {
        do: { type: "string", description: "What to do, naming the controls where you know them" },
        done: { type: "string", description: "What the screen shows when the step is done; something visible" } } } },
      values: { type: "object", additionalProperties: { type: "string" }, description: "All text it may enter, by a name that says where it belongs, e.g. {\"name\": \"Ana Ruiz\"}. No passwords: they are sent to the decision model" },
      max_actions: { type: "integer", minimum: 1, maximum: MAX_ACTIONS, description: "Default 30" },
      max_seconds: { type: "integer", minimum: 5, maximum: MAX_SECONDS, description: "Default 60; waiting for permission doesn't count" },
    },
  },
});

/** The tool's arguments as a task; throws with what is wrong. */
export function parseTask(a: Args): Task {
  const text = (v: unknown, what: string) => { if (typeof v !== "string" || !v.trim() || v.length > 1000) throw new Error(`${what} must be a text of at most 1000 characters`); return v.trim(); };
  const int = (v: unknown, d: number, min: number, max: number, what: string) => { if (v === undefined) return d; if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`${what} must be ${min} to ${max}`); return v; };
  const bad = Object.keys(a).find((k) => !(k in taskTool("").inputSchema.properties));
  if (bad) throw new Error(`${TASK_TOOL} has no argument ${bad}`);
  if (!Array.isArray(a.steps) || !a.steps.length || a.steps.length > MAX_STEPS) throw new Error(`steps must be 1 to ${MAX_STEPS} of {do, done}`);
  const values = a.values ?? {};
  if (typeof values !== "object" || Array.isArray(values) || Object.values(values as object).some((v) => typeof v !== "string") || Object.keys(values as object).length > MAX_VALUES || "none" in (values as object)) throw new Error(`values must be at most ${MAX_VALUES} texts by name (not "none")`);
  return { goal: text(a.goal, "goal"), app: text(a.app, "app"), values: values as Record<string, string>,
    steps: a.steps.map((s, i) => { const o = s as { do?: unknown; done?: unknown } | null; return { do: text(o?.do, `step ${i + 1}: do`), done: text(o?.done, `step ${i + 1}: done`) }; }),
    actions: int(a.max_actions, 30, 1, MAX_ACTIONS, "max_actions"), seconds: int(a.max_seconds, 60, 5, MAX_SECONDS, "max_seconds") };
}

const noul = (instructions: string) => ({ type: "noul", instructions });

/** `spent`: controls that aren't offered again in this step. */
export function taskQuestions(t: Task, step: number, s: Screen, history: string[], spent: (c: Control) => boolean = () => false) {
  const now = t.steps[step]!;
  const state = { goal: t.goal, current_step: now.do, step_is_done_when: now.done, values_to_enter: t.values, actions_already_taken: history.length ? history : ["none"],
    screen: { window: s.window, open_menu: s.menu, text: s.text, fields: s.fields }, controls_on_screen: s.controls.filter((c) => c.op !== "press" && !(c.op === "scroll" && spent(c))).map((c) => c.text) };
  const questions: Record<string, unknown> = {
    done: noul("Judging by `screen`, `controls_on_screen` and `actions_already_taken`, is this already true: `step_is_done_when`? If nothing there shows it, the answer is no."),
    next: { type: "choice", instructions: "Someone is carrying out `current_step` on this computer. `actions_already_taken` lists what they did so far. Which single action should they take next? Opening a menu, tab or dialog that leads to what is needed counts. If a dialog asks to confirm what they want, the next action is to confirm it. Do not undo what is already done.",
      criteria: { ...Object.fromEntries(s.controls.flatMap((c, i) => (spent(c) ? [] : [[`a${i}`, c.text]]))), none: "none of the listed actions helps with `current_step`" } },
    fits: noul("Is there at least one control in `controls_on_screen` that is a sensible next action towards `current_step`?"),
    enough: noul("Look only at `actions_already_taken`. Do these actions, if each of them worked, complete `current_step` with nothing left to do for it?"),
    blocked: noul("Does `screen` show an error message, or an unexpected dialog that has nothing to do with `current_step`, which must be dealt with first?"),
  };
  // Asked before it is known whether a field is next: that saves a round trip.
  if (Object.keys(t.values).length) s.controls.forEach((c, i) => {
    if (c.op === "set") questions[`v${i}`] = { type: "choice", instructions: `Which entry of \`values_to_enter\` belongs in this control: ${c.text}? It is on the window "${s.window}".`,
      criteria: { ...Object.fromEntries(Object.entries(t.values).map(([k, v]) => [k, `${k}: "${v}"`])), none: "none of these values belongs in this control" } };
  });
  return { state, questions };
}

interface Answers { done: number; fits: number; enough: number; blocked: number; choice: string; p: number; none: number; probs: Record<string, number>; value(i: number): { name: string; p: number } | undefined }
function readAnswers(a: Record<string, unknown>): Answers {
  const o = (k: string) => a[k] as { noul?: unknown; choice?: unknown; probabilities?: Record<string, number> } | undefined;
  const yes = (k: string) => { const n = o(k)?.noul; if (typeof n !== "number" || !(n >= 0 && n <= 1)) throw new Error(`no answer to "${k}"`); return n; };
  const pick = (k: string) => { const c = o(k), p = c?.probabilities?.[String(c.choice)]; if (typeof c?.choice !== "string" || typeof p !== "number") throw new Error(`no answer to "${k}"`); return { name: c.choice, p }; };
  const next = pick("next"), probs = o("next")!.probabilities!;
  return { done: yes("done"), fits: yes("fits"), enough: yes("enough"), blocked: yes("blocked"), choice: next.name, p: next.p, none: probs.none ?? 0, probs, value: (i) => (o(`v${i}`) ? pick(`v${i}`) : undefined) };
}

const keyOf = (s: Screen | undefined) => JSON.stringify(s && [s.window, s.menu, s.text, s.fields, s.controls.map((c) => c.text), s.at]);
/** Ones that undo themselves when used again. */
const TOGGLES = ["checkbox", "switch", "menuitem", "choice", "togglebutton"];
/** Of these, the ones whose state is on the screen: once set, the next action is another one. */
const SWITCHES = ["checkbox", "switch"];
/** "Do the actions taken complete the step?" after a box whose state can't be seen: 0.76 to 0.93 when they did, at most
 *  0.01 when something was left (Cua Driver, 6 tasks, 16 runs). */
const ENOUGH_UNSEEN = 0.5;
const SETTLE_MS = 1600, LOOK_MS = 600, BUSY_MS = 6000;

export async function runTask(t: Task, h: TaskHost): Promise<TaskResult> {
  const ms = { read: 0, decide: 0, act: 0, permission: 0 };
  const history: string[] = [], unverified: number[] = [];
  let step = 0, acts = 0, inStep = 0, unchanged = 0, decisions = 0, looked = false;
  let used = new Set<string>(), failed = new Set<string>(), seen = new Map<string, number>();
  /** Scrolling that moved nothing (the end), until the screen changes; true: it failed, for the whole step. */
  let ends = new Map<string, boolean>();
  /** The last action worked a box whose state the driver doesn't tell. */
  let unseen = false;
  /** An action was sent and what it did hasn't been seen. */
  let unread = false;
  let screen: Screen | undefined, key = "";
  /** The last answers, and the screen they are about. */
  let last: Answers | undefined, lastKey = "";
  const doneAt = h.decider.doneAt ?? 0.8, start = performance.now();
  const timed = async <T>(k: "read" | "decide" | "act", f: () => Promise<T>) => { const t0 = performance.now(); try { return await f(); } finally { ms[k] += performance.now() - t0; } };

  /** Read until the screen has changed and two readings agree, or the time is up. */
  const settle = (prev: string | undefined, most: number) => timed("read", async () => {
    const t0 = performance.now();
    let before: string | undefined, changed = false;
    for (;;) {
      let s: Screen | undefined;
      // An app that is busy opening something doesn't answer for a moment.
      try { s = await h.screen(); } catch (e) { if (h.signal.aborted || performance.now() - t0 > BUSY_MS) throw e; await Bun.sleep(300); continue; }
      const k = keyOf(s);
      if (k !== prev) changed = true;
      if ((changed && k === before && s) || performance.now() - t0 > most || h.signal.aborted) { screen = s; key = k; return changed; }
      before = k;
      await Bun.sleep(50);
    }
  });
  const end = (status: TaskResult["status"], why?: string): TaskResult => {
    const best = status === "stuck" && last && screen && key === lastKey ? Object.entries(last.probs).filter(([, p]) => p >= 0.05).sort((a, b) => b[1] - a[1]).slice(0, 4)
      .flatMap(([k, p]) => { const c = screen!.controls[Number(k.slice(1))]; return c && k !== "none" ? [{ action: c.text, p: Math.round(p * 100) / 100 }] : []; }) : [];
    for (const k of Object.keys(ms) as (keyof typeof ms)[]) ms[k] = Math.round(ms[k]);
    return { status, ...(why ? { why } : {}), step: Math.min(step + 1, t.steps.length), steps: t.steps.length, ...(unverified.length ? { unverified } : {}), actions: history, ...(best.length ? { candidates: best } : {}), ...(screen ? { screen } : {}), decisions, ms };
  };
  const over = () => performance.now() - start - ms.permission > t.seconds * 1000;
  /** The step is over; true: it was the last. */
  const next = () => { step++; inStep = 0; unseen = false; used = new Set(); failed = new Set(); ends = new Map(); seen = new Map([[key, 1]]); looked = false; return step >= t.steps.length; };
  const decide = async (s: Screen) => {
    const { state, questions } = taskQuestions(t, step, s, history, (c) => (SWITCHES.includes(c.role) && used.has(`${c.op}\n${c.name}`)) || ends.has(`${c.op}\n${c.name}`));
    for (let n = 0; ; n++) {
      try { return readAnswers(await h.decider.ask(state, questions, AbortSignal.any([h.signal, AbortSignal.timeout(10_000)]))); }
      catch (e) {
        const status = (e as { status?: number }).status;
        if (n >= 2 || h.signal.aborted || (status !== undefined && status < 500 && status !== 429)) throw e;
        await Bun.sleep(300 * (n + 1));
      }
    }
  };

  try {
    await settle(undefined, LOOK_MS);
    if (!screen) {
      const apps = [...new Set(await h.apps().catch(() => []))].slice(0, 20);
      return end("stuck", `no window of an app "${t.app}" that can be read${apps.length ? `; apps with a window: ${apps.map((x) => clip(x, 60)).join(", ")}` : ""}`);
    }
    seen.set(key, 1);
    for (;;) {
      if (h.signal.aborted) return end("stopped", "cancelled");
      if (!screen) return end("stuck", "the app's window can't be read any more (closed?)");
      if (over()) return end("limit", `${t.seconds} s are over`);
      const s: Screen = screen;
      const a = last = await timed("decide", () => decide(s));
      lastKey = key;
      decisions++;
      if (a.done >= doneAt && (inStep || a.done >= 0.95)) { if (next()) return end("done"); continue; }
      // The screen can't show that it is done, so the model would look for something more to press (an "Apply" nobody asked for).
      if (unseen && a.enough >= ENOUGH_UNSEEN && a.blocked < 0.6 && !failed.size) { unverified.push(step + 1); if (next()) return end("done"); continue; }
      const i = a.choice === "none" ? -1 : Number(a.choice.slice(1));
      const c = s.controls[i];
      // Several right ones share the probability (six empty fields): unclear only when "none" is likely too.
      const unclear = !c || !(a.p >= 0.5 || (a.p >= 0.25 && a.none < 0.1 && a.fits >= 0.6));
      const again = !!c && TOGGLES.includes(c.role) && used.has(`${c.op}\n${c.name}`);
      if ((unclear || again) && a.blocked < 0.6 && inStep) {
        // Some results can't be seen: a menu entry whose state the app doesn't tell.
        // "If each of them worked": so not when one is known not to have.
        if (a.enough >= 0.8 && !failed.size) { unverified.push(step + 1); if (next()) return end("done"); continue; }
        if (a.done >= 0.5 && !looked) { looked = true; await Bun.sleep(400); await settle(undefined, LOOK_MS); continue; }
      }
      if (over()) return end("limit", `${t.seconds} s are over`); // the answer can take a while
      if (acts >= t.actions) return end("limit", `${t.actions} actions are used up`);
      if (a.blocked >= 0.6) return end("stuck", "an error or an unexpected dialog seems to be on the screen");
      if (unclear) return end("stuck", "no control on the screen clearly helps with this step");
      if (again) return end("stuck", `it would use the same control a second time: ${c.text}`);
      const args = { ...c.call.args };
      let what = c.text;
      if (c.op === "set") {
        const v = a.value(i);
        if (!v || v.name === "none" || v.p < 0.6 || !(v.name in t.values)) return end("stuck", `none of the values clearly belongs here: ${c.text}`);
        args[c.takes!] = t.values[v.name];
        what += ` with "${t.values[v.name]}"`;
      }
      used.add(`${c.op}\n${c.name}`);
      looked = false;
      const r = await timed("act", () => h.act(c.call.tool, args));
      ms.permission += r.askedMs; ms.act -= r.askedMs;
      if (r.stopped !== undefined) return end("stopped", r.stopped);
      if (r.denied !== undefined) return end("denied", `${what}: ${r.denied}`);
      const looking = c.op === "scroll";
      acts++;
      if (!looking) inStep++; // nothing was done for the step yet
      const from = s.window;
      if (!r.ok) what += ` (failed${r.note ? `: ${r.note}` : ""})`;
      // Written down before the screen is read again: that can fail, and then it was still sent.
      const at = history.push(what) - 1;
      unread = true;
      const changed = await settle(key, SETTLE_MS);
      unread = false;
      const now = screen as Screen | undefined;
      unchanged = changed ? 0 : unchanged + (looking || (c.unseen && r.ok) ? 0 : 1);
      if (!looking) unseen = !!c.unseen && r.ok;
      if (now && now.window !== from) what += ` (this opened or changed the window to "${now.window}")`;
      if (now?.menu) what += " (a menu is open)";
      if (r.ok && !changed) what += c.unseen ? " (the screen doesn't show whether it is on now)" : " (nothing changed)";
      history[at] = what;
      // Whether it was delivered isn't known: going on could do it a second time.
      if (!r.ok && (r.outcome?.code === "outcome_unknown" || /unknown|uncertain/.test((r.outcome as { delivery?: string } | undefined)?.delivery ?? ""))) return end("stuck", `it is not known whether the last action happened${r.note ? ` (${r.note})` : ""}; check before doing it again`);
      const did = `${c.op}\n${c.name}`;
      if (looking) { if (changed) ends = new Map([...ends].filter(([, broken]) => broken)); else ends.set(did, !r.ok); }
      else { ends = new Map([...ends].filter(([, broken]) => broken)); if (r.ok) failed.delete(did); else failed.add(did); }
      if (unchanged >= 2) return end("stuck", "the last actions changed nothing");
      const times = (seen.get(key) ?? 0) + 1;
      seen.set(key, times);
      if (changed && times >= 3) return end("stuck", "it goes round in circles: the screen was like this before in this step");
    }
  } catch (e) {
    // The screen of before, and what looked right on it, would invite doing it again.
    if (unread) { screen = undefined; last = undefined; history[history.length - 1] += " (what it did wasn't seen)"; }
    if (h.signal.aborted) return end("stopped", "cancelled");
    if (unread) return end("stuck", `the screen can't be read after the last action (${e instanceof Error ? e.message : String(e)}); check what it did before doing it again`);
    return end("stuck", e instanceof Error ? e.message : String(e));
  }
}

/** For the agent: what happened, and the controls with their handles to go on from. */
export function taskReport(r: TaskResult) {
  const s = r.screen;
  return { status: r.status, ...(r.why ? { why: r.why } : {}), step: `${r.step} of ${r.steps}`, ...(r.unverified ? { unverified_steps: r.unverified } : {}), actions: r.actions, ...(r.candidates ? { best_candidates: r.candidates } : {}),
    ...(s ? { screen: { window: s.window, ...(s.menu ? { open_menu: true } : {}), text: s.text, fields: s.fields, controls: s.controls.filter((c) => c.handle).slice(0, 80).map((c) => `${c.handle} ${c.text}`) } } : {}),
    ms: r.ms };
}
