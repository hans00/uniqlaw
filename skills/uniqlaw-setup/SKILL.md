---
name: uniqlaw-setup
description: Set up or change a UniQlaw instance — connect a chat platform (Telegram, Discord, Slack, LINE), turn on Slack agent mode or its options, change the agent provider / model / credential, or fix what `uniqlaw doctor` reports. Use when asked to "connect Slack", "set up UniQlaw", "make the Slack bot an agent", "add a Discord bot", "why doesn't the bot answer", "switch the model", or to update a Slack app's manifest.
---

# Setting up UniQlaw

Config lives in `<project>/.uniqlaw/settings.json`. The full reference is `docs/INSTALL.md` in the UniQlaw checkout (in Claude Code: `${CLAUDE_PLUGIN_ROOT}/docs/INSTALL.md`); read its section for the platform before changing anything.

## Rules

- **Secrets are references only**: `{"env": "VAR"}`, `{"file": "/path"}` or `{"command": "…"}`. Never ask the user to paste a token into chat, and never write one into a file yourself; tell them where to put it (the env var or file the reference names).
- `allowedUserIds` decides who the bot answers; an empty list means nobody. Ask for the user ids.
- After a change: `uniqlaw doctor`, then `uniqlaw reload` (or `uniqlaw start` if it isn't running).
- A new project: `uniqlaw init` (interactive) or `uniqlaw init --yes …` (flags: `uniqlaw init --help`).

## Slack

1. **The app**: `uniqlaw slack-manifest` writes `.uniqlaw/slack-manifest.json` for the project's config and prints a link that opens Slack's "create an app" with it filled in. For an existing app, the user pastes the manifest under App Manifest and reinstalls. Ask what the app should be called: `--name`, `--description`, `--long-description`, `--color #rrggbb`, `--bot-name`, `--agent-description` (kept for later runs). No "Create New App" button (Developer Program sandboxes): the Slack CLI path in `docs/INSTALL.md`.
2. **Tokens**: bot token `xoxb-…` (OAuth & Permissions, after installing) → `plugins.slack.botToken`; app-level token `xapp-…` with `connections:write` (Basic Information → App-Level Tokens) → `plugins.slack.appToken`.
3. **Agent mode** (`plugins.slack.agent.enabled: true`, on when made by `uniqlaw init`): each thread in the app's Messages tab is a session, with streamed replies, task cards, a status, a title and a stop button. It needs the agent-mode manifest (`agent_view`, `assistant:write`, the `agent_session_*` events): after turning it on, run `uniqlaw slack-manifest` again and have the user update the app.
4. **Options** under `plugins.slack.agent`: `tasks` (`timeline` | `plan` | `status` | `off`: how tool calls show), `streaming` (`native` | `edit`), `feedback` (👍 / 👎 under replies), `channels` (threads of `thread-per-message` channels as sessions too; leave off when another bot reads the channel), `suggestedPrompts`, `titles`.
5. **Check**: `uniqlaw doctor` calls Slack with both tokens and names each scope the app lacks. Buttons and question forms need the manifest's interactivity, which doctor can't see: if clicks do nothing, update the app from `uniqlaw slack-manifest`.
