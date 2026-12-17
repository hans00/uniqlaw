// `uniqlaw doctor`: environment + configuration health check. Never prints secret values. Read-only; `--fix`
// converts settings from before docs §10.5 / §20 (doctor-legacy.ts), the only repair so far.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPermissionsFile, parsePermissionsFile, parseSettings, permissionsPath, permissionsWarnings, resolveSecret, type Credential, type SecretRef } from "@uniqlaw/core";
import { validateCredential } from "@uniqlaw/credentials";
import { claimsDir, isAlive, loadSettings, readRuntime } from "@uniqlaw/daemon";
import { missingSlackScopes } from "@uniqlaw/platform-slack";
import { applyLegacySettings, planLegacySettings } from "./doctor-legacy.ts";

/** ClaudeClaw v2 daemon liveness (its pid file), so doctor can flag two pollers on one bot. */
export function detectRunningV2(dir: string): { running: boolean; pid?: number } {
  const pidFile = join(resolve(dir), ".claude", "claudeclaw", "daemon.pid");
  if (!existsSync(pidFile)) return { running: false };
  const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return { running: false };
  return isAlive(pid) ? { running: true, pid } : { running: false, pid };
}

export type Level = "ok" | "warn" | "fail";
export interface Check { level: Level; area: string; message: string; /** More lines, printed indented under it. */ detail?: string }

const PROVIDER_BINARY: Record<string, string> = { "claude-tmux": "claude", "claude-sdk": "claude", codex: "codex", opencode: "opencode", agy: "agy" };
const SECRET_FIELDS = ["token", "botToken", "appToken", "channelAccessToken", "channelSecret"];
const PLATFORMS = new Set(["telegram", "discord", "slack", "line"]);

export interface DoctorDeps {
  which: (bin: string) => string | null;
  portFree: (host: string, port: number) => boolean;
  /** Network calls to chat platforms (Slack auth.test / apps.connections.open). */
  fetch?: typeof fetch;
}

const defaultDeps: DoctorDeps = {
  which: (b) => Bun.which(b),
  portFree: (host, port) => {
    try { const s = Bun.serve({ hostname: host, port, fetch: () => new Response("") }); s.stop(true); return true; }
    catch { return false; }
  },
};

export interface DoctorOptions {
  /** Apply the repairs (`uniqlaw doctor --fix`); without it doctor writes nothing. */
  fix?: boolean;
}

export async function runDoctor(projectDirIn: string, deps: DoctorDeps = defaultDeps, opts: DoctorOptions = {}): Promise<Check[]> {
  const projectDir = resolve(projectDirIn);
  const out: Check[] = [];
  const add = (level: Level, area: string, message: string, detail?: string) => out.push({ level, area, message, ...(detail ? { detail } : {}) });

  add("ok", "runtime", `bun ${Bun.version}`);

  // ── settings from before docs §10.5 / §20: the daemon refuses them ──
  let legacy = await planLegacySettings(projectDir);
  if (legacy) {
    const notes = legacy.notes.map((n) => `stricter or lost in the conversion: ${n}`);
    if (opts.fix && !legacy.problems.length) {
      add("ok", "legacy", applyLegacySettings(projectDir, legacy));
      for (const n of notes) add("warn", "legacy", n);
      legacy = null;
    } else {
      add("fail", "legacy", `settings.json has fields the daemon refuses (from before .uniqlaw/permissions.json, docs §10.5): ${legacy.fields.join(", ")}`
        + (legacy.problems.length ? "" : opts.fix ? "" : " — `uniqlaw doctor --fix` converts them (old files kept in .uniqlaw/.history/)"),
        legacy.problems.length ? undefined : `what --fix would change:\n${legacy.preview}`);
      for (const n of notes) add("warn", "legacy", n);
      for (const p of legacy.problems) add("fail", "legacy", `still refused after the conversion, fix by hand: ${p}`);
    }
  }

  let settings: ReturnType<typeof loadSettings>;
  try {
    // Not converted yet: check the rest against what the conversion would give.
    settings = legacy ? parseSettings(legacy.settings) : loadSettings(projectDir);
    add("ok", "settings", legacy ? "the checks below use the converted settings" : `${join(projectDir, ".uniqlaw", "settings.json")} is valid`);
  } catch (e) { add("fail", "settings", e instanceof Error ? e.message : String(e)); return out; }

  // ── permissions (docs §10.5) ──
  try {
    const f = legacy ? parsePermissionsFile(legacy.permissions) : loadPermissionsFile(projectDir);
    const p = permissionsPath(projectDir);
    add("ok", "permissions", legacy ? "the converted permissions.json is valid" : existsSync(p) ? `${p} is valid` : `no ${p}: the defaults apply (\`uniqlaw init\` writes them out)`);
    for (const w of permissionsWarnings(f, Object.keys(settings.profiles))) add("warn", "permissions", w);
  } catch (e) { add("fail", "permissions", e instanceof Error ? e.message : String(e)); }

  const rt = readRuntime(projectDir);
  const running = !!rt && isAlive(rt.pid);
  add("ok", "daemon", running ? `running (pid ${rt!.pid}, api :${rt!.webPort ?? "-"}, mcp :${rt!.gatewayPort})` : "not running");

  // ── providers ──
  for (const [name, p] of Object.entries(settings.profiles)) {
    const bin = p.provider === "acp" ? String((p.options.command as string[] | undefined)?.[0] ?? "") : PROVIDER_BINARY[p.provider];
    if (bin) add(deps.which(bin) ? "ok" : "fail", "provider", `profile "${name}" (${p.provider}) needs \`${bin}\` on PATH${deps.which(bin) ? "" : " — not found"}`);
    if (p.provider === "claude-tmux") add(deps.which("tmux") ? "ok" : "fail", "provider", `claude-tmux needs tmux${deps.which("tmux") ? "" : " — not found"}`);
    if (p.provider === "agy") add("warn", "provider", "agy keeps its login in the system keyring: all instances on this machine share one Google account");
    if (p.credential && !settings.credentials[p.credential]) add("fail", "credentials", `profile "${name}" references unknown credential "${p.credential}"`);
  }
  if (!settings.profiles[settings.bindings.default]) add("fail", "settings", `bindings.default "${settings.bindings.default}" is not a profile`);

  // ── credentials ──
  for (const [name, c] of Object.entries(settings.credentials)) {
    const v = await validateCredential(c as Credential);
    if (v.ok) add(v.warnings.length ? "warn" : "ok", "credentials", `"${name}" (${c.kind}) ${v.warnings.length ? v.warnings.join("; ") : "resolves"}`);
    else add("fail", "credentials", `"${name}" (${c.kind}): ${v.errors.join("; ")}`);
  }

  // ── user service secrets (uniqlaw service) ──
  const serviceEnv = join(projectDir, ".uniqlaw", "service.env");
  if (existsSync(serviceEnv) && process.platform !== "win32" && (statSync(serviceEnv).mode & 0o077)) {
    add("warn", "service", `${serviceEnv} is readable by other users — chmod 600 it`);
  }

  // ── agent env (settings env / profiles.<name>.env) ──
  const envLayers: [string, Record<string, string | SecretRef>][] = [["env", settings.env],
    ...Object.entries(settings.profiles).map(([n, p]): [string, Record<string, string | SecretRef>] => [`profiles.${n}.env`, p.env])];
  for (const [where, env] of envLayers) {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string") {
        if (/TOKEN|SECRET|PASSWORD|PASSWD|_KEY$|^KEY$/i.test(k)) add("warn", "env", `${where}.${k} is stored inline in settings.json — prefer {"env": "…"} / {"file": "…"} / {"command": "…"}`);
        continue;
      }
      try {
        if (!(await resolveSecret(v))) throw new Error("resolves to an empty value");
        add("ok", "env", `${where}.${k} resolves`);
      } catch (e) { add("fail", "env", `${where}.${k}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }

  // ── platforms ──
  const myTokens = new Map<string, string>(); // platform → resolved secret (kept in memory only, never printed)
  const slackSecrets: Record<string, string> = {}; // resolved Slack botToken / appToken, for the Slack check
  for (const [name, raw] of Object.entries(settings.plugins)) {
    if (!PLATFORMS.has(name) || !raw.enabled) continue;
    const cfg = raw as Record<string, unknown>;
    for (const k of SECRET_FIELDS) {
      const v = cfg[k];
      if (v === undefined) continue;
      if (typeof v === "string") {
        add("warn", "platforms", `${name}.${k} is stored inline in settings.json — prefer {"env": "…"} / {"file": "…"}`);
        if (["token", "botToken", "channelAccessToken"].includes(k)) myTokens.set(name, v);
        continue;
      }
      try {
        const s = await resolveSecret(v as SecretRef);
        if (!s) throw new Error("resolves to an empty value");
        add("ok", "platforms", `${name}.${k} resolves`);
        if (name === "slack") slackSecrets[k] = s;
        if (["token", "botToken", "channelAccessToken"].includes(k)) myTokens.set(name, s);
      } catch (e) { add("fail", "platforms", `${name}.${k}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const users = Array.isArray(cfg.allowedUserIds) ? cfg.allowedUserIds : [];
    if (!users.length) add("warn", "platforms", `${name}.allowedUserIds is empty — the bot ignores everyone`);
  }

  // ── Slack: the tokens work, and the bot token has the scopes this config needs ──
  const slackCfg = settings.plugins.slack as Record<string, unknown> | undefined;
  if (slackCfg?.enabled && slackSecrets.botToken) await checkSlack(slackCfg, slackSecrets, add, deps.fetch ?? fetch);

  // ── bot-token claims by other instances ──
  for (const [name, secret] of myTokens) {
    const file = join(claimsDir(), createHash("sha256").update(`${name}:${secret}`).digest("hex").slice(0, 32) + ".json");
    if (!existsSync(file)) continue;
    try {
      const c = JSON.parse(readFileSync(file, "utf8")) as { pid: number; projectDir: string };
      if (isAlive(c.pid) && resolve(c.projectDir) !== projectDir) add("fail", "platforms", `${name} bot token is in use by the UniQlaw instance at ${c.projectDir} (pid ${c.pid})`);
    } catch {}
  }

  // ── transcription ──
  const engine = settings.transcription.engine;
  if (engine !== "none") {
    const cfg = settings.plugins[engine] as Record<string, unknown> | undefined;
    if (!cfg || cfg.enabled === false) add("fail", "transcription", `transcription.engine is "${engine}" but plugins.${engine} is not configured/enabled`);
    else if (engine === "whisper") {
      const ffmpeg = String(cfg.ffmpeg ?? "ffmpeg");
      add(deps.which(ffmpeg) ? "ok" : "fail", "transcription", `whisper needs \`${ffmpeg}\` to decode voice notes${deps.which(ffmpeg) ? "" : " — not found"}`);
      const model = typeof cfg.model === "string" ? resolve(projectDir, cfg.model) : undefined;
      add(model && existsSync(model) ? "ok" : "fail", "transcription", model ? `whisper model ${model}${existsSync(model) ? "" : " — not found"}` : "plugins.whisper.model is required");
      const { whisperModuleAvailable } = await import("@uniqlaw/transcriber/whisper");
      if (await whisperModuleAvailable()) add("ok", "transcription", "@fugood/whisper.node is installed");
      else add("fail", "transcription", "@fugood/whisper.node is not installed or has no build for this platform (run bun install in the UniQlaw checkout)");
    }
  }

  // ── ClaudeClaw v2 on the same bot ──
  const v2 = detectRunningV2(projectDir);
  if (existsSync(join(projectDir, ".claude", "claudeclaw", "settings.json"))) {
    let sameBot = false;
    try {
      const v2s = JSON.parse(readFileSync(join(projectDir, ".claude", "claudeclaw", "settings.json"), "utf8")) as Record<string, Record<string, unknown>>;
      for (const [name, secret] of myTokens) {
        const t = v2s[name]?.token ?? v2s[name]?.botToken ?? v2s[name]?.channelAccessToken;
        if (typeof t === "string" && t === secret) sameBot = true;
      }
    } catch {}
    if (v2.running && sameBot) add("fail", "v2", `ClaudeClaw v2 is running (pid ${v2.pid}) with the same bot token — stop it before starting UniQlaw`);
    else if (v2.running) add("warn", "v2", `ClaudeClaw v2 is running here (pid ${v2.pid})`);
    else add("ok", "v2", "ClaudeClaw v2 config present but not running");
  }

  // ── ports ──
  if (!running) {
    const ports: [string, string, number][] = [];
    if (settings.web.enabled && settings.web.port) ports.push(["web", settings.web.host, settings.web.port]);
    if (settings.mcpGateway.port) ports.push(["mcpGateway", settings.mcpGateway.host, settings.mcpGateway.port]);
    for (const [label, host, port] of ports) {
      const free = deps.portFree(host, port);
      add(free ? "ok" : "fail", "ports", `${label} ${host}:${port} ${free ? "is free" : `is in use${port === 4632 ? " (ClaudeClaw v2's default port)" : ""}`}`);
    }
  }
  return out;
}

async function checkSlack(cfg: Record<string, unknown>, secrets: Record<string, string>, add: (l: Level, a: string, m: string) => void, f: typeof fetch) {
  const base = String(cfg.webApiBase ?? "https://slack.com/api");
  const agent = !!(cfg.agent as { enabled?: boolean } | undefined)?.enabled;
  const call = async (method: string, token: string) => {
    const r = await f(`${base}/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    return { body: await r.json() as { ok?: boolean; error?: string; user?: string; team?: string }, scopes: r.headers.get("x-oauth-scopes") };
  };
  try {
    const me = await call("auth.test", secrets.botToken!);
    if (!me.body.ok) { add("fail", "slack", `the bot token is refused by Slack (${me.body.error ?? "?"}) — copy it again from OAuth & Permissions`); return; }
    add("ok", "slack", `bot token works (${me.body.user ?? "?"} in ${me.body.team ?? "?"})`);
    if (me.scopes !== null) {
      const missing = missingSlackScopes(me.scopes, agent);
      for (const m of missing) add(m.scope === "assistant:write" ? "fail" : "warn", "slack", `the bot token lacks ${m.scope} (${m.for})`);
      if (missing.length) add("warn", "slack", "update the app: `uniqlaw slack-manifest`, paste the manifest under App Manifest, then reinstall the app");
      else add("ok", "slack", `the bot token has the scopes${agent ? " agent mode needs" : " it needs"}`);
    }
  } catch (e) { add("warn", "slack", `could not reach Slack: ${e instanceof Error ? e.message : String(e)}`); return; }
  if (secrets.appToken) {
    try {
      const c = await call("apps.connections.open", secrets.appToken);
      if (c.body.ok) add("ok", "slack", "app token works (Socket Mode)");
      else add("fail", "slack", `the app token is refused by Slack (${c.body.error ?? "?"}) — it needs connections:write, and Socket Mode must be on`);
    } catch (e) { add("warn", "slack", `could not reach Slack: ${e instanceof Error ? e.message : String(e)}`); }
  }
  add("ok", "slack", `not checked from here: the app's events, interactivity${agent ? " and agent view" : ""}; \`uniqlaw slack-manifest\` writes the manifest they come from`);
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: "✓", warn: "!", fail: "✗" } as const;
  return checks.map((c) => `${icon[c.level]} [${c.area}] ${c.message}${c.detail ? `\n${c.detail.replace(/^/gm, "    ")}` : ""}`).join("\n");
}
