// The signed-in server: kept in the phone's secure storage, shared by the screens.
import { createContext, useContext } from "react";
import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { link } from "../modules/link/index.ts";
import { call, type Identity, type Instance, type PhoneState, type Server } from "./api.ts";
import { t } from "./i18n.ts";

const KEY = "uniqlaw.server";
export async function loadServer(): Promise<Server | null> {
  try { const v = await SecureStore.getItemAsync(KEY); return v ? JSON.parse(v) as Server : null; } catch { return null; }
}
export const saveServer = (s: Server) => SecureStore.setItemAsync(KEY, JSON.stringify(s), { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
export async function forgetServer() {
  await link?.configure(null).catch(() => {});
  await SecureStore.deleteItemAsync(KEY);
}

/** Which sessions besides the chats the start page lists; none unless picked, as in the web console. */
export type Extra = "worker" | "job" | "a2a";
const SHOWN = "uniqlaw.show";
export async function loadShown(): Promise<Extra[]> { try { return JSON.parse(await SecureStore.getItemAsync(SHOWN) ?? "[]") as Extra[]; } catch { return []; } }
export const saveShown = (l: Extra[]) => SecureStore.setItemAsync(SHOWN, JSON.stringify(l)).catch(() => {});

export const phoneName = () => (Platform.OS === "android" ? String((Platform.constants as { Model?: string }).Model ?? "Android") : "iPhone");

// What is on screen needs no notification. The next screen's effect may run before the last one's cleanup.
let screen: string | null = null, front = true;
const tellViewing = () => link?.viewing(front ? screen : null);
/** "<instance>\n<session>" ("*": the questions) is on screen, until the returned function is called. */
export function showing(what: string): () => void {
  screen = what;
  tellViewing();
  return () => { if (screen === what) { screen = null; tellViewing(); } };
}
export function setInFront(on: boolean) { front = on; tellViewing(); }

export type Delivery = "push" | "direct" | "none";
/** Tells every instance this phone is there, and sets up its notifications: by push where the daemon has a key and
 *  Firebase works on this phone, else over the phone's own connection. */
export async function registerPhone(s: Server, instances: Instance[]): Promise<Record<string, PhoneState & { via: Delivery }>> {
  const os = Platform.OS === "ios" ? "ios" : "android";
  const out: Record<string, PhoneState & { via: Delivery }> = {};
  let firebase: Record<string, string> | undefined, token: string | undefined;
  const put = (i: Instance, pushToken?: string) => call<PhoneState>(s, `${i.prefix}/api/phone`, { os, name: s.device.name, ...(pushToken ? { pushToken } : {}) }, "PUT");
  for (const i of instances) {
    if (!i.online) continue;
    try {
      let st = await put(i);
      // One Firebase project at a time: instances of another one use the phone's own connection.
      if (link && st.delivery.kind === "fcm" && (!firebase || JSON.stringify(firebase) === JSON.stringify(st.delivery.app))) {
        firebase ??= st.delivery.app;
        token ??= await link.pushToken(JSON.stringify(firebase)).catch((e) => { console.warn("push:", String(e)); return ""; });
        if (token) st = await put(i, token);
      }
      out[i.id] = { ...st, via: !link ? "none" : st.pushing ? "push" : "direct" };
    } catch (e) { console.warn("phone:", i.id, String(e)); }
  }
  // An instance that is away now keeps its connection through the hub, for when it is back.
  await link?.configure(JSON.stringify({ base: s.base, token: s.token, hub: s.hub, name: s.device.name, ...(token ? { firebase } : {}),
    instances: instances.map((i) => ({ id: i.id, name: i.name, prefix: i.prefix, push: out[i.id]?.via === "push" })),
    texts: { choices: t("Questions"), messages: t("Messages"), link: t("Connection"), linkNote: t("Connected, to notify you"), hiddenChoice: t("An agent asks something"), hiddenMessage: t("New message"),
      signedOut: t("Signed out"), signedOutText: t("This phone was removed on the server. Open the app to pair it again."), notAnswered: t("Your answer didn't get through"),
      unreachable: t("Something is waiting for you, but the server can't be reached from here.") } }));
  return out;
}

export interface Session {
  server: Server;
  instances: Instance[];
  instance: Instance;
  /** Chats and Apps both show the one picked. */
  pick(id: string): void;
  identity: Identity;
  /** Who each instance's agent is, by its id, as far as it has answered. */
  identities: Record<string, Identity>;
  phone?: PhoneState & { via: Delivery };
  /** This phone on every instance, by its id. */
  phones: Record<string, PhoneState & { via: Delivery }>;
  /** Live events of the picked instance. */
  live: boolean;
  onEvent(fn: (ev: import("./api.ts").LiveEvent) => void): () => void;
  /** Read everything again. */
  refresh(): Promise<void>;
  signOut(): Promise<void>;
}
export const SessionContext = createContext<Session | null>(null);
export const useSession = (): Session => { const s = useContext(SessionContext); if (!s) throw new Error("not signed in"); return s; };
