// Use the Codex CLI's ChatGPT login (CODEX_HOME/auth.json) as pi-ai's "openai-codex" OAuth credential.
// pi-ai's Codex OAuth and the Codex CLI share one OAuth client, so the tokens are interchangeable. The refresh
// token rotates on every refresh: a refresh done here must be written back to the Codex file, or the Codex CLI
// would be left holding a spent refresh token (and be logged out). So this store reads the file on every access
// and writes refreshed tokens back into it, keeping the Codex fields it does not own.
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

export const CODEX_PI_PROVIDER = "openai-codex";

interface CodexAuthFile {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens?: { id_token?: string; access_token?: string; refresh_token?: string; account_id?: string };
  last_refresh?: string;
  [k: string]: unknown;
}

function jwtExpiryMs(token: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch { return undefined; }
}

/** Why a Codex auth.json can't serve as a ChatGPT login, or undefined when it can. */
export function codexAuthProblem(home: string): string | undefined {
  const path = join(home, "auth.json");
  if (!existsSync(path)) {
    return `no Codex login at ${path} — run \`codex login\` (if Codex keeps its login in the system keyring, set cli_auth_credentials_store = "file" in ${join(home, "config.toml")} and log in again)`;
  }
  let f: CodexAuthFile;
  try { f = JSON.parse(readFileSync(path, "utf8")) as CodexAuthFile; } catch (e) { return `${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`; }
  if (!f.tokens?.access_token || !f.tokens.refresh_token) {
    return f.OPENAI_API_KEY
      ? `${path} holds an API key, not a ChatGPT login — use an openai-api-key credential instead, or \`codex login\` with ChatGPT`
      : `${path} has no ChatGPT tokens — run \`codex login\``;
  }
  return undefined;
}

export class CodexAuthStore implements CredentialStore {
  readonly path: string;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(readonly home: string) { this.path = join(home, "auth.json"); }

  private load(): { file: CodexAuthFile; cred: Credential } | undefined {
    if (codexAuthProblem(this.home)) return undefined;
    const file = JSON.parse(readFileSync(this.path, "utf8")) as CodexAuthFile;
    const t = file.tokens!;
    // No exp claim: treat as expired so pi refreshes once and stores a known expiry.
    const expires = jwtExpiryMs(t.access_token!) ?? 0;
    return { file, cred: { type: "oauth", access: t.access_token!, refresh: t.refresh_token!, expires, ...(t.account_id ? { accountId: t.account_id } : {}) } };
  }

  private save(file: CodexAuthFile, c: Credential) {
    if (c.type !== "oauth") throw new Error("the Codex login can only store a ChatGPT OAuth credential");
    const tokens = { ...file.tokens, access_token: c.access, refresh_token: c.refresh,
      ...(typeof c.accountId === "string" ? { account_id: c.accountId } : {}) };
    const next: CodexAuthFile = { ...file, tokens, last_refresh: new Date().toISOString() };
    const mode = existsSync(this.path) ? statSync(this.path).mode & 0o777 : 0o600;
    const tmp = `${this.path}.uniqlaw-${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, this.path); // atomic: the Codex CLI never reads a half-written file
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return providerId === CODEX_PI_PROVIDER ? this.load()?.cred : undefined;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return this.load() ? [{ providerId: CODEX_PI_PROVIDER, type: "oauth" }] : [];
  }

  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined> {
    if (providerId !== CODEX_PI_PROVIDER) return fn(undefined);
    // Serialized in this process; the file is re-read inside, so a refresh the Codex CLI did meanwhile is seen
    // (pi then finds the token fresh and does not refresh again).
    const run = this.chain.then(async () => {
      const cur = this.load();
      const next = await fn(cur?.cred);
      if (!next) return cur?.cred;
      this.save(cur?.file ?? {}, next);
      return next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async delete(): Promise<void> {
    throw new Error("UniQlaw does not log out of the Codex CLI; run `codex logout` instead");
  }
}
