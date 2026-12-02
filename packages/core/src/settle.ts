// Messages from other bots are often streamed: posted early, then edited in place until done (UniQlaw's own live
// streaming ends each partial edit with STREAM_CURSOR). Acting on the first post answers half a sentence, and two
// streaming bots in one channel then keep setting each other off. BotMessageSettler holds such a message until it
// stops changing and delivers its final version once.

/** Appended to a live-streamed message while it is still being written (runtime.ts flushLive). */
export const STREAM_CURSOR = "▍";

export function endsWithStreamCursor(text: string): boolean {
  return text.trimEnd().endsWith(STREAM_CURSOR);
}

export interface BotSettleOptions<T> {
  /** Deliver once the message has not changed for this long. */
  quietMs: number;
  /** Deliver anyway this long after it was first seen, even if it still looks like it is being streamed. */
  maxMs: number;
  /** Still being written (e.g. ends with the stream cursor): keep holding past quietMs, up to maxMs. */
  streaming: (msg: T) => boolean;
  deliver: (msg: T) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

interface Held<T> { msg: T; firstAt: number; timer: ReturnType<typeof setTimeout> }

export class BotMessageSettler<T> {
  private readonly held = new Map<string, Held<T>>();
  constructor(private readonly o: BotSettleOptions<T>) {}

  /** A new message: hold it (a repeated id counts as an update). */
  hold(id: string, msg: T): void {
    const h = this.held.get(id);
    if (h) { this.update(id, () => msg); return; }
    this.held.set(id, { msg, firstAt: Date.now(), timer: this.arm(id) });
  }

  /** An edit of a held message; false when the message is not held (already delivered, or never held). */
  update(id: string, next: (prev: T) => T): boolean {
    const h = this.held.get(id);
    if (!h) return false;
    h.msg = next(h.msg);
    clearTimeout(h.timer);
    h.timer = this.arm(id);
    return true;
  }

  /** The message was deleted before it settled (e.g. a streamed reply that turned out silent): never deliver it. */
  drop(id: string): boolean {
    const h = this.held.get(id);
    if (!h) return false;
    clearTimeout(h.timer);
    this.held.delete(id);
    return true;
  }

  get size(): number { return this.held.size; }

  /** Stop without delivering anything still held. */
  dispose(): void {
    for (const h of this.held.values()) clearTimeout(h.timer);
    this.held.clear();
  }

  private arm(id: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.fire(id), this.o.quietMs);
  }

  private fire(id: string): void {
    const h = this.held.get(id);
    if (!h) return;
    if (this.o.streaming(h.msg) && Date.now() - h.firstAt < this.o.maxMs) { h.timer = this.arm(id); return; }
    this.held.delete(id);
    try {
      const r = this.o.deliver(h.msg);
      if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch((e) => this.o.onError?.(e));
    } catch (e) { this.o.onError?.(e); }
  }
}
