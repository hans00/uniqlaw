/** @jsxImportSource preact */
// The agent's identity (docs §17): name, emoji and avatar of the instance the pages show. It sets the favicon and
// the tab title, and stands for the agent in the header and the chat.
import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { api, routed } from "./api.ts";

export interface Identity { name: string; emoji?: string; /** Cache key of the avatar image ("v=…"); absent = none. */ avatar?: string; avatarError?: string;
  source?: { name?: string; emoji?: string; avatar?: string }; /** The file the fields came from, relative to the project. */ file?: string;
  /** URLs other agents reach this instance at (A2A). */ endpoints?: string[] }

export const identity = signal<Identity | null>(null);
const DEFAULT_ICON = typeof document !== "undefined" ? document.getElementById("favicon")?.getAttribute("href") ?? "" : "";

export const avatarUrl = (id: Identity | null = identity.value) => (id?.avatar ? `${routed("/api/identity/avatar")}?${id.avatar}` : undefined);

/** A square icon with the emoji in it (favicons cannot show text otherwise). */
export function emojiIcon(emoji: string) {
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="52" font-size="50" text-anchor="middle">${emoji.replace(/[<&>"]/g, "")}</text></svg>`)}`;
}

function apply(id: Identity | null) {
  const link = document.getElementById("favicon");
  link?.setAttribute("href", avatarUrl(id) ?? (id?.emoji ? emojiIcon(id.emoji) : DEFAULT_ICON));
  document.title = id ? `${id.name} · UniQlaw` : "UniQlaw";
}

export async function loadIdentity() {
  try { identity.value = (await api<{ identity: Identity }>("/api/identity")).identity; }
  catch { identity.value = null; }
  apply(identity.value);
}

/** The agent's face: its avatar image, else its emoji, else its initial. */
export function AgentFace({ id = identity.value, base, class: cls = "" }: { id?: Identity | null; class?: string;
  /** API prefix of another instance ("" = this console's own, "/i/<id>"); default: the instance the pages show. */ base?: string }) {
  const url = base === undefined ? avatarUrl(id) : id?.avatar ? `${base}/api/identity/avatar?${id.avatar}` : undefined;
  if (url) return <img class={`avatar agent img ${cls}`} src={url} alt="" />;
  if (id?.emoji) return <span class={`avatar agent emoji ${cls}`} aria-hidden="true">{id.emoji}</span>;
  return <span class={`avatar agent ${cls}`} aria-hidden="true">{[...(id?.name ?? "?")][0]!.toUpperCase()}</span>;
}

/** Identity of a given instance, bypassing the page's instance choice. */
export async function identityOf(base: string): Promise<Identity | null> {
  try { const r = await fetch(`${base}/api/identity`, { credentials: "same-origin" }); const j = await r.json() as { identity?: Identity }; return r.ok ? j.identity ?? null : null; }
  catch { return null; }
}

/** A round picture with a fallback: the letter (or icon) avatar when there is no picture or it fails to load. */
export function Pic({ src, name, seed, icon, class: cls = "" }: { src?: string; name: string; seed: string; icon?: string; class?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (src && !failed) return <img class={`avatar img ${cls}`} src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
  let h = 0; for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const letter = [...name.replace(/^[^\p{L}\p{N}]+/u, "")][0]?.toUpperCase() ?? "?";
  return <span class={`avatar ${cls}`} style={`--h:${h % 360}`} aria-hidden="true">{icon ?? letter}</span>;
}
