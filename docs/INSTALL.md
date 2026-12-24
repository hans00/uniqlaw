# Installing UniQlaw

## 1. Base

```bash
curl -fsSL https://bun.sh/install | bash        # Bun ≥ 1.3
git clone https://github.com/hans00/uniqlaw.git ~/Projects/uniqlaw && cd ~/Projects/uniqlaw
bun install && bun link                          # `uniqlaw` on PATH
cd ~/my-agent-project && uniqlaw init && uniqlaw doctor
```

Secrets are always **references** in `settings.json`: `{"env": "VAR"}`, `{"file": "~/.secrets/x"}` or `{"command": "pass show x"}` (works with 1Password / pass / vault CLIs). `uniqlaw init` refuses pasted secrets; `uniqlaw doctor` checks that every reference resolves without printing values.

Agents don't inherit the daemon's environment. To give them variables (a browser endpoint, a 1Password service account, a Bitwarden machine account…), use `env` (every profile) or `profiles.<name>.env` (that profile; wins on the same key). Values are plain text or the same secret references, so two instances on one machine can use different accounts:

```jsonc
"env": { "OPENCLI_CDP_ENDPOINT": "http://127.0.0.1:9222", "OP_SERVICE_ACCOUNT_TOKEN": { "file": "~/.secrets/op-claw-a" } },
"profiles": { "main": { "provider": "claude-tmux", "env": { "BWS_ACCESS_TOKEN": { "command": "pass show bws/claw-a" } } } }
```

Provider child processes only get a minimal environment plus their own profile's credential — not the daemon's full environment.

## 2. Providers

Change a profile's provider, model or credential later with `uniqlaw provider set [PROFILE]` (interactive; or flags as for `init --yes`, e.g. `uniqlaw provider set main --provider pi --credential codex-login --model gpt-5.6-sol`); `uniqlaw provider` lists the profiles. Then `uniqlaw reload`.

Pick one or more; each profile names a `provider` and optionally a `credential` (see `credentials` in settings). Without a credential the provider's own CLI login is used.

### claude-tmux / claude-sdk (Claude Code)
- Needs `claude` on PATH; `claude-tmux` also needs `tmux`.
- Auth: your Claude Code login (`claude` → `/login`), or a credential: `anthropic-api-key`, `aws` (Bedrock), `gcp` (Vertex AI), `azure` (AI Foundry), or `provider-login` with a `home` (separate `CLAUDE_CONFIG_DIR`, e.g. a second account per instance). Which auth you use, and whether it fits the service's terms, is up to you.
- UniQlaw always pins the permission mode (`default`; permissions.json rules answer through a hook) and disables Claude's native `SendMessage` / `ListAgents`.
- Your user-level `~/.claude/settings.json` is loaded by default; its allow rules auto-approve tools before UniQlaw asks. Set profile option `userSettings: false` (claude-sdk) to drop user settings.
- Each new working directory triggers Claude's folder-trust prompt; claude-tmux accepts it automatically.

### codex
- Needs `codex` on PATH, logged in (`codex login`) — or a credential: `openai-api-key`, `openai-compatible`, `azure` (API key; Entra ID is rejected). API-key credentials use a dedicated model provider, so your ChatGPT login is untouched.
- UniQlaw disables Codex memories and agent messaging (`--disable`). Codex's built-in collaboration tools cannot be removed; they only see their own thread.
- Your global Codex MCP servers (`~/.codex/config.toml`) are loaded into UniQlaw threads.

### opencode
- Needs `opencode` on PATH; auth via `opencode auth login` or a credential.
- Each session runs its own `opencode serve` with config/data dirs under `.uniqlaw/`; your global opencode config is ignored unless profile option `userConfig: true`. Note: opencode still loads `~/.claude/skills` and `~/.agents/skills`.

### acp (any ACP agent)
- `plugins.acp.command` is the agent command (default `["opencode", "acp"]`). One process per session by default (`shareProcess: true` only for agents that pass the isolation test). Mid-turn steer is off unless `steer: "concurrent-prompt"` is set and the agent supports it.

### agy (Antigravity CLI)
- Needs `agy` on PATH and an `agy` login. **The login is kept in the system keyring, so every UniQlaw instance on the machine uses the same Google account** — `HOME` isolation (`isolateHome`) only separates config/history.
- No interactive approvals in headless mode: commands are pre-allowed from the profile's permission policy; anything else is auto-denied and reported in chat.
- `gemini-api-key` (`GEMINI_API_KEY`) and Vertex ADC (`AGY_ADC_AUTH`) are documented by agy but untested with UniQlaw.

### pi (LLM APIs with UniQlaw's own harness)
- Runs in-process; no CLI needed. Profile `model` is `"<provider>/<model>"`; credentials: `openai-api-key`, `anthropic-api-key`, `gemini-api-key`, `openai-compatible` (Ollama, vLLM, llama.cpp, OpenRouter…), `aws` (Bedrock), `gcp` (Vertex AI: ADC or service-account file), `azure` (Azure OpenAI).
- Codex's ChatGPT login (Plus/Pro): credential `{"kind": "provider-login", "provider": "codex"}` (optional `home`, default `$CODEX_HOME` or `~/.codex`) with a ChatGPT model id, e.g. `"model": "gpt-5.6-sol"`. pi reads the Codex CLI's `auth.json` and writes refreshed tokens back to it, so `codex` stays logged in. Needs Codex's file store (`cli_auth_credentials_store = "file"`, the default), not the keyring. The same credential works for a `codex` profile.
- Skills from `~/.agents/skills` load by default (`skills: false` to disable). Project `.pi/` resources are not loaded unless trusted.

## 3. Platforms

Every platform needs `allowedUserIds` (empty = nobody). `operatorUserIds` (default: the allowed users) receive approval prompts and system notices.

### Telegram
1. Create a bot with [@BotFather](https://t.me/BotFather), copy the token into an env var (e.g. `TELEGRAM_BOT_TOKEN`).
2. Find your numeric user id (e.g. message [@userinfobot](https://t.me/userinfobot)).
3. `"telegram": { "token": {"env": "TELEGRAM_BOT_TOKEN"}, "allowedUserIds": ["<id>"] }`. For groups, disable privacy mode in BotFather or mention the bot.

### Discord
1. Create an application + bot in the Developer Portal; enable the **Message Content** privileged intent.
2. Invite it with scopes `bot` and `applications.commands` (permissions: read/send messages, add reactions, read history).
3. `"discord": { "token": {"env": "DISCORD_BOT_TOKEN"}, "allowedUserIds": ["<your user id>"], "channels": { "<channelId>": { "enabled": true } } }`. Whether the bot answers every message or only when mentioned is set in the top-level `groups` settings (default: only when mentioned).

### Slack
`uniqlaw init` asks about Slack agent mode, writes the app's manifest to `.uniqlaw/slack-manifest.json` and prints a link that opens Slack's "create an app" with it filled in; `uniqlaw slack-manifest` does the same for an existing project (paste it under App Manifest for an app that already exists, then reinstall). Name and describe the app with `--name`, `--description`, `--long-description`, `--color`, `--bot-name` and `--agent-description` (`init`: `--slack-app-name`, `--slack-app-description`, or its questions); values given once, or edited in the file, are kept the next time it is written. `uniqlaw doctor` checks both tokens against Slack and names any scope the app lacks.

1. Create the app from this manifest (what `uniqlaw slack-manifest` writes). In App Settings (api.slack.com/apps): **Create New App → From a manifest**. If your account has no such button (Developer Program sandboxes may not), let the Slack CLI create it: in an empty folder put this `manifest.json`, a `.slack/hooks.json` of `{ "hooks": { "get-hooks": "npx -q --no-install -p @slack/cli-hooks slack-cli-get-hooks" } }`, and a `package.json` with `"main": "app.js"` and the dev dependency `@slack/cli-hooks` (`npm install`); then `slack login` and `slack run` in a terminal, pick **Create a new app**, and stop it once it has started (it passes the tokens to `app.js` as `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN`; `slack app settings` opens App Settings, where they are too). (On Linux, the CLI installer takes another name if the desktop app owns `slack`: `curl -fsSL https://downloads.slack-edge.com/slack-cli/install.sh | bash -s slack-cli`.)
   ```json
   {
     "_metadata": { "major_version": 1, "minor_version": 1 },
     "display_information": { "name": "UniQlaw" },
     "features": {
       "app_home": { "home_tab_enabled": false, "messages_tab_enabled": true, "messages_tab_read_only_enabled": false },
       "bot_user": { "display_name": "uniqlaw", "always_online": true },
       "agent_view": { "agent_description": "Your UniQlaw agent" }
     },
     "oauth_config": { "scopes": { "bot": ["assistant:write", "chat:write", "reactions:write", "app_mentions:read", "im:history", "im:read", "im:write",
       "channels:history", "channels:read", "groups:history", "groups:read", "files:read", "files:write", "users:read"] } },
     "settings": {
       "event_subscriptions": { "bot_events": ["message.im", "message.channels", "message.groups", "app_mention", "app_home_opened",
         "app_context_changed", "agent_session_stopped", "agent_session_title_changed"] },
       "interactivity": { "is_enabled": true },
       "org_deploy_enabled": true,
       "socket_mode_enabled": true
     }
   }
   ```
   Without agent mode, drop `agent_view`, `assistant:write` and the last four events. `org_deploy_enabled` is needed to install on an Enterprise org, which includes Developer Program sandboxes (otherwise `app_not_org_ready`); it does no harm elsewhere.
2. Install the app. Copy the bot token (`xoxb-…`, OAuth & Permissions) and create an app-level token with `connections:write` (`xapp-…`, Basic Information → App-Level Tokens).
3. `"slack": { "botToken": {"env": "SLACK_BOT_TOKEN"}, "appToken": {"env": "SLACK_APP_TOKEN"}, "allowedUserIds": ["U…"] }`. Add `"agent": { "enabled": true }` for agent mode: each thread in the app's Messages tab is its own session, with a status, a title (from the first message unless the user renames it), suggested prompts (`agent.suggestedPrompts`, up to 4 `{ "title", "message" }`) and a stop button; replies stream natively. Options: `agent.feedback: true` puts 👍 / 👎 under each turn's reply (recorded in the transcript); `agent.tasks` shows tool calls as `"timeline"` (default), `"plan"`, `"status"` (only the session's loading text, no message) or `"off"` (the plain status message); `agent.streaming: "edit"` turns native streaming off; `agent.channels: true` makes threads of `thread-per-message` channels agent sessions too (leave it off when another bot, such as a second UniQlaw, reads the channel). At start the adapter warns about scopes the token lacks.

### LINE
1. Create a Messaging API channel; issue a channel access token; note the channel secret.
2. LINE needs a public HTTPS webhook: put a reverse proxy / tunnel in front of `webhookPort` + `webhookPath` (default `/line/webhook`) and set that URL in the LINE console.
3. `"line": { "channelAccessToken": {"env": "LINE_CHANNEL_ACCESS_TOKEN"}, "channelSecret": {"env": "LINE_CHANNEL_SECRET"}, "webhookPort": 8787, "allowedUserIds": ["U…"] }`.

## 4. Optional pieces

- **Web console / HTTP API**: on by default at `127.0.0.1` (port auto-assigned; `uniqlaw console open` prints the URL). A browser pairs once: it shows a code, and you approve it with `uniqlaw console approve <code>`, `/pair approve <code>` in an operator chat, or from an already paired console (`uniqlaw console list|revoke|rename` manage devices). The CLI and local scripts keep working without a token (`web.localTrust`, never for browsers). Behind a reverse proxy, the caller is the address the proxy reports in `X-Forwarded-For` / `Forwarded` / `X-Real-IP`, believed only from `web.trustedProxies` (default `["loopback"]`; addresses or CIDRs): a proxy on this machine must send one of them, or everyone it forwards counts as local. `web.token` is an optional admin secret; once set, every caller needs it or a device token. On a non-loopback host, put TLS in front of it. This console shows its own instance only.
- **Hub** (one place for every instance): `uniqlaw hub` serves a console at `http://127.0.0.1:4180` (`--port`, `--host`, `--public-url`, `--trusted-proxies`) that manages every instance on this machine, found on their own, and remote ones you pair by URL on its Instances page. It has its own sign-in: a browser shows a code, approve it with `uniqlaw hub approve <code>` (`uniqlaw hub devices|deny|revoke`; the CLI reads its token from the hub's `runtime.json`, which only you can read). `--a2a` also makes it the A2A address of those instances (see A2A below).
- **Phone app** (Android 7+): `cd apps/mobile && sh scripts/apk.sh` builds `dist/uniqlaw.apk` (JDK 17+ and the Android SDK, `ANDROID_HOME`); install it with `adb install`. The build is signed with the development key; sign it with your own before giving it to others.
  - *Reach the server*: the phone needs an address of the daemon or the hub. Best is https through something you already have (a reverse proxy, `tailscale serve`), with `web.host` left on loopback. Inside a VPN, `web.host` / `uniqlaw hub --host` on the VPN address works too; the app warns when an address is not encrypted.
  - *Pair*: enter the address, then approve the code it shows (`uniqlaw console approve <code>`, `uniqlaw hub approve <code>`, `/pair approve <code>`, or Devices in the console). A paired phone can do what the console can. Remove a lost one with `uniqlaw console revoke <id>` (or `uniqlaw hub revoke <id>`).
  - *Notifications* need nothing set up: the app keeps its own connection, shown as a small permanent notification. Let it ignore battery optimization (the app's settings ask) or Android cuts the connection while the phone sleeps.
  - *Push instead* (saves the connection; needs Google Play services and your own Firebase project): add an Android app with the package `me.hans00.uniqlaw` to the project, download its `google-services.json` and a service account key, and set `"web": { "push": { "fcm": { "serviceAccount": { "file": "~/.secrets/firebase-key.json" }, "googleServices": { "file": "~/.secrets/google-services.json" } } } }`. A push only says which instance has something; the phone fetches the text from your server.
- **A2A**: `"a2a": { "serve": true, "card": { "name": "…", "description": "…" }, "remotes": { "research": { "url": "https://…", "bearer": {"env": "…"} } } }`. The instance is one A2A agent (card at `/.well-known/agent-card.json`); every inbound conversation is a channel `a2a:<caller>:<contextId>` whose profile is chosen like a chat's: `bindings.channels["a2a"]` for all of them, `bindings.channels["a2a:<token name>"]` for one caller, else `bindings.default`; the operator switches one with `uniqlaw profile <channelKey> <name>`. Callers never pick a profile. On a non-loopback host callers without a key are refused unless you set `auth.bearerTokens` (`{ "name": "alice", "token": {"env": "…"} }`; the name is the caller). A remote caller's conversation works like a chat (the project directory, the profile's permissions and approvals) with a read-only default: web and file reads, no MCP servers but UniQlaw's. UniQlaw adds no rule for `.uniqlaw` (your settings, logs and conversations live there): to keep a caller out, add a `Read(.uniqlaw/**)` deny rule scoped to `"kinds": ["a2a"]` in permissions.json (below), and say what it may share in `a2a.prompt` / AGENTS.md / CLAUDE.md. Give a caller more with rules scoped by channel: `"a2a"` for everyone, `"a2a:anonymous"` for callers without a key, `"a2a:key.<fingerprint>"` for one agent (e.g. `{ "rule": "Bash", "action": "default", "scope": { "channels": ["a2a:key.<fingerprint>"] } }`), and raise the approval judge's bar for them with an override (`{ "scope": { "kinds": ["a2a"] }, "judge": { "allowAbove": 0.95 } }`). Their prompt is `a2a.prompt` / `promptFiles` (your IDENTITY/USER/SOUL files and memory are not used). Every provider but a generic ACP agent enforces the default; drop `"strict"` from a rule to let a provider that can't answer anyway, at your own risk. Without tokens on loopback, every local process without a key is the same `anonymous` caller. The old `expose` setting is refused at startup (`uniqlaw doctor --fix` converts it). The card's name and description are the agent's identity (`identity.name` / `identity.description` in settings, or IDENTITY.md); `a2a.card` overrides them. Agents find A2A agents by themselves and ask them as `a2a:<name>`, with nothing in settings: other instances on this machine, and agents on the LAN over mDNS (`"discovery": { "lan": true, "advertise": false }`; `advertise: true` announces this agent, which needs a non-loopback `host`). `a2a_connect` remembers one at a URL; `"deny": [...]` keeps agents out (hosts, URL prefixes, `"local"`, key fingerprints). Every instance signs its calls with its own key; a new caller is answered "not accepted" until you allow it (`/a2a allow <id>`, `uniqlaw a2a allow <id>`, or the console's Devices page; you are told when one asks). `"auth": { "signed": "open" }` accepts every signed caller; callers on this machine are accepted by default (`trustLocal`). Callers without a key follow `auth.unsigned`: `"open"`, `"reject"` or `"token"` (`bearerTokens`). Several instances on one machine can share one A2A address with `uniqlaw hub --a2a` (`/a2a/<name>/…` per instance, `--grpc-port` for gRPC; to callers not on this machine only instances that check their callers are served). `a2a.trustedProxies` works as `web.trustedProxies`.
- **Voice transcription**: by default a voice note reaches the agent as a file path and the agent handles it. To add a transcript to the message instead (for providers that can't take audio: Claude Code, pi), pick an engine:
  - Local whisper.cpp: `"transcription": { "engine": "whisper", "language": "auto" }` plus `"plugins": { "whisper": { "model": "models/ggml-large-v3-turbo-q5_0.bin" } }`. Download a ggml model from [huggingface.co/ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) (`ggml-base.bin` is small and fast; `large-v3-turbo` is much better for Chinese). Needs `ffmpeg` on PATH. `@fugood/whisper.node` is installed with UniQlaw (optional dependency, prebuilt for macOS/Linux/Windows); set `"variant": "cuda"` or `"vulkan"` for GPU builds.
  - An OpenAI-compatible API: `"transcription": { "engine": "transcribe-api" }` plus `"plugins": { "transcribe-api": { "key": { "env": "OPENAI_API_KEY" }, "model": "whisper-1" } }`. Set `baseUrl` for Groq (`https://api.groq.com/openai/v1`, model `whisper-large-v3`) or a local server.
  - `transcription.when: "always"` also transcribes for providers that accept audio (Codex); `maxSeconds` skips long clips. `uniqlaw doctor` checks ffmpeg, the model file and the native module.
- **DM pairing**: on by default. A stranger who DMs the bot gets a code; you approve it with `/pair approve <code>` from your own chat or `uniqlaw pairing approve <code>`. `"pairing": { "enabled": false }` turns it off.
- **Permissions** (`.uniqlaw/permissions.json`, written by `uniqlaw init`; `uniqlaw doctor` checks it): what agents may do, for every provider. `level` (`locked` / `strict` / `moderate` / `unrestricted`, a preset of rules), `judge`, `dirScope`, `timeoutSec`, and `rules`: an ordered list like Claude Code's permission rules, where the last match wins: `{ "rule": "Bash(rm *)", "action": "deny" }`. Tools are `Read`, `Edit`, `Bash`, `WebFetch(domain:…)`, `WebSearch`, `Agent`, `Mcp(server/tool)`, `UniQlaw(group)` and `*`; actions `allow`, `deny` and `default` (no decision, for exceptions: `deny Edit(.uniqlaw/**)` then `default Edit(.uniqlaw/settings.json)`). What no rule allows or denies and the agent asks about goes to the approval `judge` if you set one, then to you; `allow *` lets everything run unasked, `deny *` refuses everything (add exceptions after it). `scope` limits a rule to `channels` (key prefixes, as in `bindings`), `kinds` (`chat`, `a2a`, `cron`, `worker`) and `profiles`; `overrides` change the settings for a scope (`{ "scope": { "kinds": ["a2a"] }, "level": "strict" }`). A provider that can't enforce a rule opens with a warning, or is refused for a `strict` one. A shell (`Bash`) gets around `Read` / `Edit` rules except on codex (its sandbox). Profiles and settings no longer take `permissions`, `pathRules` or per-channel `tools` / `deny` / `approval`; they are refused at startup (`uniqlaw doctor` lists them, `uniqlaw doctor --fix` converts them). Details and a suggested set for `.uniqlaw`: docs/architecture.md §10.5.
- **Start at login (user service)**: `uniqlaw service install` runs the daemon as your own user's service: a systemd user unit (`~/.config/systemd/user/uniqlaw-<instance>.service`) on Linux, a LaunchAgent (`~/Library/LaunchAgents/dev.uniqlaw.<instance>.plist`) on macOS. It starts now, at every login and after a crash; `uniqlaw restart` hands the restart to it, `uniqlaw start` / `stop` go through it, and stopping it leaves claude-tmux's tmux sessions running so they are reattached. No root. Things to know:
  - The service doesn't get your shell's environment. `PATH` is taken from the shell you run `install` in (run it again after installing new tools elsewhere); secrets that settings read with `{"env": "VAR"}` go in `.uniqlaw/service.env` as `VAR=value` lines (it is sourced by `sh`; keep it `chmod 600`), or switch them to `{"file": …}` / `{"command": …}`.
  - Linux: a user unit runs only while you are logged in, unless lingering is on: `loginctl enable-linger $USER` (may need sudo) starts it at boot. Logs: `uniqlaw logs`, or `journalctl --user -u uniqlaw-<instance>`.
  - The unit runs this checkout's `bun` and CLI by absolute path: run `uniqlaw service install` again after moving either. `--dry-run` prints the file without installing; `uniqlaw service uninstall` stops and removes it.
- **Several instances on one machine**: just use separate project directories. Ports are auto-assigned, tmux sockets are per instance, and starting a second instance with the same bot token is refused. `uniqlaw ls` lists them.
