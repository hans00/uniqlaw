# UniQlaw

[![CI](https://github.com/hans00/uniqlaw/actions/workflows/ci.yml/badge.svg)](https://github.com/hans00/uniqlaw/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A multi-channel agent daemon. Each chat — a Telegram DM, a Discord channel, a Slack thread, a LINE group — gets its own long-lived agent session. The agent behind it can be **Claude Code, Codex, OpenCode, Antigravity, any ACP agent, or a plain LLM API** (OpenAI, Anthropic, Gemini, Bedrock, Vertex AI, Azure OpenAI, any OpenAI-compatible endpoint), chosen per profile and per channel.

Successor to [ClaudeClaw v2](https://github.com/hans00/claudeclaw2) (Claude-only, tmux-only). Everything is a plugin; features don't disappear when you switch provider.

> **Status: early (0.1).** Core features are covered by unit and contract tests and have been run end to end with real Claude Code sessions. Some adapters are less proven; see [Known gaps](#known-gaps). Expect breaking changes to settings before 1.0.

```
 Telegram ─┐                                              ┌─ claude-tmux / claude-sdk
 Discord  ─┤    ┌──────────────── UniQlaw daemon ───────┐ ├─ codex (app-server)
 Slack    ─┼──► │ router · per-session queue/steer      │─┼─ opencode (serve)
 LINE     ─┤    │ approvals · output routing by origin  │ ├─ acp (any ACP agent)
 Web / CLI─┘    │ cron · heartbeat · model routing      │ ├─ agy (Antigravity CLI)
                │ message bus ── MCP gateway ── A2A ────│─┤─ pi (LLM APIs, own harness)
                └───────────────────────────────────────┘ └─ remote A2A agents
```

## What you get

- **Per-chat sessions**: every DM is its own session (per user, per platform, like OpenClaw), and groups/channels/threads get their own too, queue / steer / interrupt handling for messages that arrive mid-turn, `/stop`, `/new`, `/status`, `/model`.
- **Switching profiles**: `/profile <name>` moves a chat to another profile (another agent or model) and `/profile reset` moves it back. The conversation follows: providers that share sessions (same provider, or Claude Code TUI ↔ SDK) keep the same session; otherwise the new profile gets the raw transcript, and a profile you return to resumes its own session plus what happened meanwhile. When a profile hits its usage limit, the owner is asked in chat whether to switch to one of its `fallback` profiles and the message is re-sent there; anyone else gets the error.
- **Group modes**: in `mention` mode (default) the bot answers only when @mentioned or replied to, and keeps the other messages (the last `historyLimit`) as context for its next turn; in `always` mode it reads every message and decides whether to answer (`NO_REPLY`), optionally skipping messages that @mention someone else. Set it in `groups` (per channel in `groups.channels`) or switch a group with `/activation mention|always|reset`. `allowFrom` limits who can wake the agent in a group (matched on the platform user id, never a name); `others: "context" | "ignore"` keeps or drops messages that don't wake it.
- **Per-channel capabilities**: `channels` gives each chat a set of tool groups (`chat`, `memory`, `web`, `files.read`, `files.write`, `bash`, `agents`, `cron`, `worker`, `xsession`, `notify`, `config`, `apps`; `"*"` = all, `deny` subtracts). The session only gets those tools: the MCP gateway hides the rest and Claude Code is launched with matching `--tools` / `--disallowedTools`. Chats with no entry use `defaults`; with no `defaults`, chats keep every tool (so upgrading changes nothing). Cron jobs, workers and the heartbeat keep their own settings. ⚠ `bash`, `files.write`, `cron`, `worker` and `xsession` are admin-level: each one can reach an unrestricted session or UniQlaw's own config, so granting any of them grants effectively full access (the daemon warns at startup). Restricted chats can't read `.uniqlaw/` with Claude's file tools. See [`docs/architecture.md`](docs/architecture.md) §10.3.
- **Approvals on your phone**: permission prompts from any provider become buttons on the chat that triggered the work (or the operator). `permissions.approval.timeoutSec: 0` waits for you indefinitely (default 300 s, then deny).
- **Approval judge** (optional, per profile): `permissions.approval.judge` lets a decision model score each request first (backends: TypeSafe Jev, any TypeSafe-compatible server, OpenAI's Decisions API). `shadow` only scores and logs (`.uniqlaw/approvals/YYYY-MM.jsonl`, with your decision next to the score); `enforce` also auto-allows a single request when P(safe) clears one threshold (`allowAbove`, default 0.8, the same for every channel) and the "induced by content it read" check passes. Only fixed rules in code ever auto-deny; anything else, including judge errors, comes to you with the score on the buttons. See [`docs/architecture.md`](docs/architecture.md) §10.4.
- **A provider-independent message bus** exposed to every agent as MCP tools: `agents_list`, `agent_ask`, `agent_trigger`, `notify`, `send_file`, `task_status`, `worker_start`, `worker_stop`, `memory_write` / `memory_search` / `memory_get`, plus `cron_list` / `cron_save` / `cron_delete`. Provider-native cross-session features are disabled so nothing bypasses routing.
- **A2A v1.0**: the instance is one A2A agent, and each inbound conversation is a channel that picks its profile like a chat; remote A2A agents show up in `agents_list` and answer `agent_ask`.
- **Workers**: a session can start another coding agent (any profile: Claude Code, Codex, OpenCode, …) in a chosen directory on the same machine with `worker_start`, and get its report back. The chat's session that started a worker can correct its course without waiting (`interrupt: true` on `agent_ask`: the running turn is cut off, what was waiting is kept). A human can take a worker over: `/attach <worker>` from a chat (any provider) or `uniqlaw attach <worker>` in a terminal (live for `claude-tmux`; `claude-sdk` / `codex` are handed to their own CLI and handed back on exit). Allowed directories and profiles come from `workers` in settings (default: the project directory only). A worker gets the rules of each project it enters (AGENTS.md / CLAUDE.md / GEMINI.md, every agent's skills, PR and issue templates; what its own agent loads by itself left out), also when it was started in a directory above it ([§8.6.1](docs/architecture.md#861-project-rules-the-rules-of-the-project-a-worker-enters)).
- **Computers** (early, Linux): another computer runs UniQlaw as a *node* of your main daemon. Pair it once (`uniqlaw node pair <main-url>` there, `/pair approve <code>` here); it dials out over a WebSocket, so it opens no port. The main agent starts workers on it with `worker_start({ computer })` and talks to them as `worker:<name>@<computer>`; they use that computer's own provider logins and its own `permissions.json` (its level, rules and judge, not the main daemon's; the level is picked at setup and in the desktop app's settings), the permission prompts that leaves open come back to you, and results survive a dropped link or a restart of either side. On that computer, `uniqlaw node disconnect` stops the main agent acting there (workers keep running), and the desktop app (`packages/desktop`, or `uniqlaw-desktop` from the `.deb`: window and tray icon; on first run it sets the computer up and pairs it) chats with the main agent, answers approvals and holds the Connect / Disconnect switch. GUI control is planned ([§18](docs/architecture.md#18-computer-nodes-planned-2026-12-09)).
- **Memory and dreaming**: one long-term memory for the whole assistant, independent of the provider: `memory/MEMORY.md` (in every chat's prompt) plus daily notes the agents write with `memory_write` and search with `memory_search` (substring search, works for Chinese/Japanese). An optional nightly *dreaming* sweep, after OpenClaw's, promotes notes that keep coming up into `MEMORY.md`: rules pick the candidates, the model only decides add / merge / supersede / conflict / skip, and the text written is always the original note with who wrote it and what it replaced, so it can't invent memories; when two notes contradict each other and the order can't be told from their dates and sources, both are kept and marked ⚠️未定 instead of one winning; notes from group chats and background jobs are never promoted. It also keeps a dream diary (`memory/DREAMS.md`). Claude Code's own auto-memory is turned off so there is one memory, not two.
- **Voice messages**: by default the agent gets the audio file. Optionally a transcript is added for providers that can't take audio, with local whisper.cpp (`@fugood/whisper.node` + ffmpeg) or any OpenAI-compatible transcription API (OpenAI, Groq, a local server) — see [`docs/INSTALL.md`](docs/INSTALL.md) §4.
- **Scheduling**: v2-format cron jobs (IANA time zones, optional catch-up) and a heartbeat with quiet hours. By default each runs in its own internal session (`heartbeat`, `cron:<job>`). A job can pin a `profile` or switch the `model` for its turn, and can reach humans or other sessions through the bus (`notify`, `agent_trigger`, `agent_ask`), or set `replyTo: "none"` and decide for itself.
- **Model routing**: per-turn model choice by keywords/phrases with hysteresis (v2 "agentic modes").
- **Multiple instances per machine**: per-project lock, auto-assigned ports, per-instance tmux socket, bot-token claims so two instances never poll the same bot.
- **Web console** on 127.0.0.1: sessions with live transcripts and a chat box (replies stay in the console), a live network graph of agents and their messages, a pixel office where you can watch (and talk to) each agent, settings editor with reload / restart, dreams, jobs, logs, paired devices, themes (light / dark / system, presets, accent colour), and every other instance on the machine or paired remotely, from one console. Browsers pair with a code an operator approves (`uniqlaw console approve <code>` or `/pair approve <code>`).
- **Apps**: ask your agent for a small app (a remote for your devices, a list of bills, a dashboard, a form) and open it in the Apps tab of the web console, the phone app or the desktop app. It is made of ready components that look like a control panel by themselves, of drawings you can touch (a board, a dial, a plan) where no component fits, and of charts written as Vega-Lite; one with rules of its own (a small game, a simulation) has them in a script that runs in a sandbox. What its buttons do (an HTTP request, a program, a script, a prompt for the agent) runs in the daemon, so tokens never reach a screen. [`docs/architecture.md`](docs/architecture.md) §23, the `uniqlaw-apps` skill.
- **Phone app** (`apps/mobile`, Android; iOS builds from the same code but is untested): your own chat with the agent, every other session, files both ways, approvals (also from the notification), and the console with the agents' desktops. It pairs with a daemon or a hub like a browser does. Notifications come over the phone's own connection to your server, or through Firebase push if you give the daemon a key ([`docs/INSTALL.md`](docs/INSTALL.md) §4).
- **Migration from ClaudeClaw v2**: an agent-readable guide ([`docs/MIGRATE.md`](docs/MIGRATE.md), `/uniqlaw:migrate` in Claude Code) instead of a fixed script.

## Providers

| provider | drives | streaming | mid-turn steer | approvals | model switch | notes |
|---|---|---|---|---|---|---|
| `claude-tmux` | real `claude` TUI in tmux | per segment | ✅ | ✅ (dialog detection) | live | full TUI ecosystem; tmux survives daemon restarts; denying a permission ends the turn (core continues it) |
| `claude-sdk` | Claude Agent SDK | per token | ✅ | ✅ | live | shares sessions with `claude-tmux` both ways |
| `codex` | `codex app-server` | per token | ✅ | ✅ | live (per turn) | Codex's own collaboration tools can't be removed but only see their own thread |
| `opencode` | `opencode serve` | per token | ✅ | ✅ | live (per message) | one server per session |
| `acp` | any ACP agent (default `opencode acp`) | per token | opt-in | ✅ | if the agent exposes it | one agent process per session by default |
| `agy` | Antigravity CLI headless | per token | ❌ (queued) | ❌ — pre-allowed commands only | respawn | login lives in the system keyring: all instances share one Google account |
| `pi` | pi-coding-agent SDK in-process | per token | ✅ | ✅ | live | OpenAI, Anthropic, Gemini, Bedrock, Vertex, Azure, OpenAI-compatible |

Missing capabilities are filled in by the core (e.g. turn-boundary queueing when a provider can't steer) or rejected at startup with a clear message — never silently degraded. Details: [`docs/architecture.md`](docs/architecture.md) §5–§6, §15.

## Platforms

Telegram (long-poll), Discord (Gateway), Slack (Socket Mode), LINE (webhook), plus the web dashboard / HTTP API. `allowedUserIds` is required on every platform — an empty list means **nobody** can talk to the bot (v2 allowed everyone). Someone not on the list who DMs the bot gets a pairing code; an operator approves it with `/pair approve <code>` in chat or `uniqlaw pairing approve <code>`, and that user is accepted from then on (stored in the state database, not as an operator). Turn this off with `"pairing": { "enabled": false }`.

## Quick start

Requirements: [Bun](https://bun.sh) ≥ 1.3, plus the CLI of the provider you pick (`claude` + `tmux`, `codex`, `opencode`, `agy`; `pi` needs nothing extra).

```bash
git clone https://github.com/hans00/uniqlaw.git ~/Projects/uniqlaw && cd ~/Projects/uniqlaw
bun install
bun link                      # exposes `uniqlaw` on PATH (or use: bun packages/cli/src/main.ts)

cd ~/my-agent-project
uniqlaw init                  # wizard → .uniqlaw/settings.json (+ prompts/IDENTITY.md, USER.md, SOUL.md)
export TELEGRAM_BOT_TOKEN=…   # secrets are referenced by env var / file / command, never stored inline
uniqlaw doctor                # tools, settings, credentials, ports, bot-token conflicts
uniqlaw start
uniqlaw status
```

Coming from ClaudeClaw v2: have your agent follow [`docs/MIGRATE.md`](docs/MIGRATE.md) (`/uniqlaw:migrate` in Claude Code). Stop v2 first, because two pollers on one bot token fight.

As a Claude Code plugin: `/plugin marketplace add hans00/uniqlaw`, then `/plugin install uniqlaw@uniqlaw`, and use `/uniqlaw:init`, `/uniqlaw:start`, `/uniqlaw:status`, … (`/uniqlaw:help` lists them). The `uniqlaw-agents` skill teaches agents the bus tools, and `uniqlaw-setup` how to connect platforms and change the config.

## CLI

| command | |
|---|---|
| `uniqlaw init [--yes …] [--force]` | create `.uniqlaw/settings.json` (interactive; `--yes` + flags for scripts) |
| `uniqlaw doctor [--fix]` | health check; exit code 1 on failures; never prints secrets; writes nothing. Lists settings from before `.uniqlaw/permissions.json` (profile permissions, channel tool groups, `pathRules`, `a2a.expose`, …) that the daemon refuses, with what the conversion would change; `--fix` converts them |
| `uniqlaw start` / `stop` | run the daemon in the background / stop it (agent tmux sessions stay alive and are reattached) |
| `uniqlaw service install` / `uninstall` / `status` [`--dry-run`] | run the daemon as your own user's service, started at login and after a crash (systemd user unit on Linux, LaunchAgent on macOS; no root). `start` / `stop` then go through it; restarts are handed to it (exit 75). Secrets read with `{"env": …}` go in `.uniqlaw/service.env` |
| `uniqlaw run` | foreground daemon (SIGHUP = reload, SIGTERM/SIGINT = stop) |
| `uniqlaw reload [--reason R] [--now]` | re-read settings.json in-process; invalid settings are refused and the running config stays |
| `uniqlaw restart [--reason R] [--in 10m \| --at 03:00] [--now] [--cancel]` | restart the daemon process (new code + settings). Both are graceful: the command returns at once, running turns finish first (`restart.drainTimeoutSec`, default 120 s), new messages wait and are replayed, and the asking session and any session whose turn was cut off get a `[uniqlaw]` notice when it is back. Agents in the operator's chat can use the `daemon_restart` tool (only in a turn the operator started; it is in the `config` tool group). If the new process doesn't come up, the old one keeps running on its current code. Under a systemd service it exits 75 for the supervisor instead (needs `Restart=on-failure`); `UNIQLAW_RESTART_MODE=exit\|spawn` forces it |
| `uniqlaw status` / `logs [--lines N]` / `ls` | daemon + sessions / log tail / all instances on this machine |
| `uniqlaw send <target> <text>` | post text to a chat, e.g. `telegram:<chatId>` |
| `uniqlaw trigger <target> <prompt>` | make a session answer its own chat |
| `uniqlaw pairing [list]` / `pairing approve <code>` / `deny <code>` / `revoke <platform> <userId>` | DM pairing: open requests, approve or deny a code, remove a paired user |
| `uniqlaw workers` / `worker start <name> --profile P [--cwd DIR] [--computer C] [task]` / `worker stop <name> [--forget]` | list / start / stop worker sessions (`--computer`: on a paired computer) |
| `uniqlaw node pair <main-url>` / `node status` / `node unpair` | on another computer: make this instance a node of a main daemon |
| `uniqlaw node disconnect` / `connect` / `kill` / `approvals` / `answer <id> <allow\|deny\|n>` | on that computer: stop the main agent acting here (workers keep running), let it back, stop everything; answer its workers' approvals locally |
| `uniqlaw computers [list]` / `computers approve <code>` / `deny <code>` / `revoke <id>` | on the main daemon: paired computers, their workers and pairing requests |
| `uniqlaw attach <worker\|session>` / `release <…>` | take a session over in this terminal / end a takeover that didn't hand back |
| `uniqlaw mcp-shim` | stdio⇄HTTP bridge to the MCP gateway (used by providers that only accept file-configured MCP) |

All commands take `--project DIR` (default: current directory). The daemon's HTTP API keeps v2's `POST /api/send` and `/api/trigger`.

## Configuration in one glance

```jsonc
// .uniqlaw/settings.json
{
  "profiles": {
    "main":   { "provider": "claude-tmux", "model": "sonnet", "fallback": ["coder"] },
    "coder":  { "provider": "codex" },
    "vertex": { "provider": "pi", "model": "google-vertex/gemini-3.1-pro-preview", "credential": "gcp" },
    "dreamer": { "provider": "claude-sdk", "model": "haiku", "permissions": { "level": "locked" } },
    "browser": { "provider": "claude-tmux", "env": { "OPENCLI_CDP_ENDPOINT": "http://127.0.0.1:9333" } }
  },
  "credentials": { "gcp": { "kind": "gcp", "project": "my-proj", "location": "us-central1" } },
  // Environment for this instance's agents (agents never inherit the daemon's env). Plain text or a secret
  // reference, resolved when a session opens; profiles.<name>.env overrides per profile.
  "env": {
    "OPENCLI_CDP_ENDPOINT": "http://127.0.0.1:9222",
    "OP_SERVICE_ACCOUNT_TOKEN": { "file": "~/.secrets/op-claw-a" },
    "BWS_ACCESS_TOKEN": { "command": "pass show bws/claw-a" }
  },
  "bindings": { "default": "main", "channels": { "discord:1234": "coder" } },
  "queue": { "mode": "steer" },
  "groups": { "mode": "mention", "historyLimit": 30, "channels": { "discord:1234": { "mode": "always", "ignoreOtherMentions": true },
    "discord:5678": { "allowFrom": ["discord:111222333"], "others": "context" } } },
  "channels": {
    "defaults": { "tools": ["chat", "memory"] },
    "telegram:123456789": { "tools": "*" },
    "discord:5678": { "tools": ["chat", "memory", "web", "files.read"], "toolStatus": "on" }
  },
  // Tool-status message ("🛠️ Bash · ls", "🖥️ Desktop · screenshot ×12"): one per turn, edited in place, deleted when the turn ends.
  // "auto" (default): only for turns a human message started, and not in group chats. Per chat: channels.<key>.toolStatus.
  "output": { "toolStatus": "auto" },
  "workers": { "roots": ["~/Projects"], "profiles": ["main", "coder"] },
  "plugins": {
    "telegram": { "token": { "env": "TELEGRAM_BOT_TOKEN" }, "allowedUserIds": ["123456789"] },
    "heartbeat": { "interval": 60, "profile": "cheap", "replyTo": "telegram:123456789", "excludeWindows": [{ "start": "23:00", "end": "07:00" }] },
    "dreaming": { "schedule": "0 3 * * *", "profile": "dreamer" },
    "a2a": { "serve": true, "card": { "description": "My assistant" } }
  }
}
```

## Docs

- [`docs/INSTALL.md`](docs/INSTALL.md) — per-provider auth and per-platform bot setup
- [`docs/MIGRATE.md`](docs/MIGRATE.md) — ClaudeClaw v2 → UniQlaw, written for an agent to follow
- [`docs/architecture.md`](docs/architecture.md) — design, capability matrix, decisions, milestone status
- [`docs/spikes/M0-results.md`](docs/spikes/M0-results.md) — provider spike findings (historical)

## Repository layout

`packages/core` (contracts, runtime, bus, MCP gateway), `daemon`, `cli`, `credentials`, `scheduler`, `transcriber`, `testkit`, `claude-common`, `provider-*`, `platform-*`, `transport-a2a`, `console` (web console), `desktop` (node desktop app). `apps/mobile` is the phone app (Expo / React Native), with its own `bun install`, outside the workspaces. Bun workspaces; `bun test` inside a package, `bun run typecheck` at the root. Real-provider contract tests are gated behind `UNIQLAW_E2E=1`; the real whisper.cpp test runs when `UNIQLAW_WHISPER_MODEL` points at a ggml model. The desktop app's window test runs only through `packages/desktop/scripts/gui-test.sh` (a private Xvfb, software Vulkan and a private D-Bus session, never your desktop).

## Known gaps

- Telegram, Discord, Slack and LINE are tested against local fakes of their APIs (the end-to-end tests use real agents with a fake Telegram). The Slack messages, streams and agent-mode calls were also checked once against a real Slack sandbox (findings in `docs/architecture.md` §19); the others have not been run against the real service yet.
- `agy` and `pi` with real models, and ACP agents other than `opencode acp`, have had little live testing.
- Terminal takeover (`uniqlaw attach`) of a `codex` worker is tested with fakes only; other providers besides `claude-tmux`, `claude-sdk` and `codex` support chat `/attach` only.

Reports and fixes are welcome.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md), please report privately.

## License

[MIT](LICENSE). Some generated and vendored files carry their own licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
