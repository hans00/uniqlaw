#!/usr/bin/env bun
// uniqlaw CLI: init | provider | doctor | slack-manifest | service | memory | start | stop | reload | restart | status | logs | ls | send | trigger | workers | worker | attach | run | mcp-shim
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findProjectDir } from "./project.ts";
import { deriveInstanceId, findLink, isAlive, listInstances, loadSettings, readRuntime, runForever, selfCommand, readHubRuntime, startHubServer, stateDirOf, VERSION } from "@uniqlaw/daemon";
import { createLogger, MemoryStore, migrateMemoryProvenance, readOnlyMemory, StateStore, type Logger } from "@uniqlaw/core";
import { resolveSecret, type SecretRef } from "@uniqlaw/core";
import { PLATFORM_SECRETS, PLATFORMS } from "./init.ts";

const USAGE = `uniqlaw <command> [options]

  init     [--project DIR] [--yes …] [--force]   create .uniqlaw/settings.json (interactive wizard)
  provider [list]                              show each profile's agent provider, model and LLM credential
  provider set [PROFILE] [--provider P] [--model M] [--credential KIND … | --use-credential NAME | --no-credential]
                                               change (or create) a profile's agent provider / model / LLM credential in
                                               an existing project; asks interactively when no option is given.
                                               PROFILE defaults to bindings.default. KIND and its fields as for init
                                               (pi + Codex's ChatGPT login: --credential codex-login [--codex-home DIR]);
                                               --credential-name N stores it under N (default: the profile name)
  doctor   [--project DIR] [--fix]             check tools, settings, credentials, ports, bot tokens (Slack: scopes);
                                               writes nothing. Settings from before .uniqlaw/permissions.json (docs
                                               §10.5) / one A2A agent per instance (§20) are listed with what the
                                               conversion would change and where it is stricter or loses something;
                                               --fix converts them (old files kept in .uniqlaw/.history/)
  slack-manifest [--project DIR] [--agent|--no-agent] [--name N] [--description D] [--long-description D]
                 [--color #RRGGBB] [--bot-name N] [--agent-description D]
                                               write .uniqlaw/slack-manifest.json for this config (agent mode from
                                               plugins.slack.agent.enabled unless given; name etc. from the options,
                                               else the file's earlier values) and print the link that creates the
                                               Slack app from it; for an existing app, paste it under App Manifest
  logs     [--project DIR] [--lines N]         tail the daemon log
  service  install|uninstall|status [--project DIR] [--dry-run]
                                               run the daemon as your own user's service, started at login (and after a
                                               crash): systemd user unit on Linux, LaunchAgent on macOS. start/stop then
                                               go through it. Secrets for {"env": …} references: .uniqlaw/service.env
  memory   migrate [--project DIR] [--dry-run] one-time provenance migration of memory/MEMORY.md (adds by: to every
                                               promoted entry: the channel that wrote it, or unknown). The daemon runs it by itself
                                               on start; --dry-run prints what it would change and writes nothing
  run      [--project DIR]                     run the daemon in the foreground
  start    [--project DIR]                     start the daemon in the background
  stop     [--project DIR]                     stop the daemon
  reload   [--project DIR] [--reason R] [--now] re-read settings.json, gracefully (rejected if invalid; old config keeps running)
  restart  [--project DIR] [--reason R] [--in DUR | --at TIME] [--now] [--cancel]
                                               restart the daemon process (new code + settings), gracefully: returns at once,
                                               running turns finish first (restart.drainTimeoutSec), new messages wait and
                                               are replayed; the asking session gets a notice when it is back.
                                               --in 90s|10m|1h30m, --at HH:MM|ISO; --now: don't wait for running turns;
                                               --from SESSION names the asking session (default: $UNIQLAW_SESSION)
  status   [--project DIR]                     show daemon + session status
  ls                                           list UniQlaw instances on this machine
  send     <target> <text...> [--project DIR]  post text to a chat (e.g. telegram:<chatId>); text that starts
                                               with "-": put -- before it
  trigger  <target> <prompt...> [--project DIR] make a session answer its own chat (-- as for send)
  hub      [--host H] [--port N] [--public-url URL] [--trusted-proxies A,B] [--a2a] [--names NAME=INSTANCE,…] [--default NAME] [--grpc-port N] [--grpc-public-host H]
                                               one web console for every instance on this machine and the remote ones
                                               paired to it (default port 4180), with its own sign-in: browsers pair,
                                               approved with "hub approve". --a2a: also an A2A address for instances
                                               whose own port should stay private: /a2a/<name>/… goes to that instance
                                               (INSTANCE: instance id or project dir; default: every instance that
                                               serves A2A, by id); to callers not on this machine, only instances that
                                               check callers. --trusted-proxies: reverse proxies whose X-Forwarded-For
                                               names the caller ("loopback" (default), addresses, CIDRs)
  hub      approve <code> | deny <code> | devices | revoke <id>   browsers asking to sign in to the hub
  profile  <channelKey> [<profile>|reset]      show or switch a channel's profile, as /profile does in a chat
                                               (any channel, e.g. a2a:<caller>:<contextId>)
  pairing  [list|approve <code>|deny <code>|revoke <platform> <userId>]  DM pairing requests and paired users
  a2a      [peers|allow <id>|block <id>|forget <id>]  A2A agents that called this one, by key (docs §20.5)
  console  [open|list|approve <code>|deny <code>|revoke <id>|rename <id> <name>]  web console: URL, paired
                                               browsers and their pairing requests
  node     pair <main-url> [--name N] [--allow-insecure] | status | unpair <main-url|computer-name>
           connect | disconnect [<main-url|computer-name>] (that main agent, or all, can't act here; workers keep running)
           kill (disconnect all + stop all workers)
           approvals | answer <id> <allow|deny|option#>
                                               make this instance a computer the main agent can work on (docs §18):
                                               pair asks a main daemon for approval and adds it to .uniqlaw/node.json
                                               (one computer may pair with several; each sees only its own workers);
                                               a running daemon pairs and links at once
  computers [list|approve <code>|deny <code>|revoke <id>]  computers paired with this (main) daemon
  desktop  halt|resume                         stop every agent's computer use at once (this computer's desktop and
                                               their own one), until you resume it; /desktop halt in a chat too
  desktop  view [--control] [--worker W] [--computer C] [--url]   watch the agent's own desktop (or a worker's own, or
                                               a paired computer's) in the
                                               TigerVNC viewer, --control: take it over while the viewer is open;
                                               without that viewer, or with --url: the console's address
  desktop  snapshot [NAME] [--remove]          keep the desktop as it is now, installed programs included (not its
                                               home); reset --from NAME makes it anew from there
  desktop  [status|up|stop|reset [--home] [--from NAME]]     the agent's own desktop in a container (computers.desktop, docs §18.3):
                                               up builds and starts it; reset makes it anew from the image and the
                                               settings: programs installed in it are gone, its home (browser logins)
                                               stays unless --home
  workers  [--project DIR]                     list worker sessions (other coding agents started by sessions)
  worker   start <name> --profile P [--cwd DIR] [--computer C] [task...]   start a worker (and hand it a task);
                                               --computer: on a paired computer (worker:<name>@<computer>)
  worker   stop <name> [--forget]              stop a worker (--forget also drops its conversation)
  attach   <worker|session> [--project DIR]    take over a session in this terminal (claude-tmux: live;
                                               claude-sdk/codex: resumed in their own CLI, handed back on exit)
  release  <worker|session> [--project DIR]   end a terminal takeover that didn't hand back (closed terminal, crash)
  mcp-shim                                     stdio⇄HTTP MCP bridge to the gateway (env UNIQLAW_MCP_URL, UNIQLAW_TOKEN)
`;

const BOOL_FLAGS = new Set(["help", "agent", "no-agent", "slack-no-agent", "allow-insecure", "no-credential", "now", "cancel", "graceful", "dry-run", "fix", "forget", "force", "json", "yes", "no-web", "heartbeat", "control", "url", "remove", "allow-empty", "telegram", "discord", "slack", "line", "a2a", "home"]);

const INIT_HELP = `uniqlaw init [--project DIR] [--force]                       interactive setup wizard
uniqlaw init --yes [options]                                   non-interactive (for scripts)

  --provider claude-tmux|claude-sdk|codex|opencode|agy|pi   --model M
  --credential KIND   (+ --key REF --base-url U --region R --aws-profile P --gcp-project P
                       --location L --service-account FILE --endpoint U --deployment D --codex-home DIR)
                      codex-login = the Codex CLI's ChatGPT login (~/.codex/auth.json), for codex and pi
  --<platform>        enable telegram|discord|slack|line with default env var names
  --<platform>-users ID,ID            allowlist (required unless --allow-empty)
  --telegram-token REF  --discord-token REF  --slack-bot-token REF  --slack-app-token REF
  --slack-no-agent    Slack without agent mode (default: agent mode on; init writes .uniqlaw/slack-manifest.json)
  --slack-app-name N  --slack-app-description D   the Slack app's name (default UniQlaw) and short description
  --line-channel-access-token REF  --line-channel-secret REF
  --no-web  --heartbeat  --force

REF = ENV_VAR | env:VAR | file:/path | cmd:<command>. Secrets are never stored inline.
An empty platform allowlist is refused unless --allow-empty is given.`;

/** The --flags each command accepts (--help and --project are accepted everywhere). Anything else is an error:
 *  a typo must not be silently ignored by a command that changes things. */
const COMMAND_FLAGS: Record<string, string[]> = {
  init: ["yes", "force", "provider", "model", "credential", "key", "base-url", "region", "aws-profile", "gcp-project",
    "location", "service-account", "endpoint", "deployment", "codex-home", "allow-empty", "no-web", "heartbeat", "slack-no-agent", "slack-app-name", "slack-app-description",
    ...PLATFORMS.flatMap((p) => [p, `${p}-users`, ...Object.keys(PLATFORM_SECRETS[p]).map((k) => `${p}-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`)])],
  provider: ["provider", "model", "credential", "credential-name", "use-credential", "no-credential", "key", "base-url", "region",
    "aws-profile", "gcp-project", "location", "service-account", "endpoint", "deployment", "codex-home"],
  doctor: ["fix"], "slack-manifest": ["agent", "no-agent", "name", "description", "long-description", "color", "bot-name", "agent-description"], logs: ["lines"], service: ["dry-run"], memory: ["dry-run"], run: [], start: [], stop: [],
  reload: ["reason", "now", "cancel", "from", "json", "in", "at", "graceful"],
  restart: ["reason", "now", "cancel", "from", "json", "in", "at", "graceful"],
  status: [], ls: [], send: [], trigger: [], pairing: [], console: [], workers: [],
  worker: ["profile", "cwd", "forget", "computer"], attach: [], release: [], profile: [], a2a: [], hub: ["host", "port", "public-url", "trusted-proxies", "a2a", "names", "default", "grpc-port", "grpc-public-host"], "mcp-shim": [],
  node: ["name", "allow-insecure"], computers: [], desktop: ["home", "from", "control", "worker", "computer", "url", "remove"],
};

/** A command's lines from USAGE (with its continuation lines), or init's own longer help. */
function usageFor(cmd: string): string {
  if (cmd === "init") return INIT_HELP;
  const lines = USAGE.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith(`  ${cmd} `)) continue;
    out.push(`uniqlaw ${lines[i]!.slice(2)}`);
    while (i + 1 < lines.length && /^ {20,}\S/.test(lines[i + 1]!)) out.push(lines[++i]!);
  }
  return out.length ? out.join("\n") : USAGE;
}

/** Argument parsing. Everything after a bare `--` is positional (to send text that looks like a flag). */
function parse(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOL_FLAGS.has(k)) { flags[k] = next; i++; }
      else flags[k] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

/** `--help` / `-h` anywhere before a bare `--`. Checked before anything else runs. */
function wantsHelp(args: string[]): boolean {
  const dd = args.indexOf("--");
  return (dd < 0 ? args : args.slice(0, dd)).some((a) => a === "--help" || a === "-h");
}

async function apiAuth(projectDir: string): Promise<Record<string, string>> {
  const ref = loadSettings(projectDir).web.token;
  return ref ? { authorization: `Bearer ${await resolveSecret(ref as SecretRef)}` } : {};
}

async function api(projectDir: string, path: string, body?: unknown) {
  const rt = readRuntime(projectDir);
  if (!rt || !isAlive(rt.pid)) throw new Error(`daemon is not running for ${projectDir}`);
  if (!rt.webPort) throw new Error("daemon has the HTTP API disabled (web.enabled=false)");
  // web.token protects the API; the CLI must present it too.
  const auth = await apiAuth(projectDir);
  const res = await fetch(`http://127.0.0.1:${rt.webPort}${path}`, body === undefined ? { headers: auth } : {
    method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(body),
  });
  return res.json() as Promise<Record<string, unknown>>;
}

function serviceSpecFor(projectDir: string, svc: typeof import("./service.ts")) {
  return svc.buildService({ projectDir, instanceId: deriveInstanceId(projectDir, loadSettings(projectDir).instance.id),
    cli: selfCommand(import.meta.path), path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" });
}

/** The service for this project, when one is installed (start/stop go through it). */
async function installedService(projectDir: string) {
  if (process.platform !== "linux" && process.platform !== "darwin") return undefined;
  try {
    const spec = serviceSpecFor(projectDir, await import("./service.ts"));
    return existsSync(spec.file) ? spec : undefined;
  } catch { return undefined; }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  // Help first: no daemon contact, no file writes, no side effects of any kind.
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const topic = cmd === "help" ? rest[0] : undefined;
    console.log(topic && Object.hasOwn(COMMAND_FLAGS, topic) ? usageFor(topic) : USAGE);
    return;
  }
  if (!Object.hasOwn(COMMAND_FLAGS, cmd)) { console.error(`unknown command "${cmd}"\n\n${USAGE}`); process.exit(1); }
  if (wantsHelp(rest)) { console.log(usageFor(cmd)); return; }
  const { flags, pos } = parse(rest);
  const allowed = new Set(["project", ...COMMAND_FLAGS[cmd]!]);
  const dd = rest.indexOf("--");
  const unknown = [...Object.keys(flags).filter((k) => !allowed.has(k)).map((k) => `--${k}`),
    ...(dd < 0 ? rest : rest.slice(0, dd)).filter((a) => /^-[^-]/.test(a) && !Object.values(flags).includes(a))];
  if (unknown.length) {
    console.error(`unknown option${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} for \`uniqlaw ${cmd}\` (put -- before text that starts with "-")\n\n${usageFor(cmd)}`);
    process.exit(2);
  }
  const projectDir = flags.project !== undefined ? resolve(String(flags.project)) : cmd === "init" ? process.cwd() : findProjectDir(process.cwd());

  switch (cmd) {
    case "init": {
      const init = await import("./init.ts");
      const available = init.detectProviders();
      if (init.hasV2(projectDir) && !flags.force) {
        console.log(`Found ClaudeClaw v2 config in ${projectDir}.
To carry it over instead, have your agent follow docs/MIGRATE.md (in Claude Code: /uniqlaw:migrate).
`);
      }
      let answers;
      if (flags.yes) answers = init.answersFromFlags(flags, available);
      else {
        const r = new init.LineReader(process.stdin);
        if (init.hasV2(projectDir) && !await r.yesNo("Set up a fresh UniQlaw config anyway (v2 files are not touched)?", false)) process.exit(0);
        answers = await init.interactiveAnswers(r, available);
      }
      const res = init.writeSettings(projectDir, answers, { force: !!flags.force });
      console.log(`wrote ${res.settingsPath}`);
      for (const c of res.created) console.log(`created ${c}`);
      for (const w of res.warnings) console.log(`warning: ${w}`);
      if (res.notes.length) console.log(`\n${res.notes.join("\n")}\n`);
      console.log("next: uniqlaw doctor && uniqlaw start");
      process.exit(0);
    }
    case "provider": {
      const pv = await import("./provider.ts");
      const sub = pos[0] ?? "list";
      const raw = pv.readRaw(projectDir);
      if (sub === "list" || sub === "ls") { console.log(pv.formatProviders(raw)); return; }
      if (sub !== "set") { console.error(`unknown subcommand "provider ${sub}"\n\n${usageFor("provider")}`); process.exit(2); }
      const profile = pos[1] ?? (raw.bindings?.default as string | undefined) ?? "main";
      const changing = ["provider", "model", "credential", "use-credential", "no-credential"].some((k) => flags[k] !== undefined);
      let change;
      if (changing) change = pv.changeFromFlags(profile, flags, raw);
      else {
        if (!process.stdin.isTTY) { console.error("provider set: no options given and stdin is not a terminal (give --provider/--model/--credential)"); process.exit(2); }
        const init = await import("./init.ts");
        change = await pv.interactiveChange(new init.LineReader(process.stdin), raw, profile, init.detectProviders());
      }
      const { raw: next, notes } = pv.applyChange(raw, change);
      pv.writeRaw(projectDir, next);
      console.log(`updated ${pv.settingsPath(projectDir)}`);
      for (const n of notes) console.log(`note: ${n}`);
      console.log("");
      console.log(pv.formatProviders(next));
      const rt = readRuntime(projectDir);
      if (rt && isAlive(rt.pid)) console.log("\nthe daemon is running: `uniqlaw reload` applies this (open sessions keep their provider until they restart)");
      process.exit(0);
    }
    case "slack-manifest": {
      const init = await import("./init.ts");
      let agent = true;
      try {
        const raw = JSON.parse(readFileSync(join(projectDir, ".uniqlaw", "settings.json"), "utf8")) as { plugins?: { slack?: { agent?: { enabled?: boolean } } } };
        if (raw.plugins?.slack) agent = !!raw.plugins.slack.agent?.enabled;
      } catch { /* no project settings: agent mode */ }
      if (flags.agent) agent = true;
      if (flags["no-agent"]) agent = false;
      const opt = (k: string) => (typeof flags[k] === "string" ? String(flags[k]) : undefined);
      let m;
      try {
        m = init.writeSlackManifest(projectDir, agent, { name: opt("name"), description: opt("description"), longDescription: opt("long-description"),
          color: opt("color"), botName: opt("bot-name"), agentDescription: opt("agent-description") });
      } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); }
      console.log(`wrote ${m.path} (agent mode ${agent ? "on" : "off"})\n`);
      console.log(init.slackSetupNotes(m.url).join("\n"));
      return;
    }
    case "doctor": {
      const { runDoctor, formatChecks } = await import("./doctor.ts");
      const checks = await runDoctor(projectDir, undefined, { fix: !!flags.fix });
      console.log(formatChecks(checks));
      process.exit(checks.some((c) => c.level === "fail") ? 1 : 0);
    }
    case "memory": {
      if (pos[0] !== "migrate") throw new Error(usageFor("memory"));
      const settings = loadSettings(projectDir);
      if (!settings.memory.enabled) throw new Error("UniQlaw memory is disabled (settings.memory.enabled)");
      const dry = !!flags["dry-run"];
      const memoryDir = resolve(projectDir, settings.memory.dir);
      const dbPath = join(stateDirOf(projectDir), "state.db");
      // --dry-run is read-only: state.db opened read-only (never created), no MEMORY.md write, no backup, no version.
      const ro = dry ? readOnlyMemory(memoryDir, settings.timezone, dbPath) : undefined;
      const store = dry ? undefined : new StateStore(dbPath);
      try {
        const mem = ro ?? new MemoryStore(projectDir, store!, { dir: settings.memory.dir, timezone: settings.timezone });
        if (dry && mem.stateGet("provenance")) console.log(`note: this project is already migrated (provenance v${mem.stateGet("provenance")}); showing what a forced run would still change`);
        const r = migrateMemoryProvenance(mem, { dryRun: dry });
        if (r.skipped) { console.log(`already migrated (provenance v${r.version}); nothing to do`); return; }
        for (const c of r.changed) console.log(`L${c.line}  by:${c.by} (${c.how}), written ${c.written}\n  - ${c.before.replace(/\n/g, "\n    ")}\n  + ${c.after.replace(/\n/g, "\n    ")}`);
        const unknown = r.changed.filter((c) => c.by === "unknown").length;
        console.log(`${dry ? "would change" : "changed"} ${r.changed.length} entr${r.changed.length === 1 ? "y" : "ies"} (${unknown} unknown)${r.backup ? `; backup ${r.backup}` : ""}`);
        const budget = settings.memory.maxInjectBytes;
        console.log(`MEMORY.md: ${r.bytesBefore} → ${r.bytesAfter} bytes (prompt budget ${budget})${r.bytesAfter > budget ? " — over the budget: the prompt copy gets cut and dreaming adds nothing until entries are removed" : ""}`);
      } finally { ro?.close(); store?.close(); }
      return;
    }
    case "logs": {
      const p = join(stateDirOf(projectDir), "logs", "daemon.log");
      if (!existsSync(p)) { console.log(`no log at ${p}`); return; }
      const n = Number(flags.lines ?? 50);
      console.log(readFileSync(p, "utf8").trimEnd().split("\n").slice(-n).join("\n"));
      return;
    }
    case "run": {
      // SIGHUP = hot reload, SIGTERM/SIGINT = shutdown (handled by runForever).
      await runForever(projectDir, { logToStderr: true });
      return;
    }
    case "reload":
    case "restart": {
      // Validate here too and report a broken settings.json instead of silently keeping the old config.
      // The request returns at once: an agent running this in its own turn must be able to finish that turn.
      if (!flags.cancel) {
        try { loadSettings(projectDir); } catch (e) {
          console.error(`${cmd} refused — settings.json is invalid, the running daemon is unchanged:\n${e instanceof Error ? e.message : String(e)}`);
          process.exit(1);
        }
      }
      if (cmd === "reload" && (flags.in || flags.at)) throw new Error("--in / --at are for restart; reload runs right away");
      const from = typeof flags.from === "string" ? flags.from : process.env.UNIQLAW_SESSION || "cli";
      // Proof that we speak for that session (the daemon only trusts a session name with it or web.token): its
      // gateway token, readable only by the daemon's user.
      let fromToken: string | undefined;
      try { fromToken = (JSON.parse(readFileSync(join(stateDirOf(projectDir), "gateway.json"), "utf8")) as { tokens?: Record<string, string> }).tokens?.[from]; } catch {}
      const r = await api(projectDir, `/api/${cmd}`, {
        ...(flags.cancel ? { cancel: true } : {}), from, ...(fromToken ? { fromToken } : {}),
        ...(typeof flags.reason === "string" ? { reason: flags.reason } : {}), ...(flags.now ? { now: true } : {}),
        ...(typeof flags.in === "string" ? { in: flags.in } : {}), ...(typeof flags.at === "string" ? { at: flags.at } : {}),
      });
      if (r.ok === false) { console.error(String(r.error)); process.exit(1); }
      if (flags.json) { console.log(JSON.stringify(r)); return; }
      if (flags.cancel) { console.log(r.canceled ? `canceled; ${r.replayed} held message(s) released` : "nothing pending"); return; }
      const when = typeof r.fireAt === "number" && r.fireAt > Date.now() + 1000 ? `at ${new Date(r.fireAt).toLocaleString()}` : "now";
      console.log(`${r.kind} ${r.phase === "draining" ? "in progress" : "scheduled"} (${when}), requested by ${(r.requestedBy as string[]).join(", ")}. `
        + (flags.now ? "Running turns are not waited for." : "Running turns finish first; new messages wait and are replayed after it."));
      return;
    }
    case "service": {
      const action = pos[0];
      if (action !== "install" && action !== "uninstall" && action !== "status") throw new Error("usage: uniqlaw service install|uninstall|status [--dry-run]");
      const svc = await import("./service.ts");
      const spec = serviceSpecFor(projectDir, svc);
      if (action === "status") { console.log(await svc.serviceStatus(spec)); return; }
      if (action === "uninstall") {
        if (flags["dry-run"]) { console.log(`would remove ${spec.file}`); return; }
        console.log(await svc.uninstallService(spec) ? `removed ${spec.name} (the daemon is stopped)` : "not installed");
        return;
      }
      if (flags["dry-run"]) { console.log(`# ${spec.file}\n${spec.content}`); return; }
      // The service takes the instance lock: a daemon started by hand has to go first.
      const rt = readRuntime(projectDir);
      if (rt && isAlive(rt.pid) && !existsSync(spec.file)) {
        console.log(`stopping the running daemon (pid ${rt.pid}) so the service can take over`);
        process.kill(rt.pid, "SIGTERM");
        for (let i = 0; i < 100 && isAlive(rt.pid); i++) await Bun.sleep(200);
        if (isAlive(rt.pid)) throw new Error(`pid ${rt.pid} did not exit; stop it and run this again`);
      }
      const notes = await svc.installService(spec);
      console.log(`installed ${spec.name} (${spec.file}); it starts now and at every login`);
      if (!existsSync(svc.envFileOf(projectDir))) console.log(`secrets referenced with {"env": …} must be in ${svc.envFileOf(projectDir)} (KEY=value lines): the service doesn't get your shell's environment`);
      for (const n of notes) console.log(n);
      return;
    }
    case "start": {
      const rt = readRuntime(projectDir);
      if (rt && isAlive(rt.pid)) { console.log(`already running (pid ${rt.pid})`); return; }
      const svcSpec = await installedService(projectDir);
      if (svcSpec) {
        await (await import("./service.ts")).controlService(svcSpec, "start");
        for (let i = 0; i < 50; i++) {
          await Bun.sleep(200);
          const r = readRuntime(projectDir);
          if (r && isAlive(r.pid)) { console.log(`started via ${svcSpec.name} (pid ${r.pid}, api :${r.webPort ?? "-"}, mcp :${r.gatewayPort})`); return; }
        }
        console.error(`${svcSpec.name} did not come up — see uniqlaw service status and ${join(stateDirOf(projectDir), "logs", "daemon.log")}`);
        process.exit(1);
      }
      const logDir = join(stateDirOf(projectDir), "logs");
      mkdirSync(logDir, { recursive: true });
      const out = openSync(join(logDir, "stdout.log"), "a");
      const child = Bun.spawn([...selfCommand(import.meta.path), "run", "--project", projectDir], {
        stdio: ["ignore", out, out], env: process.env,
      });
      child.unref();
      for (let i = 0; i < 50; i++) {
        await Bun.sleep(200);
        const r = readRuntime(projectDir);
        if (r && r.pid === child.pid) { console.log(`started (pid ${r.pid}, api :${r.webPort ?? "-"}, mcp :${r.gatewayPort})`); return; }
        if (child.exitCode !== null) break;
      }
      console.error(`daemon did not come up — see ${join(logDir, "daemon.log")} and stdout.log`);
      process.exit(1);
    }
    case "stop": {
      const rt = readRuntime(projectDir);
      if (!rt || !isAlive(rt.pid)) { console.log("not running"); return; }
      const svcSpec = await installedService(projectDir);
      if (svcSpec) await (await import("./service.ts")).controlService(svcSpec, "stop");
      else process.kill(rt.pid, "SIGTERM");
      for (let i = 0; i < 50 && isAlive(rt.pid); i++) await Bun.sleep(200);
      console.log(isAlive(rt.pid) ? `pid ${rt.pid} did not exit` : "stopped");
      return;
    }
    case "status": {
      const rt = readRuntime(projectDir);
      if (!rt || !isAlive(rt.pid)) { console.log("not running"); return; }
      const s = await api(projectDir, "/api/status");
      const tp = Object.entries(rt.transportPorts ?? {}).map(([k, v]) => ` · ${k} :${v}`).join("");
      console.log(`UniQlaw ${s.version} · pid ${rt.pid} · instance ${rt.instanceId} · api :${rt.webPort} · mcp :${rt.gatewayPort}${tp}`);
      const rs = s.restart as { pending: boolean; phase?: string; kind?: string; fireAt?: number; requestedBy?: string[]; inflight?: string[]; deferred?: number } | undefined;
      if (rs?.pending) {
        console.log(rs.phase === "draining"
          ? `  ${rs.kind} draining: waiting for ${rs.inflight?.join(", ") || "nothing"} · ${rs.deferred ?? 0} message(s) held`
          : `  ${rs.kind} scheduled at ${new Date(rs.fireAt!).toLocaleString()} (requested by ${rs.requestedBy?.join(", ")})`);
      }
      type Ch = { name: string; state: string; lastPollAt?: number; lastSendAt?: number; lastError?: string; consecutiveFailures: number; nextRetryAt?: number };
      const ago = (t?: number) => t ? `${Math.max(0, Math.round((Date.now() - t) / 1000))}s ago` : "never";
      for (const c of (s.channels as Ch[] | undefined) ?? []) {
        const bad = c.state !== "connected";
        console.log(`  channel ${c.name.padEnd(20)} ${bad ? c.state.toUpperCase() : c.state}  poll ${ago(c.lastPollAt)} · send ${ago(c.lastSendAt)}`
          + (c.consecutiveFailures ? ` · ${c.consecutiveFailures} failure(s) in a row` : "")
          + (c.lastError && (bad || c.consecutiveFailures) ? ` · last error: ${c.lastError}` : "")
          + (c.nextRetryAt ? ` · retry in ${Math.max(0, Math.round((c.nextRetryAt - Date.now()) / 1000))}s` : ""));
      }
      type H = { process: string; blocked?: string; mcp?: string; issues: string[] };
      for (const a of (s.agents as { name: string; profile: string; provider: string; state: string; queue: number; lastActivityAt: number; health?: H }[])) {
        const h = a.health;
        const flags = h ? [h.process !== "alive" && h.process !== "absent" ? `process ${h.process.toUpperCase()}` : "", h.blocked ? `blocked: ${h.blocked}` : "",
          h.mcp === "unknown" || h.mcp === "recovering" ? `mcp ${h.mcp}` : ""].filter(Boolean).join(" · ") : "";
        console.log(`  ${a.name.padEnd(28)} ${a.profile}/${a.provider}  ${a.state}${a.queue ? ` (+${a.queue} queued)` : ""}  ${a.lastActivityAt ? new Date(a.lastActivityAt).toLocaleString() : ""}${flags ? `  ⚠ ${flags}` : ""}`);
        for (const i of h?.issues ?? []) console.log(`      - ${i}`);
      }
      for (const o of (s.orphans as { name: string; process: string; issues: string[] }[] | undefined) ?? []) {
        console.log(`  ${o.name.padEnd(28)} (orphan)  process ${o.process}  ${o.issues.join("; ")}`);
      }
      return;
    }
    case "ls": {
      const list = listInstances();
      if (!list.length) { console.log("no running instances"); return; }
      for (const r of list) console.log(`${r.instanceId}  pid ${r.pid}  api :${r.webPort ?? "-"}  ${r.projectDir}`);
      return;
    }
    case "send": {
      const [target, ...words] = pos;
      if (!target || !words.length) throw new Error("usage: uniqlaw send <target> <text>");
      console.log(JSON.stringify(await api(projectDir, "/api/send", { target, text: words.join(" "), fromLabel: "cli" })));
      return;
    }
    case "trigger": {
      const [target, ...words] = pos;
      if (!target || !words.length) throw new Error("usage: uniqlaw trigger <target> <prompt>");
      console.log(JSON.stringify(await api(projectDir, "/api/trigger", { target, prompt: words.join(" "), fromLabel: "cli" })));
      return;
    }
    case "pairing": {
      const [action, a, b] = pos;
      if (!action || action === "list") {
        const r = await api(projectDir, "/api/pairing");
        if (!r.ok) throw new Error(String(r.error));
        const pending = r.pending as { code: string; platform: string; userId: string; name: string; username?: string; expiresAt: number }[];
        const paired = r.paired as { platform: string; userId: string; name: string }[];
        console.log(pending.length ? "open requests:" : "no open requests");
        for (const p of pending) console.log(`  ${p.code.slice(0, 4)}-${p.code.slice(4)}  ${p.platform}  ${p.userId}  ${p.name}${p.username ? ` (@${p.username})` : ""}  expires ${new Date(p.expiresAt).toLocaleTimeString()}`);
        console.log(paired.length ? "paired users:" : "no paired users");
        for (const u of paired) console.log(`  ${u.platform}  ${u.userId}  ${u.name}`);
        return;
      }
      if ((action === "approve" || action === "deny") && a) {
        const r = await api(projectDir, "/api/pairing", { action, code: a });
        if (!r.ok) throw new Error(String(r.error));
        console.log(action === "approve" ? "approved" : "denied");
        return;
      }
      if (action === "revoke" && a && b) {
        const r = await api(projectDir, "/api/pairing", { action, platform: a, userId: b });
        console.log(r.ok ? "revoked" : "not a paired user");
        return;
      }
      throw new Error("usage: uniqlaw pairing [list] | pairing approve <code> | pairing deny <code> | pairing revoke <platform> <userId>");
    }
    case "console": {
      const [action, a, ...rest] = pos;
      const pretty = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
      if (action === "open") {
        const rt = readRuntime(projectDir);
        if (!rt || !isAlive(rt.pid) || !rt.webPort) throw new Error("daemon is not running (or web.enabled=false)");
        console.log(`http://127.0.0.1:${rt.webPort}/`);
        console.log("A new browser shows a pairing code; approve it with: uniqlaw console approve <code>");
        return;
      }
      if (!action || action === "list") {
        const r = await api(projectDir, "/api/console/devices");
        if (!r.ok) throw new Error(String(r.error));
        const pending = r.pending as { code: string; name: string; ip?: string; expiresAt: number }[];
        const devices = r.devices as { id: string; name: string; approvedBy: string; lastSeenAt: number; lastIp?: string }[];
        console.log(pending.length ? "open requests:" : "no open requests");
        for (const p of pending) console.log(`  ${pretty(p.code)}  ${p.name}${p.ip ? `  from ${p.ip}` : ""}  expires ${new Date(p.expiresAt).toLocaleTimeString()}`);
        console.log(devices.length ? "paired browsers:" : "no paired browsers");
        for (const d of devices) console.log(`  ${d.id}  ${d.name}  approved by ${d.approvedBy}  last seen ${new Date(d.lastSeenAt).toLocaleString()}${d.lastIp ? ` (${d.lastIp})` : ""}`);
        return;
      }
      if ((action === "approve" || action === "deny") && a) {
        const r = await api(projectDir, "/api/console/devices", { action, code: a, fromLabel: "cli" });
        if (!r.ok) throw new Error(String(r.error));
        console.log(action === "approve" ? `approved: ${(r.device as { name: string; id: string }).name} (${(r.device as { id: string }).id})` : "denied");
        return;
      }
      if (action === "revoke" && a) {
        const r = await api(projectDir, "/api/console/devices", { action, id: a });
        console.log(r.ok ? "revoked" : "no such device");
        return;
      }
      if (action === "rename" && a && rest.length) {
        const r = await api(projectDir, "/api/console/devices", { action, id: a, name: rest.join(" ") });
        if (!r.ok) throw new Error(String(r.error));
        console.log("renamed");
        return;
      }
      throw new Error("usage: uniqlaw console [open|list] | console approve|deny <code> | console revoke <id> | console rename <id> <name>");
    }
    case "node": {
      const nd = await import("./node.ts");
      const [action, url] = pos;
      const stateDir = stateDirOf(projectDir);
      if (action === "pair" && url) {
        const rt0 = readRuntime(projectDir);
        // With the daemon running, it pairs (and links up at once, as from the desktop app); else node.json only.
        if (rt0 && isAlive(rt0.pid) && rt0.webPort) {
          const r = await nd.pairThroughDaemon((body) => api(projectDir, "/api/node", body), url, { ...(typeof flags.name === "string" ? { name: flags.name } : {}), allowInsecure: flags["allow-insecure"] === true });
          console.log(`paired as computer "${r.computer}" with ${url}; linked by the running daemon`);
          return;
        }
        const r = await nd.pairNode(stateDir, url, { ...(typeof flags.name === "string" ? { name: flags.name } : {}), allowInsecure: flags["allow-insecure"] === true });
        console.log(`paired as computer "${r.computer}" (${r.path})`);
        console.log(rt0 && isAlive(rt0.pid) ? "the daemon is running (its HTTP API is off): `uniqlaw restart` connects it" : "start the daemon (`uniqlaw start`, or `uniqlaw service install`) to connect");
        return;
      }
      if (!action || action === "status") {
        console.log(nd.nodeStatus(stateDir));
        const rt = readRuntime(projectDir);
        if (rt && isAlive(rt.pid) && rt.webPort) {
          const r = await api(projectDir, "/api/node");
          if (r.ok) console.log(nd.liveStatus(r as never));
        }
        return;
      }
      if (action === "connect" || action === "disconnect" || action === "kill") {
        // connect / disconnect <main-url|computer-name>: one main daemon; without it, all of them.
        let link: string | undefined;
        if (url && action !== "kill") {
          const st = await api(projectDir, "/api/node");
          if (!st.ok) throw new Error(String(st.error));
          const l = findLink((st.links ?? []) as { id: string; main: string; computer?: string }[], url);
          if (!l) throw new Error(`not paired with "${url}"`);
          link = l.id;
        }
        const r = await api(projectDir, "/api/node", { action, ...(link !== undefined ? { link } : {}) });
        if (!r.ok) throw new Error(String(r.error));
        console.log(nd.liveStatus(r as never));
        return;
      }
      if (action === "approvals") {
        const r = await api(projectDir, "/api/node");
        if (!r.ok) throw new Error(String(r.error));
        console.log(nd.approvalsText(r as never));
        return;
      }
      if (action === "answer" && url && pos[2]) {
        const r = await api(projectDir, "/api/node");
        if (!r.ok) throw new Error(String(r.error));
        const a = (r as never as import("./node.ts").LiveStatus).approvals.find((x) => x.id === url);
        if (!a) throw new Error(`no open approval ${url} (\`uniqlaw node approvals\`)`);
        const choice = nd.choiceIndex(a.options, pos[2]);
        const res = await api(projectDir, "/api/node", { action: "answer", id: url, choice });
        if (!res.ok) throw new Error(String(res.error));
        console.log(`answered: ${a.options[choice]}`);
        return;
      }
      if (action === "unpair") {
        const links = nd.nodeLinks(stateDir);
        const which = url ?? (links.length === 1 ? links[0]!.main : undefined);
        if (!which) throw new Error(links.length ? `paired with several main daemons; name one: ${links.map((l) => l.main).join(", ")}` : "not paired");
        const rt = readRuntime(projectDir);
        let main: string | undefined;
        if (rt && isAlive(rt.pid) && rt.webPort) {
          const r = await api(projectDir, "/api/node", { action: "unpair", link: which });
          if (!r.ok) throw new Error(String(r.error));
          main = (r.removed as { main: string }).main;
        } else main = nd.unpairNode(stateDir, which)?.main;
        if (!main) throw new Error(`not paired with "${which}"`);
        const live = rt && isAlive(rt.pid) && rt.webPort;
        console.log(`unpaired from ${main}; ${live ? "its workers here are stopped" : rt && isAlive(rt.pid) ? "`uniqlaw restart` disconnects it and stops its workers here" : "its workers here are stopped when the daemon starts"}. Revoke this computer there too: \`uniqlaw computers revoke <id>\``);
        return;
      }
      throw new Error(usageFor("node"));
    }
    case "computers": {
      const [action, a] = pos;
      if (!action || action === "list") {
        const r = await api(projectDir, "/api/nodes");
        if (!r.ok) throw new Error(String(r.error));
        const pending = r.pending as { code: string; name: string; ip?: string; expiresAt: number }[];
        const list = r.computers as { id: string; name: string; computer: string; online: boolean; approvedBy: string; lastSeenAt: number; lastIp?: string; workers: { name: string; state: string; cwd: string }[] }[];
        console.log(pending.length ? "open requests:" : "no open requests");
        for (const p of pending) console.log(`  ${p.code.slice(0, 4)}-${p.code.slice(4)}  ${p.name}${p.ip ? `  from ${p.ip}` : ""}  expires ${new Date(p.expiresAt).toLocaleTimeString()}`);
        console.log(list.length ? "computers:" : "no paired computers");
        for (const c of list) {
          console.log(`  ${c.computer}  ${c.online ? "online" : "offline"}  (id ${c.id}, "${c.name}", approved by ${c.approvedBy}, last seen ${new Date(c.lastSeenAt).toLocaleString()}${c.lastIp ? ` from ${c.lastIp}` : ""})`);
          for (const w of c.workers) console.log(`      worker:${w.name}@${c.computer}  ${w.state}  ${w.cwd}`);
        }
        return;
      }
      if ((action === "approve" || action === "deny") && a) {
        const r = await api(projectDir, "/api/nodes", { action, code: a, fromLabel: "cli" });
        if (!r.ok) throw new Error(String(r.error));
        console.log(action === "approve" ? `approved: computer "${String(r.computer)}"` : "denied");
        return;
      }
      if (action === "revoke" && a) {
        const r = await api(projectDir, "/api/nodes", { action, id: a });
        console.log(r.ok ? "revoked" : "no such computer");
        return;
      }
      throw new Error(usageFor("computers"));
    }
    case "desktop": {
      if (pos[0] === "halt" || pos[0] === "resume") {
        const rt = readRuntime(projectDir);
        if (rt && isAlive(rt.pid)) {
          const r = await api(projectDir, "/api/computer/control", { action: pos[0], fromLabel: "cli" });
          if (!r.ok) throw new Error(String(r.error));
        } else {
          // Nothing runs now: it holds from the next start.
          const { HaltSwitch } = await import("@uniqlaw/computer-use");
          const s = new HaltSwitch(join(stateDirOf(projectDir), "computer", "control.json"));
          if (pos[0] === "halt") s.halt("cli"); else s.resume();
        }
        console.log(pos[0] === "halt" ? "computer use is stopped; agents act again after: uniqlaw desktop resume" : "agents may use the desktops they have again");
        return;
      }
      if (pos[0] === "view") {
        const rt = readRuntime(projectDir);
        if (!rt || !isAlive(rt.pid) || !rt.webPort) throw new Error("daemon is not running (or web.enabled=false)");
        const page = `http://127.0.0.1:${rt.webPort}/#computers`;
        const { nativeViewer, viewDesktop } = await import("./desktop-view.ts");
        const viewer = flags.url ? undefined : nativeViewer();
        if (!viewer) {
          if (flags.control) throw new Error(`--control needs the TigerVNC viewer and a screen here; in the console it is "Take over": ${page}`);
          console.log(page);
          return;
        }
        if (flags.worker === true || flags.computer === true) throw new Error(usageFor("desktop"));
        const q = new URLSearchParams({ ...(flags.computer ? { computer: String(flags.computer) } : {}), ...(flags.worker ? { desktop: `container-desktop/${String(flags.worker)}` } : {}) });
        const there = q.size ? `?${q}` : "";
        await viewDesktop({ viewer, control: !!flags.control, url: `ws://127.0.0.1:${rt.webPort}/api/computer/screen${there}`, headers: await apiAuth(projectDir),
          act: (action, id) => api(projectDir, `/api/computer/control${there}`, { action, viewer: id, fromLabel: "cli" }) });
        return;
      }
      const settings = loadSettings(projectDir);
      if (!settings.computers.desktop) throw new Error("no desktop is set up: add \"computers\": { \"desktop\": {} } to .uniqlaw/settings.json");
      const { DesktopContainer } = await import("@uniqlaw/computer-use");
      const say = (m: string, d?: unknown) => console.error(`${m}${d ? ` ${JSON.stringify(d)}` : ""}`);
      const log: Logger = { debug: () => undefined, info: say, warn: say, error: say, child: () => log };
      const box = new DesktopContainer({ settings: settings.computers.desktop, projectDir, stateDir: stateDirOf(projectDir), instanceId: deriveInstanceId(projectDir, settings.instance.id), log });
      const [action = "status", name] = pos, from = typeof flags.from === "string" ? flags.from : undefined;
      if (((flags.home || flags.from) && action !== "reset") || (flags.remove && action !== "snapshot") || flags.control || flags.worker || flags.computer || flags.url) throw new Error(usageFor("desktop"));
      if (action === "snapshot") {
        if (flags.remove) await box.unsave(name ?? "latest"); else await box.save(name ?? "latest");
        for (const x of await box.saved()) console.log(`${x.name}  ${x.size}  ${x.created}`);
        return;
      }
      const up = () => box.ensure({ onText: (s) => process.stderr.write(s) });
      if (action === "up") await up();
      else if (action === "stop") await box.stop();
      else if (action === "reset") {
        // What it needs must be there before the old one goes.
        box.mounts();
        if (from) await box.hasSaved(from);
        else if (!(await box.status()).image) await box.build({ onText: (s) => process.stderr.write(s) });
        await box.remove({ home: !!flags.home });
        await box.ensure({ onText: (s) => process.stderr.write(s), ...(from ? { from } : {}) });
      } else if (action !== "status") throw new Error(usageFor("desktop"));
      const s = await box.status();
      console.log(`${s.state === "none" ? "not made yet" : s.state}  ${s.container} (${s.engine})${s.outdated ? `\n${s.outdated === "settings" ? "made with other settings than the current ones: not used until" : "made from an older image:"} \`uniqlaw desktop reset\`` : ""}`);
      for (const x of await box.saved()) console.log(`snapshot ${x.name}  ${x.size}  ${x.created}`);
      for (const w of await box.workers()) console.log(`a worker's  ${w.running ? "running" : "stopped"}  ${w.container}`);
      return;
    }
    case "workers": {
      const r = await api(projectDir, "/api/workers");
      if (!r.ok) throw new Error(String(r.error));
      const ws = r.workers as { name: string; profile: string; provider: string; state: string; cwd?: string; owner?: string; heldBy?: string }[];
      if (!ws.length) { console.log("no workers"); return; }
      for (const w of ws) console.log(`  ${w.name.padEnd(24)} ${w.profile}/${w.provider}  ${w.state}${w.heldBy ? ` (held by ${w.heldBy})` : ""}  ${w.cwd ?? ""}${w.owner ? `  ← ${w.owner}` : ""}`);
      return;
    }
    case "worker": {
      const [action, name, ...words] = pos;
      if ((action !== "start" && action !== "stop") || !name) throw new Error("usage: uniqlaw worker start <name> --profile P [--cwd DIR] [task...] | worker stop <name> [--forget]");
      const computer = typeof flags.computer === "string" ? flags.computer : undefined;
      // A directory on another computer is that computer's path: not resolved here.
      const cwd = typeof flags.cwd === "string" ? (computer ? flags.cwd : resolve(flags.cwd)) : undefined;
      const r = await api(projectDir, "/api/workers", { action, name, profile: flags.profile, cwd, computer, task: words.join(" ") || undefined, forget: !!flags.forget, fromLabel: "cli" });
      if (!r.ok) throw new Error(String(r.error));
      console.log(JSON.stringify(r));
      return;
    }
    case "attach": {
      const [key] = pos;
      if (!key) throw new Error("usage: uniqlaw attach <worker|session>");
      const t = await api(projectDir, "/api/takeover", { key });
      if (!t.ok) throw new Error(String(t.error));
      const { argv, cwd, live, env } = t as unknown as { key: string; argv: string[]; cwd: string; live: boolean; env?: Record<string, string> };
      console.error(live
        ? `Attaching to ${t.key} (detach with Ctrl-b d; the agent keeps running and the daemon keeps watching).`
        : `${t.key} is handed to you in ${cwd}. Exit the agent to hand it back to UniQlaw.`);
      // Our own tmux client must not think it's nested inside the user's tmux.
      const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
      delete childEnv.TMUX;
      process.on("SIGINT", () => {}); // Ctrl-C belongs to the agent; we must survive to release
      try {
        const p = Bun.spawn(argv, { cwd, env: childEnv, stdio: ["inherit", "inherit", "inherit"] });
        await p.exited;
      } finally {
        const r = await api(projectDir, "/api/release", { key: t.key }).catch((e) => ({ ok: false, error: String(e) }));
        console.error(r.ok ? `Released ${t.key} back to UniQlaw.` : `warning: release failed (${String(r.error)}); run \`uniqlaw release ${t.key}\` when the daemon is reachable`);
      }
      return;
    }
    case "hub": {
      const [action, arg] = pos;
      if (action && action !== "run") {
        const rt = readHubRuntime();
        if (!rt) throw new Error("the hub is not running (start it with `uniqlaw hub`)");
        const at = ["0.0.0.0", "::", ""].includes(rt.host) ? "127.0.0.1" : rt.host;
        // runtime.json is this user's only (0600): its token is what tells the hub this is its CLI.
        const auth = { authorization: `Bearer ${rt.token}` };
        const call = async (body?: unknown) => (await (await fetch(`http://${at.includes(":") ? `[${at}]` : at}:${rt.port}/api/console/devices`, body === undefined ? { headers: auth } : {
          method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
        if (action === "devices") {
          const r = await call();
          if (!r.ok) throw new Error(String(r.error));
          const pending = r.pending as { code: string; name: string; ip?: string }[], devices = r.devices as { id: string; name: string; lastSeenAt?: number }[];
          for (const p of pending) console.log(`  pending  ${p.code.slice(0, 4)}-${p.code.slice(4)}  ${p.name}${p.ip ? `  from ${p.ip}` : ""}`);
          for (const d of devices) console.log(`  paired   ${d.id}  ${d.name}`);
          if (!pending.length && !devices.length) console.log("no browsers yet: open " + rt.url);
          return;
        }
        if ((action === "approve" || action === "deny") && arg) {
          const r = await call({ action, code: arg.replace(/[-\s]/g, "").toUpperCase() });
          if (!r.ok) throw new Error(String(r.error));
          console.log(action === "approve" ? "approved" : "denied");
          return;
        }
        if (action === "revoke" && arg) {
          const r = await call({ action, id: arg });
          if (!r.ok) throw new Error("no such device");
          console.log("revoked");
          return;
        }
        throw new Error(usageFor("hub"));
      }
      const names = typeof flags.names === "string" ? Object.fromEntries(flags.names.split(",").filter(Boolean).map((p) => {
        const i = p.indexOf("=");
        if (i < 1) throw new Error(`--names: "${p}" is not NAME=INSTANCE`);
        return [p.slice(0, i), p.slice(i + 1)];
      })) : undefined;
      const a2a = flags.a2a === true || names || typeof flags.default === "string" || typeof flags["grpc-port"] === "string";
      const hub = await startHubServer({
        ...(typeof flags.host === "string" ? { host: flags.host } : {}),
        ...(typeof flags.port === "string" ? { port: Number(flags.port) } : {}),
        ...(typeof flags["public-url"] === "string" ? { publicUrl: flags["public-url"] } : {}),
        ...(typeof flags["trusted-proxies"] === "string" ? { trustedProxies: flags["trusted-proxies"].split(",").map((x) => x.trim()).filter(Boolean) } : {}),
        ...(a2a ? { a2a: {
          ...(typeof flags["grpc-port"] === "string" ? { grpcPort: Number(flags["grpc-port"]) } : {}),
          ...(typeof flags["grpc-public-host"] === "string" ? { grpcPublicHost: flags["grpc-public-host"] } : {}),
          ...(names ? { names } : {}),
          ...(typeof flags.default === "string" ? { defaultName: flags.default } : {}),
        } } : {}),
        version: VERSION,
        log: createLogger({ stderr: true }),
      });
      console.log(`UniQlaw hub at ${hub.url}${a2a ? `; A2A at ${hub.url}/a2a/<name>` : ""}${hub.grpcPort ? `, gRPC on port ${hub.grpcPort}` : ""} (Ctrl-C to stop)`);
      await new Promise<void>((res) => { for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { hub.stop(); res(); }); });
      return;
    }
    case "a2a": {
      const [action, id] = pos;
      if (!action || action === "peers") {
        const r = await api(projectDir, "/api/a2a/peers");
        if (!r.ok) throw new Error(String(r.error));
        const peers = r.peers as { id: string; name: string; url?: string; status: string; by?: string; lastSeen: number }[];
        if (!peers.length) { console.log("no A2A callers yet"); return; }
        for (const p of peers) console.log(`  ${p.status.padEnd(8)} ${p.id}  ${p.name}${p.url ? `  ${p.url}` : ""}${p.by && p.by !== "operator" ? `  (${p.by})` : ""}  last ${new Date(p.lastSeen).toLocaleString()}`);
        return;
      }
      if ((action === "allow" || action === "block" || action === "forget") && id) {
        const r = await api(projectDir, "/api/a2a/peers", { id, status: action === "allow" ? "allowed" : action === "block" ? "blocked" : "forget" });
        if (!r.ok) throw new Error(String(r.error));
        console.log(action === "allow" ? "allowed" : action === "block" ? "blocked" : "forgotten");
        return;
      }
      throw new Error("usage: uniqlaw a2a [peers] | a2a allow <id> | a2a block <id> | a2a forget <id>");
    }
    case "profile": {
      const [key, name] = pos;
      if (!key) throw new Error("usage: uniqlaw profile <channelKey> [<profile>|reset]");
      const path = `/api/sessions/${encodeURIComponent(key)}/profile`;
      const r = name ? await api(projectDir, path, { name }) : await api(projectDir, path);
      if (!r.ok) throw new Error(String(r.error));
      console.log(String(r.text));
      return;
    }
    case "release": {
      const [key] = pos;
      if (!key) throw new Error("usage: uniqlaw release <worker|session>");
      const r = await api(projectDir, "/api/release", { key });
      if (!r.ok) throw new Error(String(r.error));
      console.log(r.released ? `Released ${key}.` : `${key} was not held from a terminal.`);
      return;
    }
    case "mcp-shim": {
      const { runMcpShim } = await import("./mcp-shim.ts");
      await runMcpShim();
      return;
    }
    default:
      console.log(USAGE);
      process.exit(1);
  }
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
