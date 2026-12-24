// Phones (docs §22): paired consoles that run the phone app. A phone registers itself after pairing, which gives it
//  - a chat of its own, `phone:<id>` (a console chat: its replies, live edits and prompts are console events);
//  - every question put to the operators, next to the chat it is asked in: the first answer wins;
//  - notifications (daemon/phone.ts), by push when the daemon has a push key, else over the phone's own connection.
// Kept in state.db. A phone not seen for 30 days, or whose console device was revoked, is no longer one.
import type { StateStore } from "./state.ts";

export const PHONE_CHAT_PREFIX = "phone:";
/** The console "device" of a question mirrored from another chat: for every phone, none in particular. */
export const ALL_PHONES = "phones";
export const PHONE_ID = /^[\w-]{1,64}(\.[\w-]{1,64})?$/;
const TTL_MS = 30 * 24 * 3600_000;
const KEY = "phone:";

export interface Phone {
  id: string;
  name: string;
  os: "android" | "ios";
  /** Where push notifications reach it (absent: it keeps its own connection). */
  push?: { kind: "fcm"; token: string };
  /** The console device it depends on: revoking that forgets the phone. Absent: a phone signed in to this machine's hub. */
  device?: string;
  createdAt: number;
  seenAt: number;
}

export class Phones {
  constructor(private readonly store: StateStore, private readonly hasDevice: (id: string) => boolean, private readonly now: () => number = Date.now) {}

  register(p: Omit<Phone, "createdAt" | "seenAt">): Phone {
    if (!PHONE_ID.test(p.id)) throw new Error("invalid phone id");
    const now = this.now();
    // A push token belongs to one installation of the app: signed in anew, it is the same phone.
    if (p.push) for (const o of this.list()) if (o.id !== p.id && o.push?.token === p.push.token) this.save({ ...o, push: undefined });
    const phone: Phone = { ...p, name: p.name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64) || "Phone", createdAt: this.get(p.id)?.createdAt ?? now, seenAt: now };
    this.save(phone);
    return phone;
  }

  get(id: string): Phone | undefined {
    if (!PHONE_ID.test(id)) return undefined;
    const raw = this.store.get(KEY + id);
    if (!raw) return undefined;
    const p = JSON.parse(raw) as Phone;
    if (this.now() - p.seenAt <= TTL_MS && (!p.device || this.hasDevice(p.device))) return p;
    this.store.del(KEY + id);
    return undefined;
  }

  list(): Phone[] {
    return this.store.entries(KEY).map(([k]) => this.get(k.slice(KEY.length))).filter((p): p is Phone => !!p).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Its push token no longer works (the app was removed, or got a new one). */
  dropPush(id: string, token: string) {
    const p = this.get(id);
    if (p?.push?.token === token) this.save({ ...p, push: undefined });
  }

  remove(id: string): boolean {
    const had = !!this.get(id);
    if (had) this.store.del(KEY + id);
    return had;
  }

  private save(p: Phone) { this.store.set(KEY + p.id, JSON.stringify(p)); }
}
