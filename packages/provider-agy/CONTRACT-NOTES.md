# provider-agy notes (M3)

Antigravity CLI 1.4.12, official headless mode: `agy --input-format stream-json --output-format stream-json -p=`.
No core changes needed.

## Design

- **One process per session**, spawned eagerly in `open()`: agy prints `init` (conversation id) before any input, so `session` is emitted immediately. `providerSessionId` = conversation id; resume = `--conversation <id>`.
- **Interrupt** = `SIGINT` → agy reports `result{finished_reason:"interrupted"}` and exits → the dying process is dropped at once and the next `send()` respawns with `--conversation` (writing into the dying process was a real race, fixed).
- **Model switch** = `"spawn"`: `setModel()` emits `model`, then restarts the process with `--model` + `--conversation` (after the turn if one is running). History is kept (e2e).
- **steer = false**: a second stdin line is queued as its own turn; core uses its own queue.
- **System prompt**: agy has no system-prompt flag. Fragments are prefixed to the first turn of a NEW conversation inside `<system-instructions>`; resumed conversations already carry them.

## Permission rules (`capabilities.liveRules`, docs §10.5, checked on agy 1.5.30 headless, 2026-12-13)

`control_request` on stdin is "not supported yet", so agy cannot ask an operator. The rule table (`profile.permissions.rules`) is applied by the PreToolUse hook (`hookDecision`, `src/policy-hook.ts`), which every session now gets; `--settings` carries only deny rules (whole tools off, compiled paths) plus `mcp(uniqlaw/*)` allow; `level: locked` → `--mode plan`, other levels name no mode (agy's docs: headless that is its `auto` mode where the terminal sandbox works, else its default mode; docs §10.5 "Levels and native modes"), and `profile.options.mode` (`plan` · `accept-edits` · `auto`) is passed as is. `--dangerously-skip-permissions` is never passed (it turns the terminal sandbox off).

Hook decisions as agy 1.5.30 treats them (checked headless): `deny` → tool error, the turn goes on; `auto_approve` → runs without asking, still under `--settings` deny rules (they win) and in the terminal sandbox, and agy remembers the approval for similar calls of the conversation (`touch a` approved → `touch b` ran under a later `allow`); `allow` → agy's normal checks (a call that needs a prompt is auto-denied and **ends the turn**); `ask` → let the command run in one try (unreliable); `force_ask` → auto-denied, ends the turn. Mapping (last match wins; for a call that is several requests, the strictest): table `deny` → `deny`; `allow` (`allow *` included) → `auto_approve`; `default` / no match (no operator or judge reachable) → reads, web search, reading a running command's output and UniQlaw's own tools → `allow` (agy's checks), everything else → `deny` with a note (also stops agy's remembered approvals from widening an `allow` rule). So a `default` rule after `allow *` refuses a write or a command, and a `default` exception under a Read / Edit deny reopens reads only: a write there needs an `allow` exception. Any hook error answers `deny`; if bun itself can't run, agy fails open and the deny rules remain.

`BypassSandbox: true` on `run_command` is refused when the table has its own Read / Edit deny rules or there are compiled path rules (`sandboxOnly`): sandboxed commands get the compiled `read_file` deny rules (`cat secret/creds.txt` → Permission denied, checked), an unsandboxed one would not. The moderate preset alone doesn't take it away.

e2e (`agy.e2e.test.ts`, gemini-4-hydrogen-low): `allow Bash(touch <file>)` runs while another `touch` (no rule) is refused; under `allow *`, `deny Bash(rm *)` + `default Bash(touch <f>)` refused with the turn going on, an unmatched command runs; `Read(secret/**)` deny with a `default` exception: file tools refused / allowed, sandboxed `cat` denied, `BypassSandbox` refused by the hook.

## Tool policy (`capabilities.toolPolicy`, checked on agy 1.5.25, headless runs, 2026-12-13; hook part superseded by the section above)

`SessionSpec.toolPolicy` is enforced in two layers (`toolPolicyArgs`, `hookDecision`):
- **`--settings` rules.** Denied groups → deny rules: bash `command(*)`, files.write `write_file(*)` (also covers `edit_file`), files.read `read_file(*)`, web `read_url(*)`; `execute_url(*)` unless web and bash are both granted; always `read_file(<cwd>/.uniqlaw)` + `read_file(.uniqlaw/)`. Verified: deny beats allow (an `mcp(*)` deny also blocks `mcp(uniqlaw/*)`, so foreign servers cannot be denied by wildcard), deny rules hold under `--dangerously-skip-permissions` and inside subagents, file rules match a directory (relative to a workspace root, or absolute) but **not** `dir/**`. Allow rules for MCP servers other than `uniqlaw` are dropped, and `--dangerously-skip-permissions` is never passed under a policy (it would approve MCP servers we cannot name); an auto-allow profile gets allow rules for its granted groups instead.
- **PreToolUse hook** in the session workspace (`.agents/hooks.json` → `bun src/policy-hook.ts <policy.json>`), for tools no rule kind covers: `search_web`, subagents (`invoke_subagent`, `define_subagent`, `swarm`, `run_workflow`, `send_message`, `generate_image`), `schedule`, `ask_question`, browser tools (web + bash), MCP tools of servers other than `uniqlaw`, and `.uniqlaw` paths of read tools. Unknown tools: denied in allow mode, allowed in deny mode. Verified: a workspace added with `--add-dir` loads hooks, the hook runs for subagents too, `{"decision":"deny"}` gives a tool error and the turn goes on, `{"decision":"allow"}` keeps the permission rules. agy fails open on hook errors; the rules still cover commands, writes, `.uniqlaw` reads and (by having no allow rule) foreign MCP then.

Not covered: `search_web` cannot be denied by a rule (only the hook); with bash granted, commands can still reach the network or read `.uniqlaw` (as with Claude Code's Bash). An action that has no rule and would need a prompt is auto-denied and **ends the headless turn** ("no output produced"), which is why the hook denies foreign MCP calls first. Headless agy 1.5.25 offered the model no URL-fetch or browser tool here, so `read_url` / `execute_url` rules were not exercised.

## Path rules (`capabilities.pathRules: "tools"`, checked on agy 1.5.30, headless, 2026-12-13)

`SessionSpec.pathRules` (docs §20.7) is enforced in the same two layers (`withPathRules`, `hookDecision`):
- **`--settings` deny rules** from the compiled list: `none` → `read_file(<abs>)` + `write_file(<abs>)`, `read` → `write_file(<abs>)`. Verified: an absolute **file** path works as well as a directory (`read_file(/p/private.txt)` → "Permission denied … Matches user-configured deny rule"; `read_file(/p/secret)` blocks `secret/creds.txt`; `write_file(/p/secret)` blocks creating `secret/new.txt`).
- **PreToolUse hook**, now also written when a session has path rules but no tool policy (`uniqlaw-tool-policy.json` = `{cwd, pathRules?, policy?}`): every path argument (`pathArgs`: `Path`, `Cwd`, …) is checked with `pathAccess` against the rules themselves, so exceptions and files created later hold. Write tools (`files.write` group: write_file, edit_file, write_to_file, replace_file_content, multi_replace_file_content, sed_file, notebook_edit) need write access. Path rules are checked before the tool policy. The hook runs before agy's own rule check (it saw the `read_file` of a denied file). Sessions with neither keep no hook files (stale ones removed).
- e2e (`agy.e2e.test.ts`, gemini-4-hydrogen-low): reads in a `none` dir (existing and not-yet-existing file) and a write into a `read` dir are refused by the hook; a read in the `read` dir and a write elsewhere work.

**Model-facing tools.** Headless 1.5.30 gives the model `read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, subagent tools, `schedule`, `ask_question` (gemini-4-hydrogen/neon, claude-sonnet-5-5; a `research` subagent gets `read_file` + `run_command`). The init `tools` list (grep_search, find_by_name, list_dir, view_file, …) is not what the model can call. So there is no grep/list tool whose results could leak a `none` path; searches go through `run_command`. If one appears, a `PostToolUse` hook receives `result` (string) and may return `overwriteResult` (changelog) to drop lines.

**Commands.** In the default mode, commands ran in agy's terminal sandbox, which applied the `read_file` deny rules: `cat private.txt` → Permission denied, `secret/` appeared empty, `grep -rn` skipped both. But the model may pass `BypassSandbox: true`, and with `command(*)` allowed that ran unsandboxed and read the secret; under `--dangerously-skip-permissions` there is no sandbox at all. So bash still gets around path rules (as on the other providers but codex).

## MCP (bus tools)

agy loads MCP servers from `~/.gemini/config/mcp_config.json`, plugins, or a workspace `.agents/mcp_config.json`. Verified: **workspace dirs added with `--add-dir` count** (control run without it: server absent). So each session gets `<stateDir>/agy-workspaces/<instance>/<session>/.agents/mcp_config.json` → `uniqlaw mcp-shim` (stdio), added via `--add-dir`; agy still runs in the user's project cwd and **the project is never written to**. The dir is removed on `close()`. Identity: the shim reads `UNIQLAW_MCP_URL` / `UNIQLAW_TOKEN` from the env agy passes down → S6 and S6b (cross-session isolation) pass.
Side effect (agy, not us): tool schemas are cached under `~/.gemini/antigravity-cli/mcp/<server>/`.

`shimCommand` defaults to `[bun, <monorepo>/packages/cli/src/main.ts, "mcp-shim"]`; set it in the plugin config for other layouts.

## Credentials

- `gemini-api-key` → `GEMINI_API_KEY` (documented in agy's changelog; not tested here — no key on this machine).
- `gcp` → `AGY_ADC_AUTH=1` + `GOOGLE_CLOUD_PROJECT/LOCATION` + `GOOGLE_APPLICATION_CREDENTIALS`. agy's documented ADC sign-in is `AGY_ADC_AUTH` (Business / GCP project), **not** `GOOGLE_GENAI_USE_VERTEXAI`. The exact value agy expects is undocumented; **untested**.
- `provider-login` → `HOME=<home>`. **Finding: HOME does not isolate the account.** With an empty `HOME` agy still signed in (token is in the user keyring); a separate HOME only isolates config, MCP cache and conversations. No dedicated config-dir env exists (`ANTIGRAVITY_EXECUTABLE_DATA_DIR` is a plugin-sidecar data var; `--app_data_dir` is internal). Plugin option `isolateHome: true` gives each instance its own HOME under `stateDir/agy-home/<instance>`.
- Errors: stderr `AGY_ERROR: {…}` (exit 3) → `turn_end.error` `rate_limit` / `usage_limit` / `auth`.

## `--remote-control`

A session-scoped tunnel so the user can follow/control the terminal session from another device (Remote Control web/mobile UI); not supported with ADC. It is not a local programmatic API and offers no permission callback for a daemon → not usable for UniQlaw approvals.

## Contract results (real agy, gemini-3.8-flash-low)

S1, S1b, S3, S5, S6, S6b pass for real. S2, S4, S7 return early by capability (no callback / no steer / spawn switch) — replaced by `agy.e2e.test.ts`: pre-allowed command runs + non-allowed command auto-denied and surfaced; `setModel` respawn keeps history. Both pass.

## Credential mapping — conformance with agy 1.4.12's own documentation (2026-11-02)

Verified against agy's bundled changelog (`~/.gemini/antigravity-cli/cache/CHANGELOG.md`) and the help/error text embedded in the binary. No real login was attempted and Google was never called.

**Gemini API key** (`gemini-api-key` → `GEMINI_API_KEY`)
- Changelog: "connect with a `GEMINI_API_KEY`"; "`GEMINI_API_KEY` sessions …"; the binary contains `AUTH_MODE_GEMINI_API_KEY`.
- Binary: "Warning: Both GOOGLE_API_KEY and GEMINI_API_KEY are set. Using GOOGLE_API_KEY." → the adapter never passes `GOOGLE_API_KEY`, and strips it (plus `AGY_ADC_AUTH`) in API-key mode.

**ADC / Vertex ("Agent Platform")** (`gcp` → `AGY_ADC_AUTH=1`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_APPLICATION_CREDENTIALS`)
- Changelog: "Added sign-in with Application Default Credentials so you can use Agent Platform." / "sign in with Application Default Credentials (`AGY_ADC_AUTH`)".
- Binary: "To log out, please run `unset AGY_ADC_AUTH` in your terminal and restart the CLI." → presence turns ADC sign-in on (we set `1`).
- Binary: "A project and location from %s and %s or from settings.json gcp.project and gcp.location (with Application Default Credentials) must be set for Agent Platform authentication." The binary's only standalone project/location env constants are `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` (no `GOOGLE_CLOUD_REGION`).
- Binary sign-in help: "1. Run: gcloud auth application-default login" / "2. Or check GOOGLE_APPLICATION_CREDENTIALS env var." / "3. Or unset AGY_ADC_AUTH env var to use other sign in methods."
- `GOOGLE_GENAI_USE_VERTEXAI` is **not** part of agy's documented flow and is no longer set.
- The isolated `HOME` would hide `~/.config/gcloud/application_default_credentials.json`, so when no file is configured the adapter sets `GOOGLE_APPLICATION_CREDENTIALS` to the user's real default ADC path (the path only; the file is never read).
- Service-account impersonation isn't documented for agy → `gcp.impersonate` is rejected with guidance (use an impersonated ADC file).

**Not verifiable without a real credential:** that agy accepts `AGY_ADC_AUTH=1` specifically (versus requiring other values), the end-to-end ADC token flow, and Gemini API key sessions.
