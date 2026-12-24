// The input gate between a viewer and the desktop's VNC server (docs §18.6): the viewer's side of RFB (RFC 6143) is
// taken apart, and what operates the desktop passes only while that viewer holds it. A viewer's own "view only"
// setting is not relied on. A message that isn't known ends the connection: its length isn't known either.

/** Bytes a message needs in all, once its head is there; undefined: more is needed to tell. */
function lengthOf(b: Buffer): number | undefined {
  const at = (n: number) => b.length >= n;
  switch (b[0]) {
    case 0: return 20; // SetPixelFormat
    case 2: return at(4) ? 4 + 4 * b.readUInt16BE(2) : undefined; // SetEncodings
    case 3: return 10; // FramebufferUpdateRequest
    case 4: return 8; // KeyEvent
    case 5: return 6; // PointerEvent
    case 6: return at(8) ? 8 + Math.abs(b.readInt32BE(4)) : undefined; // ClientCutText (negative: the extended form)
    case 150: return 10; // EnableContinuousUpdates
    case 248: return at(9) ? 9 + b[8]! : undefined; // ClientFence
    case 250: return 4; // xvp (power off, reboot)
    case 251: return at(8) ? 8 + 16 * b[6]! : undefined; // SetDesktopSize
    case 255: return at(2) ? (b[1] === 0 ? 12 : NaN) : undefined; // QEMU: only its extended key event
    default: return NaN;
  }
}
/** Drawing, and what a viewer needs to say about it. */
const VIEW = new Set([0, 2, 3, 150, 248]);
/** Turned down in SetEncodings: extended mouse buttons change the length of PointerEvent. */
const EXTENDED_MOUSE = -316;
/** Turned down for a viewer over a relay: with it the server sends without being asked, however far the viewer is behind. */
const CONTINUOUS_UPDATES = -313;
const MAX_MESSAGE = 4 * 1024 * 1024;

export class RfbGate {
  private buf: Buffer = Buffer.alloc(0);
  private stage: "version" | "security" | "init" | "open" = "version";
  private keys = new Map<number, Buffer>();
  private pointer?: Buffer;

  /** `control`: does this viewer hold the desktop now? */
  constructor(private control: () => boolean, private o: { onRequestOnly?: boolean } = {}) {}

  /** What the viewer sent → what the server gets. Throws on what can't be followed. */
  feed(chunk: Uint8Array): Buffer {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: Buffer[] = [];
    const take = (n: number) => { const b = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return b; };
    for (;;) {
      if (this.stage === "version") {
        if (this.buf.length < 12) break;
        const v = take(12);
        if (!/^RFB 003\.00[78]\n$/.test(v.toString("latin1"))) throw new Error("unsupported RFB version");
        out.push(v); this.stage = "security";
      } else if (this.stage === "security") {
        if (!this.buf.length) break;
        const t = take(1);
        if (t[0] !== 1) throw new Error("unsupported security type");
        out.push(t); this.stage = "init";
      } else if (this.stage === "init") {
        if (!this.buf.length) break;
        take(1); out.push(Buffer.from([1])); // always shared: a viewer must not throw the others out
        this.stage = "open";
      } else {
        if (!this.buf.length) break;
        const n = lengthOf(this.buf);
        if (n === undefined) break;
        if (!(n <= MAX_MESSAGE)) throw new Error(`unknown or oversized RFB message ${this.buf[0]}`);
        if (this.buf.length < n) break;
        const m = this.pass(Buffer.from(take(n)));
        if (m) out.push(m);
      }
    }
    return Buffer.concat(out);
  }

  private pass(m: Buffer): Buffer | undefined {
    const type = m[0]!;
    if (type === 2) {
      const list: number[] = [];
      for (let i = 4; i < m.length; i += 4) { const e = m.readInt32BE(i); if (e !== EXTENDED_MOUSE && !(this.o.onRequestOnly && e === CONTINUOUS_UPDATES)) list.push(e); }
      const b = Buffer.alloc(4 + 4 * list.length);
      b[0] = 2; b.writeUInt16BE(list.length, 2);
      list.forEach((e, i) => b.writeInt32BE(e, 4 + 4 * i));
      return b;
    }
    if (VIEW.has(type)) return m;
    if (type === 250 || !this.control()) return undefined;
    if (type === 4) { const k = m.readUInt32BE(4); if (m[1]) this.keys.set(k, m); else this.keys.delete(k); }
    if (type === 255) { const k = m.readUInt32BE(4); if (m.readUInt16BE(2)) this.keys.set(k, m); else this.keys.delete(k); }
    if (type === 5) this.pointer = m;
    return m;
  }

  /** When the viewer stops operating: let go of the keys and buttons it still holds down. */
  letGo(): Buffer {
    const out: Buffer[] = [];
    for (const m of this.keys.values()) { const b = Buffer.from(m); if (b[0] === 4) b[1] = 0; else b.writeUInt16BE(0, 2); out.push(b); }
    if (this.pointer?.[1]) { const b = Buffer.from(this.pointer); b[1] = 0; out.push(b); }
    this.keys.clear();
    this.pointer = undefined;
    return Buffer.concat(out);
  }
}
