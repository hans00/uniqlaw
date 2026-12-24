// Real-time mode (docs §18.5a, D): for a screen that doesn't wait, such as a game. The agent writes one question and the
// keys each answer stands for; a decision model answers it on the newest picture, several times a second; code here
// presses the keys. The numbers below are the spike's.
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { LocalTool } from "./guard.ts";
import { RfbClient, type Area } from "./rfb-client.ts";

export interface Watcher {
  /** Shown to people: who gets the pictures. */
  name: string;
  /** Questions about pictures (JPEG); each can be named in them as `name`. */
  see(images: Record<string, Uint8Array>, questions: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
}

export const PLAY_TOOL = "desktop_play";
const MAX_SECONDS = 180, MAX_CHOICES = 20, MAX_KEYS = 4;
/** Requests under way at once: about 16 answers a second. */
const IN_FLIGHT = 3;
/** The longer side of the picture sent. */
const SIDE = 640;
/** An answer about a screen older than this moves nothing, and keys are not held longer without a newer one. */
const STALE_MS = 1000;
/** A screen where nothing changes says nothing: after this long it is asked for one pixel, which it must answer. */
const QUIET_MS = 250;
const TAP_MS = 40, TAP_EVERY_MS = 300, ASK_MS = 5000, SILENT_MS = 10_000;
const OVER_AT = 0.8;

const KEYS: Record<string, number> = {
  left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, space: 0x20, enter: 0xff0d, escape: 0xff1b, tab: 0xff09, backspace: 0xff08, delete: 0xffff,
  home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56, shift: 0xffe1, ctrl: 0xffe3, alt: 0xffe9,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, 0xffbe + i])),
  ...Object.fromEntries([..."abcdefghijklmnopqrstuvwxyz0123456789"].map((c) => [c, c.charCodeAt(0)])),
};

export interface Play {
  question: string;
  choices: { name: string; when: string; keys: string[] }[];
  mode: "hold" | "tap";
  seconds: number;
  area?: Area;
  start: string[];
  finish: string[];
  over?: string;
}

const keyList = { type: "array", maxItems: MAX_KEYS, items: { type: "string", enum: Object.keys(KEYS) } } as const;
const definition = (watcher: string): Tool => ({
  name: PLAY_TOOL,
  description: `Play something on this desktop that doesn't wait for you, such as a simple game: you write one question and say which keys each answer presses; ${watcher}, a fast vision model, answers it on the newest picture about 16 times a second, and the keys follow about 0.2 s after what they react to. It sees one picture at a time, knows nothing but your question, and is good at narrow things that are visible (which lane is free, in which direction is the green circle), bad at prediction, counting and plans. Before: open it, look at a picture of it, and click into its window; keys go to the window in front. Word the question by what is seen: name the player, the goal and every danger, and say what to do when it is still a little away, not when it touches. Start with a short run (20 s), read what comes back (what it chose, the last pictures), change one thing, and keep the wording that did better. For anything that waits for you, use the other tools.`,
  inputSchema: {
    type: "object", additionalProperties: false, required: ["question", "choices"],
    properties: {
      question: { type: "string", description: "What to decide on each picture; call the picture `screen`" },
      choices: { type: "array", minItems: 2, maxItems: MAX_CHOICES, items: { type: "object", additionalProperties: false, required: ["name", "when", "keys"], properties: {
        name: { type: "string", description: "Short, e.g. up_left" }, when: { type: "string", description: "What the picture shows when this is right" }, keys: { ...keyList, description: "Pressed together; [] for none" } } } },
      mode: { type: "string", enum: ["hold", "tap"], description: "hold (default): the keys stay down until another answer. tap: pressed once, then again at the earliest 0.3 s later" },
      seconds: { type: "integer", minimum: 3, maximum: MAX_SECONDS, description: "Default 30" },
      area: { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"], description: "The part of the screen to send, in pixels: the game's own picture, without the rest. Default: all of it",
        properties: { x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 }, width: { type: "integer", minimum: 32 }, height: { type: "integer", minimum: 32 } } },
      start: { ...keyList, description: "Tapped one after the other when it begins, e.g. the key that starts the game" },
      finish: { ...keyList, description: "Tapped at the end, e.g. the key that pauses: the game goes on while you think" },
      over: { type: "string", description: "What the picture shows when it is over, e.g. \"the words GAME OVER\"; it then ends early" },
    },
  },
});

export function parsePlay(a: Record<string, unknown>): Play {
  const text = (x: unknown, what: string, max: number) => { if (typeof x !== "string" || !x.trim()) throw new Error(`${what} is missing`); if (x.length > max) throw new Error(`${what} is longer than ${max} characters`); return x.trim(); };
  const keys = (x: unknown, what: string) => {
    if (x === undefined) return [];
    if (!Array.isArray(x) || x.length > MAX_KEYS) throw new Error(`${what} must be a list of at most ${MAX_KEYS} keys`);
    return x.map((k) => { const n = String(k).toLowerCase(); if (!Object.hasOwn(KEYS, n)) throw new Error(`${what}: there is no key "${String(k).slice(0, 20)}"; there are ${Object.keys(KEYS).slice(0, 17).join(", ")}, f1-f12, a-z, 0-9`); return n; });
  };
  if (!Array.isArray(a.choices) || a.choices.length < 2 || a.choices.length > MAX_CHOICES) throw new Error(`choices must be a list of 2 to ${MAX_CHOICES}`);
  const choices = (a.choices as Record<string, unknown>[]).map((c, i) => ({ name: text(c?.name, `choices[${i}].name`, 60), when: text(c?.when, `choices[${i}].when`, 2000), keys: keys(c?.keys, `choices[${i}].keys`) }));
  if (new Set(choices.map((c) => c.name)).size < choices.length) throw new Error("two choices have the same name");
  const mode = a.mode ?? "hold", seconds = a.seconds ?? 30;
  if (mode !== "hold" && mode !== "tap") throw new Error("mode must be hold or tap");
  if (typeof seconds !== "number" || !(seconds >= 3 && seconds <= MAX_SECONDS)) throw new Error(`seconds must be 3 to ${MAX_SECONDS}`);
  let area: Area | undefined;
  if (a.area !== undefined) {
    const r = a.area as Area;
    if (![r?.x, r?.y, r?.width, r?.height].every((n) => Number.isInteger(n) && n >= 0) || r.width < 32 || r.height < 32) throw new Error("area needs x, y, width and height in pixels, at least 32 wide and high");
    area = { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  return { question: text(a.question, "question", 6000), choices, mode, seconds, ...(area ? { area } : {}), start: keys(a.start, "start"), finish: keys(a.finish, "finish"), ...(a.over !== undefined ? { over: text(a.over, "over", 1000) } : {}) };
}

/** The screen as it is now, kept up to date from one connection, and the keys that are down. */
class LiveScreen {
  /** A BMP, which is how the pixels arrive. */
  private bmp: Buffer;
  private down = new Set<string>();
  private keysDone: Promise<unknown> = Promise.resolve();
  private closed = false;
  private seen = 0;
  private pulse?: ReturnType<typeof setInterval>;
  failure?: string;
  constructor(private c: RfbClient, readonly area: Area) {
    const { width: w, height: h } = area, b = this.bmp = Buffer.alloc(54 + w * h * 4);
    b.write("BM", 0); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(-h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(32, 28);
  }
  private paint = (r: Area, px: Buffer) => {
    const a = this.area, x0 = Math.max(r.x, a.x), x1 = Math.min(r.x + r.width, a.x + a.width);
    if (x1 <= x0) return;
    for (let y = Math.max(r.y, a.y); y < Math.min(r.y + r.height, a.y + a.height); y++) {
      const from = ((y - r.y) * r.width + x0 - r.x) * 4;
      px.copy(this.bmp, 54 + ((y - a.y) * a.width + x0 - a.x) * 4, from, from + (x1 - x0) * 4);
    }
  };
  /** Resolves with the first whole picture; goes on by itself until closed. */
  async start() {
    await this.c.request(this.area);
    for (let left = this.area.width * this.area.height; left > 0;) left -= await this.c.update(this.paint);
    this.seen = performance.now();
    this.pulse = setInterval(() => { if (this.silentMs > QUIET_MS) this.c.request({ x: this.area.x, y: this.area.y, width: 1, height: 1 }).catch(() => undefined); }, QUIET_MS);
    void (async () => {
      try { for (;;) { await this.c.request(this.area, true); await this.c.update(this.paint); this.seen = performance.now(); } }
      catch (e) { if (!this.closed) this.failure = e instanceof Error ? e.message : String(e); }
    })();
  }
  /** Since the server last said anything: the picture may be older than the screen by this much. */
  get silentMs() { return performance.now() - this.seen; }
  async jpeg(side: number): Promise<Uint8Array> {
    const { width: w, height: h } = this.area, k = Math.min(1, side / Math.max(w, h));
    const img = new Bun.Image(this.bmp);
    return await (k < 1 ? img.resize(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))) : img).jpeg({ quality: 85 }).bytes();
  }
  /** One change of keys after the other. */
  private keys<T>(fn: () => Promise<T>) { const r = this.keysDone.then(fn); this.keysDone = r.catch((e) => { this.failure ??= String(e); }); return r.catch(() => undefined); }
  /** Exactly these are down from now on. */
  hold(want: string[]) {
    return this.keys(async () => {
      for (const k of [...this.down]) if (!want.includes(k)) { await this.c.key(KEYS[k]!, false); this.down.delete(k); }
      for (const k of want) if (!this.down.has(k)) { this.down.add(k); await this.c.key(KEYS[k]!, true); }
    });
  }
  async tap(keys: string[]) { await this.hold(keys); await Bun.sleep(TAP_MS); await this.hold([]); }
  get holding() { return this.down.size > 0; }
  /** The server lets go of what a connection held when that ends, so this holds even when the last keys don't arrive. */
  async close() { this.closed = true; clearInterval(this.pulse); await Promise.race([this.hold([]), Bun.sleep(1000)]); this.c.close(); }
}

export interface PlayHost { connect(signal?: AbortSignal): Promise<string[]>; watcher: Watcher }
export interface PlayResult {
  status: "time" | "over" | "stopped" | "failed"; why?: string;
  seconds: number; answers: number;
  /** Came after a newer one, or about a screen too old. */
  unused: number; errors: number;
  reaction?: { median: number; p95: number };
  chosen: Record<string, number>; last: string[];
  pictures: { at: number; choice: string; jpeg: Uint8Array }[];
}

export async function play(p: Play, h: PlayHost, o: { timeoutMs: number; signal?: AbortSignal }): Promise<PlayResult> {
  const ended = new AbortController(), signal = o.signal ? AbortSignal.any([o.signal, ended.signal]) : ended.signal;
  // Waiting for permission, for the desktop and for its start count too.
  const limit = performance.now() + o.timeoutMs - 5000;
  const inTime = () => { if (limit - performance.now() < 3000) throw new Error("There is no time left in this call: waiting for permission or for the desktop took it. No key was pressed; try again"); };
  inTime();
  const command = await h.connect(o.signal);
  let kill = () => {};
  const early = setTimeout(() => kill(), 8000), cut = () => kill();
  o.signal?.addEventListener("abort", cut, { once: true });
  let screen: LiveScreen;
  try {
    const c = await RfbClient.open(command, 16, (k) => { kill = k; });
    const a = p.area ?? { x: 0, y: 0, width: c.width, height: c.height };
    if (a.x + a.width > c.width || a.y + a.height > c.height) { c.kill(); throw new Error(`the area is not all on the screen, which is ${c.width}x${c.height}`); }
    screen = new LiveScreen(c, a);
    await screen.start();
  } catch (e) { kill(); throw o.signal?.aborted ? new Error("stopped before it began") : e; } finally { clearTimeout(early); o.signal?.removeEventListener("abort", cut); }

  const questions = { key: { type: "choice", instructions: p.question, criteria: Object.fromEntries(p.choices.map((c) => [c.name, c.when])) },
    ...(p.over ? { over: { type: "noul", instructions: `Does \`screen\` show this: ${p.over}?` } } : {}) };
  const ask = async (jpeg: Uint8Array) => {
    const a = await h.watcher.see({ screen: jpeg }, questions, AbortSignal.any([signal, AbortSignal.timeout(ASK_MS)])) as { key?: { choice?: unknown; probabilities?: Record<string, number> }; over?: { noul?: unknown } };
    const c = p.choices.find((x) => x.name === a.key?.choice);
    if (!c) throw new Error("no answer to the question");
    return { choice: c, p: a.key?.probabilities?.[c.name], over: typeof a.over?.noul === "number" ? a.over.noul : 0 };
  };
  const r: PlayResult = { status: "time", seconds: 0, answers: 0, unused: 0, errors: 0, chosen: {}, last: [], pictures: [] };
  const end = (status: PlayResult["status"], why?: string) => { if (ended.signal.aborted) return; r.status = status; if (why) r.why = why; ended.abort(); };
  const stop = () => end("stopped");
  o.signal?.addEventListener("abort", stop, { once: true });
  if (o.signal?.aborted) stop();
  // The keys go up the moment it ends, whatever else is still under way.
  ended.signal.addEventListener("abort", () => void screen.hold([]), { once: true });
  const reactions: number[] = [];
  let newest = 0, answered = 0, tapped = 0, overs = 0, before = "", t0 = performance.now(), timer: ReturnType<typeof setInterval> | undefined;
  const at = (t: number) => Math.round((t - t0) / 100) / 10;
  try {
    // A question the service refuses fails here, before a key is pressed.
    if (!signal.aborted) await ask(await screen.jpeg(SIDE)).catch((e) => { if (!signal.aborted) throw new Error(`${h.watcher.name} doesn't take the question: ${e instanceof Error ? e.message : String(e)}. No key was pressed`); });
    if (!signal.aborted) inTime();
    for (const k of p.start) if (!signal.aborted) { await screen.tap([k]); await Bun.sleep(100); }
    t0 = answered = performance.now();
    const until = Math.min(t0 + p.seconds * 1000, limit);
    timer = setInterval(() => {
      const now = performance.now();
      if (screen.failure) end("failed", screen.failure);
      else if (now >= until) end("time", until === limit ? "a single call can't take longer than this" : undefined);
      else if (now - answered > SILENT_MS) end("failed", `${h.watcher.name} stopped answering`);
      else if (screen.silentMs > SILENT_MS) end("failed", "the desktop's screen stopped answering");
      else if ((now - newest > STALE_MS || screen.silentMs > STALE_MS) && screen.holding && p.mode === "hold") void screen.hold([]);
    }, 50);
    await Promise.all(Array.from({ length: IN_FLIGHT }, async (_, i) => {
      await Bun.sleep(i * 60);
      while (!signal.aborted) {
        const taken = performance.now();
        try {
          const jpeg = await screen.jpeg(SIDE), a = await ask(jpeg), now = performance.now();
          if (signal.aborted) return;
          answered = now;
          if (taken < newest || now - taken > STALE_MS || screen.silentMs > STALE_MS) { r.unused++; continue; }
          newest = taken; r.answers++;
          const { name, keys } = a.choice;
          if (p.mode === "hold") await screen.hold(keys);
          else if (keys.length && now - tapped >= TAP_EVERY_MS) { tapped = now; await screen.tap(keys); }
          reactions.push(performance.now() - taken);
          r.chosen[name] = (r.chosen[name] ?? 0) + 1;
          if (name !== before) { before = name; r.last.push(`${at(taken)} s ${name}${a.p !== undefined ? ` (${a.p.toFixed(2)})` : ""}`); if (r.last.length > 20) r.last.shift(); }
          if (!r.pictures.length || at(taken) - r.pictures.at(-1)!.at >= 0.5) { r.pictures.push({ at: at(taken), choice: name, jpeg }); if (r.pictures.length > 4) r.pictures.shift(); }
          overs = a.over >= OVER_AT ? overs + 1 : 0;
          if (overs >= 3) end("over");
        } catch (e) {
          if (signal.aborted) return;
          r.errors++;
          const status = (e as { status?: number }).status;
          if (status !== undefined && status < 500 && status !== 429) return end("failed", e instanceof Error ? e.message : String(e));
          await Bun.sleep(status ? 300 : 100);
        }
      }
    }));
    r.seconds = at(performance.now());
    if (r.status !== "stopped" && !screen.failure) for (const k of p.finish) if (!o.signal?.aborted) await screen.tap([k]);
  } finally { clearInterval(timer); ended.abort(); o.signal?.removeEventListener("abort", stop); await screen.close(); }
  if (reactions.length) { reactions.sort((a, b) => a - b); r.reaction = { median: Math.round(reactions[reactions.length >> 1]!), p95: Math.round(reactions[Math.floor(reactions.length * 0.95)]!) }; }
  return r;
}

/** The tool, for a desktop whose screen and keys come over RFB. */
export function playTool(h: PlayHost): LocalTool {
  return {
    tool: definition(h.watcher.name), live: true, check: (a) => { parsePlay(a); },
    about: { sends: `pictures of this desktop go to ${h.watcher.name} several times a second`, keys: "only the ones named here, to whatever window is in front" },
    async run(args, o): Promise<CallToolResult> {
      if (typeof Bun.Image !== "function") throw new Error("this needs a newer Bun (1.4)");
      const r = await play(parsePlay(args), h, o), { pictures, reaction, ...rest } = r;
      return { ...(r.status === "failed" ? { isError: true } : {}), content: [
        { type: "text", text: JSON.stringify({ ...rest, ...(reaction ? { ms_from_picture_to_key: reaction } : {}), ...(pictures.length ? { pictures: pictures.map((x) => `${x.at} s, chose ${x.choice}`) } : {}) }) },
        ...pictures.map((x) => ({ type: "image" as const, mimeType: "image/jpeg", data: Buffer.from(x.jpeg).toString("base64") })),
      ] };
    },
  };
}
