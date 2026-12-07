// `uniqlaw provider`: show or change a profile's agent provider, model and LLM credential in an existing
// `.uniqlaw/settings.json`. Edits the file as written (no schema defaults are added), validates the result
// with core's schema before writing (keeping the previous file in .uniqlaw/.history/), and never stores raw secrets (credentials hold references only).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSettings, type Credential } from "@uniqlaw/core";
import { describeCredential } from "@uniqlaw/credentials";
import { writeSettingsFile } from "@uniqlaw/daemon";
import {
  CREDENTIAL_CHOICES, CREDENTIAL_LABEL, DEFAULT_MODEL, PROVIDERS, askCredential, buildCredential,
  type CredKind, type LineReader, type ProviderName,
} from "./init.ts";

type Raw = Record<string, unknown> & {
  profiles?: Record<string, Record<string, unknown>>;
  credentials?: Record<string, Credential>;
  bindings?: { default?: string };
};

export function settingsPath(projectDir: string) { return join(projectDir, ".uniqlaw", "settings.json"); }

export function readRaw(projectDir: string): Raw {
  const p = settingsPath(projectDir);
  if (!existsSync(p)) throw new Error(`no settings at ${p} — run \`uniqlaw init\` first`);
  return JSON.parse(readFileSync(p, "utf8")) as Raw;
}

export function writeRaw(projectDir: string, raw: Raw) {
  parseSettings(raw); // refuse to write anything the daemon would reject
  // Same as the console's settings editor: previous file kept under .uniqlaw/.history/, atomic replace.
  writeSettingsFile(join(projectDir, ".uniqlaw"), raw);
}

/** The init choice a stored credential corresponds to (to check it fits a provider). */
export function credKindOf(c: Credential): CredKind {
  if (c.kind === "provider-login") return c.provider === "codex" ? "codex-login" : "login";
  return c.kind;
}

function profilesOf(raw: Raw) {
  // settings without `profiles` get core's default main profile; make it explicit before editing.
  return (raw.profiles ??= { main: { provider: "claude-tmux" } });
}

export function formatProviders(raw: Raw): string {
  const s = parseSettings(raw);
  const rows: string[][] = [["profile", "agent provider", "model", "credential"]];
  for (const [name, p] of Object.entries(s.profiles)) {
    const c = p.credential ? s.credentials[p.credential] : undefined;
    rows.push([name + (name === s.bindings.default ? " *" : ""), p.provider, p.model ?? "(default)",
      p.credential ? `${p.credential}: ${c ? describeCredential(c) : "(missing!)"}` : "(provider's own login)"]);
  }
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((v, i) => (i === r.length - 1 ? v : v.padEnd(w[i]!))).join("  "));
  const used = new Set(Object.values(s.profiles).map((p) => p.credential));
  const unused = Object.entries(s.credentials).filter(([n]) => !used.has(n));
  if (unused.length) lines.push("", "unused credentials:", ...unused.map(([n, c]) => `  ${n}: ${describeCredential(c)}`));
  lines.push("", "* = default profile (bindings.default)");
  return lines.join("\n");
}

export interface ProviderChange {
  profile: string;
  provider?: ProviderName;
  /** "" = clear (provider default). */
  model?: string;
  /** Use this existing credential; null = none (the provider CLI's own login). */
  useCredential?: string | null;
  /** Store this new credential (under `credentialName`, default the profile name) and use it. */
  credential?: Credential;
  credentialName?: string;
}

/** Pure: apply a change to raw settings (returns a new object, validated). */
export function applyChange(raw0: Raw, ch: ProviderChange): { raw: Raw; notes: string[] } {
  const raw = structuredClone(raw0);
  const notes: string[] = [];
  const profiles = profilesOf(raw);
  const creds = (raw.credentials ??= {});
  const cur = profiles[ch.profile];
  if (!cur && !ch.provider) throw new Error(`profile "${ch.profile}" does not exist — give --provider to create it`);
  const p: Record<string, unknown> = cur ?? {};
  if (!cur) { profiles[ch.profile] = p; notes.push(`created profile ${ch.profile}`); }
  const provider = (ch.provider ?? p.provider) as ProviderName;
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}" (one of ${PROVIDERS.join(", ")})`);
  if (ch.provider && ch.provider !== p.provider && cur && ch.model === undefined && p.model !== undefined) {
    notes.push(`model "${String(p.model)}" was for ${String(p.provider)}: cleared (give --model to set one)`);
    delete p.model;
  }
  p.provider = provider;
  if (ch.model !== undefined) { if (ch.model) p.model = ch.model; else delete p.model; }

  if (ch.credential) {
    const name = ch.credentialName ?? ch.profile;
    const others = Object.entries(profiles).filter(([n, q]) => n !== ch.profile && q.credential === name).map(([n]) => n);
    if (creds[name] && others.length) throw new Error(`credential "${name}" is also used by profile ${others.join(", ")} — pick another --credential-name`);
    creds[name] = ch.credential;
    p.credential = name;
  } else if (ch.useCredential === null) {
    delete p.credential;
  } else if (ch.useCredential !== undefined) {
    if (!creds[ch.useCredential]) throw new Error(`no credential "${ch.useCredential}" (have: ${Object.keys(creds).join(", ") || "none"})`);
    p.credential = ch.useCredential;
  }

  const credName = p.credential as string | undefined;
  const allowed = CREDENTIAL_CHOICES[provider];
  if (credName) {
    const c = creds[credName];
    if (c && !allowed.includes(credKindOf(c))) {
      throw new Error(`credential "${credName}" (${describeCredential(c)}) does not work with ${provider} — use one of: ${allowed.join(", ")}`);
    }
  } else if (!allowed.includes("login")) {
    throw new Error(`${provider} needs a credential (one of: ${allowed.join(", ")})`);
  }
  if (provider === "pi" && !p.model) notes.push("pi needs a model: set one with --model (e.g. openai-codex/<model>, anthropic/<model>)");
  if (raw.credentials && !Object.keys(raw.credentials).length) delete raw.credentials;
  parseSettings(raw);
  return { raw, notes };
}

/** `provider set` flags → change (credential fields as in `uniqlaw init --yes`). */
export function changeFromFlags(profile: string, flags: Record<string, string | boolean>, raw: Raw): ProviderChange {
  const str = (k: string) => (typeof flags[k] === "string" ? String(flags[k]) : undefined);
  const ch: ProviderChange = { profile };
  if (flags.provider !== undefined) {
    const v = str("provider");
    if (!v || !PROVIDERS.includes(v as ProviderName)) throw new Error(`--provider: one of ${PROVIDERS.join(", ")}`);
    ch.provider = v as ProviderName;
  }
  if (flags.model !== undefined) ch.model = str("model") ?? "";
  if (flags["no-credential"]) ch.useCredential = null;
  if (flags["use-credential"] !== undefined) {
    const v = str("use-credential");
    if (!v) throw new Error("--use-credential needs a credential name");
    ch.useCredential = v;
  }
  if (flags.credential !== undefined) {
    const kind = str("credential") as CredKind | undefined;
    const provider = ch.provider ?? (raw.profiles?.[profile]?.provider as ProviderName | undefined) ?? "claude-tmux";
    if (!kind || !CREDENTIAL_CHOICES[provider]?.includes(kind)) throw new Error(`--credential for ${provider}: one of ${(CREDENTIAL_CHOICES[provider] ?? []).join(", ")}`);
    const fields = Object.fromEntries(Object.entries({
      key: str("key"), baseUrl: str("base-url"), region: str("region"), profile: str("aws-profile"),
      project: str("gcp-project"), location: str("location"), serviceAccountFile: str("service-account"),
      endpoint: str("endpoint"), deployment: str("deployment"), home: str("codex-home"),
    }).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const c = buildCredential(kind, fields, provider);
    if (c) { ch.credential = c; ch.credentialName = str("credential-name"); } else ch.useCredential = null;
  }
  if ([flags.credential, flags["use-credential"], flags["no-credential"]].filter((x) => x !== undefined).length > 1) {
    throw new Error("give only one of --credential, --use-credential, --no-credential");
  }
  return ch;
}

const NONE = "none — the provider CLI's own login";
const NEW = "new: ";

/** Interactive `provider set`. */
export async function interactiveChange(r: LineReader, raw: Raw, profile: string, available: ProviderName[]): Promise<ProviderChange> {
  const out = process.stdout;
  const cur = raw.profiles?.[profile];
  out.write(cur ? `\nProfile ${profile}: ${String(cur.provider)}${cur.model ? ` / ${String(cur.model)}` : ""}${cur.credential ? ` / credential ${String(cur.credential)}` : ""}\n\n`
    : `\nNew profile ${profile}\n\n`);
  const choices = [...new Set([...(cur && PROVIDERS.includes(cur.provider as ProviderName) ? [cur.provider as ProviderName] : []), ...available])];
  if (!choices.length) throw new Error("no providers available (install one of: claude, codex, opencode, agy — pi needs nothing)");
  const provider = await r.choose("Agent provider:", choices, (cur?.provider as ProviderName) ?? choices[0]!);
  const sameProvider = cur?.provider === provider;
  const allowed = CREDENTIAL_CHOICES[provider];

  const creds = raw.credentials ?? {};
  const fitting = Object.entries(creds).filter(([, c]) => allowed.includes(credKindOf(c)));
  const options = [
    ...fitting.map(([n, c]) => `${n} (${describeCredential(c)})`),
    ...(allowed.includes("login") && provider !== "pi" ? [NONE] : []),
    ...allowed.filter((k) => !(k === "login" && provider !== "pi")).map((k) => `${NEW}${k} — ${CREDENTIAL_LABEL[k]}`),
  ];
  const curCred = sameProvider && typeof cur?.credential === "string" ? fitting.find(([n]) => n === cur.credential) : undefined;
  const def = curCred ? options[fitting.indexOf(curCred)]! : sameProvider && !cur?.credential && options.includes(NONE) ? NONE : options[fitting.length]!;
  const pick = await r.choose("LLM credential:", options, def);
  const ch: ProviderChange = { profile, provider };
  if (pick === NONE) ch.useCredential = null;
  else if (pick.startsWith(NEW)) {
    const kind = pick.slice(NEW.length).split(" — ")[0] as CredKind;
    const c = await askCredential(r, provider, kind);
    if (c) {
      ch.credential = c;
      const taken = (n: string) => !!creds[n] && Object.entries(raw.profiles ?? {}).some(([pn, q]) => pn !== profile && q.credential === n);
      let name = profile;
      for (let i = 2; taken(name); i++) name = `${profile}-${i}`;
      ch.credentialName = await r.ask("Credential name", name);
    } else ch.useCredential = null;
  } else ch.useCredential = fitting[options.indexOf(pick)]![0];

  const modelHint = provider === "pi"
    ? (ch.credential && credKindOf(ch.credential) === "codex-login" ? "Model (pi + Codex login: a ChatGPT model id, e.g. gpt-5.6-sol)" : "Model (\"<provider>/<model>\", or a model id with a credential)")
    : "Model (blank = provider default)";
  const model = await r.ask(modelHint, sameProvider ? String(cur?.model ?? "") : DEFAULT_MODEL[provider] ?? "");
  ch.model = model;
  return ch;
}
