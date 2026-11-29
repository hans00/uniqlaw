// Auto mode blocks an unanswered dialog when its countdown runs out. A forwarded dialog that shows the countdown gets
// Down then Up (any keypress cancels Claude Code's timer), so the request waits for the operator's answer.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger, type AgentEvent } from "@uniqlaw/core";
import { ClaudeTmuxSession, type Timings } from "../src/session.ts";
import { dialogCursor, isVolatileLine, parseAutoDenyCountdown, parsePermissionDialog } from "../src/dialogs.ts";
import type { Tmux } from "../src/tmux.ts";

// Claude Code 2.1.319 permission dialog with the countdown line as 2.1.316's bundle renders it
// ("⚠ Claude Code will automatically block this request in M:SS, to avoid holding up an unattended session").
const COUNTDOWN = readFileSync(join(import.meta.dir, "fixtures", "permission-dialog-countdown.txt"), "utf8");
const PLAIN = readFileSync(join(import.meta.dir, "fixtures", "permission-dialog-2.1.319.txt"), "utf8");
const READY = ["", "─".repeat(60), "❯ ", "─".repeat(60), "  ? for shortcuts", ""].join("\n");
const at = (secs: number) => COUNTDOWN.replace("in 0:42", `in ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`);
const cursorOn = (pane: string, n: number) =>
  pane.replace(" ❯ 1. Yes", "   1. Yes").replace(new RegExp(`^   ${n}\\. `, "m"), ` ❯ ${n}. `);

class FakeTmux {
  pane = READY;
  keys: string[] = [];
  /** Called on each key, to model what Claude Code does with it. */
  onKey: (k: string) => void = () => {};
  async capture() { return this.pane; }
  async paneDead() { return false; }
  async hasSession() { return true; }
  async sendKeys(_n: string, ...k: string[]) { for (const x of k) { this.keys.push(x); this.onKey(x); } }
  async typeLiteral() {}
  async paste() {}
  async killSession() {}
}

let dir: string | undefined;
const sessions: ClaudeTmuxSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.detach();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function make(tmux: FakeTmux, opts: { stopAutoDenyCountdown?: boolean; timings?: Partial<Timings> } = {}) {
  dir = mkdtempSync(join(tmpdir(), "uq-tmux-"));
  const s = new ClaudeTmuxSession({ tmux: tmux as unknown as Tmux, name: "t", providerSessionId: "00000000-0000-0000-0000-000000000001",
    cwd: dir, env: { CLAUDE_CONFIG_DIR: dir }, log: silentLogger, readyTimeoutMs: 2000,
    timings: { pollRunningMs: 10, pollIdleMs: 10, dialogWithdrawnMs: 300, dialogGraceMs: 50, countdownRecheckMs: 150, ...opts.timings },
    ...(opts.stopAutoDenyCountdown !== undefined ? { stopAutoDenyCountdown: opts.stopAutoDenyCountdown } : {}) }, "end");
  sessions.push(s);
  const events: AgentEvent[] = [];
  void (async () => { for await (const ev of s.events) events.push(ev); })();
  return { s, events };
}
const until = async (cond: () => boolean, ms = 2000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await Bun.sleep(5); } };
const asked = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: "permission_request" }> => e.type === "permission_request");

test("parseAutoDenyCountdown: both renderings, only inside the open dialog", () => {
  expect(parseAutoDenyCountdown(COUNTDOWN)).toBe(42);
  expect(parseAutoDenyCountdown(at(125))).toBe(125);
  expect(parseAutoDenyCountdown(COUNTDOWN.replace("in 0:42", "in about 42 seconds"))).toBe(42);
  expect(parseAutoDenyCountdown(COUNTDOWN.replace("in 0:42", "in about 1 second"))).toBe(1);
  expect(parseAutoDenyCountdown(COUNTDOWN.replace("in 0:42", "in about 2 minutes"))).toBe(120);
  expect(parseAutoDenyCountdown(PLAIN)).toBeNull();
  // The same words quoted in the transcript above the dialog are not a countdown.
  const quoted = PLAIN.replace("● Writing current epoch", "● It said: Claude Code will automatically block this request in 0:30\n● Writing current epoch");
  expect(parseAutoDenyCountdown(quoted)).toBeNull();
});

test("the countdown line, in either rendering and with its ⚠ glyph, stays out of the dialog's identity", () => {
  for (const l of [
    " ⚠ Claude Code will automatically block this request in 0:42, to avoid holding up an unattended session",
    "⚠ Claude Code will automatically block this request in about 42 seconds, to avoid holding up an unattended session",
    "⚠ Claude Code will automatically block this request in about 2 minutes, to avoid holding up an unattended session",
  ]) expect(isVolatileLine(l)).toBe(true);
  expect(parsePermissionDialog(at(41))!.fingerprint).toBe(parsePermissionDialog(COUNTDOWN.replace("in 0:42", "in about 40 seconds"))!.fingerprint);
  expect(parsePermissionDialog(COUNTDOWN)!.question).not.toContain("automatically block");
});

test("dialogCursor finds the ❯ row", () => {
  expect(dialogCursor(COUNTDOWN)).toBe(1);
  expect(dialogCursor(cursorOn(COUNTDOWN, 3))).toBe(3);
  expect(dialogCursor(READY)).toBeNull();
});

/** Claude Code's block dialog as a tiny model: Down/Up move the `❯` cursor (no wrap), any key cancels the countdown. */
function modelDialog(tmux: FakeTmux, opts: { cancels?: boolean } = {}) {
  let cursor = 1;
  let countdown = true;
  const render = () => { tmux.pane = cursorOn(countdown ? COUNTDOWN : PLAIN, cursor); };
  const seen: string[] = [];
  tmux.onKey = (k) => {
    if (k === "Down") cursor = Math.min(3, cursor + 1);
    if (k === "Up") cursor = Math.max(1, cursor - 1);
    if (opts.cancels !== false) countdown = false;
    seen.push(tmux.pane); // pane before this key
    render();
  };
  render();
  return { cursor: () => cursor, panesBeforeKeys: seen };
}

test("a forwarded dialog with a countdown gets Down + Up once; the answer keys come after, cursor unchanged", async () => {
  const tmux = new FakeTmux();
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  const model = modelDialog(tmux);
  await until(() => asked(events).length === 1);
  await until(() => tmux.keys.length >= 2);
  await Bun.sleep(400); // well past countdownRecheckMs
  expect(tmux.keys).toEqual(["Down", "Up"]);
  expect(model.cursor()).toBe(1);
  expect(dialogCursor(model.panesBeforeKeys[1]!)).toBe(2); // Up was sent while the cursor sat on option 2
  expect(asked(events)).toHaveLength(1);
  expect(events.some((e) => e.type === "permission_withdrawn")).toBe(false);
  await s.respondPermission!(asked(events)[0]!.id, { behavior: "deny" }, 3);
  expect(tmux.keys).toEqual(["Down", "Up", "Down", "Down", "Enter"]);
  expect(model.cursor()).toBe(3);
});

test("no countdown: no keys until the answer", async () => {
  const tmux = new FakeTmux();
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  tmux.pane = PLAIN;
  await until(() => asked(events).length === 1);
  await Bun.sleep(300);
  expect(tmux.keys).toEqual([]);
  await s.respondPermission!(asked(events)[0]!.id, { behavior: "allow" }, 1);
  expect(tmux.keys).toEqual(["Enter"]);
});

test("stopAutoDenyCountdown: false sends nothing", async () => {
  const tmux = new FakeTmux();
  const { s, events } = make(tmux, { stopAutoDenyCountdown: false });
  await s.start({ reattach: true });
  tmux.pane = COUNTDOWN;
  await until(() => asked(events).length === 1);
  await Bun.sleep(300);
  expect(tmux.keys).toEqual([]);
});

test("a countdown still going down after the keys gets them again, at most 3 times", async () => {
  const tmux = new FakeTmux();
  let secs = 59;
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  tmux.pane = at(secs);
  await until(() => asked(events).length === 1);
  // Keys do nothing here; the countdown keeps ticking.
  const end = Date.now() + 1200;
  while (Date.now() < end) { tmux.pane = at(--secs); await Bun.sleep(100); }
  expect(tmux.keys).toEqual(["Down", "Up", "Down", "Up", "Down", "Up"]);
  expect(asked(events)).toHaveLength(1);
});

test("a countdown left on screen but no longer going down is not sent the keys again", async () => {
  const tmux = new FakeTmux();
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  tmux.pane = at(42);
  await until(() => asked(events).length === 1);
  await Bun.sleep(500);
  expect(tmux.keys).toEqual(["Down", "Up"]);
});

// Synthetic AskUserQuestion-style menu (the block-dialog parser only sees a dialog whose cursor is on option 1, as
// Claude Code opens it; this menu's parser takes the cursor anywhere).
const question = (cursor: number, countdown: boolean) => [
  "─".repeat(80),
  " ☐ Pick one",
  "",
  " Which one?",
  "",
  ...[1, 2, 3].flatMap((n) => [`${n === cursor ? " ❯" : "  "} ${n}. Choice ${n}`, `     Description ${n}`]),
  "",
  ...(countdown ? [" ⚠ Claude Code will automatically block this request in 0:30, to avoid holding up an unattended session", ""] : []),
  " Enter to select · ↑/↓ to navigate · Esc to cancel",
  "",
].join("\n");

test("cursor on the last option: Up then Down, so a list that does not wrap still ends where it was", async () => {
  expect(parsePermissionDialog(question(3, true))?.kind).toBe("question");
  expect(dialogCursor(question(3, true))).toBe(3);
  const tmux = new FakeTmux();
  tmux.onKey = () => { tmux.pane = question(3, false); };
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  tmux.pane = question(3, true);
  await until(() => asked(events).length === 1);
  await until(() => tmux.keys.length >= 2);
  await Bun.sleep(200);
  expect(tmux.keys).toEqual(["Up", "Down"]);
});

test("the dialog closes after the first key: the second is not sent (it would land in the prompt)", async () => {
  const tmux = new FakeTmux();
  tmux.onKey = () => { tmux.pane = READY; };
  const { s, events } = make(tmux);
  await s.start({ reattach: true });
  tmux.pane = COUNTDOWN;
  await until(() => asked(events).length === 1);
  await until(() => tmux.keys.length >= 1);
  await Bun.sleep(300);
  expect(tmux.keys).toEqual(["Down"]);
});
