import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PERMISSIONS, silentLogger, type AgentSession, type Credential, type SessionSpec } from "@uniqlaw/core";
import { CodexAuthStore, codexAuthProblem } from "../src/codex-auth.ts";
import { PiProvider } from "../src/index.ts";

const dirs: string[] = [];
const opened: AgentSession[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const s of opened.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uq-codex-")); dirs.push(d); return d; };

/** Unsigned JWT with the claims pi-ai and Codex read. */
function jwt(expSec: number, account = "acct-1") {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/=+$/, "");
  return `${b64({ alg: "none" })}.${b64({ exp: expSec, "https://api.openai.com/auth": { chatgpt_account_id: account } })}.sig`;
}

function codexHome(access: string, extra: Record<string, unknown> = {}) {
  const home = tmp();
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: "2026-01-01T00:00:00Z",
    tokens: { id_token: "ID", access_token: access, refresh_token: "R1", account_id: "acct-1" }, ...extra,
  }), { mode: 0o600 });
  return home;
}
const readAuth = (home: string) => JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));

describe("Codex CLI login as pi's openai-codex credential", () => {
  test("reads the Codex tokens with the JWT expiry", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const store = new CodexAuthStore(codexHome(jwt(exp)));
    expect(await store.read("openai-codex")).toMatchObject({ type: "oauth", refresh: "R1", expires: exp * 1000, accountId: "acct-1" });
    expect(await store.read("openai")).toBeUndefined();
    expect(await store.list()).toEqual([{ providerId: "openai-codex", type: "oauth" }]);
  });

  test("explains what is wrong with a missing / API-key / broken auth.json", () => {
    expect(codexAuthProblem(tmp())).toMatch(/codex login/);
    const apiKey = tmp();
    writeFileSync(join(apiKey, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-x" }));
    expect(codexAuthProblem(apiKey)).toMatch(/openai-api-key/);
    const bad = tmp();
    writeFileSync(join(bad, "auth.json"), "{");
    expect(codexAuthProblem(bad)).toMatch(/not valid JSON/);
  });

  test("pi refreshes an expired token through the store and writes the rotated tokens back for the Codex CLI", async () => {
    const home = codexHome(jwt(Math.floor(Date.now() / 1000) - 60), { custom: "kept" });
    const fresh = jwt(Math.floor(Date.now() / 1000) + 7200);
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push(String(url));
      expect(String(init?.body)).toContain("refresh_token=R1");
      return new Response(JSON.stringify({ access_token: fresh, refresh_token: "R2", expires_in: 7200 }), { status: 200 });
    }) as typeof fetch;
    const runtime = await ModelRuntime.create({ credentials: new CodexAuthStore(home), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    const auth = await runtime.getAuth("openai-codex");
    expect(auth?.auth.apiKey).toBe(fresh);
    expect(calls).toEqual(["https://auth.openai.com/oauth/token"]);
    const f = readAuth(home);
    expect(f.tokens).toEqual({ id_token: "ID", access_token: fresh, refresh_token: "R2", account_id: "acct-1" });
    expect(f.custom).toBe("kept");
    expect(f.last_refresh).not.toBe("2026-01-01T00:00:00Z");
    expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600);
    // A valid token is used as is: no second refresh.
    expect((await runtime.getAuth("openai-codex"))?.auth.apiKey).toBe(fresh);
    expect(calls.length).toBe(1);
  });

  test("a refresh the Codex CLI did meanwhile is picked up instead of refreshing again", async () => {
    const home = codexHome(jwt(Math.floor(Date.now() / 1000) - 60));
    const store = new CodexAuthStore(home);
    const fresh = jwt(Math.floor(Date.now() / 1000) + 7200);
    const f = readAuth(home);
    f.tokens.access_token = fresh; f.tokens.refresh_token = "R-codex";
    writeFileSync(join(home, "auth.json"), JSON.stringify(f));
    let refreshed = false;
    const post = await store.modify("openai-codex", async (cur) => {
      if (cur?.type === "oauth" && Date.now() < cur.expires) return undefined;
      refreshed = true;
      return undefined;
    });
    expect(refreshed).toBe(false);
    expect(post).toMatchObject({ access: fresh, refresh: "R-codex" });
  });

  test("a pi profile with a provider-login \"codex\" credential opens on an openai-codex model", async () => {
    process.env.PI_CODING_AGENT_DIR = join(tmp(), "pi-agent");
    const home = codexHome(jwt(Math.floor(Date.now() / 1000) + 3600));
    const credentialResolved: Credential = { kind: "provider-login", provider: "codex", home };
    const provider = new PiProvider({ allowModelNetwork: false }, { log: silentLogger, stateDir: tmp() });
    const cwd = tmp();
    mkdirSync(cwd, { recursive: true });
    const model = (await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false })).getModels?.("openai-codex")?.[0]?.id ?? "gpt-5.6-sol";
    const spec = {
      sessionId: "s1", instanceId: "t", channelKey: "test:1", cwd,
      profile: { name: "main", provider: "pi", model, credentialResolved, permissions: DEFAULT_PERMISSIONS, options: { skills: false, contextFiles: false, trustProject: false } },
      systemPrompt: { fragments: [] }, env: {},
    } as unknown as SessionSpec;
    const s = await provider.open(spec);
    opened.push(s);
    expect(await s.alive()).toBe(true);
    // The Codex home is not mistaken for a pi agent dir.
    expect(process.env.PI_CODING_AGENT_DIR).not.toBe(home);
  });
});
