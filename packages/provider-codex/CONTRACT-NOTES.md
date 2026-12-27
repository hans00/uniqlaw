# provider-codex: notes and contract requests

Implements `AgentProvider` for `codex app-server` (codex-cli 0.166.0, stdio JSON-RPC). Protocol types are generated: `codex app-server generate-ts --experimental --out src/protocol`.

## Results

Real run with gpt-6-luna at effort low (`UNIQLAW_E2E=1`):
- **Contract suite:** S1, S2 (allow and deny), S3, S4 (true single-turn steer), S5, S6, S6b (two threads in one process, isolated MCP tokens) and S7 pass. S1b is skipped (see below).
- **`test/isolation.e2e.test.ts`:** passes.
- **Unit tests:** 6/6 pass.

## Design

- **Process model:**
  - Processes are pooled by (codexPath, args, env). One `codex app-server` process hosts one thread per UniQlaw session.
  - Sessions with different credentials get different processes.
  - An idle process is killed after `idleKillMs`.
- **Per-turn overrides are sticky in codex.** Every `turn/start` therefore re-sends model, effort, approvalPolicy, sandboxPolicy and cwd.
- **Permissions:**
  - `approvalPolicy`: `profile.options.approvalPolicy` if set; else `"never"` when the rules allow everything (`allowsAll`: the last whole `*` rule is `allow`); else by the level (docs §10.5 "Levels and native modes"): `"on-request"` at moderate / unrestricted with no judge, no `default` table rule and no remote caller (what the sandbox allows runs unasked; a command that asks to leave it, `sandbox_permissions: "require_escalated"`, is asked about: checked on 0.179, 2026-12-27), else `"untrusted"` (codex asks before what it doesn't consider safe; its docs call the value retired, the 0.179 app-server still takes it). `approvalsReviewer: "user"` is sent on thread start and every turn: with `approvals_reviewer = "auto_review"` in the user's config, codex's reviewer answered an escalation itself and the gate saw nothing (0.179). What codex asks, the core gate answers from the rule table (an `allow` rule approves; `default` / no match → the judge, then the operator).
  - Sandbox by level: locked → read-only, strict → workspace-write without network, moderate → workspace-write with network, unrestricted → danger-full-access.
  - **An approved command runs outside the sandbox** (checked on 0.174, 2026-12-13): with the legacy sandbox (moderate, no path rules) an approved `echo > $HOME/x; cat secret/token` wrote and read freely; with a tool-policy profile (bash + files.read, read-only project) an approved command wrote to the project, `/tmp` and `$HOME`, and an approved `apply_patch` wrote too. Only a profile with path-rule deny entries kept it sandboxed (read-only fs, `secret/` denied). The approval may come from the operator or from an allow rule. That is why `allow *` maps to `"never"`: nothing is asked, so nothing approved leaves the sandbox (tool-policy e2e: read-only shell and refused `apply_patch` hold under `allow *`). Under `"untrusted"` an operator's approval still escapes it (pre-existing).
- **Disabled features:** `memories`, `agent_message_board`, `wake_on_agent_messages` and `send_message_to_user_async` are turned off with `--disable` at process level, plus per-thread config. **Feature flags only take effect at process level.** The per-thread `config.features` values are ignored.
- **Credentials:**
  - `openai-api-key`, `openai-compatible` and `azure` (api-key only) become a dedicated `model_providers.uniqlaw` with its own `env_key`, so `~/.codex/auth.json` and the user's ChatGPT login are never touched. Azure with Entra ID auth is rejected.
  - `provider-login` sets `CODEX_HOME`. Other kinds throw an error.
  - None of these credential paths were exercised against a real key. Only the logged-in ChatGPT path was tested.
- **Env:** the adapter adds PATH, HOME, LANG, USER and TMPDIR from the daemon when `spec.env` lacks them, the same as claude-tmux.

## Permission rules (`capabilities.liveRules`, docs §10.5, checked on 0.174 with a fake Responses API, 2026-12-13)

codex 0.174 runs `PreToolUse` hooks from the thread config (`config.hooks.PreToolUse`, source `sessionFlags`), but skips them as "untrusted" until `config.hooks.state."<key>".trusted_hash` names their current hash. Only codex computes that hash, so `openThread` starts an ephemeral probe thread with the same hooks, reads key + hash from `hooks/list`, drops it, then starts the real thread with the trust state and checks (`hooks/list`) that the hook is trusted and enabled, else refuses the session. The hook command names a per-thread policy file (`<stateDir>/codex-hooks/*.json`, 0600). Cost: one extra `thread/start` per session (open ≈ 0.7 s with process start).

What the hook sees: every call codex executes (a subagent thread carries the hook too: `hooks/list` on the child shows it trusted and enabled): the shell (`tool_name: "Bash"`, `tool_input.command` as the model wrote it, nested code-mode `tools.exec_command` too), `apply_patch` (patch text; paths parsed), `view_image`, MCP tools (`mcp__<server>__<tool>`), `spawn_agent`, `list_mcp_resources`, `write_stdin`. Not hosted `web_search` (model side): a rule that denies `WebSearch` turns it off (a `default` rule leaves it on; no gate sees it). Only `permissionDecision: "deny"` (with a reason) is accepted; `allow` and `ask` are "unsupported". Exit 2 also denies; a crash, bad JSON or a timeout fails open (the sandbox and the approval flow remain).

Mapping (`codexHookDecision`): `deny` → deny; `allow` / `default` / no match → nothing (codex's approval flow, `"untrusted"`, whose requests the core gate answers from the table); under `"never"` (`allow *`) a `default` → deny with a note (nobody can be asked). Gaps: what codex considers safe runs without asking, and so does a command the user's own execpolicy rules allow, so a `default` rule on those reaches neither judge nor operator (only a `deny` rule stops them). On 0.174 `exec_command` runs `zsh -c '<cmd>'`, which codex asked about even for `cat readme.txt`.

e2e (`live-rules.e2e.test.ts`): `deny Bash(rm *)` refuses `rm` plain, compound and nested in code-mode `exec`, and after a `spawn_agent`; `Read(secret/**)` deny with an exception: the shell can't read the secret (sandbox), the exception reads, `view_image` refused by the hook; `default Bash(touch *)` / `default Bash(cat *)`: the hook leaves them alone and codex's requests reach the core gate (deny → not created, allow → created); under `allow *` codex asks nothing (`touch` runs) and a `default Bash(touch held*)` is refused by the hook.

## Contract requests

1. **S1b is Claude-specific.** It asks about tools named `ListAgents` and `SendMessage`. Codex 0.166 always exposes `collaboration.list_agents`, `send_message`, `spawn_agent` and related tools, so S1b fails literally. These tools cannot be disabled: `--disable multi_agent` / `multi_agent_v2` and `multiAgentMode` have no effect. `isolation.e2e.test.ts` shows that `list_agents` only sees the thread's own tree (`/root`) even with a sibling UniQlaw thread in the same process. That makes them session-internal, which architecture §8.1 allows. Proposal: let `runProviderContract` take a provider-supplied "native cross-session probe" in place of the hard-coded tool names.
2. **The user's global codex MCP servers** from `~/.codex/config.toml` (here `cua_repl`) are loaded into UniQlaw threads, the same as user MCP for Claude. If that is unwanted, use a profile with a `provider-login` credential pointing at a separate `CODEX_HOME`.
3. **`detach()` is not implemented.** Threads persist in CODEX_HOME, so after a daemon restart `open()` with `providerSessionId` calls `thread/resume`, which is cheap. Daemon shutdown therefore uses `close()`, which interrupts an active turn first.
