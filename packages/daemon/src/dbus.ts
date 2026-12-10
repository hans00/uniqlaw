// A minimal D-Bus client (session bus, unix socket, EXTERNAL auth): enough to call methods, own a name, export
// objects with methods and properties, and emit signals. The tray icon (StatusNotifierItem + dbusmenu) needs no more,
// and this keeps an unmaintained dependency out. Wire format: the D-Bus specification, little-endian only.
import { createConnection, type Socket } from "node:net";

/** A value with its own signature (D-Bus `v`). */
export class Variant { constructor(readonly sig: string, readonly value: unknown) {} }

const ALIGN: Record<string, number> = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1, a: 4, "(": 8, "{": 8, v: 1 };

/** End index (exclusive) of the single complete type starting at sig[i]. */
function typeEnd(sig: string, i: number): number {
  const c = sig[i];
  if (c === "a") return typeEnd(sig, i + 1);
  if (c === "(" || c === "{") {
    const close = c === "(" ? ")" : "}";
    let j = i + 1;
    while (sig[j] !== close) { if (j >= sig.length) throw new Error(`bad signature ${sig}`); j = typeEnd(sig, j); }
    return j + 1;
  }
  if (!c || !(c in ALIGN)) throw new Error(`bad signature ${sig} at ${i}`);
  return i + 1;
}

/** The complete types of a signature: "sa{sv}" → ["s", "a{sv}"]. */
export function splitSig(sig: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < sig.length;) { const e = typeEnd(sig, i); out.push(sig.slice(i, e)); i = e; }
  return out;
}

class Writer {
  buf = Buffer.alloc(256);
  len = 0;
  private ensure(n: number) { if (this.len + n > this.buf.length) { const b = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n)); this.buf.copy(b); this.buf = b; } }
  pad(a: number) { const p = (a - (this.len % a)) % a; this.ensure(p); this.buf.fill(0, this.len, this.len + p); this.len += p; }
  u8(v: number) { this.ensure(1); this.buf.writeUInt8(v, this.len); this.len += 1; }
  u32(v: number) { this.pad(4); this.ensure(4); this.buf.writeUInt32LE(v >>> 0, this.len); this.len += 4; }
  bytes(b: Uint8Array) { this.ensure(b.length); this.buf.set(b, this.len); this.len += b.length; }
  out() { return this.buf.subarray(0, this.len); }

  write(t: string, v: unknown) {
    const c = t[0]!;
    switch (c) {
      case "y": this.u8(Number(v)); return;
      case "b": this.u32(v ? 1 : 0); return;
      case "n": this.pad(2); this.ensure(2); this.buf.writeInt16LE(Number(v), this.len); this.len += 2; return;
      case "q": this.pad(2); this.ensure(2); this.buf.writeUInt16LE(Number(v), this.len); this.len += 2; return;
      case "i": case "h": this.pad(4); this.ensure(4); this.buf.writeInt32LE(Number(v), this.len); this.len += 4; return;
      case "u": this.u32(Number(v)); return;
      case "x": this.pad(8); this.ensure(8); this.buf.writeBigInt64LE(BigInt(v as number | bigint), this.len); this.len += 8; return;
      case "t": this.pad(8); this.ensure(8); this.buf.writeBigUInt64LE(BigInt(v as number | bigint), this.len); this.len += 8; return;
      case "d": this.pad(8); this.ensure(8); this.buf.writeDoubleLE(Number(v), this.len); this.len += 8; return;
      case "s": case "o": { const b = Buffer.from(String(v), "utf8"); this.u32(b.length); this.bytes(b); this.u8(0); return; }
      case "g": { const b = Buffer.from(String(v), "utf8"); this.u8(b.length); this.bytes(b); this.u8(0); return; }
      case "v": { const x = v as Variant; this.write("g", x.sig); this.write(x.sig, x.value); return; }
      case "(": { this.pad(8); const inner = splitSig(t.slice(1, -1)); const arr = v as unknown[]; inner.forEach((it, k) => this.write(it, arr[k])); return; }
      case "a": {
        const el = t.slice(1);
        this.u32(0);
        const at = this.len - 4;
        this.pad(ALIGN[el[0]!]!);
        const start = this.len;
        if (el[0] === "{") {
          const [kt, vt] = splitSig(el.slice(1, -1)) as [string, string];
          const entries = v instanceof Map ? [...v.entries()] : Array.isArray(v) ? v as [unknown, unknown][] : Object.entries(v as object);
          for (const [k, val] of entries) { this.pad(8); this.write(kt, k); this.write(vt, val); }
        } else if (el === "y" && v instanceof Uint8Array) this.bytes(v);
        else for (const x of v as unknown[]) this.write(el, x);
        this.buf.writeUInt32LE(this.len - start, at);
        return;
      }
    }
    throw new Error(`cannot write type ${t}`);
  }
}

class Reader {
  constructor(private buf: Buffer, public pos = 0) {}
  pad(a: number) { this.pos += (a - (this.pos % a)) % a; }
  read(t: string): unknown {
    const c = t[0]!;
    const b = this.buf;
    switch (c) {
      case "y": return b.readUInt8(this.pos++);
      case "b": this.pad(4); { const v = b.readUInt32LE(this.pos); this.pos += 4; return v !== 0; }
      case "n": this.pad(2); { const v = b.readInt16LE(this.pos); this.pos += 2; return v; }
      case "q": this.pad(2); { const v = b.readUInt16LE(this.pos); this.pos += 2; return v; }
      case "i": case "h": this.pad(4); { const v = b.readInt32LE(this.pos); this.pos += 4; return v; }
      case "u": this.pad(4); { const v = b.readUInt32LE(this.pos); this.pos += 4; return v; }
      case "x": this.pad(8); { const v = b.readBigInt64LE(this.pos); this.pos += 8; return v; }
      case "t": this.pad(8); { const v = b.readBigUInt64LE(this.pos); this.pos += 8; return v; }
      case "d": this.pad(8); { const v = b.readDoubleLE(this.pos); this.pos += 8; return v; }
      case "s": case "o": { const n = this.read("u") as number; const s = b.toString("utf8", this.pos, this.pos + n); this.pos += n + 1; return s; }
      case "g": { const n = b.readUInt8(this.pos++); const s = b.toString("utf8", this.pos, this.pos + n); this.pos += n + 1; return s; }
      case "v": { const sig = this.read("g") as string; return new Variant(sig, this.read(sig)); }
      case "(": { this.pad(8); return splitSig(t.slice(1, -1)).map((it) => this.read(it)); }
      case "a": {
        const n = this.read("u") as number;
        const el = t.slice(1);
        this.pad(ALIGN[el[0]!]!);
        const end = this.pos + n;
        const out: unknown[] = [];
        if (el[0] === "{") {
          const [kt, vt] = splitSig(el.slice(1, -1)) as [string, string];
          while (this.pos < end) { this.pad(8); const k = this.read(kt); out.push([k, this.read(vt)]); }
        } else while (this.pos < end) out.push(this.read(el));
        return out;
      }
    }
    throw new Error(`cannot read type ${t}`);
  }
}

export interface Message {
  type: 1 | 2 | 3 | 4; // method call, return, error, signal
  serial: number; flags: number;
  path?: string; interface?: string; member?: string; errorName?: string; replySerial?: number;
  destination?: string; sender?: string; signature?: string; body: unknown[];
}

const FIELD = { path: [1, "o"], interface: [2, "s"], member: [3, "s"], errorName: [4, "s"], replySerial: [5, "u"], destination: [6, "s"], sender: [7, "s"], signature: [8, "g"] } as const;

export function encode(m: Message): Buffer {
  const body = new Writer();
  if (m.signature) splitSig(m.signature).forEach((t, k) => body.write(t, m.body[k]));
  const h = new Writer();
  h.u8(0x6c); h.u8(m.type); h.u8(m.flags); h.u8(1);
  h.u32(body.len); h.u32(m.serial);
  const fields: [number, Variant][] = [];
  for (const [k, [code, sig]] of Object.entries(FIELD)) {
    const v = (m as unknown as Record<string, unknown>)[k];
    if (v !== undefined && v !== "") fields.push([code, new Variant(sig, v)]);
  }
  h.write("a(yv)", fields);
  h.pad(8);
  return Buffer.concat([h.out(), body.out()]);
}

/** One message from the front of buf, or undefined if more bytes are needed. */
export function decode(buf: Buffer): { msg: Message; size: number } | undefined {
  if (buf.length < 16) return undefined;
  if (buf[0] !== 0x6c) throw new Error("big-endian D-Bus messages are not supported");
  const bodyLen = buf.readUInt32LE(4);
  const fieldsLen = buf.readUInt32LE(12);
  const headerEnd = 16 + fieldsLen + ((8 - ((16 + fieldsLen) % 8)) % 8);
  const size = headerEnd + bodyLen;
  if (buf.length < size) return undefined;
  const r = new Reader(buf, 12);
  const fields = r.read("a(yv)") as [number, Variant][];
  const msg: Message = { type: buf[1] as Message["type"], flags: buf[2]!, serial: buf.readUInt32LE(8), body: [] };
  for (const [code, v] of fields) {
    const name = Object.entries(FIELD).find(([, [c]]) => c === code)?.[0];
    if (name) (msg as unknown as Record<string, unknown>)[name] = v.value;
  }
  if (msg.signature) { const br = new Reader(buf.subarray(headerEnd, size)); msg.body = splitSig(msg.signature).map((t) => br.read(t)); }
  return { msg, size };
}

export class DBusError extends Error { constructor(readonly name: string, message: string) { super(`${name}: ${message}`); } }

export interface ExportedInterface {
  methods?: Record<string, { in?: string; out?: string; fn: (...args: unknown[]) => unknown }>;
  properties?: Record<string, { sig: string; get: () => unknown }>;
  signals?: Record<string, string>;
}

/** The unix socket of a bus address ("unix:path=…" or "unix:abstract=…"). */
export function socketPath(address: string): string {
  for (const part of address.split(";")) {
    if (!part.startsWith("unix:")) continue;
    const kv = Object.fromEntries(part.slice(5).split(",").map((x) => { const i = x.indexOf("="); return [x.slice(0, i), decodeURIComponent(x.slice(i + 1))]; }));
    if (kv.path) return kv.path;
    if (kv.abstract) return `\0${kv.abstract}`;
  }
  throw new Error(`no usable unix socket in D-Bus address "${address}"`);
}

export class DBus {
  private serial = 0;
  private buf: Buffer = Buffer.alloc(0);
  private readonly calls = new Map<number, { resolve: (b: unknown[]) => void; reject: (e: Error) => void }>();
  private readonly objects = new Map<string, Map<string, ExportedInterface>>();
  private readonly signalHandlers: ((m: Message) => void)[] = [];
  uniqueName = "";

  private constructor(private readonly sock: Socket) {}

  /** Connect to the session bus (DBUS_SESSION_BUS_ADDRESS unless given) and say Hello. */
  static async session(address = process.env.DBUS_SESSION_BUS_ADDRESS): Promise<DBus> {
    if (!address) throw new Error("no session bus (DBUS_SESSION_BUS_ADDRESS is not set)");
    const sock = createConnection({ path: socketPath(address) });
    await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
    // EXTERNAL auth: the peer credentials of the socket prove our uid.
    const uid = String(process.getuid?.() ?? 0);
    const line = await new Promise<string>((res, rej) => {
      let got = "";
      const onData = (d: Buffer) => { got += d.toString("latin1"); if (got.includes("\r\n")) { sock.off("data", onData); res(got.trim()); } };
      sock.on("data", onData);
      sock.once("error", rej);
      sock.write(Buffer.from([0]));
      sock.write(`AUTH EXTERNAL ${Buffer.from(uid).toString("hex")}\r\n`);
    });
    if (!line.startsWith("OK ")) { sock.destroy(); throw new Error(`D-Bus auth refused: ${line}`); }
    sock.write("BEGIN\r\n");
    const bus = new DBus(sock);
    sock.on("data", (d: Buffer) => bus.onData(d));
    sock.on("close", () => { for (const c of bus.calls.values()) c.reject(new Error("D-Bus connection closed")); bus.calls.clear(); });
    const [name] = await bus.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "Hello" });
    bus.uniqueName = String(name);
    return bus;
  }

  close() { this.sock.end(); }

  private send(m: Omit<Message, "serial" | "flags"> & { flags?: number }): number {
    const serial = ++this.serial;
    this.sock.write(encode({ flags: 0, ...m, serial }));
    return serial;
  }

  call(o: { destination: string; path: string; interface: string; member: string; signature?: string; body?: unknown[] }): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const serial = this.send({ type: 1, ...o, body: o.body ?? [] });
      this.calls.set(serial, { resolve, reject });
    });
  }

  emit(path: string, iface: string, member: string, signature = "", body: unknown[] = []) {
    this.send({ type: 4, path, interface: iface, member, ...(signature ? { signature } : {}), body });
  }

  onSignal(f: (m: Message) => void) { this.signalHandlers.push(f); }

  async requestName(name: string): Promise<boolean> {
    // flags 4 = DO_NOT_QUEUE; reply 1 = primary owner.
    const [r] = await this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "RequestName", signature: "su", body: [name, 4] });
    return r === 1;
  }

  export(path: string, name: string, iface: ExportedInterface) {
    const m = this.objects.get(path) ?? new Map<string, ExportedInterface>();
    m.set(name, iface);
    this.objects.set(path, m);
  }

  private onData(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      let r: ReturnType<typeof decode>;
      try { r = decode(this.buf); } catch { this.sock.destroy(); return; }
      if (!r) return;
      this.buf = this.buf.subarray(r.size);
      this.dispatch(r.msg);
    }
  }

  private dispatch(m: Message) {
    if (m.type === 2 || m.type === 3) {
      const c = m.replySerial !== undefined ? this.calls.get(m.replySerial) : undefined;
      if (!c) return;
      this.calls.delete(m.replySerial!);
      if (m.type === 2) c.resolve(m.body); else c.reject(new DBusError(m.errorName ?? "org.freedesktop.DBus.Error.Failed", String(m.body[0] ?? "")));
      return;
    }
    if (m.type === 4) { for (const f of this.signalHandlers) f(m); return; }
    void this.answer(m);
  }

  private reply(m: Message, signature: string | undefined, body: unknown[]) {
    if (m.flags & 1) return; // NO_REPLY_EXPECTED
    this.send({ type: 2, replySerial: m.serial, ...(m.sender ? { destination: m.sender } : {}), ...(signature ? { signature } : {}), body });
  }
  private error(m: Message, name: string, text: string) {
    if (m.flags & 1) return;
    this.send({ type: 3, replySerial: m.serial, errorName: name, ...(m.sender ? { destination: m.sender } : {}), signature: "s", body: [text] });
  }

  private async answer(m: Message) {
    const obj = this.objects.get(m.path ?? "");
    try {
      if (m.interface === "org.freedesktop.DBus.Peer" && m.member === "Ping") return this.reply(m, undefined, []);
      if (m.interface === "org.freedesktop.DBus.Introspectable" || (!m.interface && m.member === "Introspect")) return this.reply(m, "s", [this.introspect(m.path ?? "/")]);
      if (!obj) return this.error(m, "org.freedesktop.DBus.Error.UnknownObject", `no object ${m.path}`);
      if (m.interface === "org.freedesktop.DBus.Properties") {
        const [ifn, prop] = m.body as [string, string];
        const iface = obj.get(ifn);
        if (m.member === "GetAll") {
          const all = Object.entries(iface?.properties ?? {}).map(([k, p]) => [k, new Variant(p.sig, p.get())]);
          return this.reply(m, "a{sv}", [all]);
        }
        const p = iface?.properties?.[prop];
        if (m.member === "Get" && p) return this.reply(m, "v", [new Variant(p.sig, p.get())]);
        return this.error(m, "org.freedesktop.DBus.Error.UnknownProperty", `no property ${ifn}.${prop}`);
      }
      const iface = m.interface ? obj.get(m.interface) : [...obj.values()].find((i) => m.member && i.methods?.[m.member]);
      const method = m.member ? iface?.methods?.[m.member] : undefined;
      if (!method) return this.error(m, "org.freedesktop.DBus.Error.UnknownMethod", `no method ${m.interface}.${m.member}`);
      const out = await method.fn(...m.body);
      this.reply(m, method.out, method.out ? (splitSig(method.out).length > 1 ? out as unknown[] : [out]) : []);
    } catch (e) {
      this.error(m, e instanceof DBusError ? e.name : "org.freedesktop.DBus.Error.Failed", e instanceof Error ? e.message : String(e));
    }
  }

  private introspect(path: string): string {
    const obj = this.objects.get(path);
    const args = (sig: string | undefined, dir: string) => splitSig(sig ?? "").map((t) => `<arg type="${t}" direction="${dir}"/>`).join("");
    const ifaces = [...(obj?.entries() ?? [])].map(([name, i]) => `<interface name="${name}">${
      Object.entries(i.methods ?? {}).map(([n, mm]) => `<method name="${n}">${args(mm.in, "in")}${args(mm.out, "out")}</method>`).join("")}${
      Object.entries(i.properties ?? {}).map(([n, p]) => `<property name="${n}" type="${p.sig}" access="read"/>`).join("")}${
      Object.entries(i.signals ?? {}).map(([n, s]) => `<signal name="${n}">${splitSig(s).map((t) => `<arg type="${t}"/>`).join("")}</signal>`).join("")}</interface>`).join("");
    const kids = [...this.objects.keys()].filter((p) => p !== path && p.startsWith(path === "/" ? "/" : `${path}/`)).map((p) => p.slice(path === "/" ? 1 : path.length + 1).split("/")[0]);
    return `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd"><node>${ifaces}${[...new Set(kids)].map((k) => `<node name="${k}"/>`).join("")}</node>`;
  }
}
