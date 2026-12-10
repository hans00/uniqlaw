---
description: Set up UniQlaw in the current project (interactive wizard → .uniqlaw/settings.json)
---

1. Run `pwd` and `echo "$HOME"`. If they are equal, STOP and ask the user to `cd` into a project directory first.
2. Make sure dependencies are installed once: `(cd ${CLAUDE_PLUGIN_ROOT} && bun install)`.
3. The wizard is interactive, so do not run it blindly. Ask the user (in chat) for:
   - provider for the main profile (claude-tmux, claude-sdk, codex, opencode, agy, pi) and model,
   - credential: provider login (default) or an API key / AWS / GCP / Azure — **only ever as a reference**: an env var name, `file:/path` or `cmd:<command>`. Never ask the user to paste a secret.
   - which chat platforms to connect, the env var holding each bot token, and the allowed user ids (an empty list means the bot ignores everyone),
   - for Slack: the app's name and a short description (`--slack-app-name`, `--slack-app-description`; default name UniQlaw), and agent mode or not (default yes: each thread in the app's Messages tab is a session, with streamed replies, task cards and a stop button; say no only if they want a plain bot),
   - web dashboard on/off, heartbeat on/off.
4. Then run the non-interactive form, e.g.:
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/packages/cli/src/main.ts init --yes --project "$PWD" --provider claude-tmux --model sonnet --telegram-users 123456789 --telegram-token TELEGRAM_BOT_TOKEN
   ```
   Other flags: `--credential <login|anthropic-api-key|openai-api-key|gemini-api-key|openai-compatible|aws|gcp|azure>`, `--key <ENV|file:…|cmd:…>`, `--base-url`, `--region`, `--aws-profile`, `--gcp-project`, `--location`, `--service-account`, `--endpoint`, `--deployment`, `--discord-token`, `--slack-bot-token --slack-app-token`, `--slack-no-agent`, `--line-channel-access-token --line-channel-secret`, `--<platform>-users`, `--no-web`, `--heartbeat`, `--force`.
   For Slack, init also writes `.uniqlaw/slack-manifest.json` and prints a link that opens Slack's "create an app" with that manifest filled in. Give the user that link and walk them through it: create the app, install it to the workspace, copy the bot token (`xoxb-…`, OAuth & Permissions) and make an app-level token with `connections:write` (`xapp-…`, Basic Information → App-Level Tokens), and put both where the references point (the env vars or files they named; never into chat). No "Create New App" button (Developer Program sandboxes): follow the Slack CLI path in `${CLAUDE_PLUGIN_ROOT}/docs/INSTALL.md`. For an app that already exists, `uniqlaw slack-manifest` writes the manifest to paste under App Manifest (then reinstall).
5. If the project has a ClaudeClaw v2 config (`.claude/claudeclaw/settings.json`), suggest `/uniqlaw:migrate` instead.
6. Finish with `/uniqlaw:doctor` (for Slack it checks both tokens against Slack and names any scope the app lacks), then `/uniqlaw:start`.
