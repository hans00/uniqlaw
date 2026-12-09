// System limits pi leaves open (arXiv 2612.05657, "HarnessTax"): runs died on a bash call with no
// timeout and on requests pushed past the provider's byte cap by screenshots. pi 1.8 has neither a
// default bash timeout nor any request-wide image budget (ModelInputLimits.maxRequestBytes /
// images.maxPerRequest are declared but never read), so UniQlaw adds both here.
import type { Api, Model } from "@earendil-works/pi-ai";

export interface BashLimits {
  /** Timeout when the model passes none, in seconds (0 = none). */
  defaultSec: number;
  /** Cap on any timeout, the model's own included (0 = no cap). */
  maxSec: number;
}

type ToolDef = { description: string; parameters: unknown; execute: (...a: never[]) => Promise<unknown> };

/** Give pi's bash tool a default and a maximum timeout. pi itself kills the process tree on timeout
 *  and returns the partial output with "Command timed out after N seconds"; we add which limit hit
 *  and how to ask for more, so the model can retry sensibly instead of being cut off silently. */
export function withBashTimeout<T extends ToolDef>(def: T, lim: BashLimits): T {
  if (!lim.defaultSec && !lim.maxSec) return def;
  const rules = [
    lim.defaultSec ? `Default timeout: ${lim.defaultSec}s when "timeout" is omitted` : "",
    lim.maxSec ? `maximum ${lim.maxSec}s` : "",
  ].filter(Boolean).join("; ");
  const params = def.parameters as { properties: Record<string, { description?: string }> };
  const timeoutProp = params.properties.timeout;
  return {
    ...def,
    description: `${def.description} ${rules}. Run longer jobs in the background with output to a file and check on them.`,
    parameters: timeoutProp ? { ...params, properties: { ...params.properties, timeout: { ...timeoutProp, description: `Timeout in seconds. ${rules}.` } } } : params,
    execute: async (id: string, input: { command: string; timeout?: number }, ...rest: unknown[]) => {
      const asked = input.timeout;
      const want = asked ?? (lim.defaultSec || undefined);
      const timeout = lim.maxSec && (want === undefined || want > lim.maxSec) ? lim.maxSec : want;
      const capped = asked !== undefined && timeout !== asked;
      try {
        return await (def.execute as (...a: unknown[]) => Promise<unknown>)(id, { ...input, timeout }, ...rest);
      } catch (e) {
        if (!(e instanceof Error) || !/Command timed out after/.test(e.message)) throw e;
        const why = asked === undefined
          ? (lim.defaultSec ? `the default bash timeout of ${timeout}s` : `the maximum bash timeout of ${timeout}s`)
          : capped ? `the requested ${asked}s was capped to the ${timeout}s maximum` : `the requested timeout of ${asked}s`;
        const more = lim.maxSec && timeout! < lim.maxSec ? ` Pass "timeout" (up to ${lim.maxSec}s) if it needs longer,` : "";
        throw new Error(`${e.message}\n[UniQlaw: stopped by ${why}; the process tree was killed.${more} Run long jobs in the background (nohup … > file 2>&1 &) and poll the file.]`);
      }
    },
  } as T;
}

/** Lower pi's own per-image resize target (base64 bytes; pi's default is 4.5 MB) on this model. pi
 *  applies it to prompt images, queued steers, read-tool images and tool-result images. Never raises
 *  a tighter limit the model already declares. */
export function withImageLimit<M extends Model<Api>>(model: M, maxBytes: number): M {
  if (!maxBytes) return model;
  const lim = model.inputLimits;
  const cur = lim?.images?.resize?.maxBytes;
  return {
    ...model,
    inputLimits: { ...lim, images: { ...lim?.images, resize: { ...lim?.images?.resize, maxBytes: cur ? Math.min(cur, maxBytes) : maxBytes } } },
  };
}

export interface ImageBudget {
  /** Largest single image sent (base64 bytes); bigger ones (resize failed, old history) are left out. 0 = off. */
  perImage: number;
  /** All images in one request together (base64 bytes). 0 = off. */
  total: number;
}

type Msg = { role?: string; content?: unknown; toolCallId?: string; timestamp?: number };
type Img = { type: "image"; data: string; mimeType?: string };

const mb = (n: number) => `${(n / 1_000_000).toFixed(n < 1_000_000 ? 2 : 1)} MB`;
/** Which image this is in the transcript (not what it shows: a re-read of an evicted file must get through). */
const keyOf = (m: Msg, i: number, d: string) =>
  m.toolCallId ? `t:${m.toolCallId}:${i}` : m.timestamp ? `${m.role}:${m.timestamp}:${i}` : `d:${d.length}:${d.slice(0, 48)}:${d.slice(-48)}`;

/** Keeps every request's images under a byte budget. Runs on pi's per-request copy of the context
 *  (the `context` hook), so the session's history keeps the images. When the total is over budget the
 *  oldest images are left out until it is back to 3/4 of it; images once left out stay out, so the
 *  request prefix (and the provider's prompt cache) stays stable from one call to the next. */
export class ImageBudgeter {
  private evicted = new Set<string>();
  constructor(private b: ImageBudget) {}

  apply(messages: Msg[]): Msg[] | undefined {
    if (!this.b.perImage && !this.b.total) return undefined;
    const imgs: { m: Msg; i: number; bytes: number; key: string }[] = [];
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      (m.content as { type?: string }[]).forEach((c, i) => {
        if (c?.type === "image" && typeof (c as Img).data === "string") imgs.push({ m, i, bytes: (c as Img).data.length, key: keyOf(m, i, (c as Img).data) });
      });
    }
    if (!imgs.length) return undefined;
    const drop = new Map<(typeof imgs)[number], string>();
    for (const x of imgs) {
      if (this.b.perImage && x.bytes > this.b.perImage) drop.set(x, `it is ${mb(x.bytes)}, over the ${mb(this.b.perImage)} per-image limit`);
      else if (this.evicted.has(x.key)) drop.set(x, `older images are left out to keep each request's images under ${mb(this.b.total)}`);
    }
    if (this.b.total) {
      let total = imgs.filter((x) => !drop.has(x)).reduce((n, x) => n + x.bytes, 0);
      if (total > this.b.total) {
        const low = Math.floor(this.b.total * 0.75);
        for (const x of imgs) { // oldest first
          if (total <= low) break;
          if (drop.has(x)) continue;
          drop.set(x, `older images are left out to keep each request's images under ${mb(this.b.total)}`);
          this.evicted.add(x.key);
          total -= x.bytes;
        }
      }
    }
    if (!drop.size) return undefined;
    for (const [x, why] of drop) {
      const content = x.m.content as unknown[];
      content[x.i] = { type: "text", text: `[image omitted from this request (${mb(x.bytes)} base64): ${why}. Read the file again if you still need to see it.]` };
    }
    return messages;
  }
}
