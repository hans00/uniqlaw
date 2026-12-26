import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import type { Logger } from "@uniqlaw/core";
import type { Json } from "@uniqlaw/console/apps-model";
import { AppStore, Apps, type AppEvent, type AppTool, type AppsDeps } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
export function tempDir(): string { const d = mkdtempSync(join(tmpdir(), "uniqlaw-apps-")); dirs.push(d); return d; }

export const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };

/** A clock and timers the test moves by hand. */
export class FakeTime {
  now = Date.parse("2026-12-26T08:00:00Z");
  private timers: { at: number; f: () => void; id: number }[] = [];
  private next = 1;
  timersApi = { set: (f: () => void, ms: number): unknown => { const id = this.next++; this.timers.push({ at: this.now + ms, f, id }); return id; }, clear: (h: unknown): void => { this.timers = this.timers.filter((t) => t.id !== h); } };
  get pending(): number { return this.timers.length; }
  /** Move on, running what comes due (and what those set, if due too), letting promises settle in between. */
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.now = due.at;
      due.f();
      await settle();
    }
    this.now = until;
    await settle();
  }
}
export const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) { for (let j = 0; j < 20; j++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); } };

export interface Rig {
  dir: string; store: AppStore; apps: Apps; time: FakeTime; events: AppEvent[];
  sent: Parameters<AppsDeps["agentSend"]>[0][]; notes: [string, string, string][];
  requests: { url: string; method: string; headers: Record<string, string>; body?: string }[];
  /** What the fake HTTP endpoint answers next (default: 200 {"ok":true}). */
  respond: (f: (req: Rig["requests"][number]) => Response | Promise<Response>) => void;
  env: Record<string, string>; tools: Record<string, AppTool>;
}

export function rig(): Rig {
  const dir = tempDir();
  const time = new FakeTime();
  const store = new AppStore({ projectDir: dir, now: () => new Date(time.now) });
  const r = { dir, store, time, events: [], sent: [], notes: [], requests: [], env: {}, tools: {} } as unknown as Rig;
  let answer: (req: Rig["requests"][number]) => Response | Promise<Response> = () => Response.json({ ok: true });
  r.respond = (f) => { answer = f; };
  r.apps = new Apps({
    store, stateDir: join(dir, ".uniqlaw"), log: quiet, emit: (ev) => { r.events.push(ev); },
    env: async (names) => Object.fromEntries(names.map((n) => [n, r.env[n]])),
    tool: (name) => r.tools[name], toolNames: () => Object.keys(r.tools),
    agentSend: async (o) => { r.sent.push(o); }, note: (...a) => { r.notes.push(a); },
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const req = { url: String(url), method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()), ...(typeof init?.body === "string" ? { body: init.body } : {}) };
      r.requests.push(req);
      return answer(req);
    }) as typeof fetch,
    now: () => time.now, timers: time.timersApi,
  });
  return r;
}

export const TEXT = (id: string, text: Json = "hi") => ({ id, component: "Text", text });
export const BUTTON = (id: string, action: string, context?: Json) => [{ id, component: "Button", child: `${id}_t`, action: { event: { name: action, ...(context ? { context } : {}) } } }, TEXT(`${id}_t`, action)];
