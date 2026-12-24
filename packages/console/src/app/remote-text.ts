// Typing a text into a remote desktop (docs §18.6k): whatever wrote it here, an input method included, it goes there as
// one key per character.

/** X11 keysyms: Latin-1 as it is, everything else by its Unicode number. */
export function keysyms(text: string): number[] {
  const out: number[] = [];
  for (const c of text.replace(/\r\n?/g, "\n")) {
    const n = c.codePointAt(0)!;
    if (n === 10) out.push(0xff0d); else if (n === 9) out.push(0xff09);
    else if ((n >= 0x20 && n < 0x7f) || (n >= 0xa0 && n < 0x100)) out.push(n);
    else if (n >= 0x100) out.push(0x1000000 | n);
  }
  return out;
}

/** The X server gives characters no keyboard has a spare key in turn, and an app looks up what a key means when it gets
 *  to it: sent at once, most of a Chinese sentence comes out as other characters. 5 ms apart was enough for all. */
const APART_MS = 10;

/** `go`: whether to go on (the desktop may be given back meanwhile). Returns how many were sent. */
export async function typeText(send: (keysym: number) => void, text: string, go: () => boolean = () => true, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<number> {
  let n = 0;
  for (const k of keysyms(text)) { if (!go()) break; send(k); n++; await sleep(APART_MS); }
  return n;
}
