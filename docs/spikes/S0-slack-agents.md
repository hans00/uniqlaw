# S0: Slack agent mode against real Slack (2026-12-10)

Answers docs/architecture.md §19.7 for S1–S3. Run in a Slack Developer Program sandbox (an Enterprise org with one
workspace), app created by the Slack CLI 4.15.0 from `spikes/slack-s0/manifest.json`, Socket Mode. The scripts are in
`spikes/slack-s0/`: `app.js` (started by `slack-cli run`; saves the tokens to `~/.config/uniqlaw-s0/`, mode 600, and logs
every event to `events.jsonl` there), `probe.mjs` (the API checks below), `stop.mjs` (the stop-button check). The
rendering was checked by eye in the Slack desktop client.

## Setting up

- api.slack.com/apps showed no "Create New App" for this account. The documented path now is the Slack CLI
  (`slack login`, then `slack run` → "Create a new app"; the plugin `slackapi/slack-skills-plugin` only drives the
  CLI). The CLI needs a TTY. On Linux the installer takes an alias (`bash -s slack-cli`) when the desktop app already
  owns `slack`.
- The CLI only needs `.slack/hooks.json` (pointing at `@slack/cli-hooks`), `manifest.json` and `package.json` `main`.
  `slack run` passes the tokens to the app in `SLACK_BOT_TOKEN` (xoxb) and `SLACK_APP_TOKEN` (xapp).
- A sandbox is an Enterprise org: install fails with `app_not_org_ready` unless the manifest has
  `settings.org_deploy_enabled: true`. Events then carry `enterprise_id` and the workspace `team_id`; `auth.test`
  returns the org id as `team_id` (`is_enterprise_install: true`).

## Results

| Question (§19.7) | Result |
|---|---|
| 1. Does streamed `markdown_text` render pipe tables? | **Yes**, as a table, without a later edit. Streamed replies need no table blocks. |
| 2. Several `table` blocks in one message | Accepted, DM and channel; both render. |
| 2. `data_table` from a bot (`chat.postMessage`) | Accepted with `raw_text` cells (150 rows, `page_size` 20), DM and channel. `raw_number` cells as typed in `@slack/types` (`value`) are refused (`invalid_blocks`, "missing required field: text"). |
| 3. A pipe table in a `markdown` block vs. the table limit | Not tested. |
| 4. `app_mention` for an `agent_view` app without `code_channels` | **Received** (and `message.channels`). |
| 5. Top-level DM in agent view | `message.im` without `thread_ts`, both for typed text and a clicked suggested prompt. Replying with `thread_ts = ts` makes the thread the session: status, rename and stop all work on it. Matches the adapter's `thread_ts ?? ts` key. |
| 6. How a stream looks to another bot | Each start/append/stop shows up as `message_changed`; nothing marks it as still streaming. Not looked at further. |

Other checks:

- Table cells: `" "` is accepted and renders empty; `""` is refused (`must be more than 0 characters`). Column
  settings `{}` and `{align: "right"}` are accepted. Tables render correctly in DM and channel.
- `markdown` block: accepted in a DM and a channel.
- Streaming in a DM thread: `chat.startStream` → `appendStream` (text, then a pipe table) → `stopStream` with
  `session_status: "processing"` all ok. `appendStream` after stop: `message_not_in_streaming_state`. `chat.update` of a
  finished stream with `markdown` + `table` blocks: ok, and the edit is what shows.
- Streaming in a channel: `missing_recipient_team_id` without recipient fields; with `recipient_user_id` and
  `recipient_team_id` (the org id worked) ok, and it creates an agent session in the channel thread (the user could
  rename it: `agent_session_title_changed` came with the channel id).
- `agents.sessions.setStatus` (processing, active), `agents.sessions.rename`, `assistant.threads.setSuggestedPrompts`
  without `thread_ts`: all ok; the user saw the agent view, the title and the prompt.
- **Stop button**: `agent_session_stopped` arrives with `channel`, `user`, `thread_ts` and `streaming_message_ts`.
  But Slack keeps accepting `chat.appendStream` after the press: no `stopped_by_user` error came in the following
  minute, and the later `stopStream` and `chat.update` were ok. So the event is the only signal; the turn has to be
  interrupted from it (the adapter does this).
- `agent_session_title_changed`: `channel`, `thread_ts`, `user`, `title`, `team_id`, `enterprise_id`.
- `app_home_opened` comes with `tab: "messages"` each time the user opens the Messages tab.

## Follow-up checks (same day, for task cards and rollover)

`tasks.mjs` and `concurrent.mjs` in the same folder.

- **Task cards**: a stream started with `chunks: [task_update]` only (`task_display_mode` `timeline` or `plan`) works;
  a later `task_update` with the same `id` updates that card (`in_progress` → `complete` / `error`, with `output` or
  `details`). A `markdown_text` *chunk* can follow in the same stream, but the `markdown_text` *parameter* is then
  refused with `streaming_mode_mismatch`.
- **Two streams at once in one thread** (a task stream left open while text streams start, append and stop): all
  calls ok.
- **Deleting**: `chat.delete` of a finished stream is ok; of a stream still open it is refused with
  `cant_delete_message` (and `appendStream` to it still succeeds). So a stream must be stopped before it is deleted
  (the runtime and adapter always do).

## End-to-end run (UniQlaw itself, claude-sdk with Haiku, agent mode on)

The user tried tools + a table, a long answer, a stop press, and looked at the task cards and the 150-row
`data_table`: all looked right. The daemon log showed two bugs the screen hid, both fixed:

- **50 blocks after expansion.** Slack stores a `markdown` block as several blocks: each heading, thematic break and
  table is a block of its own, and everything between them (paragraphs, lists, code, quotes) is one `rich_text`
  (probed element by element). A message holds 50 of those: 25 `## heading` + paragraph pairs are accepted, 26 are
  refused (`invalid_blocks`; a long reply got `msg_blocks_too_long`), whatever the length in characters. The plain-text
  fallback hid it. Streams are not limited this way (about 81 blocks appended fine).
- **Rollover left a message behind**: after a rollover the runtime still pointed at the first stream message, so with
  a changed final text it deleted that one twice and left the second.

- **Another size limit, not predictable**: with the block count fixed, a 16k-character reply's first message (a
  9×6 table between ~45 blocks of prose, 10.8k characters) was still refused with `msg_blocks_too_long`. Neither part
  alone is refused; a 2×1 table in the same place is fine; 12,500 characters of plain prose + table, or two markdown
  blocks of 13,000 characters together, are fine too. So it is not characters, bytes or blocks alone (likely the
  number of elements after expansion, table cells included). The adapter now cuts such a message in two (between
  blocks, else between sections) and tries again, up to four levels; plain text is the last resort. Checked with the
  same reply: it went out as two messages (11 and 38 blocks).
- **Titles**: `agents.sessions.rename` right after a new top-level DM message fails with `not_authorized`; the same
  call works once the bot has set a status in the thread. The title now waits for the first successful `setStatus`
  (a second failure is logged).

## What changes

- S1: keep `" "` for empty cells. `data_table` can replace "first 99 rows + CSV" for tables up to 200 rows (cells
  must be `raw_text`).
- S3: no table blocks at stop; the final edit only runs when the text differs (already so). The stop button can't be
  seen through `appendStream`; the `agent_session_stopped` → `interrupt` path is what stops the turn.
- Channel threads could get native streaming and sessions (with recipient fields) later; not needed now.
- The manifest for org installs (sandboxes, Enterprise Grid) needs `org_deploy_enabled: true`.
