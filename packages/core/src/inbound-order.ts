// In-order delivery of inbound messages for platform adapters (Slack, Discord): each message is built (user / channel
// name lookups, attachment downloads) as soon as it arrives, and handed on after the messages before it in the same
// conversation. Lookups take different times, so without this a later message overtakes an earlier one; one queue for
// every conversation would instead let one slow download or a hung lookup hold up all channels. Order between
// conversations has no meaning and is not kept.

/** Per-key delivery queues. A key names one conversation (a channel key, with its thread when it has one). */
export class InboundOrder {
  private tails = new Map<string, Promise<void>>();

  /** Hand `built`'s value to `deliver` once everything run before it under `key` is delivered (or failed); undefined
   *  (nothing to deliver) just passes its turn. Resolves when it is delivered; rejects if `built` does (the queue
   *  goes on). */
  run<T>(key: string, built: Promise<T | undefined>, deliver: (v: T) => void): Promise<void> {
    built.catch(() => {}); // rejected before its turn: not an unhandled rejection; still rejects below
    const prev = this.tails.get(key) ?? Promise.resolve();
    const done = prev.then(() => built).then((v) => { if (v !== undefined) deliver(v); });
    const tail = done.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return done;
  }

  /** Conversations with a delivery still waiting (for tests). */
  get pending(): number { return this.tails.size; }
}

/** `p`, or `fallback` once `ms` pass without it (an inbound lookup that never answers must not hold its conversation;
 *  the message goes on without the name or the file). `onTimeout` is called then. */
export function timeoutOr<T>(p: Promise<T>, ms: number, fallback: T, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => { onTimeout?.(); resolve(fallback); }, ms); });
  return Promise.race([p.finally(() => clearTimeout(timer)), late]);
}
