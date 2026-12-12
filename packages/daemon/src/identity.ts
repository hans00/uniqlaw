// The agent's identity for the console (docs §17) and its A2A Agent Card (§20): name, description, emoji and avatar. Read like OpenClaw does from an identity
// file (`- **Name:** …`, `- **Emoji:** …`, `- **Avatar:** …`) and overridden field by field by `identity` in
// settings.json (so the settings form can change it without editing markdown). Both are read on each request, so
// a saved edit shows without a reload.
//
// Which file: settings `identity.file`, else an IDENTITY.md among the prompt files, else the agent's own
// instruction file in the project root (CLAUDE.md, AGENTS.md), where many setups keep the persona together with
// everything else. Only the first block of `- **Key:** value` lines that names one of the fields counts, so a
// later block about the human ("- **Name:** Hans") is not taken for the agent.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve, sep } from "node:path";

export interface IdentityFields { name?: string; description?: string; emoji?: string; avatar?: string }
export interface Identity extends IdentityFields { source: { name?: "settings" | "file"; description?: "settings" | "file"; emoji?: "settings" | "file"; avatar?: "settings" | "file" }; file?: string }

const FIELD = /^\s*(?:[-*+]\s*)?(?:\*\*|__)?\s*(name|description|emoji|avatar)\s*(?::\s*(?:\*\*|__)|(?:\*\*|__)\s*:|:)\s*(.*?)\s*$/i;
/** Any `Key: value` line, list item or not, bold or not. */
const KEY_LINE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?[^:*_\n]{1,40}?(?:\*\*|__)?\s*:/;

/** OpenClaw-style fields from the first block of `Key: value` lines that has any of them. Template hints
 *  (`_(…)_`, `(…)`) and blanks count as unset. */
export function parseIdentityMd(text: string): IdentityFields {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!KEY_LINE.test(lines[i]!)) continue;
    let j = i;
    while (j < lines.length && KEY_LINE.test(lines[j]!)) j++;
    const block = lines.slice(i, j);
    i = j;
    if (!block.some((l) => FIELD.test(l))) continue;
    const out: IdentityFields = {};
    for (const line of block) {
      const m = line.match(FIELD);
      if (!m) continue;
      const key = m[1]!.toLowerCase() as keyof IdentityFields;
      const v = m[2]!.replace(/^[_*]*\(.*\)[_*]*$/, "").replace(/^[`"']|[`"']$/g, "").trim();
      if (v && !out[key]) out[key] = v;
    }
    return out;
  }
  return {};
}

/** Agent instruction files tried in the project root when no identity file is named. */
export const IDENTITY_FALLBACKS = ["CLAUDE.md", "AGENTS.md"];

/** The identity file: the named one, an IDENTITY.md among the prompt files, else the first agent instruction file there is. */
export function identityFile(projectDir: string, promptFiles: string[], named?: string): string | undefined {
  if (named?.trim()) return resolve(projectDir, named.trim());
  const f = promptFiles.find((p) => /(^|\/)identity\.md$/i.test(p));
  if (f && existsSync(resolve(projectDir, f))) return resolve(projectDir, f);
  return IDENTITY_FALLBACKS.map((n) => resolve(projectDir, n)).find((p) => existsSync(p));
}

export function loadIdentity(projectDir: string, promptFiles: string[], fromSettings: (IdentityFields & { file?: string }) | undefined): Identity {
  let file: IdentityFields = {};
  const path = identityFile(projectDir, promptFiles, fromSettings?.file);
  try { if (path && existsSync(path)) file = parseIdentityMd(readFileSync(path, "utf8")); } catch { /* unreadable: no fields */ }
  const out: Identity = { source: {}, ...(path && Object.keys(file).length ? { file: path } : {}) };
  for (const k of ["name", "description", "emoji", "avatar"] as const) {
    const s = fromSettings?.[k]?.trim();
    if (s) { out[k] = s; out.source[k] = "settings"; }
    else if (file[k]) { out[k] = file[k]; out.source[k] = "file"; }
  }
  return out;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".avif": "image/avif" };
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

export type AvatarImage = { body: Uint8Array; type: string };

/** A local avatar: an image file inside the project (symlinks resolved), at most AVATAR_MAX_BYTES. */
export function localAvatar(projectDir: string, ref: string): AvatarImage | { error: string } {
  const type = IMAGE_TYPES[extname(ref).toLowerCase()];
  if (!type) return { error: "the avatar must be a png, jpg, gif, webp, svg, ico or avif file" };
  let root: string, p: string;
  try { root = realpathSync(projectDir); p = realpathSync(isAbsolute(ref) ? ref : resolve(projectDir, ref)); } catch { return { error: "avatar file not found" }; }
  if (p !== root && !p.startsWith(root + sep)) return { error: "the avatar file must be inside the project" };
  const st = statSync(p);
  if (!st.isFile() || st.size > AVATAR_MAX_BYTES) return { error: "the avatar must be a file of at most 2 MB" };
  return { body: new Uint8Array(readFileSync(p)), type };
}

/** data:image/…;base64,… */
export function dataAvatar(ref: string): AvatarImage | { error: string } {
  const m = ref.match(/^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return { error: "only base64 image data URIs are supported" };
  const body = Uint8Array.from(Buffer.from(m[2]!.replace(/\s+/g, ""), "base64"));
  return body.length > AVATAR_MAX_BYTES ? { error: "the avatar must be at most 2 MB" } : { body, type: m[1]! };
}

/** https avatars are fetched by the daemon (the browser never contacts that host) and kept for an hour. */
const remoteCache = new Map<string, { at: number; img: AvatarImage | { error: string } }>();
export async function remoteAvatar(url: string, fetcher: typeof fetch = fetch): Promise<AvatarImage | { error: string }> {
  const hit = remoteCache.get(url);
  if (hit && Date.now() - hit.at < 3600_000) return hit.img;
  let img: AvatarImage | { error: string };
  try {
    const r = await fetcher(url, { signal: AbortSignal.timeout(8000), redirect: "follow" });
    const type = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!r.ok) img = { error: `avatar URL: HTTP ${r.status}` };
    else if (!type.startsWith("image/")) img = { error: "avatar URL is not an image" };
    else {
      const body = new Uint8Array(await r.arrayBuffer());
      img = body.length > AVATAR_MAX_BYTES ? { error: "the avatar must be at most 2 MB" } : { body, type };
    }
  } catch (e) { img = { error: `avatar URL: ${e instanceof Error ? e.message : String(e)}` }; }
  remoteCache.set(url, { at: Date.now(), img });
  return img;
}

export async function avatarImage(projectDir: string, ref: string, fetcher?: typeof fetch): Promise<AvatarImage | { error: string }> {
  if (ref.startsWith("data:")) return dataAvatar(ref);
  if (/^https:\/\//i.test(ref)) return remoteAvatar(ref, fetcher);
  if (/^[a-z][\w+.-]*:/i.test(ref)) return { error: "the avatar must be a project file, an https URL or a data URI" };
  return localAvatar(projectDir, ref);
}
