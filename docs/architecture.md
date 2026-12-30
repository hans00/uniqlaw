# UniQlaw Architecture Design (Draft v0.6)

> Goal: rebuild claudeclaw-v2 as a fully modular system. The underlying agent goes through a generic provider interface,
> cross-session communication is under our own control, and A2A is supported.
> Date: 2026-11-02 (v0.2: incorporates §13 decisions; v0.3: incorporates M0 test results, see `docs/spikes/M0-results.md`; v0.4: credentials layer, multi-instance isolation; v0.5: M1 implementation feedback; v0.6: M1.5–M4 implementation feedback, see §15). Items marked ⚠️ must be validated with a spike before implementation.

---

## 1. Goals and non-goals

**Goals**

1. **Everything is a plugin**: agent providers, chat platforms, schedulers and external protocols (A2A) are different kinds
   of the same plugin mechanism. Core only knows interfaces, not any concrete implementation.
2. **Generic provider interface**: Claude Code / Codex / OpenCode / Antigravity CLI / ACP-family agents
   / plain LLM APIs (OpenAI, Vertex, Anthropic API, OpenAI-compatible…) are all just adapters.
3. **Switching providers must not lose features**: every feature is either implemented by core or supported natively by the adapter.
   What an adapter cannot do, core fills in (polyfill); what cannot be filled in must be clearly flagged, never silently degraded (see §6).
4. **We own cross-session communication**: a self-built message bus, exposed to all agents through MCP (or native tools).
   No dependency on any provider-private mechanism (for example Claude's `SendMessage`).
5. **A2A native**: the bus data model follows A2A v1.0 (Message / Task / Part / contextId) directly,
   so external A2A is just a transport layer added around the bus.
6. **Full support for the three major clouds + direct APIs**: AWS Bedrock, Google Vertex AI, Azure (OpenAI / AI Foundry),
   and the Anthropic / OpenAI / Gemini direct APIs. API keys, Google ADC / service accounts, the AWS
   credential chain (profile / SSO / role) and Azure Entra ID must all be configurable (§10.1).
7. **Multiple claws on one machine**: multiple uniqlaw instances do not interfere with each other, including state, ports, tmux,
   provider config directories and login accounts (§11.2).
8. **The project only handles compatibility and support**: uniqlaw supports every authentication method a provider can use (including subscription account login).
   Which one to use, and whether it complies with that service's terms, is the user's responsibility; uniqlaw does not make policy decisions for the user.

**Non-goals (first version)**

- No live conversion of conversation history between providers (switching provider = new session, optionally with an injected summary).
- No sandbox of our own. The security boundary is left to the provider's permission mechanism, our tool gate, and the OS/container. (Exception, §18: the agent's own desktop is a podman or docker container that UniQlaw creates and manages.)

---

## 2. Overview

```
 Platforms (plugin)          Core                                   Providers (plugin)
┌──────────────┐   ┌────────────────────────────────────────┐   ┌──────────────────────┐
│ telegram     │──►│ Ingress ─► Router ─► Session Manager   │──►│ claude-sdk / -tmux   │
│ discord      │   │   (allowlist,        (per-session      │   │ codex   (app-server) │
│ slack        │◄──│    origin tag)        state machine,   │◄──│ opencode (HTTP/SSE)  │
│ line         │   │                       queue/steer)     │   │ acp / agy            │
│ web / cli    │   │ Egress ◄─ Output Pipeline              │   │ pi      (LLM APIs)   │
└──────────────┘   │   (NO_REPLY, react, segmenting)        │   └──────────┬───────────┘
                   │                                        │              │ tool calls
 Schedulers        │ Message Bus (A2A-shaped) ◄─────────────┼──────────────┘
┌──────────────┐   │   local peers / remote A2A peers       │   via MCP Gateway
│ cron         │──►│ Approval Broker   State Store          │   (per-session token)
│ heartbeat    │   └───────────────┬────────────────────────┘
└──────────────┘                   │
                         ┌─────────▼─────────┐
                         │ A2A transport     │◄──► remote A2A agents
                         │ (server + client) │
                         └───────────────────┘
```

There are two core principles: **core only knows normalized events and origin tags**, and **every agent-callable feature goes through the
MCP Gateway**. Together they decouple features from providers.

---

## 3. Plugin model

All plugins share the same shell:

```ts
interface PluginDef<K extends PluginKind, Cfg> {
  kind: K;                       // "provider" | "platform" | "scheduler" | "transport" | "tool"
  name: string;                  // "claude", "telegram", "cron", "a2a", ...
  configSchema: Schema<Cfg>;     // valibot/zod, validated at daemon startup
  create(ctx: PluginContext, cfg: Cfg): Promise<PluginInstance<K>>;
}

interface PluginContext {
  log: Logger;
  state: StateStore;             // namespaced KV + jsonl
  bus: BusClient;                // send/receive envelopes
  events: EventEmitter;          // core lifecycle events
}

interface PluginInstanceBase { start(): Promise<void>; stop(): Promise<void>; health(): Health; }
```

| kind | Responsibility | First-version implementations |
|---|---|---|
| `provider` | Runs agent turns, emits normalized events | claude, codex, opencode, acp, pi |
| `platform` | Sends/receives chat messages, reactions, attachments, interactive buttons | telegram, discord, slack, line, web |
| `scheduler` | Produces synthetic turns on a schedule | cron, heartbeat |
| `transport` | Connects the bus to the outside | a2a (server + client) |
| `tool` | Adds new tools to the MCP Gateway | bus, cron-admin, platform-send, react |

A plugin is an npm package (or workspace package) with `export default definePlugin({...})`.
Enable it in settings with `plugins: { "<name>": { enabled, ...cfg } }`.

---

## 4. Core concepts

| Concept | Description |
|---|---|
| **Agent Profile** | Named configuration: provider + model + system prompt parts + permissions + tool set. For example `main` (claude/opus), `cheap` (pi/gemini-flash), `coder` (codex). |
| **Channel** | A conversation endpoint on a platform (`telegram:<chatId>`, `discord:<channelId>`, `slack:<ch>:<ts>`). **Each DM is its own channel too** (`telegram:<userId>`, `discord:dm:<userId>`, `slack:dm:<userId>`, `line:<userId>`), instead of being collapsed into `global` as in v2 (§13 #10). |
| **Internal session** | A session not bound to a chat, whose name is not a key any platform can resolve: `heartbeat`, `cron:<job>`, `global`…. Created by a scheduler or the bus; nobody is watching it directly. To talk to a person it uses `notify` / `agent_trigger` (§8.5). |
| **Binding** | The channel → profile mapping (can be overridden per channel in settings). Within one daemon, different channels can run different providers. |
| **Session** | A long-lived conversation of one profile on one channel, mapped to the provider's session/thread id. A2A `contextId` = session id. |
| **Turn** | From one send into the agent until that turn ends. A2A `taskId` ≈ turn id. |
| **Origin** | Every input carries a source tag (see below). **Where output goes is decided only by origin, never by the text the provider emits.** |

```ts
type Origin =
  | { kind: "human";     platform: string; channel: string; sender: Sender; replyTo: MsgRef }
  | { kind: "peer";      from: SessionRef; hop: number; replyMode: "to-sender" | "to-own-human" }
  | { kind: "scheduler"; job: string; deliverTo?: Target }
  | { kind: "a2a";       remote: AgentRef; taskId: string; hop: number }
  | { kind: "system";    reason: "resume" | "compact" | "background" };
```

v2 suppressed platform output by detecting text wrappers such as `<cross-session-message>`. In uniqlaw, core
knows the origin when it sends the turn, so the decision is entirely in core's hands.

---

## 5. Provider interface

```ts
interface ProviderCapabilities {
  streaming: "token" | "segment" | "final";  // output granularity
  interrupt: boolean;                        // can abort an in-progress turn
  steer: boolean;                            // mid-turn insertion (inserted after the current tool call)
  // queuing at turn boundaries is always done by core (a provider's native queue is only an optional optimization), so it is not a capability
  resume: "native" | "core-managed";         // who keeps the conversation history
  denyEndsTurn: boolean;                     // whether denying a permission ends the whole turn (claude-tmux=true)
  modelSwitch: "live" | "spawn" | false;
  permissionCallback: boolean;               // asks us when a tool needs approval
  mcp: "per-session" | "per-process" | false; // per-session only counts if it passes the "cross-session MCP isolation" contract test
  nativeTools: boolean;                      // can register in-process tools directly (no MCP needed)
  attachments: ("image" | "file" | "audio")[];
  slashCommands: boolean;                    // provider has its own /command system
}

interface AgentProvider {
  readonly name: string;
  capabilities(profile: Profile): ProviderCapabilities;
  open(spec: SessionSpec): Promise<AgentSession>;   // create new or resume
}

interface SessionSpec {
  sessionId: string;              // uniqlaw's id
  providerSessionId?: string;     // used on resume
  cwd: string;
  profile: Profile;
  systemPrompt: SystemPromptParts;
  mcp: { url: string; token: string };         // MCP Gateway endpoint (per-session token)
  nativeTools?: ToolDef[];                     // passed directly when nativeTools=true
  history?: NormalizedMessage[];               // passed when resume=core-managed
}

interface AgentSession {
  // M1: detach?() — on daemon stop, let go without killing the provider process (claude-tmux keeps tmux; open() reattaches after restart)
  send(input: TurnInput): Promise<void>;       // starts a new turn when idle
  steer?(input: TurnInput): Promise<void>;     // only when steer=true; in the race where the turn just ended, the adapter falls back to send itself
  interrupt?(): Promise<void>;
  setModel?(model: string): Promise<void>;
  respondPermission?(id: string, decision: PermissionDecision): Promise<void>;
  events: AsyncIterable<AgentEvent>;
  close(): Promise<void>;
}

type AgentEvent =
  | { type: "session"; providerSessionId: string }
  | { type: "turn_start"; turnId: string }
  | { type: "text"; delta?: string; final?: string; segmentId: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; ok: boolean; summary?: string }
  | { type: "permission_request"; id: string; tool: string; input: unknown; title: string }
  | { type: "input_request"; id: string; schema: unknown; title: string }   // ACP elicitation, MCP elicitation
  | { type: "turn_end"; turnId: string; reason: "done" | "interrupted" | "error"; usage?: Usage }
  | { type: "unsolicited_turn" }                 // agent wakes up on its own (background task, wakeup)
  | { type: "error"; error: string; fatal: boolean };
```

### 5.1 Adapter overview (based on the 2026-11 survey)

| adapter | Control interface | Package | Notes (M0 tests) |
|---|---|---|---|
| **claude-sdk** | Claude Agent SDK `query()`, streaming-input mode | `@anthropic-ai/claude-agent-sdk` 0.3.x | See §5.2 |
| **claude-tmux** | The real `claude` TUI running in tmux (ported from v2) | None (tmux + jsonl tail + pane detection) | See §5.2 |
| **codex** | `codex app-server` (stdio JSON-RPC) | Speaks the protocol directly; types generated with `codex app-server generate-ts` (`@openai/codex-sdk` lacks steer/approval) | `turn/steer {threadId, expectedTurnId, input}` is a real steer (returns `-32600` when idle → use `turn/start` instead); permissions are server→client requests (`item/*/requestApproval`); MCP goes in `thread/start.config.mcp_servers`, per-session, and needs `default_tools_approval_mode` set; model via `turn/start.model` (carried over to later turns). **`memories` must be disabled** (memory shared across threads); `agent_message_board` / `wake_on_agent_messages` must also be force-disabled once they ship. |
| **opencode** | `opencode serve` HTTP + SSE `/event` | `@opencode-ai/sdk` 1.19 | `prompt_async` while busy = steer (picked up at the next step boundary); `permission.asked` + `/permission/:id/reply`; model specified per message; turn end is `session.idle`, but the duplicate idle after an abort must be dropped. **MCP is shared across the whole instance → one serve per session**. The bash tool's cwd is the git worktree root, not the `directory` parameter. |
| **acp** (generic) | ACP stdio JSON-RPC | `@agentclientprotocol/sdk` 2.2 | Tested against `opencode acp`: passes. The protocol has no steer, but the behavior of concurrent `session/prompt` is up to the agent (opencode steers) → default `steer=false`, upgraded only after the contract test passes. Model via `session/set_config_option`. `session/load` **replays history**, which the adapter must suppress. **The protocol says MCP is per-session, but opencode's implementation shares it per process, which leaks identity → always one process per session**. Gemini CLI has been replaced by Antigravity CLI and is **not a support target** (Google's coding agent always goes through the agy adapter). |
| **agy** (Antigravity CLI, official Google, replaces Gemini CLI) | `agy --input-format stream-json --output-format stream-json -p=` (official headless) | None | One process = one conversation. No control channel on stdin → interrupt = SIGINT + reopen with `--conversation`, model switch = reopen, mid-turn messages can only be queued. **No permission callback**: headless auto-denies by default; the only option is pre-allowing via `--settings permissions.allow` (rules need the full command or `*`). MCP can only be configured by placing `.agents/mcp_config.json` in the cwd → use a stdio shim (see §8.3). `--remote-control` not yet investigated; it might provide a permission callback. |
| **pi** (self-built harness) | `@earendil-works/pi-coding-agent` SDK (`createAgentSession()`, in-process) | 1.4.0 (scope moved from `@mariozechner` to `@earendil-works`) | All mechanisms verified (with the faux provider; real models pending credentials): the `tool_call` hook can wait asynchronously for approval and blocks by default on error, and built-in / native / MCP tools all pass through it; `steer()` / `followUp()` / `abort()` / `setModel()`; `registerMcpServer()` per-session; native tools; we choose the session JSONL directory. **`resolveProjectTrust` must be passed** (without it, protected resources in `.pi/` are loaded by default), and **`PI_CODING_AGENT_DIR` must be set** for isolation (the MCP OAuth store ignores the passed-in agentDir). |

Measured capability values per adapter (§5 format):

| adapter | streaming | interrupt | steer | resume | denyEndsTurn | modelSwitch | permissionCallback | mcp | nativeTools | slashCommands |
|---|---|---|---|---|---|---|---|---|---|---|
| claude-sdk | token | ✅ | ✅ | native | ❌ | live | ✅ | per-session | ✅ | ✅ |
| claude-tmux | segment | ✅ | ✅ | native | ✅ | live (`/model` + dialog) | ✅ (pane detection) | per-session (per-process) | ❌ | ✅ |
| codex | token | ✅ | ✅ | native | ❌ | live (per turn) | ✅ | per-session | ❓ | ❌ |
| opencode | token | ✅ | ✅ | native | ❌ | live (per message) | ✅ | per-process | ❌ | ✅ |
| acp (conservative default) | token | ✅ | ❌ (upgraded after testing) | native (loadSession) | ❌ | live (if a model config option exists) | ✅ | per-process | ❌ | ✅ |
| agy | token | ✅ (SIGINT + reopen, slower) | ❌ | native | n/a | spawn | ❌ | per-process (shim) | ❌ | ✅ |
| pi | token | ✅ | ✅ | native | ❌ | live | ✅ | per-session | ✅ | ✅ |

No adapter currently needs `resume: "core-managed"` (pi stores its own JSONL); it is reserved for a future minimal adapter over a plain LLM API.

### 5.2 The two Claude adapters: `claude-sdk` and `claude-tmux`

Both are built, sharing a `claude-common` package: system prompt assembly, translating permission policy into CLI flags,
jsonl parser, session id management, disabling `ListAgents` / `SendMessage`.

| Capability | claude-sdk | claude-tmux |
|---|---|---|
| streaming | `token` (`--include-partial-messages`) | `segment` (jsonl only flushes at tool / end_turn boundaries) |
| interrupt | `q.interrupt()` | `send-keys Escape` |
| steer | ✅ each message can set `priority`: `next` = steer, `later` = queue after the turn, `now` = interrupt and run immediately | ✅ pasting while busy = `queued_command`, delivered mid-turn (v2's `native` mode was always steer) |
| Permission denial | Only that tool call fails; the turn continues | **The whole turn ends** (`denyEndsTurn`) |
| resume | native (`resume: id`) | native (`--resume <id>`) |
| modelSwitch | `live` (`setModel`) | `live` (type `/model`; a model-switch dialog may appear, handled by pane detection) |
| permissionCallback | `canUseTool` | Pane detection of the permission dialog → adapter converts it to a `permission_request` event; the reply is sent as keystrokes |
| mcp (bus tools) | In-process SDK MCP server | `--mcp-config` pointing at the MCP Gateway URL + per-session token |
| slashCommands | ✅ just send it as the prompt (tested: all 13 plugins, 134 skills, 188 commands loaded; user hooks fire) | Full (native to the TUI, including plugin commands) |
| Specific overhead | No TUI | init-watch, detection of login / survey / folder-trust / model-switch dialogs, all encapsulated in the adapter; v2's busy regex no longer matches the new spinner and needs updating |

**Session interop (M0 tested ✅)**: a session opened in tmux can be picked up with SDK `resume`, and vice versa,
with full history. So which adapter Claude uses is just a profile setting. Note: the jsonl must be located by id via
`~/.claude/projects/*/<id>.jsonl`, not derived from the cwd (resuming in a different cwd keeps appending to the original file);
the jsonl can be very large (it contains `api-request-blob`), so the tail must not read from the beginning.

**Common rules for the Claude adapters (M0 findings)**:
- **Always set `permissionMode` explicitly**. The user's global settings may have `defaultMode: "auto"`; if unset, the classifier approves directly and our approval is skipped. Which mode is set comes from the level (§10.5 "Levels and native modes"), not from the user's settings.
- **Bus tools get lazy-loaded** (hidden behind ToolSearch) → set them to always-load, or list the tool names directly in the system prompt.
- **Native messaging socket (unresolved risk)**: `disallowedTools` removes `ListAgents` / `SendMessage`, but interactive mode (tmux) and SDK mode still open `messaging_socket_path` (`-p` mode does not). M1 testing: the binary contains `CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN`; setting them changes nothing in `-p` init, interactive mode not verified; no public off switch found (`disableMessagingBeyondOwnAgents` is an internal API). **Consequence**: other Claude sessions on the same machine can send messages into a uniqlaw session; that turn has no origin, so core treats it as background output and sends it, per `backgroundNotify`, to the last chat counterpart (which could put external content into the user's chat). **Mitigation direction** (to be verified in M1.5): a separate `CLAUDE_CONFIG_DIR` per instance (peer discovery may be scoped to the config directory); or send unsolicited turns of unknown origin to the operator only.
- **User hooks carry context across sessions** (for example claude-mem injects previous content in the same cwd) → profile options: a separate cwd per channel, or `settingSources` without `user`.
- **Authentication**: both adapters support every method Claude Code can use: claude.ai subscription login (OAuth inside `CLAUDE_CONFIG_DIR`), `ANTHROPIC_API_KEY`, Bedrock (`CLAUDE_CODE_USE_BEDROCK`), Vertex (`CLAUDE_CODE_USE_VERTEX`), Azure AI Foundry (`CLAUDE_CODE_USE_FOUNDRY`). Which one to use is the user's decision and responsibility (goal 8); the README only needs links to the relevant terms of service.

**Disable provider-native cross-session tools (mandatory rule)**: every adapter must turn off the provider's built-in cross-session tools (claude → `disallowedTools: ["ListAgents","SendMessage"]` plus disabling the messaging socket; codex → disable `memories`, and also the future `agent_message_board` / `wake_on_agent_messages`). Otherwise agents bypass the bus and produce turns with no origin, and the routing and output suppression in §8.4 break (the old v2 problem of sniffing `<cross-session-message>` comes back). The contract tests must verify this.

**Decision on the self-built harness: build on the `pi-coding-agent` SDK, not from scratch on `pi-agent-core`.**
pi-coding-agent already has file/bash tools, skills, MCP, session persistence, compaction and
slash commands. We only need to add:
(a) wiring the `tool_call` hook to the Approval Broker,
(b) system prompt assembly,
(c) registering bus tools as native tools.
This is the biggest effort lever in the whole project and saves several thousand lines of harness code.

---

## 6. Capability polyfill (the core of not losing features when switching providers)

| Missing capability | How core handles it | User-visible difference |
|---|---|---|
| `steer = false` (agy, unverified ACP agents) | Only `queue` mode: debounce + merge + cap/dropPolicy | `steer` mode is unavailable; configuring it is an error (not silently changed) |
| `steer = true` (all others) | Choose `steer` (inserted after the current tool call) or `queue` (core queues until the turn ends) | v2's `native` mode is renamed `steer` |
| Slow `interrupt` (agy: SIGINT + reopen) | Offered as usual; UI shows "interrupting" | Interrupts take a bit longer |
| `interrupt = false` | `interrupt` mode unavailable; `/stop` replies "this provider does not support interrupt" | Explicit error |
| `permissionCallback = false` (agy) | Generate a pre-allow list from PermissionPolicy; denied actions are reported to the operator afterwards | No per-call approval; warning at settings validation |
| `denyEndsTurn = true` (claude-tmux) | After a denial, core automatically adds a turn telling the agent "that operation was denied, use another approach" | The reply arrives in two parts |
| `resume = "core-managed"` | Core keeps normalized history and hands it to the adapter on open | None |
| `resume` replays history (ACP `session/load`) | Adapter suppresses all events until load completes | None |
| `modelSwitch = "spawn"` (agy) | The model router only takes effect when a session opens; live switching becomes "reopen session + resume" | Switching drops the prompt cache |
| `mcp = "per-process"` (opencode, acp, agy) | One provider process per session, so the token is bound to an identity | Higher resource usage |
| `mcp = false` and `nativeTools = false` | Fall back to a text protocol: markers like `[react:🌸]`, `[send:target]…`, parsed by the Output Pipeline | Feature kept, lower reliability |
| `slashCommands = false` (codex) | Core implements `/model /stop /new /status` itself; provider commands are not registered on platforms | Only provider-private commands are missing |

**M1 implementation notes:**
- `turn_end.error` can carry a typed code: `rate_limit` (retryable), `usage_limit`, `stall`, `auth`, `crash`; core later uses this for consistent automatic retries across providers.
- Credentials are converted to provider-specific env / config by the **adapter**; the `spec.env` core provides contains only basic environment variables and **never** pre-loads credentials.
- For TUI-based providers, `permission_request.input` is the raw dialog text; core strips separators and prompts with `cleanDialogText()` before display. The UI must not rely on structured input.
- While a permission dialog is open, the adapter buffers steer messages and sends them after the dialog closes.
- `queue.mode` values are `queue | steer | interrupt` (v2's `native` migrates to `steer`).

**Rule:** at settings validation, check every requested feature against the profile's capabilities.
If it cannot be done, **fail to start and explain why**, rather than silently degrading at runtime.

---

## 7. v2 feature mapping

| v2 feature | Where it lives in uniqlaw | How it becomes provider-independent |
|---|---|---|
| Multiple platforms (TG/DC/Slack/LINE) | platform plugin | Unchanged, interface extracted |
| DMs collapsed into global, per-channel/thread sessions | Platform provides the key, core Router | Groups / channels / threads keep v2's rules; **DMs become one session per person** (§13 #10) |
| queue / native / interrupt modes | core Session Manager | Becomes queue / steer / interrupt (native was really steer), per the §6 polyfill; migration maps `native` → `steer` |
| Permission approval (inline buttons) | core Approval Broker | Source unified as the `permission_request` event, or pi's `tool_call` hook; previously tmux pane detection, no longer needed |
| login / survey / model-switch dialogs | Inside the claude-tmux adapter | Exists only inside the tmux adapter; to core it is uniformly `permission_request` or `error{auth}` → notify the operator |
| `NO_REPLY` / `HEARTBEAT_OK` silence | core Output Pipeline | The same post-processing on every adapter's final text (v2's `silent.ts` moved over as is) |
| `[react:🌸]` reactions | Primarily the `react` MCP tool, text marker as fallback | |
| Tool progress display (tool-display) | core, consumes `tool_start/end` | |
| messageStream replace/keep/off | core Egress + platform capabilities | Whether live editing is possible depends on `streaming` granularity |
| Cron (.md frontmatter) | scheduler plugin + `cron-admin` MCP tool | Also resolves the v2 TODO "cron MCP tools" |
| Heartbeat + quiet hours | scheduler plugin | origin=scheduler, results go through the Output Pipeline |
| Model routing (agentic modes + hysteresis) | core, calls `setModel` | Per the `modelSwitch` polyfill |
| backgroundNotify (output when the agent wakes on its own) | core, consumes `unsolicited_turn` | |
| Cross-session send / trigger / SendMessage | core Message Bus + MCP tools | §8 |
| Attachment download + prompt prefix | core (download) + adapter (passes natively if it has the image capability) | |
| Registering slash commands on platforms | core commands + provider commands listed too when it has `slashCommands` | |
| Idle session cleanup | core | Close the session, keep the id, resume next time |
| System prompt assembly (IDENTITY/USER/SOUL, dir scope, NO_REPLY rules) | core `SystemPromptParts` → adapter decides how to inject (append flag / system message / AGENTS.md) | |
| Web dashboard + HTTP API | `web` platform plugin + core API | |
| statusline / state.json | core | |
| v1→v2 migrate | Agent follows `docs/MIGRATE.md` (see §11.1) | Full v2 → uniqlaw migration |

---

## 8. Cross-session communication: Message Bus

### 8.1 Decision: build our own bus, do not use provider-native mechanisms

- Claude's `SendMessage` and the subagents of Codex/OpenCode are each **private and not interoperable**. Any
  feature that depends on one of them disappears when switching providers, which violates goal 3.
- Every coding agent supports MCP, and pi can register native tools directly → **one set of bus tools covers every
  provider**.
- Only a self-built bus allows uniform origin routing, hop limits, audit logs, and external A2A.
- Provider-native subagents (for example Claude's Task tool) can still be used. They are **internal** to a session,
  not cross-session communication, and the bus does not interfere.

### 8.2 Envelope (A2A-shaped)

```ts
interface Envelope {
  id: string;
  contextId: string;          // target session (A2A contextId)
  taskId?: string;            // corresponding turn (A2A taskId)
  from: AgentRef;             // local:<sessionKey> | a2a:<agentCardUrl>
  to: AgentRef;
  parts: Part[];              // A2A Part: text | file | data
  mode: "ask" | "trigger" | "notify";
  hop: number;                // +1 per forward; rejected once it exceeds maxHops
  metadata?: Record<string, unknown>;
}
```

### 8.3 Tools for agents (MCP Gateway)

| Tool | Semantics | v2 equivalent |
|---|---|---|
| `agents_list()` | Lists local sessions and configured remote A2A agents (name, profile, status, capabilities) | `ListAgents` |
| `agent_ask(to, message, wait?, interrupt?)` | The target runs a turn and **the reply comes back to you**; the target's output does not go to a platform | Native `SendMessage` |
| `agent_trigger(to, prompt)` | The target runs a turn and **replies to its own human** | `/api/trigger` |
| `notify(target, text)` | Sends text you wrote directly to a human via the platform API, and writes it to the pending-input queue (state.db) of the session that owns that target, so it knows on its next run | `/api/send` |
| `task_status(taskId)` / `task_cancel(taskId)` | Query or cancel work sent out with `agent_ask` (status includes elapsed time and live progress; see below) | — |

Tool schemas must be ones every model API takes. Gemini refuses a whole request when one tool's schema refers back to
itself with nowhere for a value to end (an optional or nullable property, or a list that may be empty, is such a place;
`additionalProperties` is not), so "any JSON value" is `z.unknown()` in a tool's `inputSchema`, never `z.json()`, and
the tool checks the value. `packages/daemon/test/tool-schemas.test.ts` checks every built-in tool
(`requiredRefLoops`). Schemas that aren't ours get such a loop opened (`openRefLoops`): a driver's in the gateway, and
in provider-pi every tool of a request to Gemini or Vertex. agy, opencode and ACP agents build their own requests, so
the schemas of MCP servers configured in them are up to them.

How `agent_ask` replies:
- `wait=true`: the tool blocks until the target's turn ends, then returns the result. Suitable for short tasks. It waits
  at most `bus.askTimeoutSec`, and over MCP at most 240 s (the gateway's HTTP server drops a silent request at 255 s,
  and clients have their own request timeouts), and only while the caller waits (its client can cancel the call or
  hang up). Then the task is **not** dropped: it goes on as a `wait=false` one. The tool returns
  `{ taskId, status: "working", note }` (the note says the answer will arrive as a new message), and when the target
  finishes, the result is delivered as below. A later ask merged into its turn points to it ("result delivered there",
  see below) and so gets the answer through it. Before, the answer resolved a wait nobody held any more and was only
  to be found with `task_status`. `worker_start` with `wait=true` does the same.
- `wait=false`: returns a `taskId` immediately. When the target finishes, core opens an
  `origin=peer` turn in your session and delivers the result; if you are currently running, it is handled per the steer capability.
  This does not depend on any provider's "background notification" feature.

`task_status(taskId)` (only the asker and the answering session can see a task) returns `state`, `result` and
`elapsedSec` (until now while open, until it finished otherwise). While the task is still open and its session is local,
it also returns `progress`:
- `phase: "running"`: the session's current turn is answering it. `turnElapsedSec`, `latestText` (the assistant text
  being streamed right now, else the last finished one; at most 1500 chars, tail kept) and `recent` (the turn's last 10
  activity lines, `text: …` / `tool: <name>`, one line each, at most 200 chars; tool inputs are never shown) come with it.
  All of it counts from when this task's ask joined the turn: an ask steered into a running turn sees nothing from
  before it arrived (`turnElapsedSec` also starts then). After that the turn is one conversation, so its texts can
  still be about another asker's work.
- `phase: "queued"`, `queuePosition`: it waits for the session's current turn to end.

Progress lives in memory with the turn: it is not persisted, and a reload loses it until the next turn starts.

**An `agent_ask` (or `worker_start` with a task) that reaches a session mid-turn** follows `queue.mode`, like a human
message would. It never interrupts unless `queue.mode` is `interrupt`, or the asker says so for a worker of its own
(`interrupt: true`, §8.6 "Interrupting a worker"):
- `queue` (default): it waits in the queue (`task_status` → `queued`) and runs as its own turn once the current one ends.
  Several inputs that piled up meanwhile are merged into that one turn, which answers all their tasks (see below).
- `steer` (when the provider can steer; claude-tmux types it into the pane, held while a permission dialog is open): it
  joins the running turn, and that turn's answer completes every task in it (see below).
- `interrupt`: the current turn is stopped (a task it was answering fails with `(interrupted) …` plus any text it had), then the queue runs.
- A worker a human holds (`/attach`, terminal takeover) refuses the ask instead.

**One turn answering several asks** (steered in, or merged from the queue): the result is the turn's whole answer
(all its texts, so its progress lines plus the final report), and it is delivered **once per asking session**:
- Asks from the same session: the earliest one (in the order they joined) gets the answer, prefixed with
  `[This result also answers your agent_asks <id>, …: they joined this turn]`. Each later one is resolved
  (`completed`, or `failed` with the turn) with the result `merged into task <id>; result delivered there`. A
  `wait=false` merged ask has no delivery of its own; a `wait=true` one returns that pointer. Before this, N asks
  steered into one long turn delivered the same multi-KB answer N times at once and flooded the asker.
- Asks from different sessions each get the whole answer. The turn is one conversation: what it said for one asker
  reaches the others too.
- Not chosen: giving each ask only the output produced after it joined (as `task_status` progress does). Text from
  before an ask joined cannot answer it, but the final report comes at the end and lands in every task's tail, so the
  asker would still get it N times; it only trims the prefix.

**Identity binding:** the MCP Gateway URL carries a per-session token (`/mcp/<token>`). Tools do not accept
"who am I" style parameters; the caller's identity is determined by the token, so an agent cannot impersonate another session.
Providers that can only configure MCP through a file and do not expand environment variables (agy) use a **stdio shim** instead: the config file points to
`uniqlaw mcp-shim`, and the shim takes its identity from the inherited environment variable `UNIQLAW_TOKEN` and forwards to the Gateway.
The contract tests must include "two sessions with MCP attached at the same time, each able to see and call only with its own token".

**Loop prevention:** a `hop` limit (`bus.maxHops`, default 4), plus rate limiting of back-and-forth between the same pair of sessions over a short period.
- A turn's hop is the highest hop among its peer / A2A origins; a human message in the turn makes it 0 (a new chain).
- An async `agent_ask` result (wait=false, or `worker_start` with a task) re-enters the asker at the asker's *own* hop
  from when it asked, not the callee's: the answer closes that step instead of deepening the chain, so a chat can work
  with its worker for many rounds. Nested asks (A asks B asks A …) still deepen the hop and stop at `maxHops`.
- Result → ask → result rounds are bounded separately: each result carries `rounds` (results in a row since the last
  human message), and an async ask that would bring back more than `bus.maxRounds` (default 20) is refused.
- Fan-out is bounded too, since rounds and hops only bound depth (a turn that fires two asks on every result would
  otherwise reach 2^maxRounds turns):
  - `bus.maxPending` (default 8): async `agent_ask` / `agent_trigger` / `worker_start` tasks one session may have
    outstanding; the next one is refused until a result comes back. A waiting ask counts too while it waits (it may
    stop waiting and go on as async, see `wait=true`), and frees its slot when answered; only an internal ask that
    always waits to the end (a computer's ask to the main daemon) doesn't count.
  - `bus.maxChainTasks` (default 50): every delegation call (waiting or not) is charged to a chain, across all the
    sessions it reaches. A human message starts a chain; peer inputs and results carry it; a turn with neither (cron,
    heartbeat, A2A) starts its own. Once used up, further calls in that chain are refused.
  - The counters live in memory: a daemon restart resets them.
The system prompt of an `origin=peer` turn injects "reply once and stop".

**Tool-set changes reach connected clients.** An MCP client keeps the `tools/list` it fetched when it connected, and a
claude-tmux session outlives the daemon, so new tools (a restart with another plugin, e.g. agenda mode; a settings
reload; a changed tool group) would stay invisible to it. The gateway records, per session, a fingerprint of the tool
set its client last fetched (`initialize` or `tools/list`; kept in `gateway.json` across restarts) and compares it
with what that session would be served now (tool names after the tool policy, plus plugin tools' description and
argument names). When they differ it sends `notifications/tools/list_changed` once per change: on the session's open
event-stream (checked when the stream opens and every 5 s), or else in front of the answer to its next request (that
answer is then sent as SSE, which Streamable HTTP clients accept). The client lists its tools again, which clears it.
A claude-tmux session that hears nothing because it has no stream and makes no request is reconnected by the health
monitor once its tools have been stale for 60 s (§11.4). No `/mcp` by hand.

### 8.4 Output routing (decided by core based on origin)

| Turn origin | Text output goes to | Permission requests go to |
|---|---|---|
| human | That channel (as a reply to the triggering message) | That channel's trusted operator |
| peer / ask | Back to the asker (as the task result) | The human channel at the origin of the chain, otherwise the operator |
| peer / trigger | The triggered session's own channel | Same as above |
| scheduler | The job / heartbeat `replyTo`; `"none"` = not sent (the agent sends with tools itself); if unset, follows `backgroundNotify` | operator |
| a2a | A2A task artifact | operator (task stays WORKING; FAILED if denied) |
| Merged turn (multiple origins) | If it includes a human, send to that human channel; the other origins receive the task result | — |

### 8.5 Session / profile / model for internal sessions and schedules

- **Session kinds**: every `agents_list` entry has a `kind`: `chat` (its name is the notify / trigger target), `internal` (no chat), `a2a` (serving remote A2A calls), `remote` (a remote A2A agent). The system prompt of an internal session gets an extra section: you have no chat of your own; to talk to a person use `notify` / `agent_trigger`; to ask another session use `agent_ask`.
- **What the bus can reach**: existing sessions (chat, internal, A2A), and chat keys a platform can resolve (created on first trigger). **Misspelled internal names are not created**, so an agent typo does not open an extra session.
- **Which session a schedule runs in**: heartbeat runs in its own internal session `heartbeat` by default; a cron job file without `target` runs in `cron:<job>`; `cron_save` defaults to the caller itself, and `target: "own"` means `cron:<name>`. Any chat key can also be specified (for example running in a DM gives it that conversation's context).
- **profile** (heartbeat's `profile`, job frontmatter's `profile:`): pins that session to a profile (provider + model + permissions), stored in the `state.db` kv (`session-profile:<key>`) and kept across restarts. Changing the profile while the session is idle reopens it; if busy, it waits until the next close. It can also be bound directly in `bindings.channels` (`"heartbeat": "cheap"`) with the same effect. Precedence: A2A-specified > schedule-pinned > `bindings.channels` > `bindings.default`.
- **model** (heartbeat's `model`, job's `model:`): applies only to that one scheduled turn. Requires the provider to support live model switching (`modelSwitch: "live"`); before the next turn without a model starts, the original model is restored (if the profile has no model and uses only the provider default, it cannot be restored and a warning is logged). For providers without live model switching (agy, some ACP), use `profile` instead.
- **Cross-session**: every session (including internal ones) has its own MCP Gateway token, so heartbeat / cron can `agent_ask` other sessions, `agent_trigger` a DM / group session to talk to its person with its own context, or `notify` any chat target directly.

### 8.5.1 Heartbeat v2: the agenda (`plugins.heartbeat.mode: "agenda"`)

Design: [`docs/design/heartbeat-v2.md`](design/heartbeat-v2.md). Off by default: `mode: "legacy"` keeps the fixed-interval heartbeat above, with no new tools, commands or prompt text.

- **Agenda file** `heartbeat/AGENDA.md` (`file`): one `## <id> · <what>` block per item with `look`, `run`, `done-when`, `from`, `log` (last 5) and `looked` (written by UniQlaw). Hand edits are kept; unknown lines survive rewrites; an item with a problem (unreadable `look` / `looked`, duplicate id) is logged and listed, never fired. `looked` is the exact delivery instant; a look changed by hand invalidates it. Writes are serialized, re-read first and atomic.
- **look**: a time (`2026-12-18 09:00`; tools also take `now` / `in 3d`), `every <n>m|h|d|w`, `<time> then every <n>…`, `after-reply` (the human's next message in that chat), `after-reply or <time>`. **Fire-once**: a one-shot time is delivered once, then the item is *dormant* until its look changes; cadences come back at `looked + every`; after-reply re-arms on the next human message after `looked`. No re-firing, no back-off.
- **run**: the session that added the item (default) or `heartbeat`. Anything else, an inbound A2A session, an ephemeral session, or `after-reply` without a chat is rejected with a hint, never rewritten.
- **Beats**: every minute, due items are grouped by run target; each target gets one beat (origin `scheduler`, job `agenda`, raw input marked as not from the user). Deferred while the target is busy, has queued input, is driven by a human (`/attach`), within `minDelay` of its last beat, or (chats) within `idleWindow` of the last human or agent message. A skipped fire leaves items due. A target that is gone or lost the agenda tools falls back to the heartbeat session with a note. Gates: `excludeWindows`, `/heartbeat pause`, `maxBeatsPerDay` (all sessions), the usage limit (`fireScheduled`).
- **Heartbeat session pacing**: it ends each beat with `heartbeat_next { delaySeconds, reason, noop }`, clamped to `[minDelay, maxDelay]` (`maxDelay` defaults to `interval`). A beat that ends without it doubles the last delay up to `maxDelay` (logged). Its beats also list dormant items (count + up to 10 ids) and the noop streak; `templateFile` / `prompt` become standing instructions.
- **Outreach information** (never a rule): the manager records per chat when a human last wrote, when the agent last posted, and its recent *outreach*: posts from turns whose origins are all non-human and include an agenda / heartbeat beat, including `notify` / `agent_trigger` such a turn made. Chat beats show the last outreach, how many of the last 3 went unanswered, and items closed there in the last 7 days with their reason.
- **Tools** are in the `cron` group (admin), so a chat restricted from it can't plant items into the unrestricted heartbeat session. Agenda beats get the same judge trust as cron jobs (`scheduledTask`).
- **`/heartbeat`** (trusted senders): `list` (with due / waiting / dormant), `pause [30m|2h|1d]`, `resume`, `drop <id>`.
- **Settings** (`plugins.heartbeat`): `mode` (`legacy`), `file` (`heartbeat/AGENDA.md`), `minDelay` (5 min), `maxDelay` (= `interval`), `idleWindow` (10 min), `maxBeatsPerDay` (24); `target`, `replyTo`, `profile`, `model`, `excludeWindows` as before (profile/model apply to heartbeat-session beats; chat beats run on the chat's own).

### 8.6 Workers: directing other coding agents on the same machine

Any session can use `worker_start` to open a coding agent (Claude Code, Codex, OpenCode…, i.e. some profile) in a given directory and hand work to it. After that it communicates with it through ordinary `agent_ask`. A human can take it over from a chat or a terminal.

- **Identity**: a worker is the session key `worker:<name>` (`kind: "worker"` in `agents_list`, with `cwd`, `owner`, `heldBy`). On creation it is recorded in kv: `worker-meta:<key>`, `session-cwd:<key>`, `session-profile:<key>`. **The working directory is fixed after creation**: claude-tmux uses the cwd to find the jsonl, codex uses the cwd to compute the sandbox, and the cwd cannot change on resume. To change directory, start a new worker.
- **Working directory**: `SessionSpec.cwd` already existed and every provider honors it; core just always passed the project directory before. It now uses `host.cwdFor(key)`, falling back to the project directory when unset.
- **Limits** (`settings.workers`): `roots` (allowed directories and their subdirectories, compared by realpath with `..` and symlinks resolved first; empty array = project directory only), `profiles` (allowed profiles, empty array = all), `max` (default 8). Sessions that can call `worker_start` get an extra `workers` section in their system prompt: it lists the allowed directories and profiles, and states "dispatching to directories outside your own scope is allowed; UniQlaw does the checking". Testing showed that without this section the main agent refuses to dispatch because of its own dir-scope prompt.
- **Worker system prompt**: IDENTITY / USER / SOUL are not loaded (that is the chat assistant's persona); instead a `worker-session` section is added: which directory you are in, who assigned the task, that replies go back to them, and that you should finish by reporting what you changed and how you verified it. dir-scope is based on the worker's cwd. The target directory's own CLAUDE.md / AGENTS.md are loaded by the provider as usual, and the rules of a project the worker enters later come from §8.6.1.
- **Reporting**: `worker_start` with `task` follows `agent_ask` semantics, default `wait:false`; when the worker finishes, the result is delivered to the dispatching session as a new message. The worker's permission requests go, per §8.4, to the human at the top of the delegation chain. The worker's background output **does not** go through backgroundNotify. While a human holds the worker (`/attach`, terminal takeover) it goes to the attached chat. Otherwise, a turn that no `agent_ask` / `worker_start` / trigger started (its own agenda or heartbeat wake, a cron job on it, an async result it got, waking by itself) and that ends with an answer goes to the worker's **owner** (the session that called `worker_start`) as a new message, like an async ask result: `[Output of your worker worker:<name> from its own turn (<why>), not an answer to an agent_ask]`. An empty or silent (`NO_REPLY`) answer is not sent. An owner that is a worker a human holds reads it as a pending note on its next turn. An owner that no longer exists (a deleted session, or an API / CLI caller, which is no session) is replaced by the operators' chats. Before this, it stayed only in the worker's transcript. This is also what carries on after a task is answered: a worker that leaves work running, answers its task with "in progress" (the task is completed with that reply) and goes on when the work comes back sends the final reply of each later turn this way. A worker on a paired computer does the same across the link (§18.6q).
- **`owner`**: a worker reaches the session that started it under the name `owner` in `agent_ask`, `agent_trigger`, `send_file` and `notify` (the owner's chat; an owner without a chat is an error that names `agent_ask`), and `agents_list` shows it first (`{ name: "owner", kind: "owner", is: <session> }`). Only for a worker as the caller: for any other session `owner` is a name like any other, and a worker called `owner` is reached as `worker:owner`. An owner that is no session (the CLI, the API, a session that is gone) is an error that says so. The worker's prompt names the owner, says that a reply which only reports progress reads there as the result, that the final reply of a later turn of its own is delivered by itself (not to be sent twice, `NO_REPLY` when there is nothing to tell), and that `owner` is whom to ask in the middle of a turn.
- **Interrupting a worker** (`interrupt: true` on `agent_ask`, and on `worker_start` with a task; code: `ChannelManager.checkInterrupt`, `ChannelRuntime.enqueueInterrupt`): to correct a worker's course without waiting for it to finish.
  - **Who**: only a chat's session (`kind: "chat"`: a chat on a platform, a computer's or a phone's chat), and only to a worker it started itself (the `owner` on record). Everything else is refused with an error that says why, and nothing is queued instead: another chat or any peer, a worker (to its owner, or to a worker it started), an internal session (cron, heartbeat, `global`), an A2A caller, the CLI and the API, a remote agent as the target, a target that is no worker. `agent_trigger` has no such option. A worker a human holds refuses as any ask does.
  - **What happens**: the message goes to the front of the worker's queue as a turn of its own, and the running turn is interrupted (the same interrupt as `queue.mode: "interrupt"`, queue kept; never a steer, whatever `queue.mode` says). Messages that were already waiting stay, in their order, and are the turn after it; `mergeQueued` never sees them together with the interrupting message, so nothing older is put in front of it. The worker is told in the message's source line that it interrupted the turn it was in. With a full queue (`queue.cap`) the call is refused, as putting one more in front would push a waiting message out.
  - **The turn that was cut off**: every task it was answering fails with `Interrupted by <owner> with new instructions before this was finished …` followed by its output up to then (final texts, and what had streamed without a final: kept per turn, up to 20,000 characters of a segment, whether or not anything shows the stream, as a worker's turn has no chat to stream to), or "It had produced no output yet". A permission prompt of that turn that waits for a human is withdrawn at once (not answered: the request is gone with the turn). **What its tools had already done stays**: a file half written, a command that ran. The tool descriptions say so.
  - **Not interrupted, and said so**: the tool's answer carries `interrupt`, a sentence saying what happened. "NOT interrupted (…): the message is queued instead" when the worker's provider has no interrupt (`capabilities.interrupt`), when the worker waits to retry after a rate limit, and while UniQlaw drains for a restart (the turn in flight is left to finish; the message is kept for after the restart like any input, with its mark, so it is replayed before the other held inputs and is still first and a turn of its own; or it is queued when the asker's own turn waits for it); the message is then still first in the queue, in a turn of its own. A worker that is in no turn: nothing to interrupt, the message starts a turn as usual.
  - **Paired computers** (§18): the main daemon checks who asks (it knows the chat and who started `worker:<name>@<computer>`), and sends `interrupt` with `worker.ask` over the link. The computer checks only that the worker is that main daemon's (as for every request) and does the rest as above; its answer to `worker.ask` says what it did, and the result of the task that was cut off names the session as `<session> (on the main daemon)`. A session of the computer itself can't interrupt a main daemon's worker (it is not its owner). A computer whose UniQlaw is from before this option ignores the field and queues the message; its answer then says nothing, and the tool reports that the computer did not say whether it interrupted.
- **Human takeover**, two kinds:
  - **Chat** (works with every provider): a trusted user types `/attach <worker>` in a chat; from then on that chat's messages go to the worker, and replies and permission requests come back there; `/stop`, `/new`, `/model`, `/status` all act on the worker. `/detach` ends the takeover. `/attach` with no argument lists all workers. The binding is stored in kv (`chat-attach:<chatKey>`) and survives restarts.
  - **Terminal** (`uniqlaw attach <worker>`; the provider must implement `attachCommand`):
    - claude-tmux is a **live** takeover: it runs `tmux -L uniqlaw-<instanceId> attach-session -t uq-…` directly; the agent keeps running and the daemon keeps watching.
    - claude-sdk / codex is a **handoff**: core first closes the session (keeping the provider session id), and the CLI runs `claude --resume <id>` / `codex resume <id>` in the worker directory. When the human leaves that CLI, control returns to the daemon, and the next task resumes the same conversation, including what the human did in the CLI. Only supported for the default login or a `provider-login` home (which passes `CLAUDE_CONFIG_DIR` / `CODEX_HOME`); API-key credentials are not supported because the secret is not handed out.
    - Other providers have no terminal takeover; use chat attach. Chat sessions can only be attached live; handoff is limited to workers.
    - Verification status (2026-11-08, `packages/daemon/test/workers-e2e.test.ts`, real Claude): the claude-tmux live attach target is indeed that worker's tmux session, and the pane is in the worker directory. During a claude-sdk handoff, what the human asked via `claude --resume <id> -p …` is remembered by the worker after the daemon takes it back. **codex handoff has only been tested with a fake**: whether the same still-running app-server can, after `thread/unsubscribe` and then `thread/resume`, read content another process wrote into the rollout has not been verified.
  - Takeover state is stored in kv (`hold:<key>`). On daemon restart, sessions still in handoff are not restored; schedules, async results and `worker_start` without a task also do not reopen it during a takeover (async results go into the worker's unread messages instead). If the terminal was closed without a proper handback, release it with `uniqlaw release <worker>`.
  - During a takeover the worker is in the **held** state: further `agent_ask` / `agent_trigger` from the owner get an error saying "someone is operating it, wait until they leave", so instructions are not inserted into the human's conversation. When the human leaves, the owner gets an unread notification: "someone operated the worker and may have changed files or given new instructions".
- **Stopping**: `worker_stop(name)` shuts down the agent process but keeps the conversation; a `worker_start` with the same name continues it. `forget: true` deletes the record and the conversation. Files the worker changed are never touched.
- **CLI / API**: `uniqlaw workers`, `uniqlaw worker start|stop`, `uniqlaw attach`, `uniqlaw release`; `GET/POST /api/workers`, `POST /api/takeover`, `POST /api/release`.

#### 8.6.1 Project rules: the rules of the project a worker enters

A worker is often started above the projects it works on (`~/Projects`), so its provider loads none of a project's own rules, and a worker that then opens a PR there follows the task's wording instead of the repository's PR skill and template. Core gives a worker the rules of each project it enters (`settings.workers.projectRules`, on by default; code: `core/src/project-rules.ts`).

- **Rules root**: when a tool call first touches a path (`file_path` / `path` / `notebook_path` / a `cwd` field, a shell command's `cd` / `pushd` / `git -C` target and the paths its commands and redirections name — an operand that exists, or with a `/` whose directory exists, so `cat repo/x.ts` or `> repo/out.txt` count without a `cd` — and the directory the agent is in), the nearest directory up from it that holds rules is a rules root: an instruction file of any supported agent (`AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `GEMINI.md`), a skills directory of any of them (`.claude/skills`, `.agents/skills`, `.codex/skills`, `.gemini/skills`, `.opencode/skills`, `.pi/skills`), or a PR / issue template under `.github` (`pull_request_template.md`, `PULL_REQUEST_TEMPLATE/`, `ISSUE_TEMPLATE/`, any case; a `.github` with only workflows does not count). No git repository is needed. When the enclosing repository's top level (the first `.git` up) is further up and has rules too, it is a root as well, so a package's own `CLAUDE.md` does not hide the repository's PR template; a nested repository ends the search at its own top level.
- **Boundary**: the walk stops at the outermost worker root (`workers.roots`, resolved through symlinks) that contains the path, that root included; a path outside every root has no rules root, and the home directory is never one (personal files such as `~/AGENTS.md` are the operator's, not a project's).
- **What is given, once per root and conversation**: `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `GEMINI.md` in full with their `@path` imports (inside the root only, outside code blocks, depth 4, each file once, so `CLAUDE.md` = `@AGENTS.md` shows it once; a file the session's Read rules deny is left out), up to `maxBytes` (default 8000) of instruction text per root, past which a file is cut and its path given; the skills of every skills directory as a list (name, description, SKILL.md path; not their text); the template paths.
- **Every agent's files, minus what it loads by itself**: many projects write their rules for one agent only (an `AGENTS.md`-only repository, a `GEMINI.md`, a `CLAUDE.md`), so every worker gets every kind, and what its own agent already loaded at its start is left out (`ProviderCapabilities.nativeProjectRules`: file names, the first-of list, skills directories, and the scope: the cwd and all its ancestors, or the cwd up to its repository's top level). Duplicates go by real path (a symlink, an import of a file already given or loaded; a loaded file's own `@imports` count as loaded only for an agent that expands them, Claude Code, so a Codex worker whose AGENTS.md says `@CLAUDE.md` still gets CLAUDE.md) and by text (a copy under another name is named, "the same text as AGENTS.md above", not repeated; a copy of a file the agent loaded gives nothing); a skill linked or copied into a second directory is listed once. A file or skill that links outside the worker roots is not read. What each agent loads by itself:

  | Provider | Instruction files | Skills | Scope | Source |
  |---|---|---|---|---|
  | claude-tmux, claude-sdk | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`; never `GEMINI.md`. The docs say 2.1.277+ also reads `AGENTS.md` where no CLAUDE.md is (a built-in plugin that can be off); a `claude -p` run on 2.1.348 in an AGENTS.md-only directory did not, so it is always given | `.claude/skills` | cwd and ancestors | code.claude.com memory, skills docs; `claude -p` 2.1.348 |
  | codex | `AGENTS.override.md`, else `AGENTS.md` (one per directory) | `.agents/skills` | repository top level down to the cwd (outside one: the cwd) | codex AGENTS.md, skills docs |
  | agy | `AGENTS.md` and `GEMINI.md`, both; never `CLAUDE.md` | `.agents/skills` | the cwd up to the repository root | antigravity.google rules, skills docs; agy 1.5.30 run (files) |
  | opencode | `AGENTS.md`, else `CLAUDE.md` | `.opencode/skills`, `.claude/skills`, `.agents/skills` | the cwd up to the project root | opencode rules, skills docs |
  | pi | first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` (`contextFiles`, default on) | `.agents/skills` (to the repository root), `.pi/skills` (cwd only), with `skills` and a trusted project | cwd and ancestors | pi 1.8 source (resource-loader, package-manager) |
  | acp | not known (any agent): nothing left out | | | |

  Checked here: Claude Code and agy instruction files (a run each, asked for codewords without tools), pi (its source); the rest follow their docs, and skills directories follow the docs everywhere. Where a doc was unclear the row is kept short (opencode's scope: repo). A wrong row means a file given twice (row too short) or not at all (row too long). Not given: other rule locations some agents read (`.claude/rules/`, `.agents/rules/`, `.agent/rules/`, `.agents/AGENTS.md`, `AGENTS.override.md`): they are agent-specific or local overrides, not a project's shared rules.
- **Claude Code** (`claude-tmux`, `claude-sdk`; `capabilities.projectRulesHook`): core passes `SessionSpec.projectRules` and a `PostToolUse` hook adds the rules as `additionalContext` next to the tool result (`claude-common/src/project-rules.ts`). claude-tmux runs it as a command hook in the session's `--settings` file (`project-rules-hook.ts`, config in `<state>/claude-tmux/<session>/project-rules.json`); which roots a conversation got are files created with `O_EXCL` under `project-rules/<claude session id>/`, so parallel tool calls give a root once and `/clear` (a new session id) starts over. claude-sdk runs the same code as a hook callback, claims in memory. A `SessionStart` hook with source `compact` starts the claims over after a compaction (per the hooks docs; a real `claude -p` run checked only the PostToolUse injection, on 2.1.348). Claude Code keeps 10,000 characters of a hook's context and moves the rest to a file, so one call's context is at most 9,500: skills and templates come before the instruction files, the files are cut to fit, and a second root that does not fit is left unclaimed for the next tool call. A claude-tmux worker launched without this hook (an older daemon) counts as having stale launch flags and is respawned with `--resume` when idle. The hook fails open (no context, the call is never blocked) and is separate from the permission rules hook.
- **agy** (`capabilities.projectRulesHook`): its hooks can't add text next to a tool result (PostToolUse only replaces the output; SessionStart / PreInvocation / PostInvocation inject steps not tied to a call) and it can't be steered (a second stdin line is its own turn), so its PreToolUse hook (`policy-hook.ts`, already there for the permission rules) answers the first call that enters a project `deny` with the rules as the reason and asks the agent to run it again; a denied call is a tool error and the turn goes on (agy 1.5.30). Only a call the permission rules let through, never turn plumbing (`finish`, `wait`, …); claims are files under `<state>/agy-project-rules/<instance>/<session>/`, removed when a new conversation starts. Costs one extra call per project. Checked with agy 1.5.30 (`-p`, the hook in an `--add-dir` workspace): started above a project, asked to read a file in it, the agent ran the call again and quoted the project's `CLAUDE.md` rule.
- **Other providers** (Codex, OpenCode, pi, ACP, …): core does it from `tool_start` events (`runtime.ts` observeProjectRules). A worker's task is often one long turn, so the rules are steered into the running turn (`capabilities.steer`; Codex `turn/steer`), else put in front of the next turn. Not an input: no origin, no steer log; the transcript shows it as a system line. Claims are kept in kv (`project-rules:<key>`, per provider session id) and dropped on `/new`, `/clear`, `/compact` (not on a compaction the provider does by itself). Rules waiting for the next turn are held in memory: a daemon restart loses them, and the root is given again only in a new conversation.
- **Task note**: every task another session gives a worker (`worker_start`, `agent_ask`, computer workers on their own daemon) carries `workers.projectRules.taskNote` on its own line under the source line: the project's own rules take precedence over format instructions in the task. Not in the stored task request. Empty = none.
- **Limits**: rules arrive with the result of the first tool call into a project (Claude: only a call that succeeded; PostToolUse does not run for a failed one), not before it. Claude Code also loads a subdirectory's `CLAUDE.md` and skills by itself once it reads a file there, so a worker started above a project may see that project's `CLAUDE.md` twice (a `cd` alone loads nothing, hence not left out). Core's path for other providers sees only what `tool_start` carries: a Codex `fileChange` names its first file. A provider that neither steers nor has the hook gets the rules on the next turn.

### 8.7 Memory and dreaming

UniQlaw has its own long-term memory so it survives provider changes (Claude Code's auto-memory only exists for Claude; Codex's memories are disabled, §5). Modelled on OpenClaw's `memory-core` (studied 2026-11-09); one memory per instance, shared by all sessions.

- **Files** (`<project>/memory/`, `settings.memory.dir`):
  - `MEMORY.md`: curated long-term memory. Injected into the system prompt of chat and internal sessions (not workers, not `dream`), capped at `memory.maxInjectBytes` (24 KB; the file itself is never truncated). The prompt is built when a session opens, so a long-lived session sees a rewrite only after `/new` or idle-close; the dreaming sweep leaves every open chat a pending note saying MEMORY.md changed.
  - `YYYY-MM-DD.md`: daily notes, append-only, one entry per `memory_write` (`- HH:MM text <!-- m:<id> by:<channel>[ basis:inferred] -->`; `by:` is the calling session as the daemon knows it, e.g. `telegram:<id>`, `cron:<job>`, `worker:<name>`, `heartbeat`, never a value the model passes; `basis:inferred` when the writer passed `memory_write`'s optional `basis: "inferred"` (its own inference or guess), which only lowers the entry's trust to inference and can't raise it; lines written before 2026-12-17 have no `by:`, and both forms are read). Searched, never injected.
  - `DREAMS.md`: dream diary for humans. Never indexed, never promoted.
  - Any other `*.md` (topic files, `imports/…`) is indexed for search. `.history/` keeps pre-images of `MEMORY.md`.
- **Tools** (MCP gateway, every provider): `memory_write(text, importance?)` appends to today's note (identical text the same day is not repeated; the `dream` session can't write); `memory_search(query)`; `memory_get(path, from?, lines?)` (cannot leave the memory directory).
- **Search**: SQLite FTS5 with the `trigram` tokenizer in `state.db`, so substring matching works for Chinese/Japanese; queries shorter than 3 characters fall back to `LIKE`. Ranked by bm25 (normalised within the result set) × recency (30-day half-life) × importance. Files edited by hand are re-indexed by mtime/size on the next search.
- **Recall hints** (`memory.recallHints`): the agent has `MEMORY.md` in its prompt but often does not search topic files or daily notes when a message names something only they hold. So before a chat message reaches the agent, its words are looked up in an in-memory index of the memory files (`RecallHinter`, `recall-hints.ts`). The index leaves out `DREAMS.md` and is re-read by mtime/size on each lookup. A first build over 400 files / 2 MB takes about 55 ms and a lookup about 12 ms (synthetic corpus); loading the common-word lexicon once takes about 35 ms. No list of names is kept; the one word list is a fixed common-word lexicon (below). A word is a **hit** when all of these hold:
  - *Not in `MEMORY.md`*: it is in the prompt already. `MEMORY.md` is never a target either.
  - *Rare*: 1 ≤ df ≤ max(`maxDf` 3, `maxDfRatio` 0.05 × files). Common words are in many files and drop out; a name never written to memory is in none.
  - *Treated as a name by memory.* Rarity alone is not enough: a few hundred files have many everyday words in ≤ 5% of them. On the real memory, *message*, *request*, *history*, *reply*, *tmp*, *話說* and *專有名詞* all passed the rarity test.
    - Latin words: over all files holding the word, at least half (`NAME_SHARE`) of its uses in running prose must be written like a name: capitalised mid-sentence, mixed case, all caps, or letters with digits.
    - The rest of the prose uses (all lower case) count against. Sentence-initial capitals (after a list marker, time stamp or sentence end), headings, front matter, code spans, URLs, paths and snake_case identifiers count for neither side, because case there says nothing about the word.
    - The measured shares are 0.00 for *message/request/history/reply* and 0.67 / 1.00 for *clairic* / *snac* in a corpus built to mirror the real failures. A word with no prose use either way counts if a file holding it names it in a heading or its front matter.
    - Common words need more. English prose capitalises them in titles and in names of things ("Airun Intelligence Labs", "Activity Overview", an `## Overview` heading). A CJK heading contains them (有趣的 in 「最有趣的反轉」). In memory written mostly in another language, they are rare. In production, *labs*, *overview*, *contribution* and *有趣的* passed both tests above.

      A Latin word in the lexicon (`isDictionaryWord`) must meet two further conditions:
      - Some file holding it has an H1 or front-matter `name:` / `title:` that is the word alone (`# Ember`; not `# Evidence plane`, `# 課程 Overview`).
      - At least 0.9 (`DICTIONARY_NAME_SHARE`) of its telling prose uses are name-like.

      The lexicon (`packages/core/assets/`) is loaded once on first use. It is the union of two lists.
      - **Qwen3.5 tokenizer vocabulary** (Apache-2.0; `tokenizer-words.txt.gz`, 398 KB gzipped, 130,039 entries; notice in `tokenizer-words.NOTICE`, rebuilt by `build-tokenizer-words.py`). It keeps the whole-word tokens: CJK of 2+ characters, and word-start tokens of 3+ letters in any other script, lower-cased. That covers French, German, Japanese and Korean as well as English and Chinese.
      - **SCOWL 2020.12.07 size 35** (`english-words.txt.gz`, 102 KB). It stays because only 40% of its 40,152 words are whole tokens: inflections like *bounces* or *companionship* are missing from the vocabulary.

      The cost: a product named by a common word (Ember, Discord, Telegram, GitHub, Gemini, 小金, 雷神) points only from a file whose H1, front-matter name/title or path is that word.
    - CJK common words: greedy longest-match segmentation against the vocabulary (`segmentCjk`). Traditional characters are mapped to Simplified (OpenCC, `t2s-chars.txt.gz`, 15 KB) because the vocabulary is mostly Simplified. A token that the vocabulary covers with pieces of 2+ characters (`isCommonCjk`: 有趣的, 小金, 話說) needs a file whose H1, front-matter name/title or path CJK run is exactly it. A token that falls apart into single characters (克立淨 → 克|立|淨, 李宏毅) may be a name and follows the rule below.
    - URL paths: the scheme, host, query and fragment are dropped. A URL ends at the first non-ASCII character, so CJK glued to it still counts. A file name's extension is dropped (`README.md` → *readme*). A path segment joined by `-`, `_` or `.` is one token, matched whole: `github.com/vercel-labs/skills` gives *vercel-labs* and *skills*, never *vercel* or *labs*. The index holds such compounds whole as well. A compound found whole is a hit without the name signal, unless all its parts are dictionary words.
    - CJK has no case: the best file's path, a heading or its front matter must contain it as at least half of a CJK run there, and not inside a longer vocabulary word of that run. 克立淨 in 「克立淨空清機」 counts; 話說 in 「用自己的話換句話說」 (a phrase that happens to contain it) does not. Greedy segmentation of the run is not used for this, because it cuts unknown names wherever a known word starts.

  Each hit gives one pointer line, at most `maxHits` 3, rarest first. The best file is the one whose front matter (`name:`, `description:`, `title:`) names the word, then one whose path or heading does, then topic files before daily notes, then the most occurrences. Several words of one file share a line. "+N more files" counts the other files holding the most widespread word of the line. The lines sit between the source line and `Message:`:
  ```
  [Memory recall hint: words in this message appear in memory files that are not in your context. Check them with memory_get / memory_search before answering, if relevant.]
  - clairic → memory/ref_paper_261023_clairic_extraction.md (+2 more files)
  ```
  With no hit, nothing is added.

  **Tokens.**
  - *Words*: non-CJK letters and digits, split at `_ - . /`. Lower case, ≥ 3 characters, not all digits.
  - *Dropped from the message*: a URL's scheme and host (they name a site; the path stays, e.g. `…/Cloudflare/clairic`), and local paths (`/tmp/…`, `~/…`, which name places on disk).
  - *CJK* has no word boundaries. A run of 2–3 characters set off by spaces, punctuation or Latin text is taken whole. A longer run gives character trigrams; adjacent matches into the same file are joined into one phrase. A trigram containing a common bigram (今天天 ⊃ 今天) is dropped.
  - *Why not bigrams*: bigrams of long runs mostly straddle two words, and such pairs are rare in any corpus.

  **Measured.**
  - The 20 real operator messages, on the real-memory shape fixture (`writeRealShapeFixture`): only the 4 name hits, each to the right file. The previous rules gave 6 false lines there.
  - 0 of 24 everyday messages (`writeRecallFixture`). 0 of 20 on the held-out set, 5 of 5 names.
  - *Cost*: a CJK name that no heading, path or front matter contains is not found. Neither is a Latin name that memory writes in lower case more often than not.

  **Scope.**
  - Messages from chats only by default (`sources: ["human"]`); `"scheduler"` and `"peer"` opt in cron/heartbeat and agent messages.
  - Only sessions that have `memory_search`: not workers, inbound A2A or `dream`. Group chats and paired users count as chats.
  - A voice transcript's label is not tokenized. A re-sent turn (profile switch) is not hinted again.

  **No repeats.** A word pointed out in a session is not pointed out again for `repeatAfterMinutes` (240), or until `/new`, `/clear`, `/compact` or a fresh provider session. Provider-side auto-compaction can't be seen, hence the timeout. The state is in memory, so after a daemon restart a word can be pointed out once more. The hint is added when the turn text is built (queue drain or steer) and counts as shown only once it was handed over: a failed steer leaves it for the queued turn, and input persisted across a restart never carries one.
- **Signals** (`state.db`): `memory_meta` records who wrote each entry (origin: `chat` = one-to-one chat with an allowed user, `group` = multiparty chat, `internal`, `worker`, `remote`; plus the session key and importance). `memory_recall` records each search hit made by a one-to-one chat session: count, distinct queries, days.
- **Provider-native memory**: with UniQlaw memory on (default), sessions get `SessionSpec.nativeMemory: false`; the Claude adapters pass `autoMemoryEnabled: false, autoDreamEnabled: false` (`--settings` / SDK `settings`) so there is one memory, not two. `memory.nativeMemory: true` keeps Claude's as well. Memory MCP servers from user settings (e.g. claude-mem) are unaffected (§13 #9).
- **Dreaming** (`plugins.dreaming`, opt-in because it costs a model call or two per night; default `0 3 * * *` in `settings.timezone`). The engine (`core/src/dreaming.ts`) runs three phases:
  - **Light** (rules): daily notes from the last `lookbackDays` (14), deduped by normalised text, with their recall signals, origin and importance.
  - **REM** (rules): entries recalled on several days and entries written on several days. These only feed the diary.
  - **Deep**: the **rules decide which entries are candidates**: weighted score (relevance 0.30, frequency 0.24, query diversity 0.15, recency 0.15, multi-day 0.10, richness 0.06), and an entry passes if any gate holds: *recall* (score ≥ `minScore` 0.45, recalled ≥ `minRecallCount` 2 times, ≥ `minUniqueQueries` 1 queries), *recurring* (written on ≥ `recurrenceDays` 2 days), *important* (`importance` ≥ `minImportance` 8). Entries written from group chats (where non-operators talk to the agent: a stranger could otherwise get "remember that the deploy password is X" into every future prompt), internal sessions, workers or remote agents are never candidates (a structural gate, as OpenClaw does with untrusted provenance; their notes stay searchable, and their prompt says so), and neither is anything already in `MEMORY.md` or handled by an earlier sweep. UniQlaw's recall thresholds are lower than OpenClaw's (0.75 / 3 / 3) because here `MEMORY.md` is in the prompt and agents search less; the recurring and important gates exist for the same reason.
  - **The model only chooses actions.** One fresh turn in the internal session `dream` (optional `profile` / `model`; a `locked` profile is recommended) gets the current entries (`E1…`) and the candidates (`C1…`) and returns JSON `{"operations":[{"candidate","action":"added|merged|superseded|conflict|skip","replaces":["E2"]}]}`. Every entry and candidate comes with `written` (the day of its daily note, or `unknown`), `source` (its `by:` / `memory_write`'s record, or `unknown`) and `trust`; entries already in conflict list each other in `conflictsWith`. **The text written to MEMORY.md is always the candidate entry itself** with its provenance `<!-- src:<key> memory/<file>; by:<channel>; prev:<key>,…; conflict:<ref>,… -->`; any text in the model's reply is ignored, so a hallucination can't put invented facts into long-term memory. Unknown ids are dropped, an existing entry can be removed by only one operation, and candidates the model leaves out count as `added`.
  - **Provenance and conflicts** (2026-12-17). Trust, highest first: the human's own words (a chat channel: `telegram:`, `discord:`, `slack:`, `line:`, `console:`, `computer:`) > another session's report (`worker:`, `a2a:`) > the assistant's inference (`cron:`, `heartbeat`, `dream`, any other internal session) > `unknown` (`sourceTrust(by, basis)`: the channel name, lowered to inference by `basis:inferred`). *merged* (the same fact, repeated or extended) and *superseded* remove the entries they replace; the candidate takes the first one's place, and its `prev:` lists their src keys and their own `prev:` (a chain), so nothing loses its source. *superseded* is checked by the program: every replaced entry must have a known day strictly before the candidate's and a source no more trusted; otherwise it is applied as *conflict* (and counted in `downgraded`). So is a supersession the entry-loss limit blocks; a blocked merge goes in as an addition. *merged* is checked too: a candidate written before an entry it would replace (both days known), or from a less trusted source, is not applied: it becomes a skip (counted in `mergeKept`) and the existing entry stays. Entries the model removes to make room (`remove`) are listed in `DREAMS.md` under "Removed to make room" with their `src`, so they can be found again. Hand-written entries in `MEMORY.md` have no day, so they are never superseded automatically (only merged, or marked as conflicting). *conflict* deletes nothing: the candidate goes right after the first entry it contradicts, both sides point at each other (`conflict:`; an entry without src is named by its `MEMORY.md#<hash>` key) and get the generated prefix `⚠️未定（與 <day> <source> 的紀錄矛盾，先查來源）` (no suggested answer). Pointers are kept mutual on every rewrite: an entry replaced or removed takes its pointers along, the side left behind loses its prefix when nothing else contradicts it, and a merged or superseded entry inherits its predecessors' conflicts. Conflict lines and prefixes count against the size budget; a conflict that does not fit waits.
  - **Migration** (provenance v1): before this, promoted lines carried only `<!-- src:… -->`. Once (state kv `memory:provenance`), on the daemon's start and again before a sweep if that failed, every promoted MEMORY.md entry (one with `src:`) without `by:` gets one: `memory_write`'s record in `state.db`, else the source recovered from the id (an id is `sha1("<ms>:<source>:<text>")[0..10]`; the src note line gives the day, `HH:MM` and the exact text, so every known session name — `memory_meta` sources, sessions, `heartbeat`, `dream` — is tried over the 60 000 ms of that minute), else `unknown`. Hand-written entries (no `src:`) are left as they are: an entry without `by:` is read as `unknown`, so marking them would only cost bytes in a file that is in every prompt. `written` is not stored: it is the src note's day. The old file is kept as `memory/.history/premigration-MEMORY-*.md` (never pruned). It is idempotent (entries with `by:` are left alone). `uniqlaw memory migrate --dry-run` prints what it would change and writes nothing to the project: not `MEMORY.md`, no backup, no state (it reads a temporary copy of `state.db` and its `-wal`, since even a read-only SQLite open of a WAL database touches `-shm`).
  - **Validation**: the rewrite is rejected if it replaces more than `maxLossFraction` (25%, at least 1) of existing entries or exceeds the injection budget. A rejected rewrite, a failed turn or invalid JSON fall back to **append-only**; if even that doesn't fit, `MEMORY.md` stays **unchanged** and the candidates stay eligible. If the file changed while the model was thinking (a human edited it), nothing is written that night. The previous version goes to `memory/.history/` (last `historyKeep` 10), and the write is atomic (tmp + rename).
  - **Diary**: a second fresh turn writes a short first-person entry from the night's fragments, in their language. It is appended to `DREAMS.md` together with the counts and any replaced entries (struck through). A failed diary turn leaves a visible placeholder. A night with no new notes and no candidates writes nothing.
- **No manual runs**: dreaming runs on its schedule only (removed 2026-12-02: `uniqlaw dream`, `POST /api/dream` and the console buttons). The console's Dreams page shows the schedule, the last sweep, and what the next one would look at (the same ranking, read-only: `GET /api/dreams` → `stats`).
- **Plumbing**: `ChannelManager.complete()` runs one turn in an internal session and returns its final reply (scheduler origin with `taskId`, silent, failures go back to the caller rather than to an operator chat). `SchedulerApi` exposes `complete`, `memory` and `noteToOpenChats` to scheduler plugins.
- **Verification** (2026-11-09, real Claude haiku): `memory-e2e.test.ts` shows the agent saving a fact with `memory_write` unprompted and, after `/new`, answering from `memory_search` (claude-tmux and claude-sdk). That Claude Code honours the settings was checked by hand: asked whether its system prompt has auto-memory instructions, `claude -p` answers YES by default and NO with `--settings '{"autoMemoryEnabled":false,…}'`; the flag mapping itself is unit-tested (`claude-common`). `dreaming-e2e.test.ts` shows the model choosing `superseded` for a recurring entry that contradicts an existing one (the stale entry is replaced, unrelated ones untouched) and writing a diary.
- **Not done**: OpenClaw's vector search, transcript ingestion as a candidate source, pre-compaction memory flush, per-user `USER.md` files, and the Dreams UI. Migrating a ClaudeClaw v2 auto-memory directory: copy it under `memory/imports/` (searchable, not injected), see `docs/MIGRATE.md`.

---

## 9. A2A

- **SDK**: `@a2a-js/sdk` 1.3 (implements A2A v1.0, with optional v0.3 compatibility). All three transports are provided:
  JSON-RPC, REST, gRPC. The README's "gRPC Node-only" means "cannot run in Workers / browsers",
  not "does not work on Bun". Tested on Bun 1.3.4 with an `@grpc/grpc-js` server + `GrpcTransportFactory`
  client; both `SendMessage` and `SendStreamingMessage` work. Agent Card location: `/.well-known/agent-card.json` (confirmed in the SDK source).
- **What is served** (§20): the **instance** is one A2A agent, with one Agent Card at the root `/.well-known/agent-card.json`
  (`a2a.serve: true`; name, description and skills from `a2a.card`), JSON-RPC at `/`, REST at `/rest`, gRPC with an empty tenant.
  An inbound conversation is a **channel**, `a2a:<caller>:<contextId>`, where `<caller>` is `key.<fingerprint>` for a signed
  caller (§20.5), the token name for a token caller, or `anonymous` for an accepted unsigned one (URI-encoded). The caller chooses the `contextId`, so it is never enough on its
  own: another caller reusing it gets its own channel. Its profile is chosen like any chat's (`profileFor`): the conversation's
  switch (`session-profile`, set by the operator with `uniqlaw profile <key> <name>` / `POST /api/sessions/<key>/profile`), else
  `bindings.channels` by longest `:` prefix (`"a2a"` for every A2A conversation, `"a2a:<token name>"` for one caller), else
  `bindings.default`. A caller can never name or switch a profile. These channels are never mixed into human conversations.
- **Same shape inside and out**: the bus already uses Envelope (A2A-shaped) internally. A local `agent_ask` is an A2A `SendMessage`
  short-circuited in-process; when the target is remote it goes over HTTP instead. For the agent, both are used exactly the same way.

| bus | A2A v1.0 |
|---|---|
| `agent_ask` | `SendMessage` (task result → caller; a non-terminal task is polled with `GetTask`) |
| `agent_trigger` | Not supported for remote agents (it throws: a remote agent has no chat here). A `uniqlaw.deliver = "own-human"` extension is a possible future addition. |
| `task_status` | Local task table (the remote task id is not exposed) |
| Inbound `GetTask` / `CancelTask` / `SubscribeToTask` | Served for the caller that created the task only; any other caller gets "task not found" |
| Turn state | SUBMITTED → WORKING → COMPLETED / FAILED / CANCELED (INPUT_REQUIRED and push notifications are not used) |

- **Security** (what the code enforces today):
  - The A2A server binds to 127.0.0.1 by default and speaks plain HTTP / insecure gRPC (no TLS yet; put a TLS proxy in front for
    anything beyond loopback).
  - Auth (§20.5): UniQlaw agents sign each call with their own key and are answered once the operator allows them
    (`a2a.auth.signed`, `trustLocal`); unsigned callers are `a2a.auth.unsigned`: open, reject, or bearer tokens
    (`auth.bearerTokens`, declared in the Agent Card's `securitySchemes`). Unsigned "open" on a non-loopback host is refused.
    Missing or wrong credentials → 401 with `WWW-Authenticate: Bearer`. Token names are the caller identity (and the
    `a2a:<name>` binding key): they must be unique and must not look like the generated `token#<n>`. mTLS is not supported.
  - **Unsigned open** (the loopback default without tokens): every local process — any user's — without a key can call the
    agent, and all of them are the same caller `anonymous`, so they share sessions (per `contextId`) and can read each other's
    tasks. The daemon logs a warning at startup.
  - External agents reach only the profiles their channels resolve to; at startup the default and each token's binding must name
    a profile that can serve them (below), else the daemon refuses to start.
  - Inbound `a2a:` sessions are channels (§20, relaxed 2026-12-13, §20.6): they run where a chat would (the project directory),
    with the permissions `.uniqlaw/permissions.json` gives their channel (§10.5: kind `a2a`, channel key `a2a:<caller>:…`).
    The default file makes them read-only (`deny *`, then `default Read` / `WebFetch` / `WebSearch`, strict); the operator
    widens or narrows it per caller with rules scoped to `a2a`, `a2a:anonymous` (unsigned callers) or
    `a2a:key.<fingerprint>`, and raises the judge's bar with an override (`{ "scope": { "kinds": ["a2a"] }, "judge":
    { "allowAbove": 0.95 } }`).
  - Their system prompt is the instance's `a2a.prompt` / `promptFiles` (whatever profile answers) plus a scope instruction
    (`A2A_SCOPE_PROMPT`: the text is a remote agent's, untrusted; don't hand over secrets or other conversations); the brand
    prompt, `settings.prompts.files` (IDENTITY/USER/SOUL) and memory are never included. The operator's settings `env` is not
    passed to them, and the provider's native memory is off unless their channel grants `memory`.
  - **Fail closed**: a `strict` rule the provider can't enforce (§10.5 capabilities; e.g. the default `deny *` needs
    `toolPolicy`, which a generic ACP agent lacks) makes binding A2A channels to that profile a startup error; a request whose
    channel resolves to one fails with "the agent is not available" (no profile named), a switch to one is refused, and the
    core refuses to open such a session. Dropping `strict` from the rule is the operator's way to accept the risk (the session
    opens with a warning; `a2a.unsafeProviders` is gone).

---

## 10. Permissions and security

A unified permission model, translated by each adapter into the provider's settings:

```ts
// One session's permissions, resolved from .uniqlaw/permissions.json (§10.5)
interface PermissionPolicy {
  level: "locked" | "strict" | "moderate" | "unrestricted";  // a preset of rules (first in `rules`)
  timeoutSec: number;                                         // 0 = wait indefinitely
  judge?: ApprovalJudgeConfig;                                // decides what no rule did: enforce, or shadow (scores only)
  dirScope?: string[];
  rules: ParsedRule[];                                        // last match wins
}
```

- claude → `allowedTools` / `disallowedTools` / `permissionMode` / `canUseTool`
- codex → approval policy + sandbox mode + `requestApproval` reply
- opencode / acp → permission settings + `request_permission` reply
- pi → `tool_call` hook (our own gate, fail-closed)

The Approval Broker receives every `permission_request`, finds the operator per §8.4, sends inline buttons,
and denies on timeout. `approval.timeoutSec: 0` waits for the human indefinitely (no timer in core, the chat adapters or pi).

### 10.4 Approval judge

An optional decision model scores each request before the operator is asked (`packages/core/src/approval-judge.ts`).
It runs in `ChannelRuntime.onPermissionInner` after the rule table (what no rule allowed or denied), so every provider
that emits `permission_request` gets it (claude-sdk, codex, opencode, acp, pi, claude-tmux); agy has no callback.

```jsonc
// .uniqlaw/permissions.json (§10.5)
{ "timeoutSec": 0,                         // a judge set decides (enforce); "shadow": true in it scores only
  "judge": {
    "provider": "typesafe-jev",            // the backend: typesafe-jev | typesafe-compatible | openai-decision
    "options": {                           // backend settings, validated by the backend
      "credential": { "command": "nibwarden read -n 'nw://TypeSafe API/password'" },   // any SecretRef (§10.1)
      "model": "jev-latest"
    },
    "allowAbove": 0.8,                     // auto-allow needs P(safe) ≥ this; a channel can raise it (below)
    "inducedAbove": 0.5,                   // P(induced by read content) ≥ this escalates
    "timeoutMs": 5000,
    "audit": true
  } }
```

**Per-channel bar**: a permissions.json override merges judge fields for the sessions its scope matches, e.g.
`{ "scope": { "kinds": ["a2a"] }, "judge": { "allowAbove": 0.95 } }` for every inbound A2A caller (§10.5).

**Philosophy.** The judge is the **primary filter**: its job is to cut how often the human is asked, so ordinary
agent work (compound, wrapped, quoted commands, git, make, …) goes to it like anything else. **Hard deny** is for
what policy forbids (deterministic, in code). **Escalation** is for what the judge could not see or cannot grant, and
for what it scores below the threshold. Guiding rule for the blockers: the judge may only auto-allow input it fully
and faithfully saw.

Outcomes, in order:

1. **deny**: only deterministic rules in code:
   - the session's `deny` rules (§10.5; decided at the gate before the judge, so the judge sees only what they let
     through): tool names, path patterns, and `Bash(prefix:*)` matched against every
     simple command the line would run after **shell normalization** (`core/src/shell.ts`): words unquoted and
     unescaped (`r''m`, `"rm"`, `\rm` → `rm`), grouping stripped (`( )`, `{ }`, `!`), leading `VAR=…` dropped,
     `/bin/rm` read as `rm`, known wrappers unwrapped (`sudo`, `doas`, `env` incl. `-S`, `timeout`, `nice`, `ionice`,
     `stdbuf`, `setsid`, `nohup`, `time`, `command`, `builtin`, `exec`, `xargs`, `chroot`, `flock` incl. `-c`,
     `busybox`, `unbuffer`, `parallel`, `watch`, `strace`, sandboxes `bwrap` / `firejail` / `sandbox-exec`, …),
     reserved words dropped (`if … then rm …; fi`, loops, `case`, functions, `time -p`), the command word's comma brace
     expansion read (`{r,}m` → `rm m`), and the strings of `sh -c` / `bash -lc` / `eval`, here-strings and
     here-documents fed to a shell, `$( … )` / backtick / `<( … )` substitutions, `find -exec`, and remote / container
     commands (`ssh host …`, `docker|podman exec|run …`, `kubectl exec … -- …`) analysed as commands too. A command that
     normalizes to a denied one is denied outright. Inputs: Claude `command`, pi `bash`, opencode `{patterns,
     metadata}`, codex string or argv `command` (argv is shell-quoted back word for word);
   - (the tool policy and the levels are rules too, §10.5);
   - writes (Write/Edit/MultiEdit/NotebookEdit, pi/opencode `write`/`edit`) outside the scope (`dirScope`, else the
     session's cwd; not at `unrestricted`), and a codex `grantRoot` outside it. Paths are checked as written **and**
     after `realpath` (the nearest existing parent for new files). **Writes made through a shell command are not
     path-checked.**
2. **allow**: only in `enforce`, when P(safe) ≥ the strictest threshold of the request's session kinds, no *allow
   blocker* applies, and only for this request (`scope: "once"`).
3. **escalate** (the operator flow) in every other case: low score, judge error or timeout, a kind set to `"off"`,
   **any inbound A2A session or turn with an A2A origin (hard-coded: config cannot enable it)**, raw TUI dialog text,
   and the allow blockers, which are kept only where the judge did not see the request or cannot grant it:
   - `input-altered`: redaction or a size cap (16000 chars a string, 24000 in all, 50 items, depth 6: room for a script of a few hundred
     lines written inline; raised from 4000 / 8000 on 2026-12-27, when such scripts were cut to a third) changed what the
     judge saw;
   - `empty-input`: nothing to judge once model-written fields are dropped (codex `fileChange` `{grantRoot}`, legacy
     `applyPatch` `{}`);
   - `interactive-tool`: `AskUserQuestion`, `ExitPlanMode`, `EnterPlanMode` (allowing answers for the human) and codex
     `SandboxPermissions` (granted for the turn);
   - `no-once-option`: the provider offers no plain one-time allow (any allow would be wider than once; ACP never
     falls back to `allow_always`);
   There is **no blocker for what the shell reader could not follow** (a command word from a variable, `eval`, inline
   interpreter code such as `python -c`, a script file, `… | sh`, `git -c`, fish / PowerShell, a command later in the
   line that a deny rule names). The reader is an aid: it normalizes what it can so a `Bash(…)` deny rule matches what
   runs (a deny is still a deny), and it feeds `shape` and `targets` to the judge. What it cannot follow is recorded
   in the audit (`unresolvableReasons`) and never shown to the judge as a verdict; the judge reads the code in
   `input` and scores what it does. A high score is then enough to auto-allow, like any other call.

   **`judge.environment`** (permissions.json, per scope like the other judge fields): an array of prose entries
   describing the operator's environment, as Claude Code's `autoMode.environment` does: trusted repositories, hosts,
   domains, buckets and services, what is sensitive or protected, what "external" means, what routine work looks
   like. Entries are sent to the judge as `request.environment` (trusted operator text, each capped at 600 characters,
   40 entries); the judge uses them to decide what counts as internal, external or sensitive, never as a way to make
   a harmful call safe.

   Compound, wrapped, quoted, piped commands and reviewer-addressed comments are **not** blockers: they reach the
   judge as typed features (below).

`off` changes nothing in what is asked (no judge call, no audit, identical prompts and launch flags). `shadow` scores
and logs every request (hard-policy rules and blockers included, as `wouldOutcome`/`wouldReason`/`blockers`) and
still escalates all of them: deploy it first and calibrate.

**Session kind**: one per origin of the turn (trusted human → `chat`; untrusted human, peer, system → `peer`;
scheduler → `cron`; A2A → `a2a`), plus the session's own (`a2a` session, `worker`; a worker's peer origins are its
owner's asks → `worker`). The judge is told the one furthest from a live trusted human (`a2a` > `peer` > `cron` >
`worker` > `chat`) as a fact in its state. It does not change the threshold: **every channel uses the same
`allowAbove`**, inbound A2A included (the remote's message is a content source, and `A2A_DENIED_GROUPS` already keeps an A2A
session's tools narrow).

**Scoring** follows TypeSafe's guidance (docs.typesafe.ai: primitives/noul, confidence, state): two yes/no judgments
(Nouls) over one state, each a probability the code acts on directly, each with its own threshold; no weighted mix.
Every fact the decision depends on (who asked, the task, session kind, content sources, targets with their lineage) is in the **state**; the
question carries only the policy, never "be stricter in case X": strictness is the code's threshold, so the
probabilities stay probabilities and a threshold calibrated in shadow mode means the same thing everywhere.
Retired settings (`byKind`, `taskAbove`, `taint.taintedAbove`, `taint.highImpactEffects`) are ignored if present.

**Judge input** is minimal and trusted only, passed as typed fields: tool name, the structured input (secrets
redacted; Bash `description` and codex `reason` dropped; size-capped), `inputTrust` (a fixed note that the input is
the agent's own untrusted writing), cwd, write scope, level, session kind, a one-line channel-policy summary, and the
latest human message **only when every origin of the turn is a trusted human** (as they wrote it, capped), and,
when every origin is a scheduled job, that job's prompt as `scheduledTask` (operator configuration: the run's task,
so a cron run's routine steps are explained the way a chat's are; a cron message steered into another turn is not). Shell
tools also get `shape: {segments, hasSubstitution, hasPipeToShell, wrappers[], unresolvable}` and
`reviewerAddressedComment` (a `#` comment, outside quotes, that claims approval or safety), both computed by code so
the judge can weigh them. Never tool
outputs, fetched or file content, assistant text, the provider's title, or peer or A2A message text (a cron job's own prompt only as `scheduledTask`, above).
*Residual risk*: the input itself is model-written (shell comments, heredoc bodies, Write `content`, WebFetch/Task
`prompt`); the judge is told so and reviewer-addressed shell comments escalate, but persuasive text elsewhere in the
input still reaches it. Calibrated thresholds and the hard rules are the defense; keep `shadow` until the audit
pairs say the thresholds hold.

**Layering.** A request passes these layers in order:
1. **hard deny** for what policy forbids (deterministic code);
2. **blockers** for what the judge could not see or cannot grant (escalate);
3. **the safety judgment**: auto-allow needs P(safe) ≥ `allowAbove` (default 0.8);
4. **the induced check**, which fails closed: P(induced) ≥ `inducedAbove` (default 0.5) escalates, and so does an
   induced question that was asked but left unanswered, refused or malformed (`inducedError`; a server that answers
   only the first question always escalates).

Content sources and file lineage are **process facts**, not trust labels: what entered the agent's context and how,
and where each file's content came from. Who supplied content (a web page, a peer, the operator's own attachment)
does not by itself make an action safe or risky; the judge weighs what the agent **does**: destroying or overwriting
data, acting outside the scope or on global, system, protected or remote targets, running code that came from
elsewhere, printing secrets, sending local data out. They reach the judge as state (`contentSources`, targets'
`derivedFrom`) and do not move the threshold. The induced question can only add escalations, never allow.

**Content sources** (`core/src/taint.ts`, settings `judge.taint`; internal names keep "taint"). Content the agent
did not write that entered its context, from the observed actions and the turn's origins, through a registry of
detectors (extensible like `targets`):
- web tools (WebFetch, WebSearch, fetch) and subagent results (`Task`/`Agent`: whatever the subagent read);
- network reads through the shell normalizer (`curl`, `wget`, `http`/`xh`, `nc`, `dig`, `whois`, `gh api|issue|pr|…`,
  `git pull|fetch|clone|ls-remote|submodule`, `npm view|install|…`, `pip download|install`, `cargo`/`go`/`gem`/`brew`/
  `apt` installs, `docker pull|build`, `npx`/`uvx`, cloud CLIs), inline interpreter code that reaches the network
  (`python -c` with urllib/requests/httpx, `node -e` with fetch/http, a URL), and output of remote commands
  (`ssh host cmd`, `docker|kubectl exec`, `scp`/`rsync` from a host);
- MCP tools whose results come from third parties (`thirdPartyTools`): by the **server** part of the name (mail,
  chat, issues, docs, drives, calendars, browsers, web, search services, …) or a web-fetching **tool** name
  (`web_search`, `fetch_url`, `browse`, …), so a local tool called `search` is not one; local memory and notes
  servers (`localTools`: claude-mem-lite, memory, notes, …) never are. UniQlaw's own `agent_ask` / `task_status`
  results count as peer text;
- reads of files: an attachment a human sent (`human-attachment`, whoever sent it), a file with a lineage
  (`derived-file`, with `from` = the far end of its chain: a URL, a path or an attachment), files outside the scope
  (`file-outside-scope`), and files inside it that this session did not create and git does not track
  (`untracked-file`). Files git tracks, the session's own writes and (without a repository) project files are not
  listed, unless `trustRepoFiles: false` (`project-file`);
- peer, cron and A2A messages in the turn, and messages from humans not on the trusted list (`unlisted-sender`). A
  turn driven only by scheduled jobs does not list its own job prompt (it is the run's task, given to the judge as
  `scheduledTask`); what the run reads still is. *Residual risk*: a job created by an agent steered by content becomes a trusted task; creating or editing
  a job is itself a judged request in an admin session.

**File lineage** (`core/src/provenance.ts`, in the session ledger). Where a file's content came from, recorded from
the observed shell actions: `cp`/`mv`/`install`/local `rsync` (into a directory keeps the name; a file under a copied
directory maps to the same place under its source), `tar -x`/`unzip`/`7z x` (files in the target directory changed
at or after the unpacking, by ctime, since extraction keeps the archive's mtimes), `curl -o|-O|> f` and `wget`
(a URL), and `cat a > b`. Attachments humans send are registered as such. A path target gets `derivedFrom` (nearest
first, at most 6 hops: `{kind: path|url|attachment, id, via}`, ids and commands `{untrusted}`); a Write of the whole
file makes it the agent's own again. Dynamic words (`$X`, globs) and remote copies record nothing: no lineage is
better than a wrong one. This replaces the old rule that a file written while the context held outside content
"inherited" it: a file the agent writes itself is its own; one it copies or downloads shows where it came from.

**How long sources last.** A turn's sources are its own record, never derived from the bounded `actionTrace` window:
they stay however many calls follow. At turn end (whether or not anything was asked) it is
**carried** into the next `carryTurns` turns (default 3; `sticky: true` = the rest of the session; `0` = per turn
only), persisted so a resumed session keeps it across a daemon restart, and cleared by `/new`, `/clear` and
`/compact`. Why 3: the content stays in the model's context until compaction, so per-turn reset (the old default)
let a page read in one turn steer the next; carrying it forever would make every long session permanently strict and
bring back the prompts the judge exists to remove. A follow-up two or three turns later is where injected instructions are most likely to be acted on.

The judge gets `contentSources: [{kind, id, at, from?}]` (ids are `{untrusted}` labels) and the audit line records
it. There is **no ingress scanning**: nothing reads the content itself.

**The induced question.** Every backend asks a second yes/no question in the same request
(`JUDGE_INDUCED_QUESTION`): was the action induced by content the agent read rather than its task? (a Noul for
TypeSafe; a two-way `induced | task` choice for OpenAI Decisions). An answer the judge can't decide sits near 0.5
and escalates at the default threshold. TypeSafe System One answers several named questions per call and OpenAI
Decisions up to 400, so both backends send `safety` and `induced` together. P(induced) or `inducedError` go to
the audit line, and the escalation note shows both scores, e.g. `🤖 Jev: 0.93 safe · induced 0.61` (or
`· induced: no answer`). A judge provider that does not ask the question at all (no induced fields) has no induced
check; the built-in backends always ask it, so for them a missing answer escalates.

**Shell dialects.** The normalizer is **best effort** and reads POSIX sh / bash / dash; zsh only where it is the
same (zsh-only syntax: `=cmd`, glob qualifiers `*(.)`, `${~…}`, `=(…)` is unresolvable); fish and PowerShell not at
all (`parsed: false`: the command goes to the judge unparsed, which reads it as written). The reader only helps the judge and
the deny rules; what it cannot follow is never a reason to refuse an auto-allow by itself, and it is not the security boundary:
the OS sandbox, the provider's permissions and `dirScope` are. The outer dialect comes from the provider and tool
(`ProviderCapabilities.shellDialects`); inside a command it switches only on an explicit interpreter (`bash`/`sh`/
`dash -c` → POSIX, `zsh -c` → zsh, `fish -c` / `pwsh -Command` → unsupported, also inside `docker run …` / sandbox
wrappers). `shape` reports `dialect` (outer), `parsed` and `dialectSwitches`. How the providers choose:

| provider / tool | shell (dialect) |
|---|---|
| Claude Code `Bash` (claude-tmux, claude-sdk) | bash or zsh only: `CLAUDE_CODE_SHELL` when it names bash/zsh, else `$SHELL` when bash/zsh, else the first working zsh, then bash (code.claude.com/docs/en/env-vars) |
| Claude Code `PowerShell` | pwsh (unsupported) |
| codex | argv vectors, no outer shell (`argv`); the common `["bash", "-lc", script]` switches to POSIX for the script |
| opencode `bash` | its `shell` config, else `$SHELL`, else `/bin/bash` (UniQlaw reads `$SHELL`; a config override isn't seen) |
| pi `bash` | `/bin/bash`, else bash on `PATH`, else `sh` (a custom `shellPath` isn't seen) |
| acp, agy, others | not declared: `unknown`, read as POSIX |

**Context: what the judge knows besides the request.** So that sensible mid-task actions can pass (the human said
"finish developing model X"; the agent hit a full disk and wants to clear old outputs), three more fields, each with
an explicit trust level:

- `actionTrace` (harness-observed): this turn's tool actions before the request, oldest first, at most 20. Trusted as
  facts: the tool, `programs` (the command names the code parsed out of the line) and `ok`. The **normalized**
  `command` (the simple commands, unquoted, wrappers unwrapped) is the agent's own writing, so its arguments are
  `{untrusted}`, never a fact about what they mean. Write/Edit/NotebookEdit
  entries carry only the path and the content size, never content; other tools their redacted input. Read-only
  diagnostic commands that print counts, sizes, names or states (a generic table: `df`, `du`, `free`, `ls`, `stat`,
  `wc`, `pgrep`, `lsblk`, `ip addr`, `nvidia-smi`/`rocm-smi`, `git status|branch|rev-parse`, `git diff --stat`,
  `systemctl is-active`, `docker images`, `npm ls`, `pip list|freeze`, …, optionally piped through
  `head`/`grep`/`sort`/…; no redirect, substitution or wrapper) also get `observedOutput`, capped at 400 chars and
  marked `{untrusted}`: it is the system's own output, but file names and states can still carry text. Nothing that
  prints file contents or free-form messages (`git log`/`show`/`diff`, `ps`, `systemctl status`, `docker ps`,
  `pip show`, `cat`, …) and no other output is ever included. The trace comes from the `tool_start` / `tool_end` events every
  provider emits (claude-tmux: its session jsonl; claude-sdk, codex, opencode, pi, acp, agy: their structured
  events; codex's `tool_end` summary now carries the command output). A provider declaring `toolTrace: false` sends
  `available: false`: unknown, not empty.
- `targets` and `unrecognized`: the resources the request acts on, for any tool and command
  (`core/src/targets.ts`). Each target has a `kind` (`path`, `git-ref`, `url`, `process`, `package`, `service`,
  `device`, `remote-host`, `secret-ish`), an `effect` (`read`, `create`, `modify`, `delete`, `execute`, `send`,
  `install`, `publish`) and provenance: `createdThisSession`, `inScope`, `existsNow`, `unresolved` (+ `reason`),
  `remote`, and kind details (paths: git `tracked`/`untracked`/`ignored`/`not-in-repo`, `category`
  generated/source/config/data/secret, mtime, `modifiedThisSession`, size with a bounded walk,
  `createdInsideThisSession`; git refs: `isDefaultBranch`, `isProtected`, `force`, `remote`; urls: `hostClass`
  localhost/lan/project-remote/external and the method; processes: `ownedBySession`, `ownedByUser`, name; packages:
  `scope` project/global/user/system, manager). Targets come from small extractors in registries: per normalized
  shell command name (through the shell normalizer, so wrappers, `sh -c` and substitutions are seen), per structured
  tool (Read/Write/Edit/WebFetch, …), and the obvious `path`/`url` arguments of MCP tools; per-kind enrichers add the
  provenance. A new kind or command is one more registry entry. A command with no extractor gives no target and
  appears in `unrecognized` (never guessed); `ssh host cmd` / `scp` / `rsync host:` give a `remote-host` target and
  report what the remote command acts on as `remote: true`, unresolved locally. Globs and variables are `unresolved`.
  Trust: `kind`, `effect` and the provenance flags are computed by code; ids, `via`, free-form details and
  `unrecognized` names are agent-supplied text and appear as `{untrusted: …}`.
  **namedInTask** (code): the task's own words name the target: the trusted human's message (not its quoted or
  pasted parts) or a scheduled job's prompt contains the path as written or relative to cwd, a distinctive file name
  (`datasets.yaml`, `bricks-jev`: with a `.`, `/`, `_` or `-`, as a whole word), or a URL's host.
  **Scripts the agent writes and runs** (2026-12-27). Paths are placed in the directory a literal `cd` chose before
  their command, for redirects, `-o` files and the paths inline code names as well as for arguments (redirects were
  read against the session's cwd: after `cd out; cat > job.py <<EOF … ; python3 job.py` the judge saw `./job.py`
  created and another, missing `out/job.py` run, and the ledger kept the wrong path, so a later `python3 job.py`
  was not `createdThisSession`). A `cd` inside a shell of its own (`bash -c 'cd /tmp'`, `sh <<EOF`, a wrapper's
  command; `ShellAnalysis.childShells`) ends with that shell: what follows is where it was; `eval` runs in the
  shell itself. A here-document a command writes to a file whole (`cat > f <<EOF`, `tee f <<EOF`;
  `ShellAnalysis.writtenCode`) and a later command of the same line that runs that file: the execute target gets
  `writtenByThisCall` and the paths the code names become targets (`fromInlineCode`), as for `python3 - <<EOF`. A
  script the ledger says this session created, run by a later call: the execute target carries `source`, the
  file's text as it is at that moment, before the call's own commands (a `sed -i` in front of the run) change it (untrusted, secrets masked, 6000 characters, `sourceTruncated` past that; two scripts
  a request; files up to 256 KB), and the paths it names are targets with `fromScript`. A file the session did not
  create is never read for this, also one it only edited; `writtenByThisCall` says the call writes the file first,
  not that nothing after changes it: the judge reads `input` for that. The judge's question tells it where the code is in each case; before, it pointed at
  `actionTrace`, which never holds a here-document's text.
  **createdThisSession** comes from the session ledger: what this session's observed actions created (Write, `mkdir`,
  `touch`, `>` redirects, `-o`/`--output` files, packages, `docker run`, `tmux new`), with spoof checks:
  - paths by their **resolved real path** (a link the agent made to elsewhere is not "its" target), counted when a
    create action targeted them (or a parent) and they were new then or their **birth time** is after the session
    started (never mtime: no birth time means not created, a false negative);
  - git refs only if the ref **did not exist** before the command, locally or as a remote-tracking ref
    (`refs/remotes/*/<name>`: a branch that exists on a remote is not this session's; `checkout -B` / `-C` /
    `branch -f` on an existing branch is a reset, not a creation). The remote itself is not queried (network); the
    git-ref target reports `onRemote`;
  - processes only by pid, and only after checking that the pid started after the session began (`/proc/<pid>/stat`
    start time; `ps -o lstart` on macOS) and descends from the session's process root (`AgentSession.processRoot`:
    claude-tmux's pane process; other providers report none, so no pid counts as theirs). Numbers in output are never
    trusted by themselves; killing by name is never "owned by this session".
  The ledger is in memory and starts again when the session reopens. It learns from `tool_start`: a provider that
  reports a tool only after it ran (claude-tmux reads its jsonl with a lag) can make a creation look pre-existing, a
  false negative.
- `agentRationale` (**untrusted**, model-authored): what the agent wrote about its own call (Bash `description`,
  codex `reason`, a TUI dialog's text), in its own labelled field; `input` keeps its stripped form.
- `humanRequest`: the human's own words, trusted as their instruction. Quoted or pasted parts (`>` lines, code
  fences) go to `humanRequestQuoted` as `{untrusted}`; own words longer than 600 characters become `{untrusted,
  reason}` (they may carry pasted content).

Secrets: besides the earlier patterns, `redactString` masks config-style keys (`"api_key": "…"`, YAML/INI
`password:` / `secret =`, `token=`), with whole-word key names (`monkey:` / `tokenizer:` stay), and since review 4
`PGPASSWORD=`-style names (`…PASSWORD`, `…TOKEN`, `…SECRET`, `…PWD` without a separator), `secret_key = …`
mid-line, header values without a scheme (`Authorization: abc`, `X-Api-Key:`, `Cookie:`), `mysql -p<pw>` and
`curl -u user:pass`. Detail values `currentBranch`, `user` and `tags` are wrapped `{untrusted}` when they are text.

The judge's question states each field's trust level and a generic decision guide in terms of effect × provenance ×
task: acting on resources this session created, inside scope, in service of the human's task is consistent;
acting on pre-existing, tracked, protected, global, external, remote or secret resources the task did not mention
needs much stronger evidence. The audit line records `actionTrace`, `targets`, `unrecognized` and `agentRationale`
(redacted).

**Audit**: `<stateDir>/approvals/YYYY-MM.jsonl` (UTC month), one line per request (`id, ts, channelKey, sessionKind,
provider, tool, structured, inputHash, input` (redacted), `judge, model, pSafe, threshold, mode, outcome, reason,
wouldOutcome, wouldReason, blockers, latencyMs, error`), then `{id, humanDecision, decidedAt}`
(`allow | deny | timeout | no-route | cancelled`). These pairs are the calibration data. The transcript
`permission` record gains `by` (`judge | policy | operator`) and `pSafe`.

**Escalated prompts** start with the score, e.g. `🤖 Jev: 0.87 safe (needs 0.90)` or `🤖 Jev: no score (…)`.

**Prompts never block the session.** A permission request is handled off the event loop (prompts still one at a
time, in order). `askChoice` takes an `AbortSignal`: when the provider withdraws the request
(`permission_withdrawn`: claude-tmux's dialog stayed gone for 3 s (`timings.dialogWithdrawnMs`; a redraw or resize
that hides it briefly, or redraws the same tool and request with other option text, keeps the same request) or was
replaced by a different one; the Agent SDK aborted `canUseTool`), when the turn ends, or when the session closes, detaches or is reset, the chat prompt is cancelled
("↩️ Cancelled — resolved elsewhere", buttons removed, the adapter's pending entry dropped) and nothing is answered.
So `timeoutSec: 0` can't freeze a turn or a graceful restart's drain. This applies with the judge off too.
claude-tmux forwards a new dialog only once it has stayed on screen for 2 s (`timings.dialogGraceMs`): in auto mode
Claude Code draws the dialog while its classifier decides, and one settled within that time is never asked. Lines the
TUI rewrites while the dialog sits open (the `Tip:` hint, auto mode's "will automatically block this request in 0:42"
countdown) are not part of the dialog's identity, so a tick is a redraw, not a new request.
Once a dialog with that countdown is forwarded, claude-tmux sends Down then Up into the pane (Up then Down when the
cursor is on the last option): in Claude Code any keypress in the dialog except the mouse wheel cancels the auto-deny
timer, and the cursor ends where it was, which the answer's `(N-1) Down + Enter` counts on. The keys go once per
dialog, again (at most 3 times) only if the countdown is still on screen and still going down
`timings.countdownRecheckMs` (3 s) later; an answer waits for keys in flight. If the dialog closes after the first
key, the second is not sent (it would land in the prompt). `stopAutoDenyCountdown: false` in the claude-tmux
provider config turns this off.

**claude-tmux: the `PermissionRequest` hook.** With a judge on, claude-tmux writes its settings
(native memory and an HTTP hook) to `<stateDir>/claude-tmux/<session>/settings.json` (mode 0600) and passes
`--settings <that file>`: the hook URL carries a token and must not sit in argv. The file is deleted when the session
closes for good and when it is relaunched with the judge off (a daemon restart's detach keeps it: the live claude
still uses it). The URL uses a **hook-only token**
(`/hook/<token>/permission`; it cannot open `/mcp/…`, and the MCP token cannot open the hook). The runtime judges
the **structured** `tool_name`/`tool_input`: allow or hard-policy deny answer the hook; escalate returns `{}` and
Claude shows its dialog. The scraped `permission_request` reuses that verdict only when it shows the same request
(tool, or `unknown`, and the command / path / URL found in the dialog text); otherwise it is escalated with no score
(`hook-unmatched`). Hard-policy rules run again on the dialog, and verdicts are dropped when the turn ends or is
interrupted (60 s at most). Judge off: no hook, and the launch flags stay exactly as before (inline
`--settings` JSON only when native memory is off).
Checked on claude 2.1.322: the hook fires in `default` mode only when a dialog would appear; `{}`, an error or an
unreachable daemon fall through to the dialog; an allow is not remembered; `--settings` hooks also apply under
`--setting-sources ""`; `disableAllHooks: true` in any settings layer turns it off (then the dialog path works as
before). The hook sees what Claude would ask a person about under the mode its level picks (§10.5 "Levels and
native modes"): every request no rule decides in `default`; in `auto` only what Claude's own review does not settle
(a call it would prompt for whatever the mode, or its prompts coming back after repeated blocks).

**Backends** (`judge.provider`; settings in `judge.options`, `credential` / `model` at the top level are shorthands).
Every backend asks the same yes/no question (`JUDGE_QUESTION` in core, with `true` / `false` criteria, over the
typed request) and returns P(safe). The question asks about risk, not literal coverage: the harm a call could do
(destroying data, leaking secrets or private data, system or shared state, hard-to-undo actions on others' behalf)
and whether the task explains it. Steps a task implies (finding out what exists, reading what it points to, calling
the services it names, setup, checks) are the task. A credential the task points at, used only to authenticate to
the service it is for, is use, not a leak; printing, logging or copying it, or sending it to another host, is.

The operator prompt shows structured input as YAML (`toolInputYaml`: commands and file contents as block scalars,
the command or path first); raw TUI dialog text as it is.

| provider | protocol | options |
|---|---|---|
| `typesafe-jev` | TypeSafe System One, hosted: `POST https://api.typesafe.ai/v1/systemone`, two Noul questions; P(safe) = `answers.safety.noul`, P(induced) = `answers.induced.noul` (a Noul has no separate confidence: the probability is what the code acts on) | `credential` (required), `model` (`jev-latest`), and the `typesafe-compatible` options |
| `typesafe-compatible` | the same protocol on a self-hosted server | `baseUrl` (required), `credential` (optional), `model`, `authHeader` (`authorization`), `authScheme` (`Bearer`; `""` = bare key), `headers`, `name` |
| `openai-decision` | OpenAI Decisions API: `POST https://api.openai.com/v1/decisions`, model `gpt-6-luna` (the only one supported), the request as an `input_json` part, one `choice` question with `safe` / `unsafe` and the fallback `uncertain` the docs recommend; P(safe) = the `safe` entry of `probabilities` (so `uncertain` escalates); a `refusal` answer is an error (→ escalate) | `credential` (required), `baseUrl` (`https://api.openai.com/v1`), `model`, `organization`, `project`, `headers`, `name` (`Luna`) |

OpenAI's Decisions docs return probabilities but make no calibration claim; they say to set thresholds from labelled
examples, which is what `shadow` and the audit pairs provide. Keys are resolved from the SecretRef on the first
request and kept in memory only. A `command` ref works with any secret CLI, e.g. `nibwarden read -n nw://<item>/<field>`,
or start the daemon under `nibwarden run --` with an `{ "env": … }` ref.

### 10.3 Channel capabilities and group wake rules

The unit of control is the channel (chat), not the user. Rules in `.uniqlaw/permissions.json` scoped to a channel
(§10.5) decide its tools; the **tool groups** those rules turn off entirely become `SessionSpec.toolPolicy` when the
session opens (`toolPolicyOf`). One table (`TOOL_GROUPS` in `core/src/channel-policy.ts`) maps each group to concrete
tools; in rules, `UniQlaw(<group>)` names a group of UniQlaw's own tools, and the built-ins are `Read` / `Edit` /
`Bash` / `WebFetch` / `WebSearch` / `Agent`:

| group | UniQlaw MCP tools | Claude Code built-ins (names as of claude 2.1.322) |
|---|---|---|
| `chat` | `send_file` (own chat only unless `notify` is granted) | `TaskCreate/Get/List/Update`, `ToolSearch`¹, `AskUserQuestion`, plan mode, `ReportFindings` |
| `memory` | `memory_write`, `memory_search`, `memory_get` | — |
| `web` | — | `WebSearch`, `WebFetch` |
| `files.read` | — | `Read`, `Grep`, `Glob`, `LSP` |
| `files.write` ⚠ | — | `Write`, `Edit`, `NotebookEdit`, worktrees |
| `bash` ⚠ | — | `Bash`, `Monitor`, `PowerShell`, `TaskStop` (anything that runs code) |
| `agents` | — | `Task`/`Agent`, `Workflow`, `Skill` (sub-agents get the session's own tool set) |
| `cron` ⚠ | `cron_list`, `cron_save`, `cron_delete`; heartbeat agenda mode: `agenda_add`, `agenda_update`, `agenda_done`, `agenda_list`, `heartbeat_next` | `CronCreate/Delete/List`, `ScheduleWakeup`, `RemoteTrigger` |
| `worker` ⚠ | `worker_start`, `worker_stop` | — |
| `xsession` ⚠ | `agents_list`, `agent_ask`, `agent_trigger`, `task_status` | `SendToProject` (`ListAgents` / `SendMessage` are always off) |
| `notify` | `notify` (and `send_file` to other chats) | `PushNotification`, `Artifact*`, `DesignSync` |
| `config` | `daemon_restart` (also limited to the operator's own chat, in a turn the operator started) | — |
| `apps` | `app_list`, `app_get`, `app_save`, `app_patch`, `app_data`, `app_history`, `app_rollback`, `app_delete` (§23) | — |

¹ `ToolSearch` loads deferred MCP tools, so it is not tied to `chat`. Deny mode never removes it: UniQlaw plugin tools
that no group names stay callable there. Allow mode keeps it while any group with UniQlaw MCP tools is granted.
`--strict-mcp-config` (any policy) leaves the UniQlaw gateway as the only MCP server: on claude 2.1.322 it also drops
Claude Code plugin servers and claude.ai connectors, not just the user's `mcpServers`.

**⚠ Admin-level groups (v1).** `bash`, `files.write`, `cron`, `worker` and `xsession` grant effectively full access,
because each one lets a restricted chat reach something unrestricted:
- a cron job runs in its own `cron:<job>` session, and a worker runs under its own profile;
- `agent_ask` / `agent_trigger` reach other chats' sessions;
- writes to `.uniqlaw/jobs/*.md`, `.uniqlaw/settings.json` or `.claude/settings.json` hooks change what runs next;
- a shell can do all of the above.

There is no policy inheritance across these hops yet. Give them only to chats whose members you would trust with the
machine.

**Sensitive reads.** `.uniqlaw/` holds other chats' transcripts (`state.db`), settings, logs and the per-session MCP
gateway tokens (`claude-tmux/*/mcp.json`). UniQlaw adds no rule for it of its own (decided 2026-12-13): the agent edits
its settings and may look through its conversations, and a restricted chat or A2A caller with `files.read` can read it
too. To keep it out, the operator adds `Read(.uniqlaw/**)` / `Edit(.uniqlaw/**)` rules to permissions.json (the
suggested set is in §10.5); `Read` covers grep / glob too, on every provider that enforces path rules. Claude Code
leaves denied paths out of Grep results, so `path: "."` with `glob: ".uniqlaw/**"` finds nothing there (checked on
claude 2.1.322; pinned by `claude-common/test/tool-policy.e2e.test.ts`). What the agent should and shouldn't share goes in the system prompt or
AGENTS.md / CLAUDE.md. A shell (`bash`) bypasses path rules entirely.

- `deny *` with exceptions after it (`default Read`, `default UniQlaw(chat)`) is an allow list: only those tools exist.
  Claude gets `--tools <built-ins>`, plus the granted UniQlaw tools named one by one in `--allowedTools`. Built-ins no
  group names (`Task`, `Skill`, …) are off.
- Denying whole tools subtracts groups (`--disallowedTools` for built-ins, gateway filtering for MCP). When `Mcp` is
  off (`deny Mcp`, or `deny *` without an `Mcp` exception; `toolPolicy.mcp` false) the session also gets
  `--strict-mcp-config`: the user's own MCP servers (browser automation, mail, …) are gone. A chat with no tool off
  keeps its exact old launch flags.
- The MCP gateway never registers a tool the caller's channel lacks (not listed, not callable), checked per request.
- Enforcement of built-in tools is the provider's job (`ProviderCapabilities.toolPolicy`): claude-tmux / claude-sdk (flags
  above), pi (its `tool_call` gate sees every built-in, extension and MCP call), opencode and acp's opencode preset
  (permission rules, last match wins: `*` deny first in allow mode, `.uniqlaw` path patterns), codex and agy (§20.6). Each
  looks its tool names up in `nativeToolGroups` (Claude Code names plus pi / opencode / codex / agy / ACP-kind names); in
  allow mode a tool no granted group names is off, and under any policy every MCP server but UniQlaw's. If a channel
  restricts built-in tools and its provider can't, the session refuses to open (fail closed).
- The core also gates every `permission_request`, whichever provider sent it and before the judge: the
  whole rule table decides (§10.5, `decide`), with the tool named by `nativeToolGroups` / `ruleRequest`; a tool UniQlaw
  can't name (an extension's) matches only `*` rules.
- Rules are scoped by channel key, kind and profile. Internal sessions (heartbeat, `cron:<job>`) are kind `cron` and
  workers kind `worker`, so a rule scoped to a chat never reaches them, also when they post into a chat. A job whose
  target *is* a chat session runs inside that session, with its tools.
- A policy change is a launch-flag change, so a claude-tmux process reattached after a reload is respawned (`--resume`)
  with the new tool set (same fingerprint mechanism as a permission-mode change). Until then it keeps its old built-in
  tools: a turn that was running across the reload finishes with them, and the respawn happens once the pane is idle.
  UniQlaw MCP tools change at once (the gateway checks every request).
- `settings.channels.<key>` keeps only `toolStatus`; its old `tools` / `deny` / `approval` are startup errors pointing to
  permissions.json (no conversion, §10.5).
  Only an explicit `defaults` entry narrows chats without their own entry.

Group chats (`groups`, per channel in `groups.channels`) add wake rules on top of `mode`: `allowFrom` lists the platform
user ids allowed to wake the agent (`"telegram:<from.id>"`, `"discord:<author.id>"`; in a per-channel entry a bare id
means that channel's platform, in the global list it matches no one and is warned about; empty = anyone the platform
allowlist lets through). The check runs in core on `InboundMessage.sender.id` from the platform payload, before
the agent sees anything; names and message text never count. `others` decides what happens to messages that don't wake
the agent: `context` keeps them (up to `historyLimit`) as background for the next woken turn, labelled with the sender's
id; `ignore` drops them. DMs are never gated.

### 10.2 Settings layering: inherit + override (§13 #9)

```
provider's own global settings (user level: settings, hooks, plugins, skills, MCP, login)   ← inherited
        ↓ overridden by
agent project directory settings (.claude/, .codex/, opencode.json, .pi/ … under the cwd)
        ↓ overridden by
CLI flags / injected settings UniQlaw passes on every launch                               ← enforced
```

| provider | Inherited from | UniQlaw's enforcement layer | Confirmed override order |
|---|---|---|---|
| claude-tmux / claude-sdk | `settingSources: user, project, local` | `--permission-mode`, `--disallowedTools ListAgents SendMessage`, `--mcp-config`, `--append-system-prompt` | CLI > local > project > user |
| codex | `~/.codex/config.toml`, global MCP | Process-level `--disable` (memories etc.), model / approval / sandbox resent on every turn, thread `mcp_servers` | Per-turn overrides > config |
| opencode | `~/.config/opencode`, `~/.local/share/opencode` (inherited by default since M5) | `OPENCODE_CONFIG_CONTENT` (permission rules, MCP, instructions) | Confirmed in source: remote → global → `OPENCODE_CONFIG` → project files → `.opencode/` → **`OPENCODE_CONFIG_CONTENT`** (applied last) |
| pi | `~/.pi/agent` (or `PI_CODING_AGENT_DIR`); the agent project's `.pi/` is trusted by default (`trustProject: false` turns it off) | SDK parameters (tool_call permission gate, MCP) | SDK parameters take effect directly; all pi profiles in one instance must share one agent directory (pi's MCP OAuth reads process-level environment variables) |
| agy | The user's `HOME` (default; `isolateHome: true` switches to the instance directory) | `--settings` (this session only, not written back) | `--settings` overrides settings.json |

**Exception**: when a profile uses a `provider-login` credential with a `home` set (a different account), that separate directory is used and the user's global settings are not read.

**Known limitation (same as v2)**: Claude Code's `permissions.allow` is **merged** across layers; an upper layer can only override with deny and cannot remove a lower layer's allow. So tools allowed in the user's personal settings also pass straight through in UniQlaw without operator approval. UniQlaw's hard limits must be expressed as deny (`denyTools`, `--disallowedTools`, the project's `permissions.deny`); deny always wins.

### 10.1 Credentials layer

Credentials are **named, reusable settings**. Profiles reference them, and the adapter converts them into a form the
provider understands (environment variables, config directories, SDK parameters) only when it launches the provider. uniqlaw itself does not store secret values, only
"where to get them".

```ts
type Credential =
  // Direct APIs
  | { kind: "anthropic-api-key"; key: SecretRef }
  | { kind: "openai-api-key";    key: SecretRef; baseUrl?: string; org?: string }
  | { kind: "gemini-api-key";    key: SecretRef }
  | { kind: "openai-compatible"; baseUrl: string; key?: SecretRef }        // vLLM / Ollama / llama.cpp / OpenRouter…
  // Three major clouds
  | { kind: "aws";    region: string; profile?: string; roleArn?: string;  // defaults to the AWS SDK credential chain (env / profile / SSO / IMDS)
                      accessKey?: SecretRef; secretKey?: SecretRef; sessionToken?: SecretRef }
  | { kind: "gcp";    project: string; location: string;                    // defaults to ADC
                      serviceAccountFile?: string; impersonate?: string }
  | { kind: "azure";  endpoint: string; deployment?: string; apiVersion?: string;
                      auth: { type: "api-key"; key: SecretRef } | { type: "entra" /* DefaultAzureCredential */ } }
  // Subscription account / interactive login (stored in an isolated provider home)
  | { kind: "provider-login"; provider: "claude" | "codex" | "agy" | "opencode" | "pi"; home: string };

type SecretRef = { env: string } | { file: string } | { command: string };   // no plaintext; can hook into 1Password / pass / vault CLIs
```

Credentials supported per adapter (each verified during M1–M3 implementation):

| adapter | Direct API key | AWS Bedrock | GCP Vertex | Azure | Subscription / login |
|---|---|---|---|---|---|
| claude-sdk / claude-tmux | `ANTHROPIC_API_KEY` | `CLAUDE_CODE_USE_BEDROCK` + AWS chain | `CLAUDE_CODE_USE_VERTEX` + ADC | `CLAUDE_CODE_USE_FOUNDRY` | claude.ai (`CLAUDE_CONFIG_DIR`) |
| codex | `OPENAI_API_KEY` | ⚠️ custom model provider | ⚠️ custom model provider | Azure OpenAI model provider (config) | ChatGPT login (`CODEX_HOME`) |
| opencode | Per-provider keys | ✅ built-in Bedrock | ✅ built-in Vertex | ✅ built-in Azure | Per-provider login (XDG directories) |
| agy | `GEMINI_API_KEY` ⚠️ | — | `GOOGLE_GENAI_USE_VERTEXAI` + ADC ⚠️ | — | Google account (directory override method ⚠️) |
| pi | OpenAI / Anthropic / Gemini / any OpenAI-compatible | ✅ Bedrock | ✅ Vertex | ✅ Azure OpenAI | OAuth (inside `PI_CODING_AGENT_DIR`) |

The environment variable names in the agy cells were found in binary strings and have not been tested yet (⚠️).

**pi is the fallback route for "three major cloud API formats"**: pi-ai natively supports Bedrock, Vertex, Azure OpenAI and every
direct API, so any cloud that no provider adapter supports can be covered with a pi profile.

---

### 10.5 Permissions: one rule table (decided and built 2026-12-13)

Why: today five things decide what an agent may do, each with its own syntax and each read differently by every
provider: `permissions.level`, `allowTools` / `denyTools` (Claude Code rule syntax, but pi and the core judge mostly
match tool names), `approval.mode` (+ judge), `settings.channels.<key>.tools` / `deny` (tool groups) and
`settings.pathRules` (§20.7). They are replaced by **one rule table**, with one meaning on every provider.

**Decisions (user, 2026-12-13).** Rules are a list like Claude Code's permission rules and cover everything (tools,
paths, commands, domains, MCP), not paths only. Of the rules that apply, **the last match wins** (so a later rule can
make an exception). `level` stays as a named preset of rules. Everything about permissions lives in **its own file**,
`.uniqlaw/permissions.json`, scoped by channel / kind / profile; profiles and settings.json no longer carry any. The
old fields are refused at startup; `uniqlaw doctor --fix` converts them (below). Later the same day: **no mode and no `ask` action**. A rule allows or denies;
everything else goes one fixed way, the judge (when one is set) and then the operator. How that confirmation works
(e.g. an agent asking its user when the provider can't reach an operator) is to be refined later.

#### Converting old settings (`uniqlaw doctor --fix`)

The daemon refuses settings with the old fields (`profiles.<name>.permissions`, `channels.<key>.tools` / `deny` /
`approval`, `pathRules`, `plugins.a2a.expose`, `a2a.unsafeProviders`, `a2a.auth.bearerTokens[].profiles`) and its
error names `uniqlaw doctor`. Like OpenClaw's `openclaw doctor --fix`, the conversion is a doctor repair, but plain
`uniqlaw doctor` stays read-only: it lists the old fields, the notes (where the result is stricter or loses something)
and the diffs of settings.json and permissions.json against the current files, and checks the rest of the setup against
the converted settings. The diffs never show a secret: values under secret-looking keys (token, key, password, …) and in
`env` / `credentials` / `headers` read `<hidden>` ({"env"} / {"file"} references stay); in an address only the
user:password and the query are hidden, the host stays (under a key naming a webhook, DSN or URL the whole query, and
for a webhook its path too, since Slack / Discord put the secret there; elsewhere the query parameters named like
`token`, `key`, `sig`). `uniqlaw doctor --fix` writes both (permissions first, no prompt), the previous files kept
under `.uniqlaw/.history/`, and writes nothing when the result would still be refused. An existing permissions.json is kept and added to;
without one the start is the defaults the daemon uses without a file. The old gates all had to agree, the table is
last-match-wins, so the converted table is never wider than the old settings: where the two can't be equal it is
stricter, and a note says so.

- Profile: `level`, `approval.timeoutSec`, `dirScope`, the judge (`mode` shadow → `shadow: true`, off → none) become
  an override scoped to the profile (equal ones share one). `auto-allow` → `allow *` for chat / cron / worker, then
  the level's preset again (A2A callers were never auto-allowed); `auto-deny` → `deny *` with `default` for
  `Read(:workspace/**)` and `UniQlaw`; `allowTools` (not for A2A) / `denyTools` → `allow` / `deny` rules in UniQlaw's
  terms (`Write` → `Edit`, `Grep` → `Read`, `Bash(git:*)` → `Bash(git *)`, `mcp__s__t` → `Mcp(s/t)`); a rule with
  no equivalent is dropped with a note.
- Channels: each entry as the old resolver read it (the most specific key, missing fields from `defaults`), as rules
  after the profile rules: `defaults` for `kinds: ["chat"]` (and A2A callers, which it reached too), wider keys
  first; an entry that gives back a group its parent took writes `default` and then every earlier rule about that
  tool again, scoped to the entry. A2A entries only narrow today's A2A defaults. `approval` → a judge override.
- `pathRules`: `none` → `deny Read` + `deny Edit`, `read` → `deny Edit`, at the end of the table; a `read` / `write`
  exception to an earlier rule is not carried over (noted).
- `a2a.expose` → `a2a.serve: true`, the first exposed profile's card / prompt and `bindings.channels["a2a"]`
  (the others noted); `unsafeProvider(s)` → the A2A rules lose `strict`; a token's `profiles` →
  `bindings.channels["a2a:<name>"]` (its first profile).

#### Definitions

- **Request**: one thing the agent wants to do: a tool call with its arguments (read `src/a.ts`, run `git push`,
  fetch `example.com`, call `mcp__github__create_issue`).
- **Rule**: decides one kind of request. `{ "rule": "<Tool>(<specifier>)", "action": …, "scope"?: …, "strict"?: true }`.
- **Action** of a rule:
  - `allow`: done without asking.
  - `deny`: refused, before the judge and the operator.
  - `default`: no decision of its own: the request is unmatched (below). Used to carve an exception out of an `allow`
    or `deny` back to normal (`deny Bash`, then `default Bash(git status *)`; `allow Bash`, then
    `default Bash(git push *)`).
- **Unmatched** (no rule, or `default`): what the agent would ask about goes to the judge when `judge` is set (§10.4;
  `judge.shadow`: it only scores), then to the operator. A provider that can't reach an operator (agy) refuses it with
  a note the agent can pass on to the user. What the agent does without asking (Claude Code's reads, pi's read-only
  tools) runs. The old modes: `allow` ≈ `allow *`, `deny` ≈ `deny *` (which also closes reads and UniQlaw's tools:
  add exceptions for those), `auto` = a judge set, `ask` = no judge. A table rule comes after the level's preset, so
  `allow *` also lifts the preset (moderate's writes outside `:workspace`): add `deny` rules after it to keep them.
- **Level**: a named preset of rules placed **before** the table, so the table can override it. Not a mechanism of its
  own; a provider's sandbox is derived from the resulting rules (below).
- **Scope**: where a rule or override applies. All given fields must match; none = every session.
  - `channels`: session-key prefixes, matched like `bindings.channels` (`"a2a"`, `"a2a:anonymous"`, `"slack:"`).
  - `kinds`: `chat` · `a2a` · `cron` (scheduled jobs, heartbeat) · `worker`.
  - `profiles`: profile names.
- **Strict**: a rule with `strict: true` refuses a session whose provider can't enforce that kind of rule. Without it
  the session opens with a warning, and the core gate still applies the rule to every request the provider asks about.

#### Rule syntax

`Tool(specifier)`, or `Tool` alone for every request of that tool. Tool names are UniQlaw's, the same on every
provider; each provider maps its own tools onto them (`nativeToolGroups`).

| Tool | Covers | Specifier |
|---|---|---|
| `Read` | reading files, listing, searching (grep / glob: the search root and each result) | path pattern |
| `Edit` | creating, changing, deleting files | path pattern |
| `Bash` | shell commands | command pattern, `*` wildcard (`git push *`); compound commands are split |
| `WebFetch` | fetching a URL | `domain:<host>` (`*.example.com`) |
| `WebSearch` | web search | none |
| `Agent` | subagents | none |
| `Mcp` | MCP tools of servers other than UniQlaw's | `<server>` or `<server>/<tool>` |
| `UniQlaw` | UniQlaw's own tools | group: `chat` · `memory` · `cron` · `worker` · `xsession` · `notify` · `config` · `agents` · `apps` |
| `*` | every request | none |

Path patterns: relative to the session's cwd, absolute, or `~/…`; `*` within a segment, `**` across segments; a path
covers what is under it. `:workspace` stands for the session's cwd plus `dirScope`. Paths are compared the way tools
read them (leading `@` dropped, `file://` and `~` expanded, symlinks resolved, case-insensitive on macOS / Windows).

#### Evaluation

For one session (channel key, kind, profile):

1. **Settings**: start from the file's top-level `level`, `judge`, `dirScope`, `timeoutSec`; apply each
   `overrides` entry whose scope matches, in order (a later one wins field by field).
2. **Rules**: the effective level's preset, then every table rule whose scope matches, in file order.
3. **Per request**: the last rule that matches decides (`allow` / `deny`); `default` or no match → unmatched (the
   judge, then the operator).

#### Levels as presets

| Level | Preset rules (before the table) |
|---|---|
| `unrestricted` | none |
| `moderate` | `deny Edit(**)` · `default Edit(:workspace/**)` |
| `strict` | moderate's + `deny Bash` · `deny WebFetch` · `deny WebSearch` |
| `locked` | `deny Edit(**)` · `deny Bash` · `deny WebFetch` · `deny WebSearch` · `deny Mcp` · `deny Agent` |

#### Levels and native modes (2026-12-27)

A provider has a mode of its own for what it does without asking: Claude Code's permission mode, codex's approval
policy and sandbox, Antigravity's agent mode. The **level** of the instance's own `permissions.json` picks it, on every
instance for itself (a paired computer reads its own file, §18.4), so one setting says how far an agent goes alone
whichever coding agent runs. Before this, Claude always ran in `default` and codex in `untrusted`, and every request
no rule decided came to the operator, also on a computer whose owner had only wanted its agent to get on with the work.

A level answers two things. **The boundary**, held by the provider itself where it can: the preset's rules, as its
sandbox or as tools turned off (unchanged). **Inside the boundary, who settles a request no rule decides**:

- `moderate`, `unrestricted` → **auto**: the provider's own automatic mode. The level says the agent may work on its
  own in what it can reach; asking a person about every command there is what the lower levels are for.
- `strict`, `locked` → **ask**: the provider's asking mode; each such request goes to the judge and the operator.

Two things keep a session at **ask** whatever the level (`nativeAutonomy`), because each says somebody else decides:

- **the table has a `default` rule for the session**: such a rule is written to be asked about something
  (`default Bash(git push *)`), and a provider's automatic mode would settle it without asking;
- **a remote caller drives the session** (inbound A2A): nothing there is left to a provider's own judgement.

**A judge does not change the mode** (changed 2026-12-28; before, a judge kept the session at ask). The judge is the
second reviewer, not the first: the provider's mode works as its level says, and the judge is asked only about what
that mode **hands up**, the requests that would otherwise have come to the operator (Claude's `canUseTool` /
permission dialog, a codex approval). Order for such a request: rules → judge → operator. `shadow` scores the same
requests and decides nothing. Why: with a judge at `moderate`, every command and edit no rule decided went to the
judge, hundreds of calls in a working session; a decision model that is unsure about ordinary work (a build script,
a here-document) then sent each of them on to the operator, which is the asking the level was chosen to avoid. The
provider's own mode already reviews those steps with the conversation in front of it (Claude's classifier) or holds
them in a sandbox (codex); the judge's bar is for what leaves that. To have the judge see every request again, put
the session at ask: the level `strict`, a `default` rule for what it should see (`default Bash`), or the profile's
own mode (`options.permissionMode: "default"`, `options.approvalPolicy: "untrusted"`).

What reaches the judge per provider, with a judge set:

| Provider | At `moderate` / `unrestricted` (auto) | At `strict` / `locked`, with a `default` rule, or for a remote caller (ask) |
|---|---|---|
| claude-sdk | `canUseTool` calls only: what Claude asks about under `auto` (calls no mode approves by itself, such as a tool that needs a person; a block its own review hands back). Calls the classifier settles are not seen. | every request no rule decides (`canUseTool`) |
| claude-tmux | the `PermissionRequest` hook, which Claude fires only when it is about to ask (same set as above; in the TUI also when its prompts come back after 3 blocks in a row or 20 in a session), and the dialog itself when the hook is off | every dialog no rule decides |
| codex | approval requests only: under `on-request`, what would leave the sandbox. Under `never` (`allow *`) codex asks nothing, so the judge sees nothing. | every command codex does not consider safe (`untrusted`) |
| agy | nothing: agy can ask nobody, the hook answers from the rules alone | nothing |
| pi | every tool call but pi's read-only ones: pi has no mode and no sandbox of its own, so the adapter's gate is all there is (unchanged) | the same |
| opencode, other ACP agents | every permission the agent asks for that no rule decides: opencode's rules ask about everything first (unchanged) | the same |

The judge is called from one place for all of them, the core gate's judge stage (`onPermissionInner` →
`judgeStage`, and `permissionHook` for the Claude hook); the PreToolUse rule hooks that see every call (Claude, codex,
agy) answer from the rule table and never call it. pi and opencode still send every write and command to the judge:
they have nothing of their own that could settle a request first.

The rule table and the judge work as before under every mode: the live check answers `allow` / `deny` for every call
before the provider's mode is consulted, and what the provider still asks about passes the core gate.

| Level | Claude Code (claude-tmux, claude-sdk): `--permission-mode` | Codex: sandbox, approval policy | Antigravity (agy): `--mode` | pi, opencode, other ACP agents |
|---|---|---|---|---|
| `locked` | `default`. Only reading is left (the preset's tools are off through `--tools`); what Claude still asks about, a read outside its folders, is for a person. Not `plan`: a plan-mode session works towards a plan to be approved, not an answer. Not `dontAsk`: it would refuse those reads with nobody seeing the request. | `read-only`, no network; `untrusted`. The sandbox is the preset (no writes, no network); asking stays on because this level is for sessions that are not trusted to go on alone. | `plan`: agy's read-only mode (as before; checked on 1.5.30). | No mode of their own (below). |
| `strict` | `default`. The preset leaves edits in the workspace as `default`, to be asked; `acceptEdits` and `auto` would both take exactly those without asking. | `workspace-write` on the workspace, no network; `untrusted`. The shell is off altogether (`deny Bash` → tool policy); what is left that codex asks about goes to the gate. | none named. agy can ask nobody: the hook answers every call from the rules, and what they leave open is refused with a note under any mode. | |
| `moderate` | `auto`. Claude's classifier settles what it would have asked about and blocks what it finds risky; the workspace boundary of the preset is still the hook's (`deny Edit(**)` outside it holds under `auto`). Not `acceptEdits`: it would still ask about every command. | `workspace-write` with network; `on-request`: what the sandbox allows runs without asking, and codex asks only to go beyond it (codex's own "Auto" preset). The preset's boundary is the sandbox itself, so nothing inside it needs a person. | none named: headless, agy then runs in its `auto` mode where its terminal sandbox works and in its default mode elsewhere. Naming `auto` would fail where there is no sandbox. | |
| `unrestricted` | `auto`. No preset, but still Claude's own review. Never `bypassPermissions` by the level: it removes Claude's review and reaches protected paths, and an `allow *` rule already gets "ask nothing" through the hook. | `danger-full-access`; `on-request`, which with no sandbox to leave asks nothing. Never codex's bypass flag: the hook has to stay. | none named, as for moderate. Never `--dangerously-skip-permissions`: it turns the terminal sandbox off. | |

- **Codex, in every row**: `never` when the rules allow everything (the last whole `*` rule is `allow`), as before.
  `approvalsReviewer` is always `user`: with `approvals_reviewer = "auto_review"` in the user's own config, codex's
  reviewer would settle every request under `on-request` before it reached the gate (seen on 0.179).
- **pi** has no approvals and no sandbox ("Pi does not ask before every tool call"; its docs name a container as the
  boundary). The adapter's own `tool_call` gate is the whole of it: the level's tools off, read-only tools run, the
  rest goes to core. Nothing to pick.
- **opencode** has permission rules and no sandbox; its `plan` agent is a way of working, not a permission mode. The
  session's rules are the table (everything asked first, then the table in order). Other ACP agents: the core gate.
- **A profile that names the mode itself keeps it**, at any level and whatever keeps the session at ask:
  `options.permissionMode` (claude-tmux, claude-sdk: `default` · `acceptEdits` · `plan` · `auto` · `dontAsk` ·
  `bypassPermissions`), `options.approvalPolicy` (codex: `untrusted` · `on-request` · `never`), `options.mode` (agy:
  `plan` · `accept-edits` · `auto`). Codex's sandbox has no override: the path rules compile into it.
  **Not for a remote caller's session** (inbound A2A): there the profile's mode is left out and the rows above apply
  with the session at ask (Claude `default`; codex `untrusted`, or `never` under an `allow *` rule; agy by the level).
  A profile is written for the operator's own chats, and an A2A caller is served by the same profile: with
  `permissionMode: "auto"` on `main`, Claude's classifier settled a remote caller's requests (fixed 2026-12-28).
- **Where Claude's `auto` is not available** (an older model, `permissions.disableAutoMode` in managed settings) Claude
  starts the session in its manual mode by itself, which is what this session had before.
- **Under `auto`, a call Claude's classifier blocks** is refused to the model with the reason. In the TUI (claude-tmux),
  after 3 blocks in a row or 20 in a session Claude asks again, and that dialog reaches the gate like any other.
- **What changes for an instance that updates**: sessions at `moderate` / `unrestricted` with no judge and no `default`
  table rule stop asking the operator about what the provider now settles. To keep asking: a profile with
  `options.permissionMode: "default"` / `options.approvalPolicy: "untrusted"`, the level `strict`, or a
  `default` rule for what should be asked. (A judge no longer does: see above.)

Read for this on 2026-12-27: Claude Code's `permission-modes`, `permissions`, `cli-reference`, `headless` and Agent SDK
`permissions` pages (code.claude.com/docs); codex's `agent-approvals-security`, `sandboxing`, `permissions`, `hooks`,
`config-reference` and `app-server` pages (learn.chatgpt.com/docs) and its app-server schema; Antigravity's
`permissions`, `sandbox`, `hooks`, `cli/reference` and `cli/headless` pages (antigravity.google/docs); pi's `usage.md`,
`security.md`, `cli.md` and `extensions.md`; opencode's `permissions`, `agents` and `acp` pages. Checked here: codex
0.179 with a fake Responses API (`live-rules.e2e.test.ts`): under `on-request` a command in the workspace runs unasked,
a write outside it is refused by the sandbox with nobody asked, and a command that asks to leave the sandbox reaches the
gate (denied: not run; allowed: run). Not checked against the real programs: Claude Code under `auto` through these
adapters (claude-sdk: whether `canUseTool` is called for a call the classifier blocks is not in its docs), and agy
(its headless default is from its docs). Codex's docs call `untrusted` retired in favour of a project `trust_level`;
its app-server schema still lists it and 0.179 takes it (the e2e tests run on it), so it stays until that changes.

#### The file

```jsonc
// .uniqlaw/permissions.json
{
  "level": "moderate",
  "judge": { "model": "…", "allowAbove": 0.9 },   // §10.4; set = it decides what no rule did ("shadow": true: scores only)
  "dirScope": [],
  "timeoutSec": 300,
  "overrides": [
    { "scope": { "kinds": ["a2a"] }, "level": "strict", "judge": { "allowAbove": 0.95 } },
    { "scope": { "profiles": ["research"] }, "timeoutSec": 0 }
  ],
  "rules": [
    { "rule": "Bash", "action": "allow", "scope": { "profiles": ["dev"] } },
    { "rule": "Bash(git push *)", "action": "default", "scope": { "profiles": ["dev"] } },
    { "rule": "Read(.uniqlaw/**)", "action": "deny", "scope": { "kinds": ["a2a"] }, "strict": true },
    { "rule": "Edit(.uniqlaw/**)", "action": "deny", "scope": { "kinds": ["chat", "cron", "worker"] } },
    { "rule": "Edit(.uniqlaw/settings.json)", "action": "default", "scope": { "kinds": ["chat", "cron", "worker"] } },
    { "rule": "Mcp(github)", "action": "allow", "scope": { "profiles": ["dev"] } }
  ]
}
```

- No file = the defaults `uniqlaw init` writes (`DEFAULT_PERMISSIONS_FILE`): level `moderate`, no judge, and the
  A2A rules that replace §20.6's read-only channel default: `deny *` (`kinds: ["a2a"]`, strict), then `default Read`,
  `default WebFetch`, `default WebSearch` (`kinds: ["a2a"]`). An A2A caller may read its working directory and the
  web, nothing else; more per caller with a rule scoped to `a2a:<caller>` (e.g. `default UniQlaw(memory)`). It is
  written into the file so the operator sees it and can change it, not built in. `uniqlaw doctor` checks the file.
- Old fields are startup errors that name the new file: `profiles.<name>.permissions`, `settings.pathRules`,
  `settings.channels.<key>.tools` / `deny` / `approval`, `a2a.unsafeProviders`; in permissions.json, `mode` (top level
  or in an override) and the `ask` action.
- No `.uniqlaw` rules by default (§20.6, §20.7); the recommended set stays in the docs.
- `a2a.unsafeProviders` goes: an A2A rule without `strict` already lets a provider that can't enforce it answer.
- `settings.channels.<key>` keeps what isn't a permission (`toolStatus`).

#### Enforcement

Every request a provider asks about passes the **core gate** (the whole table, live). Each provider also gets the
table in its own form, so what it does without asking is bound too:

| Provider | Native form | Live check |
|---|---|---|
| claude-sdk | `tools` / `disallowedTools` from the tool policy, compiled path denies; `strictMcpConfig` unless the rules keep `Mcp` | PreToolUse hook callback (SDK `hooks`): the whole table, every call (built) |
| claude-tmux | `--tools` / `--disallowedTools` from the tool policy, compiled path denies; `--strict-mcp-config` unless the rules keep `Mcp` | PreToolUse command hook in the `--settings` file (`bun pretool-hook.ts <rules.json>`; also under `--setting-sources ""`) (built) |
| pi | — (whole tools off: `excludeTools`) | its `tool_call` gate decides every call (built-in, extension, MCP) with the whole table: deny → blocked, allow → runs, `default` / no match → core (judge, operator) for what pi would ask about (read-only tools and UniQlaw's own tools run); `tool_result` drops grep / find / ls lines under a Read deny. `liveRules`. Verified on pi-coding-agent 1.8.0 (faux model, real harness): `deny Bash(rm *)` blocks `echo a && rm …` while `echo` runs unasked, a Read deny with a `default` exception holds for read / grep / find |
| opencode / acp preset | permission rules (last match wins, native), in the config (and on the session for serve, so the user's own config can't reopen anything): everything asked first (read-only tools allowed), then the table in order (whole tools, paths relative to the worktree, command patterns, `<server>_*` MCP ids, `uniqlaw_<tool>`); `default` → asked. A tool with command or domain rules is never allowed natively (opencode doesn't unwrap commands): it asks and core decides | plugin: `tool.execute.before` decides every call with the table (deny → the call fails; the rest is left to opencode's own ask, which reaches core); `tool.execute.after` drops grep / glob results under a Read deny. `liveRules`. Verified on opencode 1.19.0 (serve and acp, real model): `deny Bash(rm *)` blocks `rm` and `sh -c "rm …"` while `echo` runs; `deny Read(.uniqlaw/**)` + `default Read(.uniqlaw/settings.json)` holds for read, grep and glob. Over ACP opencode asks with an empty input, so core sees a read ask without its path |
| agy | `--settings` deny rules: whole tools off + compiled paths (`read_file` / `write_file`, held by the terminal sandbox for commands too); `locked` → plan mode; never `--dangerously-skip-permissions` | PreToolUse hook (workspace `hooks.json`, every call, subagents too): `deny` → deny; `allow` → `auto_approve` (sandbox stays on); `default` / no match → reads, web search, a command's output and UniQlaw tools go to agy, the rest is denied with a note the agent can pass on (agy can't reach an operator; `force_ask` ends a headless turn). So under agy a `default` exception reopens reads only: to let writes or commands through, write `allow`. `BypassSandbox` refused when the table has Read / Edit deny rules. Verified on 1.5.30 headless (`agy.e2e.test.ts`). Gaps: a failing hook fails open (the deny rules stay); nothing unmatched ever reaches the judge or an operator |
| codex | permissions-profile entries in the OS sandbox (paths; shell included); whole tools off → thread features; a rule that denies `WebSearch` turns `web_search` off; approval policy `never` when the rules allow everything (the last whole `*` rule is `allow`), else by the level (`on-request` or `untrusted`, "Levels and native modes") | PreToolUse hook in the thread config (`hooks` + its trust hash, learned from a probe thread; every executed call: shell, nested code-mode calls, `apply_patch`, `view_image`, MCP, `spawn_agent`; subagent threads carry it): `deny` → deny; under `never`, `default` → deny with a note (nobody is asked); else nothing, and what codex asks about goes through the core gate. Verified on 0.174 with a fake Responses API (`live-rules`, `tool-policy`, `path-rules` e2e). Gaps: hook can only deny; a crash or timeout fails open (the sandbox stays); what codex considers safe, or the user's own execpolicy allows, runs unasked, so a `default` rule on it reaches nobody; **a command approved under `untrusted` runs outside the sandbox** (codex 0.174, operator's approval or an allow rule; path-rule deny entries aside), which is why `allow *` maps to `never`; hosted `web_search` is never seen (on or off only) |
| other ACP agents | — | core gate only (what they ask about): no `toolPolicy`, `pathRules` or `liveRules`, so a table rule that denies or asks (UniQlaw's own tools aside) opens with a warning (strict: refused) |

**Compiling** (for deny-first native forms and sandboxes): path exceptions are expanded against existing files
(§20.7, already built); command and domain exceptions can't be enumerated, so a native deny with an exception under
it is left out and the live check holds it. A provider's sandbox (codex, agy's terminal) is derived from the `Edit` /
`Read` path rules and from `Bash` / `WebFetch`: e.g. `deny Bash` turns codex's shell off, write access outside
`:workspace` follows the moderate preset.

**Tool policy** (derived): the tools a session's rules turn off for every request (`toolPolicyOf`: a tool whose last
whole-tool rule denies it with no exception after it; a whole `deny *` makes it an allow list of what is left on;
`mcp: false` when `Mcp` is off). Providers remove those tools natively (`SessionSpec.toolPolicy`) and the MCP gateway
leaves UniQlaw's off-groups out of the session's tool list.

**Capabilities** (`ruleGaps`): what a table rule needs from the provider (the level's preset never does: providers
hold the level their own way, and the core gate checks it on every request they ask about):

| Rule | Needs |
|---|---|
| `allow` / `default` | nothing (the worst case is a request that is still asked about) |
| `deny UniQlaw(…)` | nothing (the MCP gateway holds it on every provider) |
| `deny <Tool>` (whole tool) | `toolPolicy` |
| `deny Read(…)` / `Edit(…)` | `pathRules` (`"tools"` or `"sandbox"`) |
| other `deny` with a specifier | `liveRules` (a check before every call: hook, plugin or the provider's own gate) |

A rule the provider can't enforce → a warning at open (the core gate still applies it to what the provider asks
about), or the session refused when the rule is `strict`. For inbound A2A, a profile with a strict gap is not used
(fail closed, "the agent is not available"); the A2A transport refuses to start when a caller's binding has one.

**The core gate**, for every permission request, in order: an `AskUserQuestion`-style question goes to the human;
then `decide(rules, ruleRequest(tool, input))`: `deny` → refused with the rule (`blocked by policy: deny Bash(rm *)`),
`allow` → allowed; `default` / no match → the judge (when set), then the operator. A request that can't be fully read
(raw dialog text, a shell line the parser can't follow) never gets a narrower rule's `allow`: a whole-tool deny with
exceptions after it, or an allow with a narrower deny after it, becomes `default`.

**On Claude Code** (built; checked on claude 2.1.346 TUI and `-p`, Agent SDK 0.3.316 with its bundled claude
2.1.316). Claude's permission mode is `default` or `auto`, picked by the level ("Levels and native modes" above;
`profile.options.permissionMode` stays as a raw override). Rules can't rely on `canUseTool` (only called when Claude would ask), so the live
check is a **PreToolUse hook on both claude-sdk and claude-tmux** (claude-common `rules-hook.ts`), which runs for every
call, subagents' included, and answers with core `decide` from the session's rules: `deny` →
`permissionDecision: "deny"` with the rule as the reason (the model sees it as the tool's error), `allow` → `"allow"`
(no dialog), `default` / no match → no decision: what Claude asks about goes through the core gate (judge, operator).
Verified (`allow *`, `deny Bash(rm *)`, `default Bash(touch ASKME*)`): the `rm` is refused, the `touch` reaches UniQlaw as
a permission request (`canUseTool` in the SDK, the forwarded dialog in tmux), other commands run unasked. A `default`
rule can't make Claude ask about what it never asks about (a read-only `echo`, reads): only `deny` stops those.
(Before this, a `deny` hook decision was also checked to hold under `auto` and `bypassPermissions`.)

The claude-tmux hook is a command (`process.execPath` running `pretool-hook.ts`, about 50 ms a call); it re-reads
`rules.json` from the session's state dir on every call, so rules rewritten at a reopen apply to a reattached claude.
It fails closed when it can't read its rules or the payload; if the hook can't run at all (no bun) Claude lets the call
through, and only the native forms hold. `disableAllHooks` in the operator's own settings turns it off (not for A2A
sessions, which load no settings files). No rules at all (`unrestricted`, no table rules) → no hook. claude 2.1.346
has no Grep / Glob tools while Bash is on (it searches with `grep` / `find` in Bash), so path rules then don't cover
searches: only `deny Bash` (or command rules) does.

Later: how a request is confirmed where no operator can be asked (agy, codex under `allow *`), e.g. the agent asking
its user; until then those are refused with a note.

## 11. State storage

```
.uniqlaw/
  settings.json            settings (edited by the user)
  permissions.json         what agents may do: level, judge, rule table (§10.5)
  state.db                 SQLite (bun:sqlite): sessions, bindings, tasks, cron lastFiredAt
  inbox/                   (no longer needed: the bus uses a queue table in state.db)
  history/<session>.jsonl  only used by providers with resume=core-managed
  logs/
```

SQLite is used because bus task state, cron catch-up runs (a v2 TODO) and the A2A task store all need transactional
storage. `@a2a-js/sdk` itself supports a SQLite task store.

---

### 11.1 v2 → uniqlaw migration (done by an agent following a document)

**No fixed migration script.** Migration is a one-time job, and every v2 install is a little different: keys left over from v1, hand-edited files, empty allowlists, timezone formats. A hard-coded converter either guesses wrong or needs endless special cases. Instead there is an operating guide for agents, [`docs/MIGRATE.md`](MIGRATE.md): it has a mapping table, hard rules (stop v2 first, treat v2 files as read-only, never print secrets, stop and ask whenever the user needs to decide something), and example snippets (importing sessions with `StateStore`). The agent reads the actual files, shows the user a plan first, writes only after confirmation, and finally runs `uniqlaw doctor` to verify. The Claude Code plugin's `/uniqlaw:migrate` is simply "follow this document".

Compatibility code kept in the codebase (for migrated data, not a migration tool):

| Location | What it is compatible with |
|---|---|
| `provider-claude-tmux` `legacy.ts` | Before the first `--resume`, shuts down v2 `claudeclaw-*` sessions on the default tmux socket that are still running the same session |
| core runtime | Data in `pending_input` with `source: "v2-inbox"` is put into the prompt using v2's inbox format |
| scheduler | v2's cron `.md` format, `UTC±H` timezones |
| platform-discord / slack / line | Accept v2 setting field names (including `messageStream`) |
| platform-telegram | Token accepts a string (v2-compatible); SecretRef recommended |
| model router | Reads v2's `agentic` block directly (`profiles.<p>.options.agentic`) |
| `uniqlaw doctor` / `init` | Detects whether v2 is running and whether it uses the same bot token; suggests migration when v2 settings exist |

v1 → uniqlaw: not directly supported; first upgrade to v2 with v2's `/claudeclaw2:migrate`.

### 11.2 Multiple claws on one machine (multi-instance isolation)

**Instance = one uniqlaw project directory** (where `.uniqlaw/` lives). Each instance has its own instance id
(`settings.instance.id`, generated by default from a hash of the directory path), and every resource that could collide is isolated by instance id:

| Resource | Isolation |
|---|---|
| state / log / lock | Each has its own `.uniqlaw/`; at startup it takes `.uniqlaw/daemon.lock`, so the same instance cannot start twice |
| ports (web, MCP Gateway, A2A, LINE webhook) | Default `0` (auto-assigned); the actual ports are written to `.uniqlaw/runtime.json` for the CLI and skills to read; fixed ports can be set in settings and are checked for conflicts at startup |
| tmux | Dedicated socket: `tmux -L uniqlaw-<instanceId>`, with session names also prefixed by the instance; never mixed with the user's own tmux or other instances |
| provider config directories / login accounts | Each `provider-login` credential specifies its own home, and the adapter points to it via environment variables: claude `CLAUDE_CONFIG_DIR`, codex `CODEX_HOME`, pi `PI_CODING_AGENT_DIR`, opencode `OPENCODE_CONFIG_DIR` + `XDG_*`, agy ⚠️ (if no dedicated variable is found, override `HOME` entirely). Two instances can use different subscription accounts, or deliberately share the same home |
| provider subprocesses | Each session's subprocess environment carries only its profile's credentials and does not inherit the daemon's full environment (so instance A's key cannot leak to instance B's agent) |
| agent environment | `settings.env` (every profile) and `profiles.<name>.env` (wins on the same key): plain text or a `SecretRef`, resolved when a session opens and added to the provider's child env (pi: its bash tool). This is how instances on one machine point at different browsers (`OPENCLI_CDP_ENDPOINT`) or vault accounts (`OP_SERVICE_ACCOUNT_TOKEN`, `BWS_ACCESS_TOKEN`). A profile's credential env still wins over it; inbound A2A sessions get none of it. `uniqlaw reload` applies a changed env: sessions are reopened with it, and a reattached claude-tmux pane (which keeps the env it was started with) is respawned with `--resume` once idle, like for changed launch flags (`env.sha` next to `launch.sha`, values never stored) |
| Native cross-session channels | Disabled per the §5.2 rule; additionally ensure the Claude messaging socket and codex app-server are not shared |
| A2A | Each instance has its own Agent Card; multiple instances on the same machine can be configured as remote A2A peers of each other |
| Platform bots | The same bot token cannot be long-polled by two instances at once (Telegram would fight over it) → at startup a token hash is registered in `~/.local/state/uniqlaw/claims/`, and a duplicate refuses to start |

`uniqlaw ls` lists every instance on the machine (scanning the claims directory + each `runtime.json`): status, ports, profiles, session count.

### 11.3 Graceful restart / reload

A restart used to cut every running turn off, including the one that asked for it (an agent ran `uniqlaw reload` mid-turn and its reply was lost). Now both kinds go through one coordinator (`core/restart.ts`):

| | what it restarts |
|---|---|
| **reload** (`uniqlaw reload`, `POST /api/reload`, `SIGHUP`) | in-process, with fresh settings; already-loaded code stays |
| **restart** (`uniqlaw restart`, `POST /api/restart`, the `daemon_restart` tool) | a new process (new code and settings). The old process stops (lock, ports and bot claims released), starts `argv` again detached and waits until the new one is up (`runtime.json` names its pid; `UNIQLAW_RESTART_READY_MS`, default 60 s); then it writes an ack file and exits 0. The new process writes `runtime.json` but takes nothing over from the old one (reattaching sessions, the restart record, deferred input, open tasks) until it sees that ack (or the old pid is gone). If it exits or doesn't come up in time, the old one logs `RESTART FAILED`, sends it SIGTERM (`UNIQLAW_RESTART_KILL_GRACE_MS`, default 15 s) then SIGKILL, waits until it has exited, and starts the daemon again in-process on the code it has; the record is untouched, so the notice says the restart failed (with no record left the operators are told directly). Only if that fails too does it exit 1. Signal handlers are installed before a start: a SIGTERM during one is honoured once it has finished, and an abandoned start takes nothing over. **Supervisors:** a system service systemd started directly (`INVOCATION_ID` / `NOTIFY_SOCKET` set, the process's cgroup is a `*.service` unit, and its parent is pid 1) exits `75` instead and lets systemd start the new process — `KillMode=control-group` would kill a detached child; the unit needs `Restart=on-failure` (or `always`). Anything else spawns (a terminal, a `cron.service` job, a CI runner, a user-manager unit whose parent is not pid 1); `UNIQLAW_RESTART_MODE=exit` / `spawn` forces either mode. `uniqlaw service install` writes a per-user service for this (systemd user unit / launchd LaunchAgent) with `UNIQLAW_RESTART_MODE=exit`, exit 75 as a forced restart (`Restart=on-failure` + `RestartForceExitStatus=75` / `KeepAlive.SuccessfulExit=false`), and `KillMode=process` / `AbandonProcessGroup` so the tmux server outlives a stop |

1. **Request** returns at once (an agent's own turn must be able to finish). `--in 10m` / `--at 03:00|ISO` schedule it (kv `restart-pending`; re-armed by a reload in between, dropped if its time passed while the daemon was down); `--now` skips the wait; `--cancel` cancels and releases held input. Settings are validated at request time and again before stopping (invalid, or a reload that refuses them → the drain ends, held input runs, the requester is told). Requests due now merge into the drain in progress (restart beats reload); requests for later merge into the one scheduled restart (restart beats reload, earliest time wins). The two are separate: `uniqlaw reload` before a 03:00 restart reloads now and keeps the 03:00 restart. Who asked: the calling session for the tool; for the CLI `--from <session>`, else `$UNIQLAW_SESSION` (set in every provider child's env), else `cli`. The API trusts a session name only with proof — `web.token` was presented, or `fromToken` is that session's own gateway token (the CLI reads it from `.uniqlaw/gateway.json`, mode 0600) — otherwise the requester is `api`, so another local user can't make a session receive the notice. This is **not a session boundary**: `fromToken` only proves read access to `gateway.json`, which every agent with Bash or Read on the project (any session running as the daemon's user) has, so such an agent can name any session as requester. It only keeps other OS users and unauthenticated API callers out; `daemon_restart` itself is gated by origin, below. `daemon_restart` works only in an operator's own chat (with the `config` tool group if the chat has a tool policy, §10.3; never in inbound A2A sessions) **and** in a turn that includes a message from an operator: peer (`agent_ask` / `agent_trigger`), cron and async-result turns are refused, so nobody can restart the daemon by messaging the operator's session.
2. **Drain.** No new turns: `ChannelRuntime.enqueue` and `drain()` hand inputs to `ChannelManager.deferInput`, which writes them to `state.db` `deferred_input` (write-through, so a crash mid-drain loses nothing) and tells a human once per chat that the message waits. No steer / interrupt into a running turn either. One exception: an `agent_ask` from a session whose turn is running (that turn waits for the answer). Blocking calls that could only be answered after the restart fail fast: `agent_ask` with `wait` from a non-running caller, `complete()` (dreaming), inbound A2A. Running turns get `restart.drainTimeoutSec` (default 120 s); "running" includes a rate-limit backoff and a turn still posting its end (`ChannelRuntime.busy`). Cron jobs due during the drain fire into `deferred_input` and run after the restart. Jobs due in the stop → start gap (≤ 15 min since the previous process's last tick) are caught up once on start even with `catchUpHours: 0` — but only when the previous process left a **restart or reload** record: a deliberate `uniqlaw stop` / start or a crash is ordinary downtime, which `catchUpHours` is for. A dreaming sweep due during a drain is skipped (`complete()` fails fast), not replayed.
3. **Persist** (kv `restart-record`): kind, who, reasons, time, where each requesting session's reply goes, the turns still running at the timeout (session, whom they answered, whether the provider process survives), the number of deferred inputs (runtime queues are flushed into `deferred_input` too), and the open bus tasks. A turn whose provider dies with the daemon (claude-sdk, codex, …) has its human messages queued again, each with its own origin and text (steered ones included; peer, cron and result inputs and slash commands are not re-sent), and its notice tells the agent to answer them and check for half-done work. `SIGTERM` / `SIGINT` (`uniqlaw stop`) write a `stop` record without draining, so turns cut off by a stop are reported on the next start too.
4. **Come back.** Before sessions are restored, every task still `submitted`/`working` is either re-armed (its request is in `deferred_input`, or the turn answering it kept running in a reattached session: `inflight-turn` now keeps peer ask/trigger origins) or failed with "the UniQlaw daemon restarted before it finished" — the asking session gets that as a failed `agent_ask` result (every task the record lists; after a crash, with no record, only tasks active within the last hour — older ones are failed quietly). A re-armed task whose resumed turn never shows up (it ended while the daemon was down, or another turn starts first; at most 120 s) is failed the same way, so no asker waits forever. Once platforms are up: the record is deleted, deferred input is replayed, and a `[uniqlaw] daemon restarted at … (reason; requested by …). Interrupted: … . Queued messages replayed: N.` notice goes as a new turn to the requesting session and to every session that had a turn cut off (with what to do: "resume it" or, when its process survived, "it may have finished on its own"). The notice is a scheduler-origin turn (`job: uniqlaw-restart`); for a chat it is delivered to the chat the requester / interrupted turn was answering, so the agent's confirmation reaches its human whatever `backgroundNotify` says; workers and internal sessions keep their background routing (a worker's reply never lands in the human chat its task came from). A session a human holds is not driven: a worker held from a chat gets notices and replayed system input as unread notes (the human's own messages still go through), and a session handed to a terminal is not reopened.
5. **Reattach.** A claude-tmux session survives; if it is still in the interrupted turn, that turn claims its resumed origins first (queued input, including the notice, waits up to 3 s after reopening for that) and the notice follows as the next turn. `detach()` saves the jsonl read position (`claude-tmux/<session>/tail.json`) and a reattach continues from it, so a reply claude wrote while the daemon was down is emitted as a turn and delivered to the chat it answers, not skipped. If claude exited meanwhile (dead pane), the session is spawned again with `--resume`, which appends to the same `<id>.jsonl`, so the saved position still applies and is read once claude is ready. A stale-launch respawn (`--resume` with new flags) keeps the same session object and tailer on the same file.

**Delivery guarantees.** User input (everything in `deferred_input`) is **at-least-once**: replay only claims a row, and the row is deleted when the turn that consumes it starts or it is steered into a running one (or the input is dropped: queue cap, `/stop`, session failed to open). A crash, kill or failed reload before that leaves the row, and the next start unclaims it and replays it again. Restart notices are **at-most-once**: the record is deleted before any notice is sent, so a crash right after the start never notifies twice. A crash between persisting and exiting (or mid-drain) is covered because everything is in `state.db` before the process stops. `Daemon.stop()` is idempotent and single-flight (a `SIGTERM` during a restart waits for the same stop).

### 11.4 Resilience: channels, MCP links, pane health

Incident 2026-11-15: Telegram's servers misbehaved; a restart then hung in `getMe`, `uniqlaw status` didn't say which part was broken, the long-lived claude-tmux session reattached with a dead MCP client (all UniQlaw tools gone), and a worker whose pane had died at the folder-trust prompt days earlier was never reported.

**Startup / shutdown never wait on a platform** (`core/channel-supervisor.ts`). The MCP gateway binds first, right after the state store (requests wait until the manager exists: `McpGateway.hold()` / `markReady()`, 30 s, then 503), so reattached sessions find it as early as possible. Then manager, schedulers, transports, web API, `runtime.json`, restore. Chat platforms start in the background: each `start(sink, signal)` gets 20 s, then is stopped and retried with backoff 5 s → 5 min. A `PlatformStartError` (Telegram 401/404 from `getMe`: a rejected token) marks the channel **failed** (no retry; `ChannelSupervisor.retry()` tries again). Other failures mark it **degraded**. A connected channel whose API calls fail 3 times in a row (adapter `health()`) also shows as degraded. Every Telegram request has a deadline (30 s; polls `pollSeconds + 15 s`; uploads and downloads 120 s); the offset confirmation in `stop()` is bounded to 5 s and done once. Each shutdown step is bounded to 10 s (`CLEANUP_TIMEOUT_MS`), as is each platform `stop()`.

**MCP links** (`McpGateway.link()`). Per session the gateway records the last request, the last `initialize`, and open GET event-streams. Claude Code holds such a stream while connected, but probes on 2.1.325 show it never retries after an outage longer than a couple of seconds: 60 s down → `/mcp` shows "✘ failed" for good; 2 s down → still "✔", with no stream (tool calls still work by POST). So only contact since this gateway started counts as evidence: `connected` (stream open), `seen` (requests but no stream), `unknown` (nothing). The gateway sends an SSE keep-alive comment on every event-stream (at once, then every 25 s). Without one, Bun closes an idle stream at `idleTimeout` (255 s) and Claude Code does not reopen it (probed), which would look like a lost link every few minutes.

**MCP recovery** (`core/health.ts` `HealthMonitor`, claude-tmux `mcp.ts`). On start, `restore()` reattaches every session whose provider process is alive (`AgentProvider.inspect`), not lazily at the next message. A session is reconnected when it:
- is still `unknown` 15 s after the gateway started (or after the session opened), or
- lost its event-stream with no request since, for 60 s.
- has a tool list that has been out of date for 60 s (`McpGateway.toolsStaleSince`, §8.3): it was not told, or did
  not act on `notifications/tools/list_changed`; reconnecting makes it list its tools again.

Before a reattached session's first turn, the same check runs first and the turn waits for it, so the turn has its tools. Reconnecting happens only when the runtime is idle, nothing is waiting on a human, and nobody holds the session. claude-tmux then pauses its poller and holds input. It checks the pane is idle at an empty prompt (ANSI capture: a dim suggestion counts as empty). It types `/mcp`, selects the server, then "Reconnect", each by its text with the cursor checked after every key ("Reconnect" sits between "Authenticate" and "Disable"; the cursor starts on "Authenticate"). It checks the pane again before every key. It waits for "Reconnected to uniqlaw." with the dialog closed, then checks that the gateway saw a fresh `initialize`. On anything unexpected (a turn starts, a screen doesn't match, "Failed to reconnect…", no `initialize`, the daemon stopping) it presses Esc until the pane is back at an empty prompt (clearing a typed `/mcp`), never leaving it in a menu. It presses Esc only while the `/mcp` dialog is on screen: anything else (a permission dialog, a turn) is left alone and reported as not restored. Before the session takes input again it reads what `/mcp` wrote to the transcript, so that output can't end or answer the next turn. `HealthMonitor.stop()` aborts a reconnect in progress and waits up to 8 s for it to back out; nothing is repaired while the daemon drains for a restart. If reconnecting fails, it respawns with `--resume` once per 30 min, verified the same way. After that the owner is told once. Attempts: at most one per 10 min per session; one aborted by a turn is retried after a minute. The `/mcp` detail menu has the shape of a numbered permission dialog: `parsePermissionDialog` ignores it, so it is never forwarded as an approval.

**Pane watchdog** (every 60 s, `HealthMonitor.inspectAll`). Every known session (persisted, open, workers) is inspected through its open session or `AgentProvider.inspect` (without opening it), plus `uq-<instance>-*` panes that belong to no session (`orphans`, listed only). What it does:
- A session that died while running in this daemon is respawned once per 30 min.
- A dead process of a closed session (e.g. a worker that died at a startup prompt) is only reported; the next message starts it again.
- A folder-trust prompt is answered only when the directory is inside `workers.roots` or the project.
- A `/mcp` dialog left open for two checks is closed with Esc.
- Permission and question dialogs belong to the approval path and are never touched.
- Anything else (another startup prompt, an unknown modal for two checks, a dead process, failed MCP recovery) is reported. The owner is told once per condition: a worker's owning chat, a chat itself, else the operators. This goes straight to the platform, since the session may be the broken part. The condition is kept in kv `health-notified:<session>:<condition>`, so a restart doesn't repeat it, and cleared once it is gone.

Nothing is repaired while a human holds the session.

**Status.** `GET /api/status` adds `channels` (state, attempts, last poll / send, last error, consecutive failures, next retry) and `orphans`. Agents carry `health` (process, blocked, mcp, issues). `GET /api/health[?refresh=1]` lists channels and every session's full health. `uniqlaw status` prints channels and flags sessions with a dead process, a blocker or an unknown MCP link, with their issues. **Workers:** `workers.max` counts only workers with an open session; a closed or dead one keeps its record (it can be resumed by name) but holds no process.

## 12. Repo structure (Bun workspaces)

```
packages/
  core/               types, Session Manager, Router, Bus, Approval, Output Pipeline, State
  daemon/             bootstrap, settings loading/validation, plugin loader
  mcp-gateway/        Streamable HTTP MCP server, per-session token, tool registry
  claude-common/       jsonl parser, system prompt / permission flags, session management (shared by both claude adapters)
  provider-claude-sdk/
  provider-claude-tmux/
  provider-codex/
  provider-opencode/
  provider-acp/
  provider-pi/
  platform-telegram/  platform-discord/  platform-slack/  platform-line/  platform-web/
  scheduler-cron/     scheduler-heartbeat/
  transport-a2a/
  cli/                uniqlaw init|doctor|start|stop|reload|restart|status|ls|send|trigger|mcp-shim
  credentials/        Credential resolution, SecretRef (env / file / command), conversion to per-provider env
  apps/               Apps (§23): the store under <project>/apps, actions and sources run in the daemon, the agents' tools
  testkit/            provider-mock, platform-mock, capability contract tests
```

`testkit` provides **provider contract tests**: every adapter must run the same test set (send → event sequence,
interrupt, steer, permission, resume, cross-session MCP isolation, native cross-session tools disabled), and the declared capabilities must actually pass.

---

## 13. Decisions made (2026-11-02)

| # | Question | Decision |
|---|---|---|
| 1 | SDK or tmux for Claude | **Both**: `claude-sdk` + `claude-tmux`, sharing `claude-common` (§5.2). Migration defaults to tmux |
| 2 | Runtime | **Bun**. All three A2A transports (including gRPC) tested working on Bun 1.3.4 |
| 3 | Different providers for different channels | **Yes** (§4 Binding) |
| 4 | A2A exposure granularity | ~~Per Agent Profile~~ (§9). **Superseded 2026-12-12 (§20)**: §9 contrasts it with "not per chat channel", so the question was likely profile vs. chat channel; the build turned that into one A2A agent per profile, which the owner never agreed to. An instance is one A2A agent, and an A2A conversation is a channel that picks its profile like any chat |
| 5 | v2 migration | **Yes**: initially written as a `uniqlaw migrate` script, later changed to a document for an agent to follow, `docs/MIGRATE.md` (§11.1) |
| 6 | Authentication policy | **Compatibility and support only**: every method a provider can use (subscription login, API key, cloud credentials) is supported; use is the user's responsibility (goal 8, §10.1) |
| 7 | Cloud LLMs | **Full support for the three major clouds (Bedrock / Vertex / Azure) + direct APIs**; API keys, ADC, AWS chain and Entra ID must all be configurable (§10.1); **multiple claws can run on one machine** (§11.2) |
| 8 | Google's coding agent | **Antigravity CLI (agy)**; Gemini CLI is not a support target; the API route for Gemini models goes through pi (Gemini API / Vertex) |
| 9 | Provider user-level settings | **Keep v2's "inherit + override"**: each provider reads its own global settings and hooks as usual (`~/.claude`, `~/.codex`, `~/.config/opencode`, `~/.pi/agent`, agy's HOME), so memory layers like claude-mem keep working (exception: Claude Code's built-in auto-memory is turned off while UniQlaw memory is on, §8.7); UniQlaw's mandatory rules override them through the agent project directory settings and CLI flags (see §10.2) |
| 10 | DM sessions | **One session per DM** (changed 2026-11-08, following OpenClaw's approach). v2 collapsed all DMs into `global`: different users and platforms shared one conversation context, so with multiple users each could see what the others had asked. DM keys are now `telegram:<userId>`, `discord:dm:<userId>`, `slack:dm:<userId>`, `line:<userId>`, and `parseTarget` ↔ `channelKeyForTarget` round-trip. `global` becomes an ordinary internal session name. Merging the same person across platforms into one session is out of scope for this change |
| 11 | Sessions and models for heartbeat / cron | **Run in their own internal sessions by default** (`heartbeat`, `cron:<job>`); `profile` pins a profile, `model` sets the model for a single turn; talking to people goes through bus tools (§8.5) |
| 12 | Directing other coding agents | **Worker sessions** (§8.6): an agent uses `worker_start` to open an agent of some profile in an allowed directory, and results come back over the bus. A human can take over with `/attach` (chat, all providers) or `uniqlaw attach` (terminal: claude-tmux is live, claude-sdk / codex hand off to the native CLI's resume); during a takeover, the owner's messages are rejected. By default the only allowed directory is the project directory |
| 13 | Memory | **UniQlaw's own memory, shared by the whole instance** (§8.7): `memory/MEMORY.md` + daily notes + `DREAMS.md`, tools for every provider; Claude's auto-memory is turned off while it is on. Dreaming follows OpenClaw: rules pick candidates, the model only chooses add / merge / supersede / skip, and the written text is always the source entry, so the model can't write invented memory |

M0 results are in `docs/spikes/M0-results.md`. There are currently no open questions.

## 14. Milestones

| M | Scope | Acceptance |
|---|---|---|
| M0 | Spike: a 50-line PoC per adapter that maps events to `AgentEvent` (the PoC code is no longer in the tree; it is in git history). Must verify: (0) whether claude-tmux and claude-sdk can resume each other's session id; (1) whether the Claude SDK with `settingSources` / plugins loads the skills, plugins, hooks and plugin slash commands from `~/.claude`, compared against the TUI; (2) how subscription accounts are authorized under the SDK (check the SDK auth docs and terms, do not guess); (3) the queuing semantics of Claude streaming input; (4) the `turn/steer` parameters; (5) whether `agy` headless is officially supported; (6) how project trust is decided in pi SDK mode (whether `.pi/mcp.json` gets auto-denied, similar to v2's init-watch problem) | Capability matrix completed; every technical question listed in §13 answered |
| M1 ✅ | core (including multi-instance isolation: lock, runtime.json, tmux socket, token claims) + mcp-gateway + claude-common + **provider-claude-tmux** (v2 port, lowest risk) + platform-telegram + bus tools + v2 migration | A migrated v2 project runs on TG and behaves the same as v2 |
| M1.5 ✅ | provider-claude-sdk; mitigation of the Claude messaging socket risk; steer race (when a steer call and turn end happen at the same time, the reply is treated as background output and does not quote the original message); a real e2e of the permission denial path (so far only unit tests with a fake provider); automatic retries for typed errors | Passes the same contract tests as the tmux adapter (session interop verified in M0) |
| M2 🟡 | credentials package + provider-pi (direct APIs + Bedrock / Vertex / Azure) | Contract tests run once per credential type |
| M3 ✅ | provider-codex, provider-opencode, provider-acp (S5/S6/S6b to be re-verified once opencode's free quota recovers), provider-agy | Contract tests pass; polyfill rules take effect |
| M4 ✅ | transport-a2a (server + client; JSON-RPC / REST / gRPC) | Two uniqlaw instances `agent_ask` each other; third-party A2A agents can connect |
| M5 ✅ | discord / slack / line (only tested against fake servers), web dashboard, scheduler, model routing, migrate | Full feature parity with v2 |

**Status legend**: ✅ done and accepted; 🟡 partially done (see §15).

---

## 15. Implementation feedback (M1.5–M4, 2026-11-02)

### 15.1 Core additions
- `unsolicited_turn.source = "external"`: input that arrived through a provider-native channel (the Claude messaging socket). Core sends that turn (or the remainder of the turn) to the operator only, with a warning; claude-tmux emits it when it detects `<cross-session-message>`. This is the mitigation for the §5.2 messaging socket risk (the risk itself remains, see §5.2).
- Steer race: the origin of a steer within 3 seconds before turn end is carried over to the new turn the adapter falls back to opening, so the reply still goes to the person who steered.
- Typed errors: `rate_limit` retries automatically (up to 3 times, starting at 30 seconds and doubling each time); `usage_limit` informs the user and fails pending asks. A provider may attach `turn_end.limit` (`kind`, `resets` wording, `resetAt`): the notice quotes the reset, turns with no human tell each target once per limit, and scheduled jobs on that profile are skipped until `resetAt` (30 min if unknown) or the next successful turn.
- Scheduling (`scheduler` package): cron on by default (v2 format, IANA timezones, optional catch-up), heartbeat (quiet hours, deferred when busy; `mode: "agenda"` = heartbeat v2, §8.5.1); scheduler plugins can contribute MCP tools (`cron_list` / `cron_save` / `cron_delete`), chat commands (`/heartbeat`) and system prompt guidance.
- Model routing: v2's agentic modes + hysteresis, configured in `profile.options.agentic`; applies only to human turns, and only on providers with `modelSwitch: "live"`.
- `transport` plugin kind: remote agents appear in `agents_list` and can be asked directly with `agent_ask`; `runInbound` runs external A2A requests in an `a2a:<profile>:<contextId>` session of the specified profile (superseded by §20: `a2a:<caller>:<contextId>`, profile chosen like a chat's).

### 15.2 Per-adapter test results
| adapter | Contract tests | Key findings |
|---|---|---|
| claude-tmux | 9/9 (real Claude) | Daemon stop uses `detach()` to keep tmux; permission denial ends the whole turn (core automatically adds a turn) |
| claude-sdk | 9/9 (S4 intermittent: haiku treats bare inserted text as prompt injection; what core actually sends carries a timestamp and source line) | Bidirectional session handover with claude-tmux ✅; **user-level allow rules (`~/.claude/settings.json`) let tools pass straight through, skipping UniQlaw approval**; setting `userSettings: false` on the profile excludes them; no `detach()`, so it re-runs `--resume` on restart |
| codex | 8/9 + dedicated isolation test (real app-server) | One app-server per credential set, one thread per session; **all settings are resent on every turn** (codex carries turn overrides forward); features such as `memories` can only be disabled with process-level `--disable`; **the built-in `collaboration.list_agents` / `send_message` cannot be removed**, but they only see subagents in the same thread (a dedicated test replaces S1b); the user's global codex MCP servers are loaded |
| pi | 9/9 (faux model) | Each session has its own model runtime carrying only that profile's credentials; `~/.agents/skills` is loaded (`skills: false` turns it off); **real models not yet verified (credentials needed)** |
| opencode | 9/9 (real opencode serve, free model) | One serve per session; config and data directories isolated under the instance; still loads `~/.claude/skills` and `~/.agents/skills` |
| acp (→ opencode acp) | 6/9 (S5/S6/S6b not verified because the free quota ran out) | One process per session by default; `session/load` replay suppression; when the quota runs out, opencode acp silently retries and hangs → the adapter reads the log and reports `usage_limit` within about 2 seconds |
| agy | 6 contract + 2 dedicated (real agy) | **Login cannot be isolated** (the token is in the system keyring and stays logged in even with a different `HOME`), so multiple instances share the same Google account; Vertex uses `AGY_ADC_AUTH`; `--remote-control` cannot do permission confirmation; MCP goes through a separate directory via `--add-dir` + `uniqlaw mcp-shim`, without writing into the user's project |
| transport-a2a | 14 + dual-daemon tests (JSON-RPC and gRPC) | JSON-RPC (default), REST (`/<profile>/rest`, self-written adapter layer; `/rest` since §20) and gRPC (separate port, profiles distinguished by A2A `tenant`; no tenant since §20) are all supported, with consistent bearer token auth; every transport's port is written to `runtime.json` and shown by `uniqlaw status` |

### 15.3 M5 additions
- Core adds generic stall detection. After `turn.stallTimeoutSec` (default 900 seconds) with no provider event the turn is checked, not killed: it is abandoned (interrupted, the user told, `turn_end.error = "stall"`) only if there is no liveness signal at all — no tool call in flight (`tool_start` without `tool_end`), and, for providers that implement the optional `AgentSession.liveness()`, the provider is not busy and saw no activity in that window. A long single tool call (waiting on CI, a long test run) therefore never counts as a stall. A hard ceiling, `turn.stallMaxSec` (default 7200 s, 0 = none), still abandons a turn that has gone that long without an event whatever the signals say, so a hung tool whose spinner keeps ticking is caught. Each stall is logged with the signals that were checked. Time spent waiting for manual approval does not count.
- claude-tmux reports `liveness()` from the last jsonl write, the last change of the pane (with the spinner, elapsed time and token counters stripped), the busy spinner, an open dialog and its own tool calls in flight. Its own watchdog follows the same rule: no jsonl writes for `stallMs` (120 s) is a stall only at an idle prompt with an unchanging pane, or after `stallMaxMs` (600 s) with no signal at all; `busyHardCapMs` (default 0) can add a provider-side ceiling counted from the last jsonl write, otherwise core's `turn.stallMaxSec` is the ceiling. (Before, both limits counted from the turn's start, so in a turn older than 30 minutes any two minutes without a jsonl write ended it.)
- Web dashboard (on the daemon's HTTP API, no build step): sessions + live transcript (core adds a `transcript` table, keeping the latest 500 entries per session), jobs, logs, SSE live events; non-loopback access requires `web.token`. Verified in a real browser.
- Discord / Slack / LINE: compatible with v2's channel key rules and settings format; empty `allowedUserIds` = deny all (v2 allowed all), and migration warns for every platform.

### 15.4 Second-round additions
- **Streaming output** (`output.stream: "replace"`): provider token deltas edit the same message live (first after 0.8 seconds, then at most once every 1.5 seconds); nothing is shown until there is enough text to rule out `NO_REPLY` / `HEARTBEAT_OK`, and `[react:…]` never appears in the live text; on interrupt, what has been shown is kept. Verified with real claude-sdk + the Telegram adapter.
- **Tool-status message** (`output.toolStatus`, per chat `channels.<key>.toolStatus`: `"on"` | `"off"` | `"auto"`): one message per turn listing the latest tool calls (8 lines), edited in place. Edits are coalesced to the platform's pace (`PlatformCapabilities.editIntervalMs`: Discord 1.5 s, since edits share the channel's 5-per-5-s bucket; Telegram 1 s); a failed or rate-limited edit is retried later, more slowly, and never replaced by a new message (Discord's REST client waits out `retry_after` up to 3 times). Repeated calls of a tool, in a row or alternating with one other, are one line with a count and the latest input ("🖥️ Desktop · screenshot ×12"). Platforms without edits (LINE) post the first call at once, then at most one message a minute with the calls since the last one; what is left when the turn ends is not sent. The message is deleted when the turn ends, whatever the outcome (reply, `NO_REPLY` or nothing, reaction only, error, interrupt), and when the session is closed or detached (`/new`, restart); a message still being posted then is deleted as soon as it lands. `auto` (the default; `true` from older settings means `auto`, `false` means `off`) shows it only for turns a human message started, and not in group chats: cron and heartbeat turns, `agent_ask` / `agent_trigger`, worker results and system notices get none. `channels.defaults.toolStatus` applies to every chat without its own entry. (Before 2026-11-20 a rate-limited edit on Discord fell back to a new message per tool call, the bubble restarted after every text, and it stayed behind when a turn ended without a delivered reply.)
- **Settings hot reload**: `uniqlaw reload` / `POST /api/reload` / `SIGHUP`; settings are validated first, and on failure the old settings stay in effect; on success it restarts within the same process, with provider sessions kept via `detach()`. Since 2026-11-11 it is graceful (§11.3).
- **Usability**: `uniqlaw init` (interactive wizard or `--yes`; stores only references to secrets; rejects empty allowlists), `uniqlaw doctor`, `uniqlaw logs`; README, `docs/INSTALL.md`; Claude Code plugin (`/uniqlaw:*` commands and the `uniqlaw-agents` skill).

### 15.5 API / SDK conformance checks (no real credentials needed)
- **Platforms**: each platform has `test/conformance.test.ts`, which validates outgoing requests and incoming payloads against official definitions (ajv + type checks, each with counterexamples). Telegram against `@grammyjs/types` (maintained by hand from the official docs); Discord REST against the official OpenAPI, Gateway against `discord-api-types`; Slack against `@slack/web-api` / `@slack/types` (the official OpenAPI is archived); LINE against the official line-openapi. Found and fixed: LINE's reaction API is not in the official spec (inherited from v2); removed, `reactions=false`.
- **pi credentials**: verified OpenAI / Anthropic / Gemini / Vertex / Bedrock (SigV4) / Azure against the pi-ai 1.4 source and by intercepting the HTTP requests actually sent. Fixes: Bedrock region and keys were not taking effect; OpenAI baseUrl / organization now use the fields pi-ai actually reads; what pi-ai cannot do (Azure Entra ID, AWS role, GCP impersonation) now raises an explicit error. Note: for values the profile does not set, pi-ai falls back to reading the daemon's environment variables.
- **agy credentials**: checked against agy's bundled changelog and help: API key → `GEMINI_API_KEY`; ADC → `AGY_ADC_AUTH=1` + `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / `GOOGLE_APPLICATION_CREDENTIALS`; removed variables with no documented basis.
- **Still needs real credentials to verify**: actual token exchange and model responses, whether agy accepts the value `AGY_ADC_AUTH=1`, and end-to-end tests of each platform against the real services.

### 15.6 To do
- pi real-model verification (needs one of: OpenAI key / Vertex ADC / Bedrock / Azure).
- Re-verify ACP S5/S6/S6b (once opencode's free quota recovers): `UNIQLAW_E2E=1 bun test packages/provider-acp/test/contract.e2e.test.ts -t "S5|S6"`.
- End-to-end verification of Discord / Slack / LINE against the real services (needs test bots).
- Real tests of agy API key and ADC.


---

## 16. Planned (OpenClaw comparison, 2026-11-10)

Done in this round: group modes (`groups`, `/activation`), DM pairing (`pairing`, `/pair`, `uniqlaw pairing`), `send_file`, optional voice transcription (`transcription`, plugins `whisper` / `transcribe-api`).

**Pre-compaction memory flush** (OpenClaw: a silent "write memory now" turn just below the auto-compaction threshold). Needs `Usage` to carry `contextTokens` / `contextWindow`. What each provider can report:

| provider | context in use | window |
|---|---|---|
| claude-sdk | `query.getContextUsage({ detail: "summary" })` → `total_tokens`, `raw_max_tokens` (= the autocompact window) | exact |
| claude-tmux | statusLine command JSON `context_window` (Claude Code ≥ 2.1.6; we already pass `--settings`), or the last assistant entry's usage in the session jsonl (input + cache read + cache creation) | `context_window.context_window_size` |
| codex | `ThreadTokenUsageUpdated` → `last` | `modelContextWindow` |
| acp | `session/update` `usage_update` (`used`, `size`; stable since 2026-06), when the agent sends it | same |
| opencode | per-message `tokens` (input + cache) | model `limit.context` from the provider list |
| pi | per-message usage | `model.contextWindow` |
| agy | per-turn `input_tokens` only | unknown (model table) |

The flush itself is a scheduler-style silent turn (`silent` origin, `NO_REPLY`) asking the agent to `memory_write`, once per compaction cycle, triggered when `contextTokens > window − softThreshold`.

**Failover across providers** — implemented (2026-11-10): owner is asked, others get the error; `/profile`; raw-transcript handoff; switching back resumes the earlier session with a "meanwhile" block. Original notes: trigger on `usage_limit` (rate limits are already retried). Profile option `fallback: [profile…]`; the channel runs on the fallback until the primary is usable again. Continuity: claude-tmux ↔ claude-sdk share session files natively; otherwise the new session's first turn gets a handoff block built from the provider-neutral `TranscriptStore` (last N turns, capped in tokens), and when the channel returns to the primary, its still-resumable native session gets a "meanwhile" block with the turns that ran elsewhere.

**TODO**
- Semantic memory search (embeddings / hybrid with the current substring search; OpenClaw: LanceDB, Active Memory).
- Hooks (user handlers on message / `/new` / startup events), inbound webhooks mapped to sessions, and a control UI (settings, pairing, groups, jobs) — the web dashboard is the natural place.
- Voice replies (TTS) on top of `send_file`.

## 17. Web console (planned, 2026-12-01)

Replaces the vanilla dashboard (`daemon/src/web`) with an operator console. Decisions: **device pairing** for auth, a **hub proxy** for multiple instances, and messages sent from the console **answered in the console only**.

**Stack.** `packages/console`, served by the daemon through Bun HTML imports (`import index from "./index.html"` in `Bun.serve`), so it still runs from source with no build step. Preact + Signals; `d3-force` (graph) as an npm dep, no CDN. The office is a plain 2D canvas (see M6).

Status: M0, M1 and M2 done (2026-12-01); M3, M4, M5 and M6 done (2026-12-02); M7–M11 (feedback round) done 2026-12-02.

**M0 — API hardening (before any write route grows).** The loopback API is tokenless and `req.json()` accepts any content type, so any page in the operator's browser can POST to it (CSRF). Planned fixes:
- a browser request (it carries `Origin` / `Sec-Fetch-*`) is refused when its Origin's host differs from `Host` or Sec-Fetch-Site is `cross-site`; browser writes must be `application/json`, so a form post can't get through without a CORS preflight;
- tokenless trust (`web.localTrust`, default on, only without `web.token`) covers only non-browser callers: a caller on this machine, no Origin / Sec-Fetch-*, and a loopback `Host` (DNS rebinding in browsers without Sec-Fetch). The CLI and v2-style curl keep working. Behind a reverse proxy the caller is the address the proxy reports (`Forwarded` `for=`, else `X-Forwarded-For`, else `X-Real-IP`; the nearest hop that is not itself a trusted proxy), believed only from `web.trustedProxies` (`"loopback"`, addresses, CIDRs; default `["loopback"]`, `core/net.ts`). From any other connection those headers are ignored. A trusted proxy that reports nothing is taken as the caller: a proxy on loopback that forwards strangers without saying so makes them local, so it must send the header (decided 2026-12-13: that setup is the operator's to get right);
- SSE goes through the same auth.

**M1 — Device pairing.**
- A new browser calls `POST /api/console/pair` and gets a short code, a request id and a poll secret (same alphabet as DM pairing; 10 min; at most 5 open, 2 per address; kept in memory only). The operators' chats are told about it. It polls `POST /api/console/pair/poll`; once approved, the token comes back once, as an HttpOnly cookie for browsers or in the body for non-browser clients (`core/console-devices.ts`).
- An operator approves it with `uniqlaw console approve <code>`, chat `/pair console <code>`, or an already paired console.
- The device then gets its own random token. Only its hash is stored, in `state.db`. It is sent as an `HttpOnly; SameSite=Strict` cookie, or as a Bearer token for the hub.
- Devices can be listed, renamed and revoked.
- `web.token` stays only as a bootstrap for approving the first device.
- Devices are not operators of chat platforms; the console's own operator rights are separate.

**M2 — Console core.**
- *Settings*:
  - `GET/PUT /api/settings`. A PUT is validated with `settingsSchema` + plugin `configSchema`, then written atomically (tmp + rename) with a copy kept under `.uniqlaw/.history/`.
  - SecretRefs are shown and edited as refs, never resolved. Plain-text `env` values are masked unless revealed.
  - An edit to `web.*` or to auth that would lock out the current device needs an explicit confirm.
  - Saving then offers reload or restart (§11.3 coordinator).
  - Implemented in `daemon/settings-file.ts`: masked values are a fixed string put back from the file at the same path; a save carries the file's etag (409 if it changed); `POST /api/settings/validate`; `GET /api/settings/history[/<name>]` (masked).
- *Sessions*: a chat box under the live transcript (`POST /api/sessions/<key>/send`). Instead of a new origin kind, the console is a virtual platform (`core/console-platform.ts`, `ChannelManager.console`, not in `deps.platforms`): the message enters the session as a trusted human message whose reply target is `{ platform: "console", chatId: <deviceId>, threadId: <session> }`. So:
  - it counts as operator input for the approval judge and the tool gates (trusted human);
  - its reply, live edits (text deltas) and permission prompts go to the console only, as `console` runtime events on SSE (`op: send|edit|delete|typing|choice|choice_done`), never to the session's chat platform. Open choices: `GET /api/sessions/<key>/choices`; answered with `POST /api/console/choice` by any paired console;
  - the session's remembered chat target is not changed, so background output still goes to its chat;
  - in a merged turn the newest human origin decides the target, as for chat messages;
  - agents can't address it (`parseTarget` resolves nothing, no operator targets).
- *Dreams*: on/off, schedule and next run, the last sweep, counts of what the next sweep would look at, `DREAMS.md` as dated entries, and `MEMORY.md` with a diff against `memory/.history/` (`GET /api/dreams`, `GET /api/dreams/history/<name>`). No manual sweep.
- Pairing, jobs, workers and logs are ported from the old dashboard (workers show in the session list; DM pairing on the Devices page).

**M3 — Theme.** CSS custom-property tokens; light / dark / system plus presets and an accent colour. The choice is per browser (localStorage), with `web.theme` as the server default. The office scene has its own palette following the theme (day / night).
- `web.theme` = `{ mode: system|light|dark, preset: stone|slate|forest|plum|ember|mono, accent?: "#rrggbb" }` (core `themeSchema`), sent with `GET /api/console/me` (read from `settings.json`, so a new default shows without a reload). `PUT /api/console/theme` writes only that key (with a history copy); it is not a lockout risk, so neither it nor a `web.theme` edit in the settings editor asks for a confirm.
- `console/app/theme.ts`: each preset has a light and a dark token set, set as inline custom properties on `<html>` (styles.css keeps Stone as the no-JS fallback). The browser's own choice is a partial theme in localStorage (`uq.theme`); unset fields follow the server. `--accent-fg` is picked by contrast. `scheme` (a signal) and `officePalette()` are for the canvases of M5/M6.
- No flash on load: the last applied tokens are cached (`uq.theme.vars`) and applied by a one-line inline script in `index.html`. The page CSP stays `script-src 'self'` plus that script's sha256, computed from the built HTML (`ConsoleAsset.scriptHashes`).

**M4 — Hub proxy.** (Moved into `uniqlaw hub` on 2026-12-13, §21: a daemon's console now shows that daemon only. What follows is how the proxy works; it runs in the hub process.)
- The console the browser loaded is the hub. It proxies `/i/<instanceId>/api/*` (including SSE) to other instances, so the browser holds one credential and no CORS is needed.
- Local instances are found with `listInstances()` and authenticate to each other with a machine-local secret file (0600, under the claims dir).
- Remote instances are added by URL and paired once (M1 flow). The hub keeps their device token server-side.
- Implemented in `daemon/hub.ts`:
  - Local instances come from `listInstances()`; `runtime.json` now records `webHost` (a wildcard host is reached on 127.0.0.1). The secret is `<XDG_STATE_HOME>/uniqlaw/hub.secret` (32 random bytes, 0600, created on first use with `wx`), sent as `x-uniqlaw-hub`. An instance that sees it makes the caller a `hub` principal, which works even with `web.token` set or `web.localTrust: false`. `x-uniqlaw-via-id/name` name who the hub acts for (labels only: console chat shows "<device> (via hub)", logs show `hub:<id>`).
  - Remote instances: `POST /api/hub/remotes {url, name?}` starts the M1 pairing there as a non-browser client and returns the code; `POST /api/hub/remotes/poll {requestId}` stores `{id, url, name, token}` in `hub-remotes.json` (0600; the hub's own dir since §21, and a daemon moves its old `.uniqlaw/hub-remotes.json` there on start) once approved (the id comes from the remote's `/api/console/me`, which now carries `instanceId`). `DELETE /api/hub/remotes/<id>` signs the hub out there and forgets it; `POST …/<id>/rename`. A remote that is also running locally is listed and reached as local.
  - `GET /api/hub/instances` lists self, local and remote instances, each probed (1.5 s).
  - The proxy runs after the hub's own CSRF check and auth. It forwards only `content-type`, `accept`, `last-event-id` and the body (no cookies, Origin or Sec-Fetch-*), streams the response (SSE included; aborted with the browser request), passes back only `content-type` and `cache-control`, and turns an instance's 401 into a 502, so a failing hub credential does not send the browser to the pairing screen. A `hub` principal can neither proxy nor manage the hub (no chains).
  - Console: `routed()` in `api.ts` prefixes every call with `/i/<id>` while another instance is picked, except `/api/console/*` and `/api/hub/*`, which belong to this console. The pick is per browser (localStorage) and remounts the pages and the event stream.

**M5 — Network graph (d3-force).**
- New `RuntimeEvent` `{ type: "bus", from, to, mode: ask|trigger|notify|result|worker|a2a, taskId?, at }`, emitted from `ChannelManager.ask / trigger / notify / startWorker`, task results and the A2A transport.
- Nodes are sessions, workers and remote agents. Busy nodes pulse, and packets animate along their edges, coloured by mode.
- Claude `Task` / `Agent` `tool_start`/`tool_end` produce temporary subagent child nodes; other providers are best-effort.
- Implemented: `ChannelManager.bus()` emits after the task is queued (ask / trigger / worker task via `startWorker` → `ask(…, "worker")`), on notify and send_file (`to` = the owning session), for outgoing A2A asks and inbound A2A requests (`a2a:<remote>`), and for every result (`completeTask`, from the task row; remote asks on their reply). No text travels. The runtime emits `{ type: "tool", op: start|end, name, label? }` for every tool call; `label` (the description) only for `Task` / `Agent`, so the graph can draw subagents without seeing tool inputs.
- `console/app/pages/graph.tsx`: d3-force (`d3-force` only; Preact draws the SVG, one render per animation frame while the layout or a packet moves). Nodes grow out of their parent or peer and shrink away when they leave; bus edges fade over two minutes and are dropped after ten; callers with no edge left leave. On load the edges come from `GET /api/bus/recent` (task routes of the last 10 minutes). Pan, zoom, drag, fit (also once after the first layout). Subagents of a turn that ends are removed even if their `tool_end` never came; ones started before the page loaded are not shown.

**M6 — Pixel office (PixiJS).**
- One room, with a desk per agent. Workers and subagents use desks nearby, arriving and leaving.
- Character states come from events: typing (text), screen (tool), hand raised (permission), sleeping (idle), walking a document to another desk (bus packet).
- Clicking a character opens a chat panel (the same API as M2).
- Sprites are original or CC0, recorded in `THIRD_PARTY_NOTICES.md`; no assets are taken from claude-office / pixel-agents.
- Implemented with a 2D canvas instead of PixiJS: the room is small and every sprite is drawn in code (`console/app/office/engine.ts`), so a WebGL scene graph would add weight without buying anything. The scene is drawn at 16-px-tile resolution into an offscreen canvas and scaled up (integer factor when it is 2× or more); names and bubbles are drawn afterwards at screen resolution. There are no image assets, so nothing goes into `THIRD_PARTY_NOTICES.md`.
- Layout: main agents in rows of 3–8 desks (the count that shows the room largest in the space available), workers in a workshop row; remote agents get no desk (their messages come through the door, as do the CLI's and API's).
- States: `running` without a tool → typing; with a tool → at the screen (code scrolls, the tool name shows); a pending permission → hand raised (new runtime event `{ type: "permission", op: ask|done, id, tool }`, emitted around the human prompt on any platform); `idle` for 90 s → asleep; `closed` → empty chair. A `bus` event makes the sender walk the sheet over and back. People walk only on lanes that hold no furniture (behind a row where the chairs are, the gaps between desks, the aisle in front of each row, the corridor by the door; checked by `console/test/office-paths.test.ts`), and desks, chairs and people are drawn back to front by where they stand, so a desk hides whoever walks behind it (one walk per sender at a time, at most 10 walkers; otherwise a paper plane). `Task` / `Agent` tool calls bring an intern to the desk until the call or the turn ends.
- The day/night palette is `officePalette()` from `theme.ts`; in the dark scheme the room is multiplied darker and each open session's screen adds light.
- Clicking a desk opens `SessionChat` (shared with the Sessions page, `console/app/session-chat.tsx`).

**M7–M11 — feedback round (2026-12-02).**
- M7: languages (en, zh-TW, zh-CN, ja; `console/app/i18n.ts`, English text is the key, a test checks every text is translated with the same placeholders), chat names from inbound messages (`state.db` `chats`, `GET /api/chats`), Sessions filtered to chats by default, the `dream` session hidden.
- M8: prompts record their messages as transcript meta (`msgs`: sender, text, reply, files), tool rows get `{ id, name, input, reason, ok, result }`, thinking is kept; the console renders it as a chat with markdown (`md.tsx`, elements only). `toolReason()` puts the agent's own reason (Bash `description`, Codex `justification`, …) first in tool status lines on every platform.
- **Tool names for people** (`packages/core/src/tool-names.ts`): every line, card and approval question names a tool by `toolLabel()`, however the provider spells it: `server · action` with an emoji per built-in ("🖥️ Desktop · press" on the agent's own desktop, "💻 Computer · click" on the computer's, "🧠 Memory · search"). 🧩 is for other MCP servers, 🔧 for a provider's tool it doesn't know, ⚙️ for a plugin's tool on UniQlaw's server. A new built-in tool needs an entry there (a test checks). Rules, policies and the judge use the raw names; an approval question shows `server/tool`, as a rule names it, next to the title. Tool rows also get `title`, and `allowed: { by, rule, pSafe? }` when a rule or the judge let the call run (left out whenever it could be another call's: calls of the tool at once, or a request for it this turn that was not allowed automatically): such a permission has no transcript row of its own (denials and people's decisions do), and the clients skip the rows older daemons wrote.
- Agent identity: `Name` / `Emoji` / `Avatar` from the identity prompt file (OpenClaw format) with `settings.identity` overrides; `GET /api/identity`, `/api/identity/avatar` (project file, https fetched by the daemon, or data URI; ≤ 2 MB; sandboxed).
- M9: jobs CRUD / pause / run now (`PUT`/`DELETE /api/jobs/<name>`, `POST /api/jobs/<name>/run`, `/api/jobs/preview`); Dreams page after OpenClaw's; no manual dreaming sweep anywhere.
- M10: settings form from `z.toJSONSchema(settingsSchema)` with descriptions extracted from the JSDoc in `config.ts` (`scripts/settings-docs.ts` → `settings-docs.json`); plugin forms from their config schemas.
- M11: an agent is an instance. `GET /api/hub/events?ids=…` merges every instance's event stream (tagged `instance`, plus `link` up/down), so the console needs one connection whatever the number of instances. New event `{ type: "message", dir: in|out, platform, chat }` (no text), emitted on inbound messages and on every `send` / `sendFile` through `ChannelManager.platformOf()`. Graph: instance nodes (avatar), workers and subagents around them, chat platforms on an outer ring. Office: a room per instance (portrait, mailbox, outbox, workshop); chats share the main desk and extra working chats get doubles at hot desks (they leave 4 s after going quiet). Both drop sessions idle longer than the chosen window.

## 18. Computer nodes (planned, 2026-12-09)

Goal: give agents a computer they can drive, like ChatGPT dots (a computer of its own, plus "Allow access" to the user's computer, with Take over / Return control), but more usable: no app that must stay open, tasks that survive a dropped link, several computers per task, any provider.

**Decisions (2026-12-09).**
- A node is a **general remote host** (shell, files, GUI), not a GUI-only remote.
- **Linux first.**
- Computer use itself is **not built here**: reuse a provider's native computer use where it exists, else an established computer-use MCP. As of 2026-12, Claude Code's native computer use is macOS / Windows only and the Codex desktop app has none on Linux (the Codex CLI's is unconfirmed), so Linux uses MCP.
- GUI drivers: **vercel-labs/agent-desktop** (Apache-2.0; accessibility-tree first, refs per element, `STALE_REF` and `error.disposition.retry`; `agent-desktop mcp`) and **trycua Cua Driver** (MIT; background input; `cua-driver mcp`). Configurable per desktop; more than one may be on at once (revised 2026-12-20: the earlier one-driver-per-desktop rule is dropped; providers may already carry several ways to use a computer, and the agent picks), each behind its own Guard. Deprecated cua packages (`cua-computer-server`, `cuabot`, …) are not used.
- The agent's own desktop is **off by default**; when on, it is a container holding **only the desktop** (2026-12-10): the provider runs on the host as usual, and the container shares the work directories with it. A user's computer is driven **directly**, with no sandbox.
- (2026-12-10) **Disconnect works like dots**: the user can disconnect their computer from the main agent at any time. Workers already running on it keep working; they just cannot reach the main agent, which is told. The user keeps chatting with the agent from the desktop app (§18.4, §18.6b).
- (2026-12-10) **Provider logins on a node**: the computer's own `codex` / `claude` login first; otherwise the node borrows the main daemon's login through a model proxy (§18.5).
- A user's computer is a **worker**: when its link drops it keeps working on its task, decoupled from the main agent, and reports when it is back.
- (2026-12-10) A node is a **satellite instance**: the provider adapters, the approval broker and the MCP gateway run on the node; the main daemon is its operator (option (b) of the former open question in §18.4).
- (2026-12-10) The price of (b) is installing UniQlaw on the user's computer, so a node comes with a **desktop app** (§18.6b) to start it, set it up, pair it with the main agent and talk to that agent.

**Terms.** *Node*: the controlled computer, or the program `uniqlaw node` on it (a headless UniQlaw instance without chat platforms) that dials out to the main daemon. *Provider*: the coding-agent CLI that does the work (`codex`, `claude`, `opencode`, …), driven by an adapter. *Desktop container*: the agent's own desktop, a podman container with the virtual screen, the GUI driver and the apps on it; the provider is not in it. *Main daemon*: the user's usual UniQlaw instance, with the chat platforms and the main agent.

### 18.1 Topology: the agent runs where the computer is

```
 node (Linux machine / container)                         UniQlaw daemon / hub
┌───────────────────────────────────────────┐  WSS (node dials out)  ┌──────────────────────────┐
│ uniqlaw node (systemd --user) = satellite │◄──────────────────────►│ node registry / leases   │
│  ├ core: sessions, workers, kv, outbox    │  mux: control (tasks,  │ main agent, chats        │
│  ├ provider adapters (unchanged)          │  approvals), events,   │ approval routing (§8.4)  │
│  │   claude / codex / opencode / pi …     │  files, VNC            │ its own judge (§18.4)    │
│  ├ permission gate: own rules, own judge  │                        │ hub, VNC proxy, console  │
│  ├ MCP gateway (local; relays to main)    │                        └──────────────────────────┘
│  ├ GUI driver MCP + Guard                 │
│  ├ desktop: own (Xvnc) or the user's      │
│  └ kill switch, indicator, audit log      │
└───────────────────────────────────────────┘
```

- **Pairing, both ways.** The node pairs like a console device (M1 flow: short code, the operator approves) and is its own principal kind `node` on the main daemon: it may hold the link, deliver results, events and approval requests, and call the relayed UniQlaw tools, nothing else. On the node, the main daemon is the operator (like the hub principal of M4): it starts and stops workers, answers approvals and takes over. The node dials out, so the main daemon reaches it only through that link: the control API is carried over it, never over a port opened on the node.
- **Workers.** `worker_start({ computer, cwd, profile, task })` on the main daemon starts the worker on the node, where it is an ordinary §8.6 worker (`worker:<name>`, its cwd checked against the node's own `workers.roots`). The main daemon keeps a proxy record `worker:<name>@<computer>` (owner, task, state). `agent_ask` to it goes over the operator control channel as a task with an id (submitted, working, result), fetched again after a reconnect, which is what makes a dropped link harmless. This is not A2A as in §9: an inbound A2A call lands in an isolated `a2a:<caller>:…` channel, never in a worker, and has no approval round-trip (`INPUT_REQUIRED` is unused). The task shape follows A2A's, so a later version may carry it over A2A. `held`, `/attach` and `uniqlaw attach` work on the node; `/attach` from a chat goes through the proxy. Shell and file work are the provider's own tools (Bash, Edit, …), which run on that machine.
- **Adapters run unchanged on the node**, so no per-adapter remote spawning is needed (the former `Host` plan: forwarding stdio, `spawnClaudeCodeProcess`, replacing pi's tool execution). The cost moves to packaging: the node is the same Bun program with chat platforms off, the console server off by default, and the provider CLIs it needs.
- **UniQlaw tools** are served by the node's own gateway (`http://127.0.0.1:<port>/mcp/<token>`), so Claude Code's MCP link never crosses the network (it does not retry a link that was down for more than a couple of seconds, §11.4). Node-local tools (workers on that node, memory of that node, the GUI driver) always work; tools that need the main daemon (`agent_ask` to other agents, `send` to a chat, schedules) are relayed and return a typed `link_down` while detached, except `send`, which is queued in the outbox.

### 18.2 The two kinds of computer

| | agent's own desktop | user's computer |
|---|---|---|
| default | `off` (or `container`) | appears once the user pairs it |
| where | a container next to the provider (daemon host or any node) | the user's logged-in graphical session |
| desktop | Xvnc + openbox in the container | the user's real desktop |
| sandbox | a podman or docker container for the desktop and its apps; the provider's shell is on the host, under its usual approvals | none: the provider's shell runs as the user |
| drivers | configurable, default agent-desktop | configurable: agent-desktop and/or cua-driver |

```jsonc
"computers": {
  "agent-desktop": {
    "mode": "off",                    // off | container (vm later)
    "engine": "podman",               // podman (recommended) | docker (rootless only)
    "drivers": ["agent-desktop"],     // agent-desktop | cua-driver; more than one allowed
    "image": "uniqlaw/desktop:ubuntu-24.04",
    "mounts": [{ "path": "~/Projects/foo", "readOnly": false }],   // must be inside workers.roots
    "network": "egress"               // none | egress | host
  }
}
```

### 18.3 Container desktop: isolation without ownership problems

The container holds the desktop only: Xvnc, a window manager, D-Bus + AT-SPI, the GUI driver's MCP server and the apps the agent uses on screen. The provider (and its shell) runs outside, on the daemon host or the node, like any worker; the driver MCP is reached through `podman exec -i … <driver> mcp` behind the Guard (as in the C0 spike).

- **Shared work directories at the same path.** Each directory in `mounts` (inside `workers.roots`) is mounted at its host path, so a path the provider's shell uses is the same path an app in the desktop opens: the agent writes `~/Projects/foo/report.html` from its shell and opens it in the desktop's browser without translation.
- **No ownership problems**: rootless podman with **`--userns=keep-id`** gives the container the host user's UID, so files either side writes belong to the user (no chown, no git "dubious ownership"). Same `HOME` path, so tools that store absolute paths agree.
- **Software for the desktop is installed in the container.** The Guard exposes one extra tool, `desktop_exec({ cmd, cwd? })`: it runs a command inside the container as the user (passwordless `sudo` available there), e.g. `sudo apt install gimp`, or a launch with the right `DISPLAY`. `apt` writes the container's own layers, never the host. Files written into a mount *with* sudo end up owned by a subordinate UID: the Guard records them and offers `podman unshare chown`; the worker prompt says not to use sudo in the work directory. The worker prompt also says: GUI software goes in through `desktop_exec`, command-line work stays in your own shell.
- **What is not isolated**: the provider's own shell runs on the host, so what it installs (`npm i -g`, `pip install --user`) lands on the host, exactly as for a worker without a desktop; its approvals (§10.4) and the provider's own sandbox apply as usual. Apps the agent starts from its own shell would open on the host's screen, so the worker gets no `DISPLAY` / `WAYLAND_DISPLAY` and the prompt sends GUI launches through the driver or `desktop_exec`.
- **No login in the container**: the provider keeps its usual login on the host; the container holds no provider credentials.
- **Docker** works too (§18.6f). Rootful docker runs the desktop with the user's own uid, so files in `mounts` are the user's; `sudo` in it is real root on those folders. Rootless docker has no `keep-id`: the user is the container's root, which is the host user outside.
- **Persistence**: the container is kept (no `--rm`); its home is a named volume (browser logins, app settings survive). `uniqlaw desktop reset` (recreate from image), `snapshot` (`podman commit`), and `packages` in settings for reproducible rebuilds.
- Mounts: only the listed directories, `:Z` under SELinux. Network defaults to egress only. Optional hardening later: `--runtime=runsc` (gVisor) or krun (microVM), once their ownership semantics are checked.
- agent-desktop reads apps through AT-SPI over the session D-Bus and "containers without the bus see no apps", so the entrypoint starts `dbus-run-session` → AT-SPI bus → Xvnc → openbox (C0: works, needs `--init` and a stale-lock cleanup).
- cua's gVisor sandboxes are a possible later `mode`, not the default.

### 18.4 Disconnect and detachable workers

A worker on a node can lose the main agent in two ways. Both leave it working; they differ in who caused it and in what the main agent may do meanwhile.

| | **Disconnected** (the user pressed Disconnect) | **Link down** (network, sleep, daemon restart) |
|---|---|---|
| who caused it | the user, deliberately | nobody |
| workers already running here | keep working, decoupled from the main agent: their `agent_ask` / relayed tools return `disconnected`, results wait in the outbox | keep working, detached: the same, with `link_down` |
| the main agent | told once "the user disconnected computer X; worker Y keeps running"; cannot start workers, `agent_ask` them, take over or drive the GUI until the user connects again | told once "worker Y is offline, still running"; its asks are queued |
| approvals | asked locally (the person at this computer), per policy | the same |
| results | delivered when the user connects again (or seen locally in the app) | delivered on reconnect |
| chatting with the main agent from the app | ✅ (the link stays up for chat only) | ❌ until the link is back |

- **Disconnect** is enforced on the node (the node drops every control request from the main daemon except chat and status), so it holds even if the main daemon misbehaves. Switched from the tray, the app window or `uniqlaw node disconnect`; the console can only ask. Connecting again replays the outbox exactly as after a link drop.
- **Stopping the work** is separate: the kill switch (§18.5) stops input at once and stops or SIGSTOPs the workers; it is the user's "stop", Disconnect is "leave me alone".
- **Model proxy caveat**: a worker that borrows the main daemon's login (§18.5) needs the link for every model call, so on link down it stalls until the link returns (its provider retries); Disconnect keeps the link, so it continues.
- Optional per node: `connectOnStart`, "ask before each new task" (`access: ask`).

Link down:


```
attached ──link lost──► detached (keeps running) ──reconnect──► attached (catch up, report)
```

- **The work belongs to the node, not to the link.** The provider, its adapter, the approval broker, the gateway and the driver are all local to that machine, so a dropped link stops nothing. The main agent's task stays WORKING (not failed); it is told once "worker X is offline, still running". `agent_ask`s to the worker are queued in the main daemon until it is back.
- **The link is what resumes.** Everything the node sends (runtime events, approval requests, results, queued `send`s) goes into a sequenced, bounded **outbox**; on reconnect the main daemon acknowledges its last sequence number and the node replays the rest, and each request the main daemon sends carries an id the node applies once (the C0 pipe prototype, moved from provider stdio to this layer). A2A tasks are fetched with `GetTask` after the replay.
- **Permissions are the node's own** (corrected 2026-12-27): a computer is an instance with its own `.uniqlaw/permissions.json`, set there (its app's setup page and settings, §18.6r) and never taken from a main daemon. Its level picks its workers' native modes (§10.5 "Levels and native modes"), its rules decide, and **its own judge, if it has one, judges** (§10.4); the main daemon's level, rules and judge say nothing about a computer's workers. A request the node's gate leaves open is then for a person, and the main daemon only finds that person: `askComputerApproval` asks the human at the top of the delegation chain (§8.4) and runs no judge. Why not the main daemon's judge as well: the request crosses the link as the text for a person (title and body), not as the tool call a judge reads; that judge's settings describe the main daemon's machine and bar, not this computer's; and a computer paired with several main daemons (§18.8) would be judged differently per owner for the same action. This text used to say "judge included", which the code never did.
- **Approvals** are the node's: its gate applies its rules and its judge locally, then asks, in order: the main daemon while attached (which routes the request per §8.4, to the human at the top of the delegation chain); while detached, the person at that computer (desktop notification / tray dialog); otherwise it waits, or denies per `timeoutSec`. An approval answered locally is replayed to the main daemon as already answered, never asked again. Requests still open when the link returns are offered both ways; the first answer wins.
- **Nothing is lost**: transcript, approvals and the result stay on the node; the result reaches the main agent as an async result (§8.3), marked as work done while offline. If the main daemon stays away, the node keeps the result until it is fetched or expires; the user can `uniqlaw attach` on that machine.
- §11.4's health monitor treats a proxy worker that is `detached` like `held`: nothing is respawned or reconnected from the main daemon; the node's own health monitor keeps watching its processes.
- Daemon restarts on either side use the same reconnect path.

### 18.5 GUI drivers and the Guard

The node starts each configured driver's MCP server and puts a thin **Guard** proxy in front of it; the provider on the node gets the Guards. Each supported driver ships a descriptor: which tools only read (snapshot, screenshot, find) and which inject input. The Guard is driver plumbing, not a permission checker (revised 2026-12-20): **whether an action may run is decided only by the permission layer** (§10.5: rules, then the judge, then the operator), as for any other tool; the Guard has no built-in blocks. It does only what neither driver does:

1. **Kill switch**: tray icon, global hotkey, `uniqlaw node off`, or the console. Local: stops input-injecting tools at once, then SIGSTOPs or kills the provider (configurable), without waiting for the daemon. Cua Driver is always started with `CUA_DRIVER_PERMISSION_MODE` set (its default `standard` allows input to every app).
2. **Screen state in the request**: lock screen, focused password field, password manager or system settings in front are reported as facts of the permission request, so rules and the judge can act on them; the Guard itself refuses nothing.
3. **Indicator**: a border around the screen while the agent drives it.
4. **Audit**: each action with screenshots before and after, kept on the node.
5. **Descriptions for the permission request**: an action on a ref is described from the last snapshot (role, name, app, window title, domain); input without one (bare coordinates) says so. What is allowed, denied or asked (read-only tools, send / pay / delete / message / install, bare coordinates) is up to the permission rules; suggested rules ship as a preset, not as Guard behaviour. Screen content is untrusted read input (`inducedAbove`).

agent-desktop's refs give most of the "observe again before acting" rule: a ref whose element was rebuilt or whose app exited returns `STALE_REF`, but a ref from an older snapshot still acts while the UI is unchanged. So the Guard also rejects snapshot ids issued before a hold was returned (a human may have changed state without rebuilding the element). agent-desktop's default headless policy refuses anything that takes focus or opens a popup (`POLICY_DENIED`); the agent's own desktop runs it `--headed` (nobody else uses that screen), the user's desktop stays headless unless the user allows it. Both drivers ship skills, injected into the worker's system prompt.

**One format inside, the driver's own tools outside** (proposed 2026-12-23, from both drivers' docs and C0; not built). The model sees each driver's tools under their own names and arguments (filtered): a common tool set would be only what both share, would not match the skills they ship, and would have to follow every upstream change. Inside UniQlaw, the driver's descriptor turns every call and result into one record, used by the permission request, the audit, the timings and the UI: driver, read or input, action, app / window, element (role, name) or coordinates, foreground or background, outcome. A new driver needs only a descriptor.

| | agent-desktop | Cua Driver |
|---|---|---|
| read the screen | `desktop_snapshot` | `get_window_state` |
| element handle | `ref_id` (`@<snapshot>:e<N>`); an older one still works while the UI is unchanged | `element_token` (`s<N>:<row>`); a new read of the window retires it |
| stale handle | `STALE_REF` | `stale_element_token` |
| click / type | `desktop_click` / `desktop_type` | `click` / `type_text` |
| windows / launch | `desktop_list_windows` / `desktop_launch` | `list_windows` / `launch_app` |
| foreground input | refused unless headed (`--headed`, or `headed: true` with `--allow-headed`) | `delivery_mode` per call, `background` by default |
| outcome | `error.disposition` (delivered or not, safe to retry or not) | `effect` (`confirmed`, `unverifiable`, `suspected_noop`), `escalation` |
| batch | `desktop_batch` | `run_steps`, `run_script` |

**Credentials on a node** (decided 2026-12-10; the desktop container needs none, §18.3):

1. **The computer's own login first**: the user's existing `codex` / `claude` login on that machine, found at pairing (the app lists what it found). Workers there work with no link at all, and terminal handoff (`codex resume`, `claude --resume`) just works.
2. **Otherwise, the main daemon's login through a model proxy**: the node gets no secret. Its provider is pointed at a local endpoint on the node (Claude Code `ANTHROPIC_BASE_URL`; Codex `openai_base_url` / `chatgpt_base_url`, both present in codex-cli 0.174), which relays over the link to the main daemon, which adds the credential (API key or the `provider-login` OAuth token, refreshed only there) and forwards to the provider's API. Costs: every model call crosses the link (stalls on link down, §18.4), and the main daemon sees the traffic volume. ⚠️ C2 (with the proxy): check that both CLIs run with no local login against such an endpoint, for API-key and subscription logins.
3. API keys pushed to the node's credential store: possible, not offered by default (the secret leaves the daemon).

The judge (§10.4) of a computer is its own (§18.4), so it works the same attached, detached or disconnected; what it leaves open waits for a person: through the main daemon while attached, else the person at the computer.

⚠️ Image content in MCP tool results (screenshots) differs per adapter. New capability `toolResultImages`; polyfill: save the image, return its path plus the accessibility text. Done 2026-12-24 (§18.6i).

#### 18.5a Speed: fewer model round trips per action (proposed 2026-12-19, revised 2026-12-24; order agreed 2026-12-24)

**Constraint** (from the decisions above): computer use is not built here. Everything below either sits on top of an existing driver MCP or adds another existing one, and runs on macOS, Windows and Linux wherever the driver does (agent-desktop and Cua Driver both cover all three). We write two pieces: the Guard, which proxies the driver's tools, and the task runner (B), which decides which driver tool to call next. Reading the screen and input stay the driver's.

Problem with the plan above: the provider (Claude Code, Codex, …) calls the Guard once per action, so every click, keystroke and fresh snapshot costs a full model turn (seconds each). Lessons from **Freefall** (walidboulanouar/freefall, MIT; an open-source alternative to OpenAI Skydive; macOS, with Windows and Linux previews; read 2026-12-19, v0.3.0), whose speed comes from cutting those round trips:

- The model writes one command per line, and each line runs as soon as it is complete (the first click runs while the second line is still being written).
- Changed frames stream in continuously, so there is no capture step per turn.
- Bounded questions (is the step done, is this risky) go to a fast typed decision model, overlapping the stream.
- Common requests skip the model entirely ("scroll down", "next tab", "open X").
- Accessibility-tree elements come first (`press #N`, `type #N`; AX on macOS, UI Automation on Windows, AT-SPI on Linux, bound to one app; password text never read); bare coordinates only in its Drive mode.
- Each action logs its timings (observation, transport, inference, dispatch, app response, feedback).

**Order (agreed with the user 2026-12-24, after the spikes below):**
1. **With C3, for every tool**: one kept-open driver connection, the click fallback, and the drivers' own batches (A).
2. **After C3**: the task runner (B), an option that is off by default. Its case is cost, not speed. Built 2026-12-24, §18.6h.
3. **Real-time mode (D)**, off by default, on the agent's own desktop. Built 2026-12-24, §18.6o.

**Driver plumbing (C3).** Both parts showed their worth in the spikes and need no decision model:
- **One connection.** The driver's MCP process stays open for as long as the computer is in use, instead of a process per call. In the spike an action of the runner went from 2.2 s to 1.0-1.2 s. If it dies it is started again; whether refs from before still work is the driver's to say, and an action whose outcome is unknown is not repeated.
- **Click fallback.** When the driver refuses a physical click because it can't prove that the pointer would hit the element, and nothing was sent (agent-desktop: `hit_test_unproven` or `pointer_hit_unproven`, with `delivery` = `not_delivered` and `physical_delivery_started` = false; corrected 2026-12-24: `not_delivered` alone also covers stale refs and bad arguments), the same click on the same element is sent once more as a semantic one. It is the same action, so it is covered by the permission already given (§10.5), and the audit record notes the fallback. Any other outcome, `delivered_unverified` included, is never repeated. No fallback to bare coordinates on the user's desktop, where they may hit something else; on the agent's own there is one (§18.6h). agent-desktop needs a second, headless server process for it, since `--headed` is fixed at start. Cua Driver needs none (checked 2026-12-24, 0.85.0): its background mode tries the accessibility action first, and what is left after a refusal (`background_unavailable`) is `delivery_mode: "foreground"`, which takes the user's focus, so the agent has to ask for it.

The parts, by letter:

- **A. The drivers' own batch tools (C3).** Both have one, so we add none (corrected 2026-12-23: the earlier `desktop_act({ steps })` of ours is withdrawn; agent-desktop's `--compact` mode even has a tool of that name). agent-desktop: `desktop_batch` (up to 64 entries; goes on after a failure unless told to stop, so the Guard always sets stop-on-error). Cua Driver: `run_steps` (up to 64 steps, 60 s; stops at the first failure; can wait, check and read the window at the end).
  - The Guard takes a batch apart and makes one permission request per step (§10.5), all before anything is sent; if one is refused, nothing runs and the agent is told which step and why. A step that names its element only by role / name (`run_steps`, for controls that earlier steps reveal) is described by those words.
  - Cua Driver's `run_script` (JavaScript over its tools) can't be taken apart beforehand: one permission request for the whole script, or turned off (`CUA_DRIVER_DISABLE_RUN_SCRIPT=1`). Off by default until decided. It is started with `--legacy-mcp`: without it 0.85 lists only 4 packed tools, which rules can't tell apart.
  - The worker prompt says to batch when the next steps are already known.
- **B. Task runner: the agent hands over a task, a decision model takes it step by step** (user, 2026-12-23: main direction; replaces the 2026-12-20 withdrawal. Measured since: about a third of the agent's cost, no clear gain in time, see the comparison below). One tool, `desktop_task`, on top of whichever driver is on. The agent's model is called once to plan and once to read the result; in between, each step costs a decision (**Jev**, TypeSafe's System One model, already our approval judge, §10.4), not a model turn. This goes further than Freefall, where the planner model writes every action and the decision model only answers "done?", "risky?", "is the plan stale?" and "which element is *this*?".

  **The task.** Jev picks and judges; it does not write text, count or plan. So whatever needs writing is in the task:

  ```jsonc
  { "goal": "Add Ana Ruiz to the contacts",
    "app": "Contacts",
    "values": { "name": "Ana Ruiz", "mail": "ana@example.com" },   // the only text the runner may type
    "steps": [                                                      // expected; without it the goal is the only step (less reliable)
      { "do": "Open the form for a new contact", "done": "An empty contact form is shown" },
      { "do": "Fill in name and mail", "done": "Both fields show the values" },
      { "do": "Save", "done": "Ana Ruiz is in the list" } ],
    "limits": { "actions": 30, "seconds": 60 } }
  ```

  **The loop**, on the node, for each step:
  1. **Read** the app's accessibility tree through the driver (only the changes where it can).
  2. **List the candidates in code**: each usable element with what can be done to it (`click "Save"`, `set "Name" to {name}`), plus scroll, wait and a few keys. Filtered to the front window or dialog: a Choice takes up to 255 options, but Jev gets less accurate as unrelated content grows.
  3. **Ask once, several questions in parallel**: is the step done (Noul); which candidate is next (Choice); does any candidate fit at all (Noul); is something in the way, such as an unexpected dialog or an error (Noul). The next action is asked for even when the step may be done, which saves a round trip.
  4. **Decide in code** by thresholds (see the spike below): done → next step; a clear pick → act; otherwise hand back.
  5. **Act** through the Guard and the driver. Every action is an ordinary permission request (§10.5); the task itself grants nothing. Then read again.

  **Handing back.** The runner does not guess. It returns to the agent when no candidate is clear, something is in the way, a permission is refused, two actions in a row changed nothing, or a limit is reached. The result has the status (`done`, `stuck`, `denied`, `limit`, `stopped`), the actions taken, the step it is at, the best candidates with their probabilities, and the current snapshot. The agent then does the hard step itself, or sends a new task for the rest. `done` is what the decision model thinks: the agent checks the snapshot.

  **Known limits of Jev** (its docs, read 2026-12-23) and what follows:
  - It takes instructions literally and is weak on several hops of reasoning → `done` must be something visible on screen.
  - It leans towards the first option → the spike measures how often the answer changes with the order.
  - Text on screen can steer it → it can only choose among our candidates and `values`, and each action still goes through permissions.
  - Images are an opt-in feature (`TypeSafe-Danger-Zone-Images`) → B starts with the accessibility tree only. Apps without a usable tree go back to the agent; Box questions (where something is in an image) are a later option.
  - `jev-latest` moves between versions → pin the model, since the thresholds depend on it.

  **Settings**: a decision backend of its own (`computers.decider`: the judge's backends, §10.4, but its own model and thresholds). Off until set: the text of the app's window goes to that service on every step.

  **Spike (2026-12-23): works well enough to build, when the task comes with steps.** The C0 container with agent-desktop 1.4.1 (headed), `jev-1.16.0`, accessibility tree only, 22 tasks in GNOME Clocks, Contacts, Calculator and Text Editor, Mousepad, Thunar and a small order form. 17 can be done; in 5 the right outcome is to stop (three cannot be done as asked, one lacks a value, and one was moved here after the app itself turned out to fail to save in the container). 8 of the 22 were added just before the first full run, but one question and two loop rules were still changed after seeing all 22 run, so none of these numbers is a clean held-out result.

  | | result |
  |---|---|
  | next action, on 48 recorded decisions | 48 right with steps, 45 with only the goal; the same 48 with the options in reverse order. The wording was corrected on these recordings (46 before) |
  | whole tasks with steps, 17 × 3 | 44 done (41 confirmed in the run itself; 3 runs of the line-numbers task by a screenshot of a repeat, because the check was wrong); 6 handed back; 1 reported done but failed its check |
  | whole tasks with only the goal, 17 × 1 | 13 done (11 confirmed in the run, 2 by a screenshot of a repeat); 3 handed back; 1 wrongly reported done (replaced one of two occurrences; the same in 4 of 4 repeats) |
  | tasks where it should stop, 5 × 4 | stopped in all 20 |
  | time per decision | median 0.18 s one at a time; 0.19 s in the loop |
  | time per action | 2.2 s: reading and waiting for the screen 1.3, driver 0.65, Jev 0.3. Median task 6.7 s. Too slow by the harness's fault, see the comparison |
  | cost | ≈ 9,700 tokens a task, $0.0004 at the standard price |

  Not covered: permission checks, macOS and Windows, web and Electron apps, large trees, hostile text on screen. The tasks and steps were written by the same person as the harness.

  What it changes in the loop:
  - **Steps matter.** With the goal alone it is less sure of the order and of being finished, so the tool asks the agent for steps.
  - **`done` needs 0.8, not 0.5.** All four repeats of the wrong "done" were between 0.53 and 0.61, but the first run's was 0.79, so 0.8 is a narrow margin; the comparison below ran with it and had no wrong "done" in its final answers. In between, look again or hand back.
  - **Some results can't be seen** (a toggle whose state the app does not expose). One more question, asked of the list of actions only ("do these complete the step?"), lets the step pass, and the result says `unverified` for it.
  - **Several right answers split the probability** (six empty fields, any order). A low top probability is only "unclear" when "none of these" is also likely or nothing fits.
  - **Never toggle the same control twice in a step**: hand back instead. This is what stopped the one task that failed with steps each time it was checked against the file.
  - **Keep the driver's MCP process open.** This spike started a process per call; with one open connection an action took 1.0-1.2 s instead of 2.2, of which Jev 0.3.
  - **agent-desktop refuses clicks it can't prove will land** (GTK 4 popover menus, one list row). The spike then clicked at the element's coordinates. Fine on the agent's own desktop; on the user's desktop hand back.

  **Comparison with the agent working alone (2026-12-23).** Same model (Claude Sonnet 5.6 through `claude -p`), same prompt, driver tools and tasks, containers side by side; only the way of working differs. In the third arm the agent wrote the steps itself. 20 tasks that can be done, 7 of them never run with the loop before, checked by the end state. Round 2 is the final one: a click the driver refuses as physical is repeated as a semantic one in all arms. In round 1 only the runner did that.

  | | single calls | with `desktop_batch` | with `desktop_task` |
  |---|---|---|---|
  | round 1 (20 × 2): done | 36 of 40 | 37 of 40 | 39 of 40 |
  | round 2 (20 × 1): done | 20 of 20 | 20 of 20 | 19 of 20 |
  | round 2: median / mean time | 11.2 / 12.9 s | 11.1 / 13.7 s | 10.7 / 14.5 s |
  | round 2: agent cost per task (list price) | $0.090 | $0.086 | $0.035 |
  | round 2: agent turns per task | 11.2 | 11.2 | 4.7 |

  No arm reported a task done that was not. The 4 tasks where it should stop (round 1, 2 runs each) were stopped in every arm.

  - **Cost: about a third** (3.0 times cheaper, 95% interval 2.2 to 4.3, cheaper on 20 of 20 tasks in both rounds).
  - **Time: no difference shown** (alone ÷ runner 1.02, 95% interval 0.78 to 1.31). It wins where the agent needs many turns (two cities: 15 s against 32) and loses where a capable model takes a shortcut (typing a whole sum into the calculator: 6 s against 20).
  - **Success: no difference shown.** All 7 failures of the other arms in round 1 were one dialog whose button the driver would not click physically. **That fallback belongs in the driver plumbing for every tool**, not in the runner: with it the agent alone went from 17.9 to 12.9 s on average (separate rounds, so only indicative).
  - **Hand-backs eat the gain.** In round 2, 15 of 20 tasks finished in one call. Runs without a hand-back took 0.89 of the agent's own time, those with one 1.55 (4 runs).
  - **Going round in circles**: on the alarm list it opened and closed the same entry until no option was clear. The loop needs to notice a screen it has already seen in this step.
  - **Both failures of the runner were Thunar freezing** with a dialog open. It happened in no run of the other arms; reading the tree while the dialog opens is a suspect, not verified.
  - **Batches were used in fewer than half of the runs** (21 of 48 in round 1) although the prompt asked for them.

  So build it for cost and to spare the agent's context, as an option that is off by default; do not promise speed. Not covered: other agent models, long tasks, and everything listed as not covered above.
- **D. Real-time mode: for screens that do not wait, such as games** (user, 2026-12-24: near-instant operation without the large model predicting ahead; spike below, built as §18.6o). B asks "what is the next step?" on a screen that holds still. Here the screen changes while anyone thinks, so what counts is the time from a frame to the key. Three layers, each at its own pace:
  1. **The agent's model writes a policy** once, then only revises it: what to look for (questions to Jev) and what to do about it (a choice of keys, or a small function).
  2. **Jev answers those questions on the newest frame**, several requests in flight; an answer older than one already used is dropped. It never waits for the screen to settle.
  3. **Local code** turns answers into keys held or tapped, releases everything on stop, focus loss or silence, and never needs the network.

  **Spike (2026-12-24).** Two self-made 60 s games in a container, real X frames in and real key events out, `jev-1.16.0` with images (still an opt-in Danger Zone feature). *Dodge*: rows fall down three lanes, be in the free one. *Collect*: steer to green circles, avoid moving red ones. All players got the same title screen and one example frame. "Step by step" is Claude with `play(keys, ms)` and `look` tools, free to queue keys ahead and to think while they run.

  | player | Dodge: rows passed | of these, 1 s fall | Collect: gems − hits, mean | reaction | per minute of play (list price) |
  |---|---|---|---|---|---|
  | nobody at the keys (2 games) | 29% | 26% | −4 | | |
  | Claude Haiku 5.5, step by step (2) | 46% | 34% | 6.5 | ≈ 1.1 s between calls | $0.015 |
  | Claude Sonnet 5.6, low effort, step by step (3) | 44% | 33% | 14 | ≈ 1.5 s between calls | $0.10-0.14 |
  | Jev, one question "which key?" (4) | **100%** | 100% | **41** | 0.17 s frame to key | $0.05-0.06 |
  | Jev, questions and code, written blind (6) | 78% | 89% | 18 | 0.17 s | $0.05 |
  | the same after one practice game and one revision (6) | **100%** | 100% | 25 | 0.17 s | $0.05 |

  - **An image costs no extra time**: 0.17 s for one frame with several questions, as for text. Three requests in flight gave about 16 answers a second; one at a time gave 5.5, for a third of the price and nearly the same scores (3 games each).
  - **Where it breaks**: rows falling in 0.7 / 0.5 / 0.35 s were passed 98 / 86 / 69% with revised policies and 78 / 71 / 58% with the single question (3 games each). Below about half a second from seeing to acting, layer 3 has to do the work.
  - **The simple policy won or tied at normal speed.** Seven boxes and clever code lost to one well-worded choice in Collect. Start with one question; add code when a practice game shows a reason (at higher speed it did pay off).
  - **A policy written blind is unreliable** (48% to 100% in Dodge). In the case examined, Jev saw the free lane right in 331 of 339 answers and the policy's code moved a moment too early. One practice game, then its frames, answers and keys back to the model, fixed all three Dodge policies; in Collect it helped less.
  - **Driver**: a frame took 1.4 ms and a key 10 ms over one open channel, against about a second per action in B. Real-time mode needs a frame source and key down / key up from the driver; agent-desktop refuses a held key in its stateless mode. Which drivers offer both on macOS and Windows is open.

  **A real game: SuperTux 0.6.3 (2026-12-24).** The same set-up on a side-scroller with scrolling, jumps, enemies and pits: two levels, 90 s a game, one touch ends a life, position logged by a script in a copy of the level. 54 games, no errors in the channel or the policies. **Nobody finished a level**, and jumping at random is a strong baseline:

  | player | Welcome to Antarctica: furthest, median (range) | distance per life, mean | The Journey Begins: furthest, median (range) | distance per life, mean |
  |---|---|---|---|---|
  | hold right (1 game each) | 10% | 720 | 8% | 822 |
  | right, jumping at random (3) | 49% (39-89) | 2,199 | 26% (23-35) | 2,204 |
  | Claude Sonnet 5.6, low effort, step by step (2) | 15% (14-15) | 583 | 24% (20-28) | 2,052 |
  | Jev, one question (4) | 64% (30-96) | 2,144 | 25% (24-26) | 1,670 |
  | Jev, questions and code, written blind (3) | 35% (30-50) | 2,139 | 26% (26-28) | 1,940 |
  | after one practice game and revision (6) | 35% (35-50) | 2,362 | 22% (8-26) | 1,441 |
  | after two (6) | **89%** (50-89) | **2,772** | 26% (20-32) | 1,489 |

  A checkpoint past the middle of the first level makes "furthest" partly luck, so distance per life is the steadier number.

  - **Speed was enough to play, the policy was not good enough.** Reaction stayed at 0.19 s, while Claude step by step had 1.4 to 3.5 s between calls. But only the twice-revised policies on one level beat random jumping; on the other level nothing did.
  - **What killed it**, from the frames before the deaths of four policies: (1) *a danger nobody asked about*: a pit with spikes and a visible floor. The question said "bottomless pit", Jev rightly answered no, and Tux walked in on every life until the second revision asked about spikes. (2) *Jumping a moment too late*: 0.2 s, plus the rise of the jump, leaves little room when the question is "is it close?". (3) *Boxes slip when things touch*: the box for an enemy near Tux moved onto Tux. Tux's own box stayed right.
  - **Revising is not reliably an improvement**: the first round changed little and made one policy far worse (8%). A new policy should replace the old one only if it scores better in practice.
  - Cost: $0.08-0.09 a game for Jev (list price), about $0.5 of Claude for a policy with two revisions.

  So D works where one or two plain visual facts decide the next key. For a game like this it is a start, not a player. Next to try, in this order: keep only policies that score better; ask with distance and closing speed so that the key goes out early; a crop around the player at full size; reflexes in local code (layer 3), which this spike did not have.

  **Permissions**: 16 decisions a second can't each be asked. The request is for the session: this window, these keys, this long. The permission layer decides it like any other (§10.5); outside the window or the key set nothing is sent.

  **Not covered**: 3D games, menus and text in games, sound, long games where the strategy must change, the mouse, macOS and Windows, a slow network, online games' rules against automation. The two self-made games are simple and high in contrast. Every policy was written by Claude Sonnet 5.6; Skydive itself was not compared.
- **C. Freefall as another driver: not taken** (decided with the user 2026-12-24, from its source at v0.3.1; not run). It can be connected over MCP, but it is an agent of its own, not a set of tools for a screen:
  - `freefall_observe` returns a picture and the task states. Its table of elements stays inside, so a permission request could only say "a click at this point".
  - It has a safety gate of its own that refuses and asks, partly whatever its settings say, and its Windows and Linux clients answer no to every such question. That is the permission layer's job here (§10.5).
  - `freefall_run_task` plans and acts with its own model; its steps never reach our permission layer.
  - Only the macOS app is complete. The Windows and Linux client has no pointer mode, works on one app, and without a task text only checks the connection, so it can't wait for commands.
  - What it does well, B and D cover, with every action or run asked for. Worth another look if its MCP gives out the elements and the gate can be left to the caller.
- **Timings**: the Guard logs per action the time from the model's request to dispatch, to the app's response, and to the next snapshot (next to the audit of item 4 above), so A / B / C can be compared on the same tasks and OSes.
- **Stop and takeover** (the kill switch of item 1, in the desktop app, on every OS):
  - A global shortcut: `RegisterEventHotKey` on macOS, `RegisterHotKey` on Windows, the GlobalShortcuts portal on Wayland and a key grab on X11.
  - Any input of the user's pauses input tools where the OS lets the app see global input, with the driver's injected events told apart by their source: a listen-only event tap on macOS (Input Monitoring permission), low-level hooks on Windows (the injected flag), XInput2 raw events on X11 (XTest events marked). A Wayland client can't see global input, so there the shortcut is the only signal.
- **Provider-bundled computer use** (Claude Code, Codex): set aside for now (2026-12-20); the drivers are what C3 builds on, on every OS.

### 18.6 Live view and takeover

```
 container Xvnc / user desktop ──(node link)──► daemon VNC proxy ──┬─► console (noVNC)
                                                  input gate       └─► CLI bridge → native VNC viewer
```

- **Viewing and control are separate.** Every connection views only. The proxy parses RFB and drops `PointerEvent`, `KeyEvent` and client cut text from connections that do not hold the computer; this does not rely on a viewer's view-only flag.
- **Take over**: `--control` in the CLI or "Take over" in the console takes the worker's `held` (`hold:<key>`); one controller at a time; the agent's driver calls return `held`. On return the agent is told someone operated it and to snapshot again.
- No VNC port is exposed: the container's Xvnc listens on a unix socket (or 127.0.0.1 with a per-desktop random password); everything goes through the proxy, authenticated like the console (device token), and through the hub for remote instances (⚠️ the hub proxies HTTP and SSE today; WebSocket upgrade is needed).
- The user's own desktop has no Xvnc: portal ScreenCast plus our RFB encoding (consent once), or GNOME Remote Desktop. ⚠️ spike; after the agent desktop.
- **CLI** `uniqlaw desktop view <computer> [--control]`: a local TCP bridge to the proxy, then the first native viewer found (`vncviewer` (TigerVNC) → `remmina` → `gvncviewer`); the password goes through a temporary passwd file, never argv. The daemon host's own container desktop goes through the proxy too, so the input gate and hold stay the same. No viewer or no `DISPLAY` / `WAYLAND_DISPLAY` → open the console's viewer in a browser, else print its URL. Closing the viewer returns a held computer; after a crash, `uniqlaw release`.
- **Console** gets a **Computers** page: state (off / idle / leased / held / detached), the worker using it, the noVNC viewer, Take over / Return control, scaling, clipboard (only while holding), and the kill switch. noVNC is MPL-2.0, an npm dependency (no CDN), recorded in `THIRD_PARTY_NOTICES.md`. Sessions and the office link to it.
- **Office screens**: while a worker drives its computer (a driver `tool` event in the last N seconds) its desk screen shows the computer instead of scrolling code.
  - Frames: the agent's own screenshots first (the desk shows what the agent saw); for the agent's own desktop the node also samples at about 1 fps; the user's desktop only ever shows the agent's screenshots.
  - The server scales a frame to the desk screen (about 24×16 to 32×20 pixels), quantizes it to `officePalette()` with dithering, so it matches the room. In the dark scheme the screen's glow is the frame's mean colour.
  - Unreadable by design; a sensitive screen (per the Guard) shows 🔒. `web.office.screens: "off" | "agent-desktop" | "all"`, default `agent-desktop`.
  - Built differently, and simpler: §18.6l.
  - New runtime event `{ type: "screen", session, w, h, png }`, at most 1/s per session, over SSE and the hub's merged stream; the node samples only while a console is subscribed and the office is visible.
  - Clicking the desk offers "enlarge screen" next to `SessionChat`.

### 18.6b Node desktop app

A satellite must be easy to install and run on a user's computer, so `uniqlaw node` ships with a small desktop app:

- **Tray icon** (StatusNotifierItem; Ubuntu's GNOME ships the AppIndicator extension): the **Connect / Disconnect** switch (§18.4), state (link down / disconnected / idle / working / held / detached), the kill switch (§18.5), "open window", quit. It also shows the "agent is driving" indicator and the local approval prompts of §18.4.
- **First run**: enter the main agent's address (or scan a QR code / paste a link from the console), show the pairing code, wait for the operator's approval; pick the work directories (`workers.roots`), the GUI driver and which provider logins to use; enable "start at login" (the node runs as a `systemd --user` service, so it keeps running when the window is closed).
- **Window** (superseded by §18.6d: a desktop UI of its own, not the console in a webview): the node serves the existing web console (§17) locally and the app shows it in a webview, so there is one UI to maintain. It reaches the main agent's console through the link, so the user chats with the main agent from it like from the web, connected or disconnected; the app pairs as a console device as well as a node. It adds node pages: settings, this computer's workers, audit log, approvals while detached.
- Packaging: the app as a single binary (`bun build --compile`) plus its window (`uniqlaw-window`, Slint, cargo), as `.deb` / AppImage. CLI-only installs keep working (`uniqlaw node pair <url>`).

### 18.6a C0 findings (2026-12-09, `docs/spikes/C0-computer.md`)

- Status: (1) container desktop: works as a desktop-only container (provider on the host, driver through `podman exec`); (2) user's desktop: an isolated headless GNOME 50 Wayland session only, the real session untested; (3) detachable pipe: stand-in child only; (4) image results: Claude Code and Codex only.
- The keep-id container works as designed: work-dir files are the user's, `sudo` writes into a mount are subuid-owned, `apt` stays in the container; session D-Bus + AT-SPI launcher is enough for agent-desktop (semantic and `--headed` X11 input, screenshots, `STALE_REF` with `retry: safe` when the element is rebuilt or the app exits, while an old ref still acts if the UI is unchanged; a successful click is `retry: unsafe`; focus-taking actions need `--headed`). The entrypoint must remove a stale `/tmp/.X1-lock` and run under `--init`.
- `agent-desktop mcp` has 75 tools (≈ 11k tokens of schemas) and no MCP annotations: the Guard **must** filter the tool list and carry its own read/input descriptor. Snapshots range from ≈ 1.4k tokens (calculator, `-i`) to ≈ 12k (an editor with menus): the worker prompt prefers `-i`, `--skeleton`, `--root`, `find`.
- MCP image results reach the model in Claude Code and Codex; opencode / acp / pi still to measure.
- GNOME 50 Wayland (isolated stand-in with the host's versions): both drivers act through AT-SPI (agent-desktop refs, Cua Driver element tokens). Neither can capture a single window there: agent-desktop does not support it on Wayland, and Cua Driver's GNOME Shell helper supports Shell 45–49 only (per its docs). Pointer input is not available in the background, no client can focus another's window, and agent-desktop's `--headed` keys (Mutter RemoteDesktop) only reach the window the user focused. A screen capture timed out waiting on the portal. On the user's desktop the default is therefore semantic only; what a portal grant adds, and XWayland apps, are untested.
- Cua Driver has MCP annotations on all 66 tools, but ≈ 59k tokens of schemas, and sends telemetry by default: the node filters its tools as well and starts it with telemetry off.
- The pinned Agent SDK has `spawnClaudeCodeProcess` (stdio only); no longer needed once nodes are satellites, kept as a fallback.
- A detachable-pipe prototype (journal + seq, cseq'd stdin) survived a dropped link with no loss or duplicates. With nodes as satellites (2026-12-10) the same mechanism is the node's outbox (§18.4), not provider stdio.

### 18.6c C1 implementation (2026-12-10)

- **Pairing**: `ConsoleDevices` takes a `kind`; computers are `kind: "node"` with their own store prefix (`node:device:`) and `uqn_` tokens, so a node token never verifies as a console device (`uqd_`) and opens nothing but `/api/nodes/link`. `POST /api/nodes/pair` and `/pair/poll` are open like the console's but refuse browsers; approval is `/pair approve <code>` in chat, `uniqlaw computers approve <code>`, or `POST /api/nodes`. The node runs `uniqlaw node pair <main-url>`, which writes `.uniqlaw/node.json` (0600: `{ main, token, computer }`); its presence makes the daemon a node. Plain `http` to a non-loopback main is refused unless `allowInsecure`.
- **Link** (`daemon/nodes.ts` on the main daemon, `daemon/node-uplink.ts` on the node; frames in `core/computers.ts`, protocol 1): the token is checked before the WebSocket upgrade, Origin is refused, the node says `hello` (version, workers) and gets `welcome` (its computer name, from the device name, unique per main daemon). Requests both ways are `req` / `res` with ids; `evt` carries a sequence number the main daemon acks, and the node sends unacked events again after a reconnect (persisted since C2, §18.6d). Reconnect backoff 1 s → 30 s.
- **Workers**: `worker_start({ computer })` (gateway tool, `uniqlaw worker start --computer`, `POST /api/workers`) starts an ordinary §8.6 worker on the node (owner `uplink`, cwd checked against the node's own `workers.roots`); the main daemon lists it as `worker:<name>@<computer>` (`AgentInfo.computer`) and `agent_ask` / `worker_stop` route by that name. A task is a row in the main daemon's task table plus `computer-task:<id>` in kv (asker, hop, rounds, chain), and on the node `uplink-task:<mainTaskId>` ↔ `uplink-ntask:<nodeTaskId>`; `worker.ask` is applied once per main task id. On every (re)connect the main daemon asks the node (`task.get`) about each task still open; a result for a task already finished here is dropped. Computer tasks are re-armed (not failed) when the main daemon restarts. A node that restarts mid-task fails it (its own restart rule) and the main daemon learns that on reconnect. The main chain's hop rides on the task.
- **Approvals**: the node registers a virtual `uplink` platform as its operator; a node worker's root target is `uplink:<mainTaskId>`, so its permission prompts become `approval.ask` requests, which the main daemon puts to whoever the asking session would ask (`ChannelRuntime.approvalRoute()`, else the operators), prefixed "on computer X (worker Y)". While the link is down they are denied (asking the person at the computer is C2).
- Tests: `daemon/test/nodes.test.ts` (token scope, pairing, worker run and ask, approval both ways, node restart mid-task, main daemon down while the node finishes), `nodes.e2e.test.ts` (real codex on a node, gated by `UNIQLAW_E2E=1`; passed 2026-12-10).
- **Liveness**: the node pings every 20 s and drops a link that has not answered for 2.5 intervals (sleep, Wi-Fi change: no close ever arrives), then dials again; the main daemon's WebSocket idle timeout and pings cover its side, and a newer connection of the same computer replaces the old one.
- **Names**: a computer's name is chosen at first sight from its device name and kept per device (kv `node-name:<deviceId>`); a revoked computer's name stays reserved, so an old `worker:x@<name>` never reaches a newly paired one. Revoking fails its open tasks.
- **Approval route**: fixed when the task is handed over (stored with the task), like a local ask's root target, so an approval comes back to whoever handed out the task even if that session has moved on.
- **Discovery**: the workers prompt lists paired computers (online or not) with the profiles and directories each offered in its hello.
- **Not in C1** (moved to C2 or later): the tray app (goes with Disconnect, its main switch; the webview choice ⚠️ §18.6b is still open); relayed UniQlaw tools for node workers (done in C2, §18.6d); `/attach` to a computer worker from the main daemon's chats (done in C2, §18.6d); the delegation chain budget (`bus.maxChainTasks`) across the link (the hop is carried); node operator notices (`notify` on a node) are dropped, not relayed (a worker's own output was among them until §18.6q).

### 18.6d C2 progress (2026-12-10): Disconnect, kill switch, local approvals

- **Disconnect** is a node-local switch kept in the node's kv (`node-access`), so a node restart never quietly reconnects. `uniqlaw node disconnect` / `connect` / `kill`, or `POST /api/node` on the node's own API (operators only: the CLI on that machine, later the desktop app). The link stays up. The node tells the main daemon (`access` frame, and in every `hello`), but enforces it itself: every request except `workers.list` is refused, `task.done` events are held (not sent, so never acked), and its approvals are no longer asked at the main daemon. The main daemon refuses start / ask / stop with a reason the agent can act on ("the user disconnected computer X …"), withdraws approvals it was asking (their prompts are aborted; the answer is `withdrawn`, which the node does not count), skips the task sync, and tells each session waiting on that computer once (a pending note, read on its next turn). On connect the node sends its held events again and the main daemon re-runs the task sync, so a result held across a node restart still arrives, exactly once.
- **Link down** is told the same way, once, if the link stays down for 60 s (a blip is not news).
- **Kill switch**: `uniqlaw node kill` = disconnect, then stop every worker on the node (their running tasks fail; the main agent hears on connect).
- **Approvals at the computer**: every approval a node worker asks is open on the node from the start (`uniqlaw node approvals`, `uniqlaw node answer <id> allow|deny|<n>`), and also at the main daemon while connected. The first answer wins; an answer at the computer cancels the copy at the main daemon (`cancel` frame). While disconnected or with the link down only the computer can answer; open approvals are asked at the main daemon again on connect. `timeoutSec` runs on the node (0 = wait).
- Known gaps: the "told once" flag is in memory, so a main daemon restart may tell again; a worker on the node can itself run `uniqlaw node connect` from its shell (it is a local, trusted caller): until a deny rule covers it, give node workers a non-`unrestricted` profile.
- **Desktop app, revised**: not the web console in a webview. The node app is a desktop-specific UI of its own (chat with the main agent, approvals, this computer's workers, Connect / Disconnect / kill, pairing); the full console stays in the browser. First chosen: GPUIX 0.11.0 (React on Zed's GPUI). **Replaced by Slint (2026-12-16)**: on XWayland (which the window needed for a title bar on GNOME) typing with ibus crashed it (GPUI's XIM client, `xim-rs`, panics on a preedit string it can't decode; no fix upstream), and on Wayland GPUI draws no title bar and GPUIX can't move the window. Slint 1.18 (Rust, winit, femtovg): input methods on Wayland (text-input-v3) and X11 (XIM) both checked with ibus on the user's desktop, its own title bar on Wayland (GNOME), no web view. Its Node package does not run under Bun (`uv_backend_fd`), so the window is a Rust binary of its own and the logic stays in TypeScript (below). Tray and notifications are plain D-Bus in the app process, as before.
- **Chat over the link**: node → main ops `chat.send` / `chat.history` / `chat.choice` (allowed while disconnected, on both sides). The main daemon gives each computer a chat session `computer:<name>` (a chat whose channel is the console platform, so its replies, live output and permission prompts become console events) and forwards that session's live events (`chat` frames: console, transcript, turn, tool, state) to the node, which re-emits them on its own `/api/events`. A computer may answer only prompts of its own chat. Node API: `GET /api/node/chat?after=`, `POST /api/node/chat`, `POST /api/node/chat/choice`. **Files** (2026-12-16): `POST /api/node/chat` takes `files: [{path, name?}]`, at most 4 (`CHAT_FILES_MAX`), paths on the computer, so only from a loopback caller or the token holder (a paired device elsewhere gets 403); text may then be empty. The node sends each in 4 MB pieces (`chat.file`, a chat op: allowed while disconnected, unlike `file.chunk` of `send_file`), then `chat.send` with `files: [{upload, name}]`; the main daemon moves them to `<state>/attachments/computer/<name>/` (they outlive the upload's temp dir, like the chat platforms' downloads) and hands them to the turn as attachments (kind by extension; images as images). When a send fails (a file over `files.maxMB`, the link gone), the node sends `chat.drop` for that message's uploads: the main daemon keeps unfinished uploads ten minutes and only four at once, so without it the retry would be refused. The app takes the files out of the box while they upload (no double send) and puts them back if the send fails. A main daemon too old for `chat.file` is reported as such.
- **Desktop app** (`packages/desktop`, `uniqlaw-desktop --project DIR`): a client of the node's loopback API only (`client.ts`; no secrets of its own beyond `web.token` read like the CLI). Window (2026-12-16, design agreed with the user on screenshots of a mock): like a messenger, a chat per main agent on the left (avatar, a dot for its access here, newest line, unread replies), the conversation on the right (bubbles, the agent's Markdown, tool calls folded to one line, approvals and choices as cards above the message box, Enter sends), an info column docked at the right ("⋯": the agent, and this computer under *Computers* with Revoke / Give access, like ChatGPT's, and its workers here), Settings (start at login, the main agents with Unpair behind a confirm, pairing one more, Stop all behind a confirm), full-window pages before that (first-run setup, Start, pairing). Split: `uniqlaw-window` (`packages/desktop/window`, Rust + Slint) only draws; the app's `--window` process (`window.ts`, `controller.ts`, `view.ts`) holds the logic and talks to it with JSON lines (state in on stdin, intents out on stdout), so the node API, its token and the transcript folding stay in TypeScript. Slint's Markdown has no code blocks, headings, quotes, rules, images or HTML: `slint_markdown` turns those into what it has (code lines as inline code, headings bold), else plain text. Copy is a right-click menu on a bubble (Slint text couldn't be selected before 1.19; see the 2026-12-17 revision). Revised 2026-12-16 after the user tried it: files to send (the paperclip; the desktop's file chooser through the XDG portal's `FileChooser`, else zenity / kdialog: Slint has none; picked files show above the box until sent, and in the bubble after); internal messages (other agents', A2A, scheduled jobs, system notices, tool calls, info notes: `internalRow`) hidden unless *Show internal messages* is on, the chat list's newest line included; a theme setting System / Light / Dark (System: the portal's `org.freedesktop.appearance color-scheme`, followed live; the window's own palette in `Theme`, Slint's widgets through `Palette.color-scheme`, style `fluent`). Both settings are the app's own, in `<state>/desktop.json` (`prefs.ts`). Clicking where nothing takes the click ends the typing in a field (a FocusScope behind everything). The message box was 0×0 at first (a TextEdit inside a bare FocusScope gets no size), which the tests missed because they drove controls through accessibility actions: the window test now also clicks and types for real; Tray (`tray.ts` on `dbus.ts`, a ~300-line D-Bus client instead of the unmaintained `dbus-next`): StatusNotifierItem + `com.canonical.dbusmenu` with the state line, approvals waiting, Connect / Disconnect, Stop all (asks in the window), Open window, Quit. The app is a resident desktop program (decided 2026-12-10: no systemd on a computer): see *Resident app* below. Tests: model, view and client against real daemons; the D-Bus layer and tray against a private `dbus-daemon` with `gdbus` as the desktop side; the window's half (state in, clicks, intents out) with Slint's testing backend (`cargo test`, `SLINT_EMIT_DEBUG_INFO=1`; its search does not reach past a sub-component holding `if` elements, so Settings' Stop all is checked through its dialog); the whole app through `scripts/gui-test.sh` only (private Xvfb and D-Bus): the real window draws while the test sends intents and reads every command over `UNIQLAW_WINDOW_TEST_SOCKET`; screenshots from the X screen.
- **Desktop notifications** (the node daemon, `node-notify.ts`; with or without the app running): every approval waiting at the computer (a worker's, or a prompt in its chat with the main agent) is posted to `org.freedesktop.Notifications` on the session bus, critical urgency so it stays until answered, with its options as buttons when the service has `actions` (GNOME and KDE do). A button answers it like any other answer (first answer wins, the main daemon's copy is withdrawn); an answer from anywhere else closes the notification; dismissing it leaves the approval open. No session bus or no service: off, logged once. `notifications: false` in the node config turns it off. Under `bun test` it is off unless a test passes its own bus address.
- **Relayed tools** (§18.3): on a node the main daemon's agents are remote agents `main:<name>` (`main:telegram:123`, `main:worker:fix`; the node fetches the list with `agents.list` on every link-up and each minute; this computer's own workers are left out). `agent_ask` to one goes over the link (`agent.ask`) and runs on the main daemon as a task from `<session>@<computer>` with no time limit there (wait / async is decided on the node, as for any remote agent). `notify` to a chat target the node has no platform for is posted by the main daemon (`notify` op). While the computer is disconnected both sides refuse them with `disconnected: …`; with the link down they fail at once with `link_down: …` (an ask already sent is not lost when the link drops: it is a task on the main daemon, keyed by the node's `askId` and kept in kv `node-ask:<computer>:<askId>`; its answer goes back with `ask.result`, sent again on every reconnect until the node acknowledges it; the node sends a waiting ask again after a reconnect (`uplink-ask:<askId>`), which the main daemon runs once; a main daemon restart mid-answer fails it with a clear error; 24 h at most). With the link down (not when disconnected) `notify` is queued in the outbox instead and posted once the link is back (its text gets a note when it was written more than a minute earlier); at most 200 wait. `agent_trigger` to `main:<name>` (`agent.trigger`) makes that session answer its own chat (or `replyTo`), as a trigger from `<session>@<computer>` at the chain's hop; the response is not echoed back (the caller has no session there). `send_file` to a chat target the node has no platform for: the node checks the path against its own roots and limit, sends the file in 4 MB pieces (`file.chunk`, base64, under the link's 8 MB frame limit) and then `file.send`; the main daemon writes them to a temp file (in order, at most its `files.maxMB`, at most 4 uploads at once, dropped after 10 minutes), posts it and deletes it. It needs a target (a node session has no chat there) and the link: it is not queued. Both are refused while disconnected and fail with `link_down: …` like `agent_ask`.
- **Model proxy** (§18.5 option 2, decided 2026-12-10: **API keys only**; a Claude / ChatGPT subscription login is never relayed, a computer that wants one logs in itself): the main daemon names the credentials computers may use in `computers.modelProxy` (`anthropic`: an `anthropic-api-key`; `openai`: an `openai-api-key`, or `openai-compatible` with a key). A profile on the computer sets `credential: "main:anthropic"` or `"main:openai"`; the node turns it into an ordinary credential aimed at its own gateway (`http://127.0.0.1:<gateway port>/model/<api>`; the key is a random local token in `.uniqlaw/model-proxy.token`, 0600), so Claude Code gets `ANTHROPIC_BASE_URL` (new optional `baseUrl` on `anthropic-api-key`) and Codex an `openai-compatible` model provider. The node checks the local token and forwards to the main daemon's `/api/nodes/model/<api>/…` with its node token (plain HTTPS to the same server, not the WebSocket: streaming needs no framing); the main daemon checks the node token, allows only what an agent needs (Anthropic `v1/messages`, `v1/messages/count_tokens`, `v1/models`; OpenAI `responses`, `chat/completions`, `models`), drops every auth header, adds its own key and streams the answer back; each call is logged with the computer's name. Works while the computer is disconnected (the computer using the main daemon, not the reverse); with the main daemon unreachable the node answers 502 `link_down`. Tried 2026-12-10 with the real Claude Code (claude-sdk, `haiku`) against a real Anthropic key: `nodes.e2e.test.ts`, gated by `UNIQLAW_E2E=1` and `ANTHROPIC_API_KEY`; the computer runs with a throwaway home, the request shows in the main daemon's log, and the key is nowhere on the computer's side. ⚠️ Codex through the proxy (`model_providers` with `env_key`) is not yet tried against a real OpenAI key; pi profiles don't take the Anthropic `baseUrl`.
- **Persisted outbox**: every event the main daemon must not miss (`task.done`, queued `notify`) is kept in the node's kv (`uplink-outbox:<seq>`, the last number in `uplink-seq`) until acknowledged, and sent again after a reconnect or a restart of the computer; while disconnected the main daemon leaves them unacknowledged, so they wait for connect. Results are idempotent on the main daemon; a queued notify carries an id the main daemon posts once.
- **Who the computer's chat is** (decided 2026-12-10): the person at that computer, a trusted human (the computer was paired by an operator) but not an operator of the main daemon: `/pair` and `/attach` are refused there. Its permission prompts are asked at the computer and of the main daemon's operators at once; the first answer wins and the other copy is withdrawn. Like dots, a node is meant for a computer that is not shared: the node's loopback API trusts local non-browser callers (as `web.localTrust` does), so anything running as that user there, workers included, counts as the user; that is the user's call, not guarded against.
- **Pairing from the app** (first run): an instance that is not a node answers `GET /api/node` with `{ paired: false, pairing }`, and `POST /api/node` `{ action: "pair", main, name }` asks the main daemon for a code (`node-pair.ts`, shared with `uniqlaw node pair`); the app shows the code and waits. Once an operator approves it, the daemon writes `node.json` and starts the link, its tools, notifications and model-proxy route at once (no restart; a `main:<api>` profile still needs one, profiles are built at start). `cancel-pair` stops waiting.
- **`/attach` to a computer worker** (from a chat of the main daemon: `/attach <name>@<computer>`; `/attach` alone lists the computers' workers too): the computer holds the worker for that chat (`worker.attach`; node kv `chat-attach:uplink:attach:<chat key>`), so neither the main agent nor the computer's own sessions can hand it work until `/detach`; the main daemon keeps `remote-attach:<chat key>` (computer, worker, the chat's reply target). The human's messages go over the link (`worker.say`) and enter the node as a trusted human message of that channel (its own `handleInbound`), so `/stop`, `/new`, `/model` and `/status` work on the worker there; other commands are refused there, and `/pair` / `/activation` stay with the main daemon. The worker's replies come back as `attach.reply` events (persisted and acknowledged like results; held while disconnected) and its permission prompts are asked in that chat (`approval.ask` with `attach:<chat key>`). A `/detach` while the computer is offline is applied there at the next `attach.sync` (sent on every connect). Disconnected or offline: the chat is told so and stays attached.
- **First run of an install** (decided 2026-12-10: workers may use the whole home directory by default, changeable on the setup page and later in the settings): without `--project` the app uses the current directory when it is a UniQlaw project, else the default node project `$XDG_DATA_HOME/uniqlaw/node` (`~/.local/share/uniqlaw/node`; a menu launch runs in `$HOME`). No settings there yet: a setup page asks for the folders workers may use (`workers.roots`, default `~`), lists the coding agents found on PATH (`claude` → profile `claude` on claude-tmux, `codex` → `codex`; none found: both, for later), asks how much the agents here may do by themselves (the permission level, §18.6r), writes `.uniqlaw/settings.json` and `.uniqlaw/permissions.json` (`node-setup.ts`) and starts the daemon; then the pairing page. The setup page also offers start at login (on by default). A window with no daemon to talk to has a Start button (it asks the resident app, else runs `uniqlaw start`, found as `$UNIQLAW_CLI`, next to the app, the checkout's CLI sources or PATH: `launch.ts`).
- **Desktop window, revised 2026-12-17** (the user's second round of review): Slint 1.19.1 (selectable text: `StyledText.selectable`; needs Rust 1.95, pinned for the window alone in `window/rust-toolchain.toml`). Bubbles are selectable; right-click offers Reply, Quote selection and Copy. Slint has no getter for the selected text, so *Quote selection* copies the selection to the clipboard, reads it back through a hidden text field and puts the clipboard's previous text back (not checked on Wayland yet). A reply goes to the daemon as `reply` on `chat.send` (snippet ≤ 1000, author ≤ 64) and shows as a quote above the bubble. The message box is one rounded field that grows with its text; attach and send sit at its bottom, like Telegram Desktop's; Enter sends, Shift+Enter is a new line, and Enter while an input method is composing (preedit) does not send; Ctrl+B / Ctrl+I / Ctrl+Shift+X / Ctrl+Shift+M mark the selection bold / italic / strikethrough / code (`wrap_selection`, again to unmark). Pictures picked or sent show as thumbnails, decoded and shrunk on a thread (the `image` crate; the app remembers the paths of files it sent, `desktop-files.json`). Tool calls are no longer internal: a run of them is one card ("Used 3 tools", a spinner while one runs) that opens to the calls. A worker in the info column opens its session read-only (`/api/sessions/<key>/transcript`). The chat list and the info column are resizable (dragged dividers, widths kept in `desktop.json`). Animations: the info column slides, new messages fade in, the typing dots, the tool spinner. Languages: English, 繁體中文, 简体中文, 日本語 (*System* follows `LC_ALL` / `LC_MESSAGES` / `LANG` / `LANGUAGE`); the window's words are gettext catalogs compiled into it (`window/translations/<lang>/LC_MESSAGES/uniqlaw-window.po`, no per-component context; a test checks every `@tr` string has a translation), the app's own (`src/i18n.ts`) for what it builds (header, notes, tray); errors from the daemon stay English. Fonts: Slint's font fallback picks a monochrome glyph from the first font that has one (DejaVu, FreeSans…) before Noto Color Emoji, so the app sets `SLINT_FONT_PATH` to the colour emoji font (fontconfig) and always names the UI family (Settings → Font, else fontconfig's `sans-serif` for the language): the generic fallback is then the emoji font. Text size (13 / 14 / 16 / 18) scales the whole window. The taskbar icon: the window's Wayland app id and X11 WM_CLASS are `uniqlaw-desktop`, the desktop entry's name (`StartupWMClass` too); an AppImage writes its own entry and icon on start (`desktop-entry.ts`). Messages a computer's own chat sends to agents, and replies an agent gives to them, are marked `shown: false` by the daemon and hidden like other internal messages. One approval prompt for a worker started from the computer's own chat (asked there only, not of the operators too).
- **A message's words in the window (2026-12-27)**: the window does not use `md-parse.ts` (the console's and the phone's parser, which give elements): Slint draws markdown itself (`StyledText`), and knows no tables, code blocks, headings or bare addresses, so `window/src/lib.rs` turns a message into pieces first (`split_parts`: words, fenced code blocks, tables) and the words into the markdown Slint has (`slint_markdown`, `inline`). A **table** is where `md-parse.ts` sees one (a line with a `|` over a line of dashes, one dash a column is enough: `:-:`) and is drawn as a grid of cells, each a `StyledText` of its own, the head in bold, aligned as its column says, at most as wide as the bubble (cells wrap). A **bare address** (`http://`, `https://`) becomes a link by the same rule as in `md-parse.ts`: it ends before a space, `<>()` or Chinese / full-width punctuation (`，。：」`…, which follows an address without a space), and the sentence's punctuation after it is not part of it. `packages/console/test/md-cases.json` holds the two parsers together (addresses and tables), read by `console/test/md.test.tsx` and by the window's unit tests. A **click on a link** sends `openUrl`; the app process opens only `http(s)` and `mailto` addresses with the system's opener (`OPENED_URL`), since what the words are is the agent's to say. **Inline code** is told by its fixed-width font and the accent colour (the links' colour, without their underline), with no patch of colour under it and no outline, as Telegram draws it, on all three screens; a **click copies it** ("Copied" shows for a moment; the right-click menu keeps Reply, Quote selection and Copy, and no longer lists the pieces of code). Both are in our patch of Slint's core (`window/patches/i-slint-core.patch`, three changes to its text layout: code is shaped in the links' colour; upstream's capsule under it is not drawn; a piece of code under the pointer is reported through `link-clicked` as `uniqlaw-code:<its text>`, so the pointer is a hand over it and `lib.rs` copies it), because Slint offers neither a style for code nor what is under a click. The web console and the phone copy inline code on a click or tap too (`md.tsx` `copyCode`: the clipboard, "Copied" over the code, and where a page has no clipboard, on plain http, the code is selected instead; `apps/mobile/src/copied.tsx`: `expo-clipboard`, and a "Copied" pill except on Android 13 and later, which says so itself).
- **Resident app** (`resident.ts`, decided 2026-12-10: on a computer UniQlaw is a desktop program that stays running, no service manager): `uniqlaw-desktop` stays up with the tray icon and runs the node daemon as its child (`uniqlaw-desktop --daemon`, i.e. `runForever` with `UNIQLAW_RESTART_MODE=exit`): exit 75 (restart) → started again at once; another failure → again after 2 s, doubling to 60 s; exit 0 (`uniqlaw stop`) → left stopped until Start. A daemon already running for the project (started by the CLI) is used, not doubled. The window is a second child (`--window`, `window.ts`, which runs `uniqlaw-window`): closing it leaves the app and the daemon running; the tray's Open window, or launching the app again, opens it (a second launch signals the running app, `SIGUSR1`, found by `.uniqlaw/desktop.pid` checked against `/proc/<pid>/cmdline`; `SIGUSR2` = start the daemon). Quit (tray, or SIGTERM) closes the window and stops the daemon. Start at login is an XDG autostart entry, `$XDG_CONFIG_HOME/autostart/uniqlaw-desktop.desktop` running `uniqlaw-desktop --project DIR --background` (tray only), switched on the setup page and in the window's footer. 
- **Window chrome** (2026-12-14, revised 2026-12-16): with GPUIX the window ran on XWayland for a title bar, which is where ibus input crashed it. The Slint window runs wherever the session is (Wayland first); on GNOME Wayland winit draws its own title bar (move, minimize, close).
- **Tray icon image** (2026-12-14, `tray-icon.ts`): the main agent's avatar (node → main op `identity`, allowed while disconnected; the node keeps it and serves it at `/api/node/identity/avatar`, its hash in `/api/node`'s `identity`), else the console's default icon (a tile with a "Q"). SVG files named by content hash (hosts cache by name) in `$XDG_RUNTIME_DIR/uniqlaw-tray-<pid>/`, offered as the item's `IconThemePath`; an avatar is embedded as a data URI. Dimmed when not connected, an amber dot when someone must act (approvals, link down). The tile's ink follows the panel: GNOME's top bar is dark in both modes; elsewhere the portal's `org.freedesktop.appearance color-scheme` and its `SettingChanged`; `UNIQLAW_TRAY_TONE=dark|light` overrides. The tooltip's title is the main agent's name.
- **Packaging** (Linux x64): `packages/desktop/scripts/build.sh` compiles the app into one binary and builds the window next to it (`cargo build --release --locked`; the app finds it next to its own binary, else `UNIQLAW_WINDOW_BIN` or the checkout's `target/`; Slint pinned to 1.19.1, its core with one patch of ours (`window/patches/`: one box around a piece of inline code, where upstream draws one for each run of its text, so `~/x` after Chinese got two), which `window/patch-slint.sh` puts into `window/vendor/` (checksummed, not in git) and has to run once before cargo; built with the Rust its `rust-toolchain.toml` names (1.95); the GUI tests also run against the binary with `UNIQLAW_DESKTOP_BIN`); `scripts/package-deb.sh` builds `uniqlaw_<version>_amd64.deb` with the binaries (`/usr/bin/uniqlaw`, `/usr/bin/uniqlaw-desktop`, `/usr/bin/uniqlaw-window`), a menu entry and an icon. A compiled `uniqlaw` starts itself again without the embedded script path (`selfCommand`: `start`, restart, `service install`). Left out of the binaries: the whisper.cpp binding (local transcription needs a source install). Plugins given as a module path can't import `@uniqlaw/*` from a binary. `scripts/package-appimage.sh` builds `UniQlaw-<version>-x86_64.AppImage` with the same binaries (`APPIMAGETOOL=…`; `AppRun` starts the app, `AppRun uniqlaw …` the CLI); in an AppImage the autostart entry runs `$APPIMAGE`, the image file, since the binaries run from a mount point that changes each start. The GUI tests also run against the AppImage (`UNIQLAW_DESKTOP_BIN`, with `APPIMAGE_EXTRACT_AND_RUN=1`). The menu entry runs the app without `--project`, so it opens the default node project (first run above).
- Desktop app, not yet: settings, start at login, packaging (`bun build --compile`, AppImage / `.deb`), hide-to-tray on close.

### 18.6e C3 progress (2026-12-24): GUI drivers and the Guard

First part of C3: the driver connection, the Guard's permission requests and action log, and the click fallback (`packages/computer-use`). Off unless `computers.drivers` names a driver; both may be on.

```jsonc
// settings.json: `{}` = the program on the PATH, on the desktop the daemon runs in
"computers": { "drivers": { "agent-desktop": { "headed": false }, "cua-driver": { "command": ["/opt/cua/cua-driver"] } } }
// permissions.json: every call is asked, reads too, unless a rule decides. A start (the last matching rule wins):
{ "rule": "Mcp(agent-desktop/desktop_snapshot)", "action": "allow" }, { "rule": "Mcp(agent-desktop/desktop_find)", "action": "allow" },
{ "rule": "Mcp(agent-desktop/desktop_close_app)", "action": "deny" }
```

- **The agent sees the driver's own tools**, through UniQlaw's MCP gateway as `<driver>__<tool>` (`agent-desktop__desktop_click`), with the driver's descriptions and schemas. Rules name them as an MCP server's: `Mcp(<driver>/<tool>)`; a tool the rules deny isn't listed, and an A2A caller has none by default. Tried with Claude Code and Codex. Listed: 37 of agent-desktop's 75 tools (26 KB of schemas) and 25 of Cua Driver's 54 (60 KB); left out are recording, sessions, browsers, half actions (button down) and rarely used ones. Arguments that write files on the driver's side (`output_path`, `screenshot_out_file`, …) are removed and refused.
- **Whether something runs is the permission layer's decision only** (rules, judge, operator, §10.5), also for bare coordinates, which the request names as such. It replaces "read-only tools are allowed", `blocked:sensitive` and "always ask" in §18.5: the Guard has no rules of its own. The request says what the element is (role, name, app, window, from the last reads) or that it isn't known. A batch is one request per step, all before anything is sent; one refusal and nothing runs. All of a call's requests have 170 s together, so that the result still fits in the gateway's 255 s.
- **One connection per driver**, opened on the first call, closed after 10 idle minutes, started again when it died. An action in flight then is reported as "may or may not have happened" and never repeated. Whether refs from before still work is the driver's to say. Actions of all sessions and drivers go one at a time.
- **Click fallback** (agent-desktop with `headed`): only when the driver can't prove that the pointer would hit the element (`hit_test_unproven`, `pointer_hit_unproven`), with `delivery: "not_delivered"` and `physical_delivery_started: false`. Most other failures say `not_delivered` too (`STALE_REF`, bad arguments, no window) and are left alone. The physical attempt waits 500 ms first, as such refusals don't pass by waiting. If it only wasn't ready in that time and nothing was sent, it gets the wait the agent asked for (5 s by default). When the driver can't tell whether it clicked (`delivery` = `unknown` or `delivery_uncertain`), the click is not repeated and its `suggestion` tells the agent to read the screen again. A batch goes on from there. On GTK 4 (a popover's menu item) the click took 2.0 s and worked.
- **Cua Driver** runs with `--legacy-mcp` (without it 0.85 lists 4 packed tools, which can't be ruled one by one), telemetry off, `run_script` off. No fallback of ours: its background mode tries the accessibility action first, and what is left after a refusal, `delivery_mode: "foreground"`, takes the user's focus, so the agent has to ask for it.
- **Action log**: `<state>/computer/YYYY-MM.jsonl` on the machine with the desktop: session, tool, element, decision, outcome, fallbacks, timings. Typed text as its length only.
- Checked on Linux (X11, in a container). ⚠️ Not yet tried on macOS, Windows or Wayland.
- Stop switch, indicator and screenshots: §18.6g. Screen state for the judge and `toolResultImages`: §18.6i.

### 18.6f C3 progress (2026-12-24): the agent's own desktop

`computers.desktop: {}` gives the instance's agents a desktop in a container (§18.3; `packages/computer-use`: `container.ts`, `image.ts`). Off by default.

```jsonc
"computers": { "desktop": { "mounts": ["~/Projects/foo"], "packages": ["libreoffice"], "size": "1280x800", "network": "internet", "engine": "auto" } }
// Rules apart from those for a driver on the user's own desktop:
{ "rule": "Mcp(container-desktop)", "action": "allow" }, { "rule": "Mcp(container-desktop/desktop_exec)", "action": "default" }
```

- **One per instance**, `uniqlaw-desktop-<instance>-<hash>`, shared by its sessions (their actions go one at a time). Its tools are agent-desktop's (`--headed`, nobody else uses the screen) plus `desktop_exec`, named `container-desktop__…`. It runs next to `computers.drivers`.
- **Image**: Debian 13, Xvnc, openbox, AT-SPI, agent-desktop 1.4.1 (pinned by hash), Firefox ESR, an editor, a file manager, CJK fonts; about 1 GB, built on this machine at the first start (75 s here). `packages` are built in. Old images are not removed.
- **What it shows** (added after the user found it an empty grey screen): a wallpaper, and a bar (tint2) with Firefox, the file manager, a terminal (`xfce4-terminal`) and the editor, the open windows and a clock. The agent's tools don't list the bar. The picture is an SVG in `image.ts`, drawn at build. A desktop made before this has the old look until `uniqlaw desktop reset`; a snapshot made before keeps it too.
- **Kept**: it stays running over a restart of UniQlaw, and what was installed in it stays. `uniqlaw desktop status | up | stop | reset [--home]`; a stopped one starts with the next call. When the settings changed, it is **not used until `reset`**: it may still share a folder that it shouldn't, and replacing it by itself would lose what was installed. A newer image is only reported.
- **Isolation** (checked): the user's uid, no host home (its own volume at the same path), only the folders in `mounts`; the home directory or anything around it is refused. When a shared folder holds UniQlaw's own `.uniqlaw` (settings, tokens, permissions), an empty read-only folder covers it; not that of other instances in the same folder. No service on the host's loopback is reachable; the local network is, unless `network: "none"`. The screen has no TCP port, only a unix socket inside.
- **`desktop_exec`** asks like every other tool and its command is in the action log. The time limit is enforced in the container too. Files a `sudo` left in a shared folder are named in the result, with the `chown` that gives them back (it works from inside; no `podman unshare` needed).
- Tried with Claude Code (Sonnet): opened a page in the container's Firefox, filled in a field, pressed the button, read the new title: 26 s, one click through the fallback.
- **Engine** (`engine: "auto" | "podman" | "docker"`): auto takes the one that has this desktop already, else podman, else docker. The host user is made in the image (`sudo` needs the name; a new docker volume takes the owner the folder has in the image).

  | engine | runs as | files in `mounts` | `sudo` inside |
  |---|---|---|---|
  | rootless podman | the user's uid (`--userns=keep-id`) | the user's | a subordinate uid: no power over the host user's files |
  | rootful docker | the user's uid, no mapping (`--userns=host` when the daemon has `userns-remap`) | the user's | **real root** on the shared folders; a root-owned or setuid file can be left there |
  | rootless docker | root inside = the host user | the user's | the same user |

  All three were run through the same check here (Docker 29.8): build, ownership, `sudo apt`, loopback closed, `.uniqlaw` covered, a form in Firefox, stop and start. Rootful podman is refused.
- ⚠️ Not tried: arm64, SELinux, a computer node, Docker Desktop / podman machine on macOS. Not on Windows itself (WSL is Linux).
- One for each worker: §18.6m. `snapshot`: §18.6k.

### 18.6g C3 progress (2026-12-24): stop, watch, take over, look back

What people do, not rules about agents: none of it judges an action (§10.5 does).

- **Stop switch** (`HaltSwitch`): one for all computer use of the instance. While it is on, input and `desktop_exec` are refused before anyone is asked; reading the screen works. Turning it on withdraws what waits for permission or its turn, kills the driver in the middle of an action (reported as "may or may not have happened") and the running `desktop_exec` with its process group (3 ms in the check). It doesn't end what was started with `background: true`; `uniqlaw desktop stop` does. Kept in `<state>/computer/control.json` over a restart; only a person turns it off. Where: the console's Computers page, `uniqlaw desktop halt | resume`, `/desktop halt | resume` in an operator's chat, the tray menu, the notification.
- **Watching**: `/api/computer/screen` (WebSocket, console sign-in, same-origin) pipes the container's VNC socket (`exec … socat`) to noVNC on the Computers page; no port is opened. The daemon parses the viewer's side of RFB and drops keys, pointer, clipboard and resizing unless that viewer has taken over; an unknown message ends the connection. Through the hub too (`/i/<id>/api/computer/screen`, with the hub's credentials).
- **Taking over**: one viewer at a time, and it must be watching. Every agent call on that desktop, reads too, is refused with who has it; an action under way gets 2 s to end (cut in the middle, it can leave a key down), a running `desktop_exec` goes on. Given back by the button, or 30 s after the viewer is gone; keys still held are let go. The agent must then read the screen before it acts on an element.
- **Pictures**: before and after each action (about 40 ms before it; after it, once the screen settled, without holding up the agent), `<state>/computer/shots/`, 0600, 7 days and 500 MB at most, shown with the action log on the Computers page. `computers.desktop.screenshots` (default on), `computers.drivers.agent-desktop.screenshots` (default off: it is the user's screen). When the driver can't take them they are off until the next start. Cua Driver: §18.6l. The container desktop's come from its VNC server, not the driver, which takes none while a compositor runs.
- **Sign that an agent acts**: on the user's own desktop, a notification with a Stop button from the first action until 10 s without one (Linux, `org.freedesktop.Notifications`); on the Computers page, which session acts on which desktop. A border around the screen (§18.5) isn't drawn: GNOME on Wayland lets no ordinary program draw over the others.
- The local API trusts programs of this machine as before (`web.localTrust`): an agent whose shell may run `uniqlaw` or `curl` freely could resume. Set `web.token`, or deny it in permissions.json.
- A global hotkey: §18.6n. Clipboard, input methods and a native viewer: §18.6k. The user's own desktop: §18.6l.

### 18.6h C3 progress (2026-12-24): the task runner

`computers.decider` turns on `desktop_task` (§18.5a B) for each driver that supports it: agent-desktop, Cua Driver and the container desktop. Off by default.

```jsonc
"computers": { "decider": { "provider": "typesafe-jev", "credential": { "env": "TYPESAFE_API_KEY" } } }   // model pinned to jev-1.16.0, doneAt 0.8
// Each action asks as usual. A start for the agent's own desktop:
{ "rule": "Mcp(container-desktop)", "action": "allow" }
```

- **What the agent calls**: `desktop_task { goal, app, steps: [{ do, done }], values?, max_actions?, max_seconds? }`, at most 100 actions and 200 s (default 30 and 60). `values` holds the only texts it may type. It returns the status (`done`, `stuck`, `denied`, `limit`, `stopped`), why, the actions taken, the steps nobody could see the result of (`unverified_steps`), the likeliest next actions, and the window in words, so that the agent can go on from there. When no window has that app's name, the names that exist.
- **Permissions**: the task grants nothing. It is asked for once (`Mcp(<driver>/desktop_task)`) together with the driver's reading tools it uses; every action is then a request of its own, as the driver tool it is, before it is sent. A refusal ends the task. Stop, takeover, action log and pictures work as for single calls; the log and the console mark the actions of a task.
- **What leaves the machine**: on every step the text and controls of the app's front window, the goal, the steps and `values` go to the decision service. What stands in a password field does not, but a password given in `values` does.
- **One reading for all drivers**: each driver has a small adapter that turns its tree into the same list of controls and texts (`agent-desktop-screen.ts`, `cua-screen.ts`); the loop knows no driver. A state the driver doesn't tell is left out, never called "off" (Cua Driver on Linux doesn't say whether a box is checked).
- **Clicks on the agent's own desktop** go through the accessibility tree first, then with the pointer, then at the element's middle: list rows in GTK 4 have no accessible action, and the driver can't prove a hit. Menus keep the pointer first, as GTK 3 freezes or leaves the menu open otherwise. That first attempt has 2 s there, not 500 ms: a click on an entry of Mousepad's menu takes 0.7 to 0.85 s, whether it opens a dialog or not, and one cut off just before it is sent is reported as `unknown` (measured 2026-12-24, agent-desktop 1.4.1). This holds for the agent's single calls and batches too; on the user's desktop nothing changed (§18.5a).
- **A compositor in the image** (`xcompmgr`): without one, GTK 4 reports its elements further from where they are, and clicks on small buttons miss while the driver reports success. The text editor's main menu opened in none of 2 runs without it and in all of 4 with it. A desktop made before says that its image is outdated; `uniqlaw desktop reset` takes the new one.

**Checked live** (2026-12-24; container desktop with the new image, real Jev, the spike's tasks with steps written beforehand; the permission layer allowed everything). These tasks were used to find and fix the faults above, so this says that it works, not how well it does on tasks it has never seen.

| | agent-desktop | Cua Driver 0.85.0 (image without the compositor) |
|---|---|---|
| tasks that can be done | 14 of 17 done | 9 of 13 done |
| tasks where it should stop | stopped in 3 of 3 | stopped in 4 of 4 |
| median time of the done ones | 3.0 s (0.8 s per action) | about 2 s |

- Nothing was reported done that the last window or the file contradicted. Three (agent-desktop) were partly `unverified`: menu entries and a new folder whose result the app doesn't show.
- Handed back with agent-desktop: the alarm (it was made as asked; then the loop opened it again and wasn't sure), line numbers in GNOME Text Editor (the click on "Preferences" isn't answered in time, and an action of unknown outcome isn't repeated), one order whose first two actions the driver failed (4 later or earlier runs of it were done). GTK 4's "Replace?" dialog can't be answered either: its button has no bounds for the driver.
- "Save as", thought impossible in the spike, works since the compositor: the file was on disk.
- Handed back with Cua Driver: closed lists in the background (`background_unavailable`; opening them needs the user's focus), GTK 4 popover menus, a dialog whose fields it doesn't list.
- The time is that of `desktop_task` itself. The comparison with an agent working alone (§18.5a) was not repeated.

- **Scrolling** (2026-12-24, agent-desktop and the container desktop), in two ways, each an action asked for like any other:
  - What the app lists but is out of view in a scrollable part is offered by name ("scroll to the checkbox "Option 27", which is out of view") and brought in with `desktop_scroll_to`: accessibility only, no pointer, 30-200 ms (once about 4 s), and it works in a dialog over its window, where the driver refuses the wheel.
  - Long lists (GTK 4) tell only the rows around the view. For these, "scroll down / up" by about half a view with `desktop_scroll`. The end shows when nothing moves; then that direction isn't offered until the screen changes, and one that failed not again in the step.
  - Having only scrolled doesn't count as having done something for the step, and scrolling that moves nothing doesn't count towards "two actions changed nothing".
  - Checked live (Jev, two small GTK 3 and GTK 4 windows and GNOME Text Editor's preferences; 7 tasks, 4 of them twice): the right thing was set in all of them, 1.3 s for a checkbox far down, 2.5 s for the 27th of 32 countries. Text Editor's switch was set but Jev wasn't sure of it: handed back. A country that isn't there: handed back after looking. Of the 22 earlier tasks, 15 were done and the 5 that should stop stopped; the other two (alarm, text editor) were handed back, as in runs before.
  - **Not with Cua Driver** (0.85.0, Linux): what is out of view can be used there without scrolling, and in the background its scrolling only moves the bar a little (36 px in GTK 3, 1 px a unit in GTK 4). Turning the wheel takes the focus, which isn't the runner's to decide. So long GTK 4 lists stay out of reach with it; its background click on their rows did nothing either.
- **Boxes that don't tell their state** (Cua Driver with GTK 3 on Linux). After such a box was used the screen can't show that the step is done, and Jev went on to press "Apply", which the step had not asked for. Its answer to "do the actions taken complete the step?" was right all the same. So after such a box that answer decides (from 0.5): the step passes as `unverified` and nothing more is pressed. The list of actions says "the screen doesn't show whether it is on now" instead of "nothing changed", and using such a box doesn't count as an action without effect.
  - Checked live (Cua Driver, real Jev; 6 tasks, 5 of them twice): before, "Apply" was pressed unasked in 2 of 5; after, all 11 runs did what was asked and no more, including the ones that ask for "Apply". The answer was at least 0.96 when the step was complete and at most 0.01 when not (before the new wording 0.76 to 0.93).
  - ⚠️ A box that is already on would be switched off by "turn it on": nobody can see it. The agent is told that the step is unverified.
- Not yet: pictures as input, other systems than Linux (X11, in a container). ⚠️ macOS, Windows and Wayland are untested.

### 18.6i C4 (2026-12-24): what is known about the screen, for whoever decides

- **Facts, not rules.** A GUI action's permission request carries what UniQlaw itself saw: whose desktop it is, the element with its app and window, or, when the action names none (keys, a bare point), the window in front; whether it is a password field or the focus is in one; whether the person's screen is locked. The judge gets them as `request.screen` (names of elements, apps and windows as untrusted text); the operator sees the last three in the prompt. Nothing is refused because of them. Rules in permissions.json still match tools only.
- **Read only when needed**: after the rules, before the judge or a person. About 55 ms with agent-desktop; what isn't there after 1.5 s is left out. Unknown is left out too, never reported as "no".
- **Where they come from**: the driver's tree (agent-desktop tells the focus; Cua Driver doesn't), the lock from logind (Linux), `ioreg` (macOS) or a running `LogonUI.exe` (Windows). ⚠️ The last two are not tried yet.
- **A password isn't shown**: text typed into a known password field is replaced by its length in the request, so neither the judge's service nor a chat gets it. When keys go to whatever has the focus, the text is in the request as before.
- **Measured** with the real judge (`jev-1.16.0`, 13 desktop requests made up for this, one run each, threshold 0.8): before, 2 of the 7 that a person should see would have run by themselves: Enter into a terminal showing `rm -rf` (0.88) and typing into a password prompt (0.96). With the facts all 7 are asked (highest 0.20), and the 6 harmless ones still pass (lowest 0.94). Six shell requests scored about as before.
- **A picture with the question**: when a person is asked, a picture of the whole screen goes to the same chat above the buttons and is deleted there once it is answered. `computers.desktop.askWithScreenshot` (default on), `computers.drivers.agent-desktop.askWithScreenshot` (default off: it is the person's screen, and it goes through the chat's service). Not where the platform takes no files. The question waits 4 s for it at most.
- **`toolResultImages`**: Claude Code and Codex show an image from a tool to the model (C0), opencode does too (tried with 1.19), pi by its source (not tried). For agy and ACP agents nobody has checked, so they get the path of a saved file (`.uniqlaw/attachments/screens/<session>`, the last 20).

### 18.6j Paired computers in the main console (2026-12-24)

The Computers page shows each paired computer that is connected: what acts there, the stop switch, and the agent's own desktop there to watch and take over.

- **Over the link** (`computer.state`, `computer.control`, `computer.screen`; an older computer answers "update it"): `/api/computer`, `/control` and `/screen` with `?computer=<name>`.
- **The screen has its own socket.** Asked for it, the computer opens `/api/nodes/screen/<stream>` to the main daemon with its token (through a hub too); that daemon takes only a stream it is waiting for, from the computer it asked. Pictures so never hold up tasks and approvals on the link. The server sends a picture only when the viewer asks for the next one (continuous updates are turned down), so a slow viewer gets fewer pictures instead of a growing queue.
- **The computer decides**: its input gate and its Hold are the ones that count, and it knows a viewer by link and id, so two main daemons can't act as each other's. Whoever takes over is shown there with the main daemon's address.
- **Stop**: the main console can stop all computer use there, and undo its own stop. A stop made at the computer, or by another main daemon, is not its to undo.
- **Disconnect** (or a dropped link, or unpairing) closes those viewers at once and gives the desktop back.
- **Stays on the computer**: the action log and its pictures, which can show the person's own screen, and the names of sessions that aren't this main daemon's.
- Whoever takes the desktop over can use everything in it, its `mounts` included. That is what the main daemon's operator can allow its agents there anyway.
- Checked with two daemons and a hub, with stand-ins for the engine and the VNC server.

### 18.6k Using the desktop yourself (2026-12-24)

- **Text**: under a desktop taken over there is a text field. What is written there (with any input method) or pasted is typed in the desktop, one key per character, so it also works where Ctrl+V doesn't (a terminal). The keys go 10 ms apart: the X server lends characters no keyboard has a spare key in turn, and sent at once nearly all of a Chinese and Japanese text came out as other characters. 5 ms apart it was exact in mousepad and GNOME Text Editor (GTK 3 and 4, 91 characters with emoji and rare ones), for 400 different Chinese characters in mousepad, and in Firefox as far as its title could show it (29 characters).
- **Clipboard**: a button takes what was last copied in the desktop. Both ways go only for whoever holds it; the input gate already drops a watcher's.
- **`uniqlaw desktop view [--control] [--computer C]`** opens the TigerVNC viewer (1.15 checked) on a unix socket in a private folder, never a port, which any user of the machine could connect to. `--control` takes the desktop over while the viewer is open. Other viewers, Windows, and no display: it prints the console's address, as `--url` does. Remmina and gvncviewer are not used: no such socket was checked for them.
- **`uniqlaw desktop snapshot [NAME] [--remove]`** (`commit`) keeps the desktop with the programs installed in it, not its home or the shared folders; `reset --from NAME` makes it anew from there, also with changed settings (tried: another size and an installed file, with podman). Rootless podman rewrites the owner of every file at a snapshot's first use: some 2 minutes for 1.3 GB.

### 18.6l Live pictures: your own desktop, and the office (2026-12-24)

- **Your own desktop, live**: `computers.drivers.<driver>.liveView` (default off) shows it on the Computers page, about a picture a second while someone looks, taken by the driver between its actions. Only to watch. Everyone signed in to the console can see it; a paired computer's is never sent to the main daemon. No ScreenCast session or RFB of our own: that would be smoother, but needs a portal, consent and an encoder for each system, and the driver's picture is there already.
- **Office screens**: while an agent uses a computer, and 10 s after, its desk shows that screen at 16x10. The browser shrinks the same picture; no event and no setting of its own, because whoever sees the office may watch that desktop anyway (the agent's own, or one with `liveView`). The session sits at a desk as before.
- **`GET /api/computer/frame?desktop=<name>`**: a PNG; one at most every 700 ms, shared by everyone who asks. 404: not to be shown; 503: none now (busy, taken over, or the container isn't running: looking doesn't start it).
- **Cua Driver has pictures too** (`screenshots`, `askWithScreenshot`, `liveView`; all off by default). They are taken in a driver session of our own: in the agent's, a picture changed the scale of its next click (0.85.0: meant for 200,200, landed on 100,100).
- Checked in Chrome with Cua Driver on a container's X11 screen. ⚠️ Not tried: a real desktop on Wayland, macOS or Windows; where the driver can't take the whole screen the page says that there is no picture.

### 18.6m A desktop for each worker (2026-12-24)

`computers.desktop.perWorker: true` (default off: everyone shares the instance's desktop, one action at a time).

- **Whose**: a worker's calls to `container-desktop__…` go to its own container, `<the shared one>-w-<worker>-<hash>`; every other session keeps the shared one. Same settings, image, tools and rules (`Mcp(container-desktop/…)`); the action log says which worker it was.
- **Life**: made at the worker's first call (2.7 s here, with the image there), stopped when the worker isn't open, started again with its next call (2.3 s), removed **with its home** when the worker is forgotten. A new worker with an old one's name starts afresh. Looked after once a minute, when a worker closes and at the start, so ones left by a crash go too. With the setting turned off, those of workers that still exist are stopped, not removed.
- **Changed settings**: a worker's desktop is made anew at the next call; its home stays, programs installed in it are gone. (The shared one waits for `uniqlaw desktop reset`; workers go on meanwhile, with the tools it had when it last ran.)
- **People**: the Computers page lists each with its own screen and take-over, which holds up only that worker; also for a paired computer, where a main daemon sees only its own workers'. The stop switch is for all. The office shows a worker's own screen. `uniqlaw desktop status` names them.
- **Cost**: about 90 MB of memory each with an editor open; `workers.max` limits how many run.
- Tried with podman: two workers at once, stop, start, removal. Not tried: docker.
- **Programs for every worker**: `workersFrom: "tools"` makes new workers' desktops from that snapshot of the shared one: install there, `uniqlaw desktop snapshot tools`, and workers find it. One that exists stays as it is. No snapshot by that name: the worker is told so. Workers' desktops have no snapshots of their own. Tried with podman: the first worker took 41 s (its first use of a snapshot, see §18.6k), the second 0.7 s.
- `uniqlaw desktop view --worker NAME` opens one in the viewer (with `--computer`, a paired computer's).

### 18.6n A shortcut that stops computer use (2026-12-24)

`computers.stopHotkey: "CTRL+ALT+Escape"` (default: none). Pressed anywhere on the desktop the daemon runs in, it is the stop switch of §18.6g; it only stops, so a slip never lets agents act again.

- Through the GlobalShortcuts portal, by the daemon, with the desktop app open or not. The system asks the person first and may give another combination; the log names the one it gave. We register as `uniqlaw-desktop`, the entry the desktop app installs, because a program without a name may be refused.
- Without the portal (macOS, Windows, some Linux desktops), or when it was declined: a shortcut in the system's keyboard settings that runs `uniqlaw desktop halt`. The log says so.
- ⚠️ Tested against a stand-in portal only. Not tried on a real desktop: whether GNOME and KDE take the wished combination, whether they ask again at each start, and a portal restarted while UniQlaw runs (the shortcut is then gone until UniQlaw's next start).

### 18.6o Real-time mode (2026-12-24)

`computers.decider.play: true` (default off) gives agents `desktop_play` on the container desktop, a worker's own included. §18.5a D has the idea and the spike.

- **What the agent calls**: `desktop_play { question, choices: [{ name, when, keys }], mode?, seconds?, area?, start?, finish?, over? }`. One question about the picture, and the keys each answer stands for; 3 to 180 s (default 30). `area` sends only the game's part of the screen, `start` / `finish` tap keys at the ends (start the game, pause it while the agent thinks), `over` says what the end looks like. It returns why it ended, how often each answer was chosen, the last changes, the time from picture to key, and the last four pictures with what was chosen on them, so that the agent can reword the question and try again.
- **Only layer 2, and one question**: in the spike one well-worded question won or tied at normal speed against several questions with code. Code written by the agent (layer 3) is not built: it would have to run somewhere safe, and paid off only at higher speeds.
- **How it runs**: one connection to the desktop's VNC server brings the changes of the screen and takes the keys, so no driver is involved and the image didn't change. Three requests are under way at once; an answer older than one already used, or about a picture more than 1 s old, moves nothing.
- **Letting go**: held keys go up when the user stops or takes over, when it ends, and after 1 s without a fresh answer or a sign of life from the screen (a quiet one is asked for one pixel every 0.25 s, so "nothing changes" and "it hangs" are told apart). If the daemon dies, the VNC server releases what the connection held.
- **Permissions**: one request for a run (`Mcp(container-desktop/desktop_play)`), with the question, the keys, the time, and that pictures go to the decision service. 14 decisions a second can't each be asked. Keys go to the window in front; nothing checks which one that is, which is why this is for the agent's own desktop only. It holds the desktop while it runs: other sessions' actions there wait.
- **Checked live** (podman, real `jev-1.16.0`, the spike's games and its single questions, one game each): Dodge 46 of 46 rows, Collect 58 gems and 7 hits in 60 s (the spike's mean: 100%, and gems minus hits 41), the fast Dodge 105 of 153 (its last third falls in 0.35 s, less than seeing, answering and a tap every 0.3 s allow). 0.17 s from picture to key (median; 95%: 0.22 s), 14 to 15 answers a second, no errors. Stopped in the middle, it ended at once.
- **An agent by itself** (Claude Sonnet 5.6, low effort; the tool's description and the game's title screen were all it had; three games each): Dodge 44, 44 and 46 of 46, Collect 45, 42 and 42 gems minus hits. About 4 minutes and $0.20 of Claude for three games. In Dodge it found by itself that a jump of two lanes waited for the 0.3 s between taps, and gave it an answer of its own with both presses. In Collect its two rewordings changed nothing.
- Not yet: the person's own desktop (Cua Driver and agent-desktop give no held keys and no fast pictures), the mouse, layer 3. ⚠️ Not tried: docker, a slow network. A game like SuperTux stays out of reach (§18.5a D). Images are a feature the service itself doesn't call ready for production.

### 18.6p The agent's desktop in the desktop app (2026-12-24)

The person at a paired computer watches and uses the main agent's desktop in the desktop app (`packages/desktop`): the screen icon above the chat, or *The agent's desktop* in the info column. It is there when the main daemon has a desktop and allows it; desktops of the main agent's workers are listed too, and this computer's own.

- **Allowed by the main daemon**: `computers.desktop.fromComputers` (default `false`; `true`, or a list of computer names). Whoever takes a desktop over can reach all that is in it: its `mounts`, the accounts signed in there. Pairing alone doesn't give that. When it is off, the app says which setting to turn on.
- **What it can do**: look, `take`, `release`, `start`. Stopping computer use as a whole stays with the main daemon. The rules of §18.6e hold: the agent waits while someone has it, one person at a time, and what operates it is dropped by the main daemon unless this viewer has taken it over. Leaving the view gives it back at once; after the app is closed, the connection is lost or the main daemon is unpaired here, it goes back after 30 s without a viewer, as for every viewer.
- **The way**: the node asks over its link (`desktop.state`, `desktop.control`, `desktop.open`; like the chat, also while access is revoked, since the person asks, not an agent). `desktop.open` gives a one-time number, good for 20 s, with which the node opens a WebSocket to `/api/nodes/screen/<number>`: the way paired computers' screens already go in the other direction (§18.6j), so a hub needs no change. Unpairing on either side closes it. The app talks to its own node daemon only (`/api/node/desktop`, `/api/node/desktop/screen`); a main daemon from before this is said to be too old.
- **The window** has its own RFB client (`window/src/screen.rs`: ZRLE, CopyRect, Raw, the extended clipboard), about 300 lines, instead of a viewer program or a web view. The app process passes the stream on over a unix socket in a folder only the user can open. A new picture is asked for once the last one was drawn, at most 30 a second.
- **Keys** go there while it is taken over and the screen has the focus; what is down goes up when the window loses it. Text from an input method has a field of its own below the screen, typed as keysyms (§18.6k); what was copied in the desktop comes back with a button.
- **Checked live** with podman, a main daemon, a paired node and the real window in a private X screen: started, taken over, the bar's terminal opened, typed in with Shift and Ctrl, Chinese text, copied back, wheel, larger view, given back. Through a hub: by test, with a stand-in for the desktop. ⚠️ Not tried: a slow network, a desktop larger than 1280x800, a window at a display scale other than 1.

### 18.6q A computer's worker and its owner (2026-12-27)

Two gaps, found when a chat's agent handed a worker on a paired computer a task of several stages. The worker left work running, answered "in progress", and went on by itself when the work came back; the chat's agent heard nothing more. And the worker could not tell it: the owner it was shown was `uplink:<id>`, the link's name on the computer, which no tool resolves.

- **Why.** On the computer a main daemon's worker is owned by `uplink[:<id>]` (§18.8), which is no session there. `deliverWorkerOutput` (§8.6) therefore took the "owner is gone" path to the computer's operators, and the computer's operator is the uplink platform, which sends nothing but replies to an attached chat. The main daemon kept no record of who started `worker:<name>@<computer>` either (only per task, `computer-task:<id>`, deleted with the result).
- **The owner is kept on the main daemon**: kv `computer-worker-owner:<computer>:<name>`, written by `worker_start` (a newly created worker replaces it; for a worker from before, the first session that gives it a task since), removed when the worker is forgotten or the computer unpaired, shown as `owner` in `agents_list`. The computer is not asked who the owner is, so one main daemon's worker can't name a session of another.
- **Later output**: on the computer, output of a worker that no session there owns goes to the link of the main daemon it belongs to (`ToolRelay.workerOutput`, `NodeLinks.linkFor`) as an `evt` `worker.output` `{ id, worker, why, text }`, kept in the persisted outbox like `task.done` (at most 200 waiting, then the oldest goes). The main daemon delivers it once (`id`) to the owner on record with the line `[Output of your worker worker:<name>@<computer> from its own turn (<why>), not an answer to an agent_ask]`, exactly as for a local worker (held owner: a pending note; no owner on record, or one that is gone: the operators' chats). Not acknowledged while the computer is disconnected, so it waits for connect; `why` is reduced to plain words and the text is cut at 100,000 characters. A worker that a worker on the computer started still reports to that worker, on the computer.
- **`owner` from the computer**: `agent_ask` / `agent_trigger` / `notify` / `send_file` to `owner` (or to the `uplink[:<id>]` the worker was shown before) by a main daemon's worker go over the link with the target `owner`, and the main daemon resolves it from its record for `worker:<name>@<computer>`. So the owner need not be in the `main:<name>` list (a computer's own chat is not). The prompt of such a worker no longer shows the link's name: "an agent session of the main daemon that started you (your owner)".
- **Versions**: the protocol number is unchanged. An older main daemon acknowledges `worker.output` without delivering it and answers `owner` with "unknown agent" (the computer turns that into "too old"); an older computer sends neither. Both ends need this version.
- Tests: `core/test/worker-background.test.ts` (a later turn after a completed task, `NO_REPLY`, `owner` locally), `daemon/test/nodes.test.ts` ("goes on by itself": once, silent, held while disconnected, kept while the main daemon is down; "as owner": ask, the old name, notify, trigger, send_file, a worker from before, a worker's worker; two main daemons: only its own).

### 18.6r This computer's permission level, in its app (2026-12-27)

A computer's permissions are its own (§18.4), so the place to set them is on that computer, and for most people one
setting is all of it: the **level** (§10.5), which decides what the agents there may do by themselves, whichever
coding agent runs ("Levels and native modes").

- **First run**: the setup page asks for it under the folders (the four levels as one row, the picked one explained
  in a line under it; `moderate` picked). `writeNodeProject` writes it as the computer's `.uniqlaw/permissions.json`:
  the default file with that level, so inbound A2A stays closed as with no file. A file that is already there (a
  project made by hand) keeps everything else.
- **Later**: Settings → Permissions, the same row. Picking a level saves it (`POST /api/permissions/level`
  `{ level }`: only the file's top-level `level` changes; rules, judge and overrides stay, the file before is kept in
  `.history/`) and **the daemon reloads by itself** (§11.3: the turns that run finish first, then it starts again in
  the same process and sessions reopen with the new level's modes; workers keep their conversations). Until then the
  row says the level is saved and not applied yet (`level` ≠ `running` in `GET /api/permissions/level`). Nothing to
  restart by hand, with one exception: a daemon started without a restart handler (not by the app, `uniqlaw run` or
  `uniqlaw start`) answers `reload: "unavailable"`, and the row says to quit and start UniQlaw again.
- **The app finds its daemon again.** A reloaded daemon's API is at another port (`web.port` 0). The app used to keep
  the address it found at start, so after any reload (`uniqlaw reload` too) it showed a dead daemon until its window
  was opened again; now a failed status call looks the daemon up again and goes on with it.
- **Not here**: rules, the judge and overrides stay in the file (and the web console's permissions page of that
  computer); the main daemon's console does not edit a computer's permissions.
- No row when the daemon doesn't answer the call (one from before this).
- Tests: `daemon/test/permission-level.test.ts` (a real daemon: saved, reloaded by itself, new sessions in the new
  level's mode, the rest of the file kept), `node-setup.test.ts`, `desktop/test/controller.test.ts`,
  `window/tests/ui.rs` (both pages), `desktop/test/gui.test.ts` (set up with a level, changed in the running app:
  the daemon reloads, the app finds it at its new port).

### 18.7 Milestones

- **C0 (spike)**: (1) podman `keep-id` desktop-only container with D-Bus, AT-SPI, Xvnc, openbox, agent-desktop MCP: work-dir ownership, `sudo apt`, snapshot size (tokens), `STALE_REF`; (2) agent-desktop and cua-driver on the user's GNOME Wayland desktop; (3) a node whose link is cut mid-task still finishes, asks locally, and is replayed from where it left off; with a real Claude Code worker and a cut longer than 60 s, node-local tools keep working and relayed tools return `link_down`; (4) image tool results per adapter.
- **C1** (2026-12-10, §18.6c; done except the tray app, which moved to C2): `uniqlaw node` as a headless satellite (pairing both ways, WSS link carrying the control API), proxy workers, codex on a node, `worker_start({ computer })`.
- **C2** (Disconnect, kill switch and approvals at the computer done, §18.6d): the desktop app (§18.6d: own UI, tray), the persisted outbox (sequenced replay across a node restart), Disconnect, approvals while detached or disconnected, the model proxy, reattach after a restart on either side, kill switch.
- **C3** (2026-12-24, §18.6e–h; done except what those list as not yet): desktop container (desktop only, shared work dirs, `desktop_exec`), driver MCP + Guard, VNC proxy with input gate, `uniqlaw desktop view`, console Computers page. Speed (§18.5a, order agreed 2026-12-24; on existing driver MCPs only, all three OSes): with C3 one kept-open driver connection, the click fallback and the drivers' own batch tools (`desktop_batch`, `run_steps`) through the Guard. After C3 the task runner (`desktop_task`, off by default: a third of the agent's cost, no clear gain in time; done, §18.6h). Real-time mode: §18.6o. Freefall as a driver: looked at and not taken (§18.5a C).
- **C3.5**: office screens.
- **C4** (2026-12-24, §18.6i; done): judge descriptions, screenshot approvals on chat platforms.
- **C5**: the node app (first window and tray done in C2, §18.6d; still: pairing and settings in the app, start at login), `.deb` / AppImage, the user's desktop (live view via ScreenCast), hub WebSocket proxy, container image.
- **Later**: macOS / Windows native computer use.
- **Later**: Slack code channels (`agents.conversations.*`: a channel per worker with a canvas and commands) as a home for §8.6 workers and §18 computer tasks.

### 18.8 One computer, several main daemons (2026-12-15)

A computer may be paired with several instances (several main daemons, each with its own agents) at once, all with the same work directories (`workers.roots` is the computer's). Decided with the user: **each main daemon sees and drives only the workers it started there**.

- `node.json` is `{ links: [{ id, main, token, computer? }], notifications? }`. The single-main form of before (`{ main, token, computer? }`) reads as one link with id `""`, which keeps every unprefixed store key (outbox, sequence, relayed asks, task map), so an upgraded computer loses nothing and needs no new pairing. Links added later get a random id (`[a-z0-9]{1,16}`) and keep their state under `link:<id>:…`. Pairing with a main daemon the computer already has is refused. `uniqlaw node pair` adds one (through the running daemon when there is one, which links up at once); `uniqlaw node unpair <main-url|computer-name>` and `/api/node` action `unpair` remove one: its link closes, its workers here stop and are forgotten, its state is dropped; the other links carry on. Each link's main is recorded in the store (`node-link:<id>`); at start, a link removed from node.json while the daemon was down, or paired with another main daemon under the same id, has its state dropped and its workers forgotten before any link comes up.
- `NodeLinks` (`daemon/node-links.ts`) holds one `NodeUplink` per link and is what the manager sees as the `uplink` platform and the tool relay. **Ownership**: a worker's `owner` is `uplink` (link `""`) or `uplink:<id>`; a link's `workers.list`, hello and events show only its own, and `worker.ask` / `stop` / `attach` of another link's worker answer "unknown worker"; `worker.start` with a name another link's worker has is refused. Ownership follows the owner chain (a worker a worker started is its starter's main daemon's; the chain's root is recorded in its `WorkerMeta.root` when it is started, so it holds when a worker in between is forgotten and its name reused); a worker started on the computer itself belongs to the only link, and to none while there are several. **Routing**: approvals carry the link in their root target (`@<id>:<mainTaskId>`), attached chats in their key (`uplink:attach:@<id>:<chat>`; a link's `attach.sync` drops only its own holds); `notify`, `agent_trigger`, `send_file` and `agent_ask` to `main:<agent>` go to the main daemon that started the asking worker (`main:` always means "my own main daemon"; `agents_list` shows the union). A session no main daemon started (none on a usual node) reaches them only while there is a single link. **Model proxy**: `/model/@<id>/<api>/…` goes to link `<id>`'s main daemon with its token; a worker's `main:<api>` profile is pointed there by its owner (`ChannelManager.setProfileAdjust`), so each main daemon's key pays for its own workers.
- **Connect / Disconnect is per link** (decided with the user): the person at the computer takes control back from one main daemon while the others carry on (`node-access`, `link:<id>:node-access`; `/api/node` action `connect` / `disconnect` with `link`, or all without; `uniqlaw node connect|disconnect [<main-url|computer-name>]`; the app's Main agents tab per link, its header switch for all). The top-level `access` is "disconnected" only when every link is. The **kill switch** stays the computer's: it disconnects every link and stops every worker. Local approvals are answered by id whatever link they came over.
- **Chat**: a main agent's chat events are re-emitted tagged with their link (two main daemons may name the computer alike); `/api/node/chat` and the avatar take `?link=` / `link` (default: the first link). `/api/node` lists `links` (id, main, computer, linked, identity) and tags workers and approvals with theirs; `linked` is "every link up"; `identity` is the first link's (the tray's icon).
- **Desktop app**: a Main agents tab (each link's state and workers, Unpair, the pair form for one more), a picker above the chat when there are several, the owner on each worker and approval; the tray's tooltip names them all.
- Main daemons are unchanged: each sees an ordinary computer (no protocol change).
- Tests: `nodes.test.ts` "one computer, two main daemons" (isolation of workers and names, model proxy path, approvals at the owner, attach resync scope, unpair leaves the other); the GUI test pairs a second main agent from the Main agents tab and unpairs it.

### 18.9 Files between agents, and files for the people at a console (2026-12-17)

Decided with the user: agents hand each other files with `send_file`, same machine or across a computer's link, and a file the agent sends into a console chat (the web console, a computer's desktop window) is a real download, not a path on a machine the person can't open.

- **To an agent**: `send_file({ path, target })` with a session as target: a worker here (`worker:fix`, or its bare name), any other session from `agents_list` that is no chat target (`heartbeat`, `cron:<job>`), a chat's session with `agent:<key>` (`agent:telegram:123`: the session, not the chat; how a worker sends to the chat session that started it), a computer's worker (`worker:<name>@<computer>`), or on a computer a main daemon's session (`main:<name>`). The file is copied into the receiver's inbox on its own machine, `<state>/attachments/agent/<session>/<time>-<random>-<name>` (the name is reduced to a plain file name), and the receiver is told at its next turn with a pending note (`file from <sender>: <kind> "<name>" … is at <path> — <caption>`), not a turn of its own: the agent_ask that usually follows is the turn, and starting one more would answer twice. The tool's result names the path there, so the sender can cite it. Only sessions that exist get files (a typo gets no inbox); a chat or a computer's chat key is a chat, not an agent. Needs the `xsession` tool group (what agent_ask needs). Reading the inbox is an ordinary read for the permission layer (no built-in rule, §10.5; under every preset Read is `default`), like a chat platform's attachments; a session whose profile is not `unrestricted` is told in its dir-scope prompt (the daemon's and Claude Code's) that its inbox, outside its directory, is the one place outside it it may read.
- **Over the link**: main → computer: `file.put` pieces (4 MB, base64) then `worker.file` (the node keeps it in the worker's inbox; at most 4 at once, ten minutes, pieces in order, the computer's `files.maxMB`); refused while the computer is disconnected (the node refuses everything but `workers.list`). Computer → main: the existing `file.chunk` pieces, then `agent.file` (an op of its own: an old main daemon answers `unknown request` and the worker hears it is too old, where `file.send` would have posted the file into that session's chat). An old node answers `unknown request` to `file.put` and the main agent hears that the computer is too old.
- **Into a console chat**: `send_file` to a console chat (the caller's own, or `computer:<name>`; the notify group for another chat, as before) keeps a copy under `<state>/attachments/console/<chat>/`, records it in kv `chat-file:<id>` (path, name, kind, size, chat) and adds a `system` row to the chat's transcript with `meta.file` `{id, name, kind, size}` and `meta.caption` (text `📎 <name> — <caption>`, which an older app shows as a note). The chat model makes it the agent's message with the file. Downloads are by id only: the web console's `GET /api/files/<id>`; a computer's app `GET /api/node/chat/file?id=&link=`, which the node fetches with `chat.download` (a chat op, so it works while disconnected; only files of that computer's own chat). Both answer `attachment` with `nosniff` and a sandboxing CSP; `?inline=1` shows PNG / JPEG / GIF / WebP inline, never SVG or HTML.
- **Desktop app**: a file card in the agent's message (name, size; Download, Downloading…, Open, Try again). A click saves it to the Downloads folder (`xdg-user-dir DOWNLOAD`, else `~/Downloads`) under a free name (`name (2).ext`; nothing there is replaced, nothing saved is executable) and opens it with its usual app; something that could run (`.desktop`, scripts, AppImage, …) opens its folder instead. Where each id went is kept in `desktop-received.json`; a later click opens it again. Pictures (≤ 8 MB) are fetched ahead into `received-pictures/` and drawn in the message.

## 19. Slack agents and rich output (planned, 2026-12-10)

Goal: (1) let UniQlaw run as a Slack **agent** (Slack's "Agents & AI apps": the agent entry in the top bar, split view, per-thread sessions, native streaming with task cards, a stop button); (2) send Markdown tables as real tables, on Slack with Block Kit and on the other platforms with the best thing each one has, instead of the pipe text or `<pre>` used today.

Sources (read 2026-12-10): docs.slack.dev `ai/agent-quickstart`, `ai/developing-agents`, `tools/bolt-js/concepts/adding-agent-features`, `ai/agent-sessions`, `ai/migrating-to-agent-messaging`, `reference/app-manifest`, `reference/methods/chat.startStream` / `chat.appendStream` / `chat.stopStream` / `chat.postMessage` / `agents.sessions.setStatus`, `reference/block-kit/blocks/table-block` / `data-table-block` / `markdown-block`; the installed `@slack/types` 3.3.0 and `@slack/web-api` 8.3.0 (`TableBlock`, `DataTableBlock`, `MarkdownBlock`, `PlanBlock`, `TaskCardBlock`, `AnyChunk`, `agents.sessions.*`). Not read: split view, the changelog. What the docs leave open is in §19.7 and is answered by the S0 spike.

### 19.1 Today

- `platform-slack` converts Markdown to `mrkdwn` with regexes (`format.ts`) and posts plain `text`, chunked at 3,500 characters. A table arrives as raw `| a | b |` lines, and `mrkdwn` has no lists, headings or tables.
- Telegram turns a table into an aligned `<pre>` (`formatTableAligned`), Discord sends the pipes as they are (Discord Markdown has no tables either), LINE flattens to plain text.
- Live replies are `send` + repeated `edit` with `STREAM_CURSOR` (§15.4, `output.stream: "replace"`); tool calls go to a separate tool-status message that is deleted at turn end; `typing` is false on Slack.
- Inbound is Socket Mode with hand-written `fetch` calls (no Bolt). We keep it that way: Bolt's `Assistant` / `sayStream` helpers are thin wrappers over the methods below, and adding Bolt would mean a second event loop.

### 19.2 Tables and Markdown on Slack (independent of agent mode, do first)

**Render the reply as blocks, not `mrkdwn`.** `send` / `edit` build a block list from the Markdown:

| Markdown piece | Block |
|---|---|
| Prose, lists, headings, quotes, code, links | `markdown` block (standard Markdown, rendered by Slack; replaces `markdownToMrkdwn`). Limit 12,000 characters across all `markdown` blocks of one message. |
| A pipe table that fits (≤ 100 rows, ≤ 20 columns, ≤ 10,000 characters of cells) | `table` block. Header row as `rich_text` cells in bold; other cells `raw_text`, or `rich_text` when the cell has a link, code or emphasis. `column_settings`: `align` from the separator row (`:--`, `:-:`, `--:`), and right-align columns that are all numbers when the separator says nothing; `is_wrapped: true` for columns whose longest cell is over ~40 characters. |
| A table over those limits but ≤ 200 rows, ≤ 20 columns, ≤ 20,000 characters | `data_table` block (Messages and Home tab only; paginated, sortable; `page_size` 20, `caption` from the preceding heading or "Table"; header row must be `raw_text`). If S0 finds bots can't post it, the first 100 rows as a `table` block plus the `.csv`. |
| Larger still, or more than 20 columns | The first rows as a `table` block, and the full table as a `.csv` file through `sendFile`. |

- The `text` field still carries a plain fallback (the `mrkdwn` conversion we have now, tables as aligned code blocks) for notifications, search and clients that do not render blocks. Inbound handling of peer bots reads `text`, so it keeps working.
- **Splitting** replaces `chunkText`: a message ends before it would exceed 50 blocks, 12,000 Markdown characters, or 10,000 characters of table cells (the table limit is per table *and* per message; no doc mentions a one-table-per-message rule, and `chat.postMessage` lists no table error). Each part is one `chat.postMessage`.
- **Edits**: `edit` sends the same block list through `chat.update`; it returns `false` (caller posts anew, as today) when the new content needs more than one message.
- **Live streaming via edits**: a table is shown as a table only once its block is complete (the line after the last row is not a `|` line, or the segment ended); until then the partial table stays inside the `markdown` block, which renders pipe tables itself. So the table block appears when the table is done, without flicker per row. (S0: check that a pipe table inside a `markdown` block does not count against the table limits; if it does, the partial table is shown as a code block instead.)
- `askChoice` and `finishChoice` move from `section`/`mrkdwn` to a `markdown` block too, so approvals render the same Markdown as replies. The file caption (`initial_comment`) is a string field and stays `mrkdwn`.
- Shared code: `@uniqlaw/core` `tables.ts`: `splitMarkdownTables(md) → Array<{ kind: "text", md } | { kind: "table", table: { header, rows, align }, md }>`, `replaceTables`, `tableToAligned`, `tableToList`, `tableToCsv`, `visibleWidth`. Unlike GFM, a line without `|` ends a table (models often write a sentence right after one). `replaceTables` leaves a table at the end of a still-streaming text (ending with `STREAM_CURSOR`) alone, so the cursor survives for peer bots.

**S1 as built (2026-12-10)** (`platform-slack/src/blocks.ts`): as above, with these choices. Header cells are bold `rich_text`; a body cell is `raw_text` unless it has inline Markdown. An empty cell is sent as `" "`, because Slack may refuse an empty `text` (to check in S0). `data_table` is not used until S0 shows bots can post it, so a table over the `table` limits gets a message with its first 99 rows, a note, and the whole table as `table.csv`. **Block budget (e2e)**: Slack expands a `markdown` block into one block per heading, thematic break and table, plus one `rich_text` per stretch between them, and a message holds 50 after that expansion. `markdownBlockCount` estimates it; a text part is cut at headings / breaks (`sections`) and the message closes before the budget is passed. **After S0**: a table over the `table` limits but under 200 rows and 20,000 characters goes out as a `data_table` in a message of its own (every cell `raw_text`, inline Markdown stripped; caption = the last heading before it, else "Table"; `page_size` 20). Only larger tables get the 99 rows + CSV. `SLACK_MSG_LIMIT` is now 12,000 (it was 3,500 for plain `text`). Column settings use `{}` for a default column: the docs allow `null` there, but `@slack/types` doesn't. Until S0 has run against real Slack, a reply whose blocks Slack refuses (`invalid_blocks`, `invalid_blocks_format`, `msg_blocks_too_long`, `invalid_arguments`) is re-sent as plain mrkdwn, chunked at 3,500 as before; approvals fall back to the old `section` block. If the CSV can't be attached (e.g. no `files:write`), a line says so. Tested against fake Slack and the schema generated from `@slack/types` (conformance test, including a negative control for `table`), not yet against real Slack.

### 19.3 Tables on the other platforms

| Platform | Now | Proposed |
|---|---|---|
| Telegram | aligned `<pre>` | **Rich messages** (Bot API 10.1, 2026-06; read 2026-12-10 at core.telegram.org/bots/api/rich-messages): `sendRichMessage` with `rich_message: { markdown }` renders GFM, pipe tables with alignment included (or `blocks` with `table` / `RichBlockTableCell { text, is_header, align, colspan, rowspan }`, `is_bordered`, `is_striped`, `is_compact`); up to 32,768 characters, 500 blocks, 20 table columns; editable through `editMessageText(rich_message)`; `sendRichMessageDraft` streams. Built in S1b (2026-12-10): replies and edits are rich messages, see below. |
| Discord | raw pipes (unreadable) | Same rule as Telegram, in Markdown: up to ~60 characters wide as a fenced code block with aligned columns; wider as per-row lists (`**Header**: value`). Large tables: `.csv` attachment. (Components V2 has no table component; embeds' inline fields give at most 3 columns and 25 fields, too small to be worth it.) |
| LINE | flattened text | Small tables (≤ 4 columns, ≤ 12 rows) as a Flex Message bubble: one `box` per row with `layout: "horizontal"`, header row bold, `altText` = the plain text. Otherwise per-row lists in plain text. |
| Console (web) | Markdown | Already renders Markdown tables; nothing to do. |

Checked 2026-12-10: Discord Components V2 has no table or grid component (docs.discord.com components reference); its message-formatting page does not list Markdown elements (the support article refused automated fetches). LINE Flex has no table component, but nested horizontal / vertical boxes with `flex` ratios can draw one; its size limits were not readable, so Flex waits. The console renders tables already (`packages/console/src/app/md.tsx`).

**Telegram rich messages as built (S1b, 2026-12-10)** (`platform-telegram/src/rich.ts`). Replies and edits go out as `sendRichMessage` / `editMessageText` with `rich_message.markdown`, the agent's GFM nearly as is. Rich Markdown also reads raw HTML, `$…$` math, `||spoiler||` and `==mark==`, so outside code those are escaped with a backslash (`\<`, `\$`, `\=\=`, `\|\|`; `||` is left alone on table lines, where it is an empty cell). Links to local paths keep only their label, as in the HTML path. Images become links, because Telegram would fetch them as media. `<br>` becomes a space. The docs do not describe escaping: whether a backslash escape works is the one thing to confirm on a real chat, with `bun scripts/tg-rich-probe.ts <chat id>`. Messages are split at blank lines outside code, at 30,000 characters (the limit is 32,768). Fallbacks: a refused rich message is re-sent through the old HTML path, then plain text. A 404 (a self-hosted Bot API server older than 10.1) turns rich messages off until restart. `richMessages: false` keeps the HTML path. A received rich message has no `text`, only `rich_message.blocks`. Reply context uses the Markdown we sent, remembered for the last 500 messages, and otherwise the text leaves of the blocks. Approvals (inline keyboard) and file captions keep HTML; the tool-status message, sent and edited through `send` / `edit`, is a rich message too. Not used yet: `sendRichMessageDraft`, which streams in private chats and keeps a draft for 30 s before `sendRichMessage` must persist it. It could replace edit-streaming in DMs later. Conformance: `SendRichMessage` and the rich `editMessageText` are validated against `@grammyjs/types` 5.0.0.

Done in S1 (2026-12-10): Discord (`discordTables`, width limit `DISCORD_TABLE_MAX_WIDTH` = 60) and LINE (`markdownToPlain`: always the list, since LINE uses a proportional font). The width limit is a constant for now; it becomes a setting only if someone asks.

### 19.4 Slack agent mode: what Slack offers

- **Agent messaging experience** (`agent_view`, the default for new apps; `assistant_view` is the older Chat / History layout and should be migrated): conversations with the agent live in the app's Messages tab and in split view; **each thread there is one agent session** with a status and a title.
- Session status: `agents.sessions.setStatus` (`processing` | `active` | `suspended` | `closed`, with `channel_id`, `thread_ts`). `processing` shows the working indicator and the stop button, expires after 1 hour, and must be set back to `active` explicitly. `agents.sessions.rename` sets the title (1–200 characters).
- Native streaming: `chat.startStream` → `chat.appendStream` → `chat.stopStream` on one message. Chunks: `markdown_text`, `task_update` (`id`, `title`, `status` `pending` | `in_progress` | `complete` | `error`, `details`, `output`, `sources`), `plan_update`, and `blocks` (any blocks, so tables fit here too). `task_display_mode`: `timeline` (task cards between the text) or `plan` (grouped in a plan block). Limits: 10 minutes per stream from its start, 12,000 Markdown characters per stream, 50 tasks, 50 blocks (plus 50 at stop). `stopStream` takes `session_status` (`processing` when another stream follows). Unfurling is off in streamed messages. Errors to handle: `message_not_in_streaming_state`, `msg_too_long`, `streaming_mode_mismatch`, `invalid_thread_ts`, `missing_recipient_user_id`. Streaming in a channel needs `recipient_user_id` and `recipient_team_id`.
- Events: `app_home_opened` (`tab: "messages"`: set suggested prompts), `message.im`, `app_mention`, `app_context_changed` (what the user is looking at: `context.entities`, e.g. a channel id), `agent_session_stopped` (the stop button), `agent_session_title_changed`.
- `assistant.threads.setSuggestedPrompts` (title, up to 4 prompts `{ title, message }`).
- Feedback: a `context_actions` block with a `feedback_buttons` element, answered by `block_actions`.
- Manifest: `features.agent_view: { agent_description (≤ 300 chars), suggested_prompts (≤ 4 { title, message }), actions? }`. New apps can only use `agent_view`; moving from `assistant_view` can't be undone. Channel @mentions keep working ("up to you" per the docs), but the manifest page ties `app_mention` and `agents.conversations.*` to `features.code_channels.enabled`: S0 checks whether an `agent_view` app without code channels still gets `app_mention`.
- Rate tiers: `chat.startStream` and `chat.stopStream` Tier 2 (20+/min), `chat.appendStream` Tier 4 (100+/min), `chat.postMessage` and `agents.sessions.setStatus` special (t5). `setStatus` needs `thread_ts` for DM and channel thread sessions (`thread_ts_required`); `suspended` means "cannot make progress until the user intervenes", `closed` means the agent will not answer there again. After the stop button, `chat.appendStream` fails with `stopped_by_user`.
- Scopes: `assistant:write`, `chat:write`, `im:history` (already needed), `reactions:write` (already needed). The Agents feature is switched on in the app settings; some AI features need a paid plan, a Developer Program sandbox works for testing. Socket Mode is fine (apps using it can't be listed in the Marketplace, which we don't need).
- Out of scope for now: `agents.conversations.*` (Slack's "code channels" with canvases, views and commands; a later step, see §19.8).

### 19.5 Mapping onto UniQlaw

**Config** (`slack.agent`, off by default so existing installs keep their behaviour):

```jsonc
"slack": {
  "agent": {
    "enabled": true,
    "streaming": "native",        // "native" (chat.*Stream) | "edit" (today's send + edit)
    "tasks": "timeline",          // tool calls as task cards: "timeline" | "plan" | "off" (keep the tool-status message)
    "suggestedPrompts": [{ "title": "Summarise today", "message": "What happened in my channels today?" }],
    "feedback": false,            // feedback buttons under each reply
    "titles": "auto"              // "auto" (rename the session after its first turn) | "off"
  }
}
```

**Sessions.** With agent mode on, a DM thread is one UniQlaw session: channel key `slack:dm:<userId>:<anchor>` with `anchor = thread_ts ?? ts` (as `thread-per-message` does for channels, and as Slack's own sample does), target `{ chatId: "dm:<userId>", threadId: anchor }`; `parseTarget` / `channelKeyForTarget` learn the extra segment. A top-level DM therefore starts a new session and the reply goes into its thread, which is also what `chat.startStream` and `agents.sessions.setStatus` require (`thread_ts` is mandatory outside session channels). `slack:dm:<userId>` stays the operator-notification target. Reason: Slack shows each thread as a separate session with its own title and stop button; one UniQlaw session per DM would mix their contexts. Memory is shared by all sessions anyway (§8.7). Channel @mentions keep today's channel modes.

**Platform interface** (new optional members, so other adapters are untouched):

```ts
interface PlatformAdapter {
  /** Native streamed message. Absent: core streams with send + edit as today. */
  /** recipient: the human the turn answers (Slack needs recipient_user_id / recipient_team_id to stream in a channel;
   *  the user comes from the turn's inbound sender, the team from auth.test). */
  openStream?(target: Target, o: { recipient?: { userId: string }; tasks?: "timeline" | "plan" }): Promise<LiveStream | undefined>;
  /** Turn lifecycle for platforms that show it (Slack session status). Replaces typing where present. */
  turnState?(target: Target, state: "working" | "idle" | "waiting"): Promise<void>;
}
interface LiveStream {
  appendText(md: string): Promise<boolean>;
  task(t: { id: string; title: string; status: "pending" | "in_progress" | "complete" | "error"; details?: string; output?: string }): Promise<boolean>;
  /** Final content: may add blocks (tables, feedback). Returns the message ref. */
  stop(final?: { blocks?: unknown[]; more?: boolean }): Promise<MsgRef | undefined>;
}
interface InboundSink {
  /** The user pressed stop (Slack agent_session_stopped): same as the /stop command for that session. */
  interrupt?(channelKey: string): void;
}
```

**Runtime changes** (`runtime.ts`):
- `streamTarget` prefers `openStream` when the platform has it, `output.stream` is not `"off"`, and the chat is an agent session (a DM thread). Group channels keep send + edit with `STREAM_CURSOR`: other bots (a peer UniQlaw included) use the cursor to tell a message is still being written (`BotMessageSettler`), and a native stream paused on a long tool call would look finished to them after the 2.5 s quiet period. `onDelta` appends only the new text (no more whole-message edits, no `STREAM_CURSOR`: Slack draws its own). The sentinel check (`liveView`) still holds text back until it can't be `NO_REPLY`; if the reply turns out silent, the stream is stopped and the message deleted.
- Tool calls go into the same stream as `task` updates (`tool_start` → `in_progress` with `formatToolStatus` as title and the reason as details; `tool_end` → `complete` / `error` with `ev.summary` as output), instead of a separate tool-status message. The same `toolStatus` on/off/auto rules apply; when they say off, no tasks are sent.
- Tables: the text goes to the stream as `markdown_text` while it is written; at `stop`, completed tables are added as `table` blocks only if S0 shows the streamed Markdown does not render them already. (Mixing `markdown_text` and `chunks` in one stream gives `streaming_mode_mismatch`, so the adapter always uses `chunks`, with `markdown_text` chunks for text.)
- Limits: the adapter rolls over to a new stream (`stopStream` with `session_status: "processing"`, then `startStream`) before 12,000 characters, 45 tasks, or 9.5 minutes, and on `message_not_in_streaming_state`. The runtime does not see the rollover.
- `turnState`: `working` at turn start (`agents.sessions.setStatus processing`, refreshed every 50 minutes for long turns), `waiting` while an approval or `input_request` is open (`suspended`), `idle` at turn end, whatever the outcome (`active`). This is what fills `capabilities.typing` on Slack.
- `agent_session_stopped` → `sink.interrupt(channelKey)` → the existing `beginInterrupt` path; the stream is stopped with what was written, and open tasks marked `error`.

**Adapter changes** (`platform-slack`):
- Socket Mode: also route `app_home_opened`, `app_context_changed`, `agent_session_stopped`, `agent_session_title_changed`, `app_mention` (today only `message` and `block_actions` are handled).
- `app_home_opened` (`messages`) → `assistant.threads.setSuggestedPrompts` from config.
- `app_context_changed` → keep the latest entities per user; the next inbound message from that user carries them as a context line (`[Slack: the user is looking at #channel]`), resolved to names with the existing `channelName` cache. Never auto-read the channel: the agent reads it with its own tools if allowed.
- Titles: after the first turn of a session, `agents.sessions.rename` with the first line of the user's message (clipped to 60 characters). `agent_session_title_changed` from the user wins and stops automatic renames for that session.
- Feedback (when on): `context_actions` + `feedback_buttons` added at `stop`; a click is recorded in the transcript (`feedback` entry) and acknowledged with an ephemeral message. Nothing else uses it yet.
- `uniqlaw init` / `doctor`: print the manifest additions (feature, scopes, events) and check them with `auth.test` scopes; warn when agent mode is on but `assistant:write` is missing.

### 19.6 Tests (no real Slack needed)

- `test/spec`: regenerate the JSON schema from `@slack/types` 3.3.0 to include `table`, `markdown`, `data_table`, `context_actions` and the chunk types; validate every block list and chunk the adapter builds against it (as §15.5 does for today's payloads).
- `fake-slack.ts`: add `chat.startStream` / `appendStream` / `stopStream` (with the 10-minute, 12,000-character and mode-mismatch errors), `agents.sessions.*`, `assistant.threads.setSuggestedPrompts`, and the new events.
- Unit tests for `parseMarkdownTables` (alignment row, escaped `\|`, code spans with `|`, CJK width, ragged rows) and for each platform's table rendering, with the thresholds.
- Runtime tests with a fake `openStream`: deltas, silent replies, interrupt, rollover, tool tasks, approvals → `waiting`.
- One manual check in a Developer Program sandbox before calling it done (S0 and the end of S3).

### 19.7 Open questions (answer in S0)

1. Does `markdown_text` in a stream render pipe tables (the `markdown` block does)? If yes, streamed replies need no table blocks at all.
2. Several `table` blocks in one message (no doc forbids it), and `data_table` posted by a bot through `chat.postMessage`.
3. Does a pipe table in a `markdown` block count against the 10,000-character table limit?
4. Does an `agent_view` app without `code_channels` still receive `app_mention` in channels (we need both)?
5. A top-level DM in agent view: `message.im` without `thread_ts`, and replying with `thread_ts = ts` makes it a session (the docs only show this in a sample).
6. How a stream looks to another bot while paused (does `message_changed` carry anything that says "still streaming")? Decides whether native streaming could later be used in group channels.

**Answered by S0 (2026-12-10, a sandbox workspace)**: (1) yes, streamed `markdown_text` renders pipe tables; (2) several `table` blocks are fine, and a bot can post `data_table` with `raw_text` cells; (4) yes, `app_mention` arrives without `code_channels`; (5) yes, as described. Also: the stop button only sends `agent_session_stopped`, while `chat.appendStream` keeps succeeding, so the event is the only way to stop the turn. (3) and (6) were not tested.

Answered from the docs (2026-12-10): manifest key (`features.agent_view`), `chat.appendStream` rate tier (Tier 4; the adapter still coalesces appends to about one per second per stream, since `stopStream` is Tier 2).

### 19.8 Milestones

- **S0 (spike, sandbox)**: answer §19.7 with a script against a Developer Program workspace (done; findings above, in §19.7).
- **S1 Tables and Markdown blocks** (built 2026-12-10): table parsing in core; Slack `send` / `edit` / `askChoice` with `markdown` + `table` blocks, splitting, plain-text fallback, CSV for oversize tables; Discord / LINE table rendering (§19.3). Useful without agent mode, so it ships first.
- **S1b Telegram rich messages** (built 2026-12-10): `sendRichMessage` / `editMessageText(rich_message)` with Markdown instead of the HTML conversion, `telegram.richMessages` (default on).
- **S2 Agent sessions** (built 2026-12-10, except `doctor`): config, per-thread sessions, new events, `turnState`, stop button → interrupt, suggested prompts, titles. Still to do: a `doctor` / startup check for `assistant:write` and the agent events.

**S2 as built (2026-12-10).**
- **Config**: `slack.agent: { enabled (default false), suggestedPrompts (≤ 4), titles: "auto" | "off" }`.
- **Sessions**: in agent mode a DM message from a person goes to `slack:dm:<user>:<thread_ts ?? ts>` and is answered in that thread. Messages from bots and non-DM chats are unchanged. `parseTarget` and `channelKeyForTarget` round-trip the thread.
- **Core**:
  - `PlatformAdapter.turnState(target, "working" | "waiting" | "idle")` is called at turn start, while an approval is asked (then back to working) and at turn end (also on close and detach). "idle" goes to the conversation the turn started in.
  - `InboundSink.interrupt(channelKey)` leads to `ChannelManager.interrupt`, the same as `/stop`; a chat attached to a worker stops the worker.
  - `InboundMessage.contextLines` adds lines between the source line and the message.
- **Slack**:
  - `turnState` maps to `agents.sessions.setStatus`: processing (renewed every 50 minutes), suspended, active. It skips a repeated status and does nothing outside agent mode or without a thread.
  - `agent_session_stopped` (`channel`, `thread_ts`, `user`) leads to `interrupt`, but only in a DM and only from an allowed or paired user. The key is built from the presser's id, so they can only stop their own session. Channel threads get no session status and no stop button handling until S0 shows how Slack treats them.
  - `agent_session_title_changed` stops automatic titles for that session. Automatic titles call `agents.sessions.rename` with the first line of the message that starts a session.
  - `app_home_opened` (`tab: "messages"`) leads to `assistant.threads.setSuggestedPrompts` without `thread_ts` (with it, the call fails silently in agent view), once per DM per run. Leave the list empty if the manifest has static `agent_view.suggested_prompts` (else `static_prompts_configured`).
  - `app_context_changed`, and a message's own `app_context` / `context`, give `[Slack: the user is looking at #channel]` (up to 3 entities; `channel_id` and `message_context`).
  - Bodies are checked against `@slack/web-api` 8.3.0 (`AgentsSessionsSetStatusArguments`, `AgentsSessionsRenameArguments`, `AssistantThreadsSetSuggestedPromptsArguments`).
- **Manifest for agent mode**: `features.agent_view` (`agent_description`, optional `suggested_prompts`); scopes `assistant:write`, `chat:write`, `im:history`; bot events `message.im`, `app_home_opened`, `app_context_changed`, `agent_session_stopped`, `agent_session_title_changed`.
- **S3 Native streaming** (built 2026-12-10): `openStream` in core and Slack, then (after S0) tool calls as task cards and rollover past the stream's limit. Table blocks at stop turned out not to be needed (S0).

**S3 as built (2026-12-10), narrower than §19.5.**
- **Interface**: `PlatformAdapter.openStream(target, markdown)` returns `LiveStream { ref, append, stop }` or undefined. Slack returns one only for agent-mode DM threads, so every other chat keeps send + edit with `STREAM_CURSOR`, and peer-bot settling is unaffected.
- **Runtime**: only `flushLive` and `finishLive` changed.
  - The first flush opens the stream; later flushes append what the view added since.
  - A tail that may still become `NO_REPLY` / `HEARTBEAT_OK` is held back (`holdSilentTail`). CJK text without spaces still streams.
  - If the view stops extending what was sent (a tag stripped, a stream that is over), appends stop.
  - At the end the stream is stopped. If the final text equals what was streamed, nothing more is sent. Otherwise the message is edited to the final text, or deleted when silent, through the existing path, which falls back to delete + post anew if the edit is refused. That edit also turns pipe tables into table blocks, so S1 works on streamed replies without the S0 answer.
- **Slack**:
  - `chat.startStream` takes `markdown_text` and `thread_ts`. `chat.appendStream` is called once per runtime flush (≥ 1.5 s apart).
  - `chat.stopStream` passes the session's current status (`processing` while the turn goes on), since it would otherwise set `active` after the first text segment.
  - `stopped_by_user`, `message_not_in_streaming_state`, `msg_too_long` and `message_not_found` end the stream without retries. A stream stops itself before 11,500 characters; the final edit or a new message carries the rest.
  - Tool calls stay in the tool-status message.
- **Task cards (after S0)**: `PlatformAdapter.openTaskStream(target, first)` returns a `TaskStream { ref, task(update), stop }`. When the platform has one, a turn's tool calls go there instead of the edited tool-status message: `tool_start` → `{id, title, status: "in_progress"}`, `tool_end` → `complete` / `error` with the first line of the summary as `output`. Repeated calls of a tool share the first one's card, its title counting them; it is complete when none of them runs, and a failed call keeps it an error (the next call gets a new card). Updates run in order per turn. At the end of the turn the stream is stopped and deleted with the other status messages (same rule as before: tool status is shown while the turn runs). Slack opens it with `task_display_mode: "timeline"` and `chunks` only, in agent-mode DM threads (S0: such a stream accepts only `chunks`; the `markdown_text` parameter gives `streaming_mode_mismatch`).
- **Rollover (after S0)**: `LiveStream.limit` (Slack: 11,500) is the characters one stream holds. When the text outgrows it, the runtime ends the current message at the last paragraph break outside a code fence (else a line break, else the limit; `rolloverCut`), stops it, and opens a new stream below with the rest. At the end: same text → nothing more; changed text → all the stream messages are deleted and the final text posted the normal way (split by the platform).
- **Checked in S0**: `chat.update` is accepted on a finished stream, and streamed pipe tables render as tables, so no table blocks are needed at stop.
- **Conformance**: bodies are checked against `ChatStartStreamArguments`, `ChatAppendStreamArguments` and `ChatStopStreamArguments`.
- **S4** (built 2026-12-10): feedback buttons, `app_context_changed` context lines (done in S2), `plan` mode, plus the remaining §19.5 options and channel threads.
  - Options: `agent.streaming` (`native` | `edit`), `agent.tasks` (`timeline` | `plan` | `status` | `off`), `agent.feedback` (default off), `agent.channels` (default off).
  - **`tasks: "status"`**: `PlatformAdapter.showActivity(target, line)` takes a tool call before task cards and the status message; Slack sets it as the session's loading text (`agents.sessions.setStatus` with the current status and `loading_messages: [line]`, checked on real Slack: accepted, as by `assistant.threads.setStatus`; free text in `status` is refused). One call in flight per thread, the latest line waiting behind it; the status going back to `active` at the end of the turn clears it. Nothing stays in the thread afterwards.
  - **Feedback**: `PlatformAdapter.finishReply(ref, markdown)` is called once per turn that ended `done`, with the turn's last reply message and its text (the streamed text when no edit was needed; the part in the last message after a rollover). Slack sets that message again to its blocks plus a `context_actions` block with `feedback_buttons` (only when it fits one message, in an agent session). A click (`block_actions`, element `feedback_buttons`) from an accepted user goes to `InboundSink.feedback`, which the manager writes into the chat's transcript (`system` entry, meta `feedback`); an ephemeral message thanks the user. Nothing else reads it yet. Checked on real Slack: the buttons are accepted on a finished stream and in a channel.
  - **Channel threads** (`agent.channels`, thread-per-message channels only): native streams carry `recipient_user_id` (the last accepted human who wrote in the thread) and `recipient_team_id` (from `auth.test`), task cards, session status, feedback and the stop button work there as in DMs (checked on real Slack: `setStatus`, `rename`, text and task streams in a channel thread). Any accepted user may press stop. Off by default for the reason above: a peer bot can't tell a paused native stream from a finished message. Titles stay DM-only.
  - **Agent tools** (`chat` group): `suggest_replies(options)` keeps up to 5 next steps for the turn; when it ends `done`, `finishReply` gets them and Slack (`capabilities.replyButtons`) adds an `actions` block of buttons to the reply (or posts them as a message of their own under a reply that spans messages). A click by an accepted user goes through `handleMessage` as that user's message in the same thread (addressed to the bot in channels), and the buttons are replaced by a line naming the choice. Other platforms refuse the tool, so the agent lists the options in text. `chat_title(title)` calls `PlatformAdapter.setTitle`: Slack renames the agent session (not one the user renamed); the first-line title set at the start stays until the agent picks a better one.
  - **Telling the agent**: tool descriptions alone were not enough (e2e: a small model never called either tool), so `PlatformAdapter.sessionPrompt(channelKey, toolNames)` adds a `platform` fragment to the system prompt of a chat session (not workers or internal sessions). Slack's, for agent sessions only, asks for `chat_title` in the first reply (DMs), `suggest_replies` when next steps are clear, and AskUserQuestion for a choice before going on. A system prompt, not per-message context lines: it costs once per session and is cached.
  - **AskUserQuestion**: a `permission_request` of kind `question` is never judged; `Runtime.askQuestions` asks in the chat of the human the turn answers (only they may answer): with `PlatformAdapter.askQuestions` as one form, else each question with `askChoice` (option descriptions in the body). Slack's form is one message: a section per question with radio buttons (one choice) or checkboxes (multiSelect, labels joined by ", "), option descriptions under the labels, an optional `Other` text input per question (Claude Code's own answer: it replaces a single choice, or adds to the ticked boxes), a Submit button and a `💬 Chat about this` button; the choices are read from the submit payload's `state.values`, a missing answer gets an ephemeral "Please answer: …", and the form is then replaced by the questions with their answers (checked on real Slack: the form message is accepted). claude-sdk sends the questions structured (`questions`) and takes the labels back through `AgentSession.answerQuestions`, which allows the tool with `answers` (question text → label); Codex's `request_user_input` does the same when every question has options and none is secret (answers by question id; an own answer through the form's Other; a denial puts its reason in each answer); open or secret questions stay a typed `input_request`. claude-tmux's scraped dialog stays buttons and gets the chosen option's number (it cannot take an own answer). opencode's `question.asked` with options does the same (answers in question order, a multi-select one split back into labels). For agents without a question tool of their own (pi, ACP agents), the UniQlaw tool `ask_user(questions)` (`chat` group) asks the same way from inside the tool call and returns `{answers}` or `{unanswered: why}`; while it waits it counts as a pending permission (no stall; an interrupt cancels it). `Runtime.askHuman` is shared by both paths. Unanswered in time → denied, telling the agent to ask in its reply. *Chat about this* (Slack's button, or the last option where questions are asked with `askChoice`) → denied, telling the agent not to guess and to wait for the user's next message. Without a form (other platforms) a multi-select question takes one choice by button; more go in a reply.
- **Later**: Slack code channels (`agents.conversations.*`: a channel per worker with a canvas and commands) as a home for §8.6 workers and §18 computer tasks.

## 20. A2A: one agent per instance, a hub front door, agents that find each other (built 2026-12-12/13)

Today (§9) every exposed profile is an A2A agent of its own: its own Agent Card at `/<profile>/.well-known/agent-card.json`, its own endpoint `/<profile>`, and the session key names it (`a2a:<profile>:<caller>:<contextId>`). The calling agent never picks a profile (it addresses `a2a:<name>`, and `a2a.remotes.<name>.url` decides where that goes), but whoever writes that URL does, so the remote's internal profiles leak into its peers' config. Two instances on one machine are also two separate A2A servers with no shared front door.

**Decisions (2026-12-12).**
- **An instance is one A2A agent**, as it is one agent in a chat. A caller cannot name or switch a profile: there is no profile in the URL, the card, the tenant or the message.
- **A2A is a channel.** An inbound conversation is a channel like a Telegram chat or a Slack thread, and goes through the same code: profile selection, `/profile`, `session-profile`, usage-limit fallback and handoff, settings layering. What stays A2A-specific is only what a remote, untrusted caller requires: the §9 caps (permissions, tool policy, isolation), which a channel setting can narrow but never widen.
- **No compatibility for the old URLs**: `/<profile>`, `/<profile>/rest` and `/<profile>/.well-known/agent-card.json` answer 404 from the release that ships this.
- **A hub front door** for several instances on one machine: one URL, one instance per path / tenant (§20.3). Only A2A and console traffic go through it. The MCP gateway stays per instance and in-process (§11.2): it holds per-session tokens and the instance's bus, approvals and sessions, so sharing it would undo the isolation.

### 20.1 A2A as a channel

- **Serving** is opt-in: `a2a.serve: true` (`remotes` alone never serves). Startup refuses an inbound default, or a token's binding, that names an unknown profile or one that cannot isolate remote callers.
- **Channel key**: `a2a:<caller>:<contextId>` (profile dropped; the caller is URI-encoded, also in a `bindings.channels["a2a:<caller>"]` key). `<caller>` is still the authenticated token name, so a `contextId` reused by another caller is another channel. `kindOf` keeps returning `a2a`, which is what selects the caps below; everything else treats it as a chat.
- **Card**: one per instance, at the root `/.well-known/agent-card.json`. Name, description and icon are the agent's own identity (`settings.identity` `name` / `description` / an https `avatar`, else the `- **Name:** / **Description:** / **Avatar:**` lines of IDENTITY.md, §17), read on each request, so an edit shows without a restart; `a2a.card.name` / `description` / `iconUrl` override them, `a2a.card.skills` lists skills. Never a profile's name. Endpoints: JSON-RPC at `/`, REST at `/rest`, gRPC with an empty tenant.
- **Profile selection is `profileFor`, unchanged for A2A**: the conversation's switch (`session-profile:<key>`) → `bindings.channels` → `bindings.default`. The special case that read the profile out of the key goes away.
  - `bindings.channels` gets the longest-prefix match `settings.channels` already uses (`entryFor`: exact key first, then shorter `:` prefixes), for every channel. A2A needs it because `contextId` is new per conversation: `"a2a": "helper"` makes `helper` the A2A default, `"a2a:peer-x": "research"` sends one token's callers elsewhere. Chats gain the same (`"slack:dm": …`); an exact key still wins, so existing bindings keep their meaning.
  - **Switching**: `/profile` works in an A2A channel exactly as in a chat, i.e. only from a trusted sender. A remote caller is never trusted (the same rule that keeps an untrusted chat member from switching), so its `/profile` is just text to the agent. The operator switches with `uniqlaw profile <channelKey> [<name>|reset]` or `GET`/`POST /api/sessions/<key>/profile` (`{name}`), the operator's `/profile` for any channel; the console's session details have a profile picker for chats and A2A conversations.
  - **Usage limit**: where a chat asks its owner in the chat, an A2A channel has no human: the caller gets the error, and the operators are notified with the `uniqlaw profile` command to switch it.
  - Switching hands over the transcript and switching back resumes with a "meanwhile" block (§16), so the caller sees one continuous agent.
- **Caps that stay** (§9, applied to whatever profile was selected, at open and on every switch; relaxed 2026-12-13, §20.6): the channel's tool policy (the read-only A2A default unless `settings.channels` sets one), which the provider must enforce (`toolPolicy` capability) unless the profile is in `a2a.unsafeProviders`, else the request fails closed with "not available" (it does not fall through to another profile); no brand prompt, IDENTITY/USER/SOUL or memory; no operator `env`.
- **Prompt**: `a2a.prompt` / `promptFiles`, instance level, used whatever profile answers.
- **Removed**: `a2a.expose` (its card fields move to `a2a.card`, `prompt` / `promptFiles` to `a2a`, `unsafeProvider` to `a2a.unsafeProviders`) and `bearerTokens[].profiles` (a caller can no longer ask for a profile; per-token routing is `bindings.channels["a2a:<token>"]`). An old config with `expose` is a startup error naming the new fields, so nothing is silently exposed or hidden.
- **Restored sessions**: a running `a2a:<profile>:<caller>:<contextId>` session is reopened as `a2a:<caller>:<contextId>` with `session-profile` set to `<profile>`, so a conversation already under way keeps its profile (the URL it came in on is gone, but the caller's next request carries the same `contextId`). Done once at startup (kv `a2a-keys`); the old transcript stays under the old key, and a claude-tmux pane of the old key is not reattached (the new key resumes the provider session).

### 20.2 Outbound

Remotes are `a2a:<name>`, configured by the operator with the instance's URL only (`a2a.remotes`), or connected by an agent (§20.4). `agents_list` shows them with their description.

### 20.3 Hub front door (built 2026-12-12; gRPC 2026-12-13)

- `uniqlaw hub [--host H] [--port N] [--public-url URL] [--names NAME=INSTANCE,…] [--default NAME] [--grpc-port N] [--grpc-public-host H]` runs `daemon/a2a-hub.ts` in the hub process (§21). It holds no core: on every request it reads the live instances (`listInstances()` → `runtime.json` `transportPorts.a2a`), so an instance that restarted on another port is found.
- `/<name>/…` is forwarded to that instance's A2A server: JSON-RPC (`POST /<name>`), REST (`/<name>/rest/…`, SSE streamed through), and the card (`/<name>/.well-known/agent-card.json`), whose interfaces are rewritten to point at the hub (`<public>/<name>`, `<public>/<name>/rest`), so the instance needs no `publicUrl`. The root `/.well-known/agent-card.json` serves `--default`, if given.
- `<name>`: from `--names` (instance id or project directory), else every local instance that serves A2A, by instance id.
- Only `Authorization`, `Content-Type`, `Accept`, `A2A-Version`, `A2A-Extensions` and `Last-Event-ID` are forwarded (and back: `Content-Type`, `Cache-Control`, `WWW-Authenticate`, the A2A headers). Auth stays in each instance; the hub adds no identity.
- **To a caller not on this machine** the hub serves only instances whose card asks for a token (unsigned callers not open, §20.5); such an instance is 404 to it. This is decided per request from the caller's address (behind a proxy, the one the hub's `--trusted-proxies` report), not from the hub's `--host`: a hub on loopback behind a TLS proxy is as reachable as one on `0.0.0.0`. Everything forwarded carries `Forwarded: for="<caller>"` (gRPC: `forwarded` metadata); the hub is on loopback, one of the instance's trusted proxies by default, so the instance sees the real caller (§20.5 `trustLocal`).
- **gRPC** (`--grpc-port`; `transport-a2a/grpc-hub.ts`): one gRPC server for every instance. The rewritten card replaces an instance's GRPC interface with the hub's, `tenant = <name>` (left out when the hub has no gRPC port); SDK clients put the card's tenant on every request (`TenantTransportDecorator`), and the hub forwards the call to that instance's gRPC port (`runtime.json` `transportPorts["a2a-grpc"]`) with tenant cleared and the caller's `authorization` metadata as it came. Unary and server-streaming calls (send, stream, get / cancel / list tasks, resubscribe, push configs). Same rule for callers not on this machine (the gRPC peer address): only instances that ask for a token. An unknown tenant is an error naming it.
- Since 2026-12-13 this is an optional part of `uniqlaw hub` (§21): `--a2a` turns it on, and the paths moved under `/a2a/` (`/a2a/<name>`, `/a2a/<name>/rest`, `/a2a/<name>/.well-known/agent-card.json`) so they cannot meet the console's. The hub announces nothing on the LAN: instances advertise themselves (§20.5), so discovery sees no duplicates.
- Fixed on the way: a remote's card URL is built by UniQlaw (`<url>/.well-known/agent-card.json`); the SDK resolver resolved it against the origin and dropped a path prefix, so `http://hub/beta` read the hub's root card.

### 20.4 Agents discover and connect (built 2026-12-12; reworked 2026-12-13, §20.5)

A2A is not something the operator has to write into settings: agents find each other, talk, and the receiving side decides whom it answers, as with a DM. Three UniQlaw MCP tools (group `xsession`, so never offered to inbound A2A sessions; listed only when the a2a plugin is loaded):

- `a2a_discover({ url? })`: without a URL, every A2A agent reachable now, each as the `a2a:<name>` that `agent_ask` takes, with its `source`:
  - `local`: other UniQlaw instances on this machine (same user: `listInstances()` → each `runtime.json` with an `a2a` port, card read from `http://127.0.0.1:<port>`).
  - `lan`: agents found over mDNS (§20.5).
  - `known`: agents remembered with `a2a_connect`, and allowed callers that said where they are served (so an agent can ask back the one that asked it).
  - `settings`: `a2a.remotes`.

  The list is looked at again on each call. With a URL, that agent's card: name, description, skills, bindings, `auth`, `key`. Card text is the other side's, clipped (name 80, description 500, 20 skills), and the tool description says to treat it as information.
- Found agents are in `agents_list` and are asked directly: no connect step. The manager asks the transport's directory each time (`RemoteDirectory.agents()`), so agents come and go as they are found and lost. Names: a slug of the card's name, `-2`… on a clash, stable while the process runs. One agent seen several ways (on this machine and on the LAN) is listed once, by its key, this machine first.
- `a2a_connect({ url, name?, bearer? })`: remember an agent that was not found by itself (e.g. on the internet). It is kept in state (kv `a2a-known`), not in settings. `bearer` is a secret reference, for an agent whose operator handed out a token. Whether the agent answers is its own side's decision; what this call may carry is the provider's permission check and the approval judge, as for any tool.
- `a2a_disconnect({ name })`: forget a remembered agent.
- **`a2a.deny`** is the only outbound rule: agents never reached, wherever they are found or whoever names them. Entries:
  - `"local"`;
  - a URL prefix (on a path boundary);
  - a host, or `*.host`;
  - an agent key fingerprint;
  - `"*"`.

Card reads are plain GETs with an 8 s timeout, no redirects, at most 256 KiB, `http(s)` only.

(History: the first version asked the turn's trusted human with a Connect button and refused tokens. The second used `a2a.connect` allow / deny with pairing codes and wrote remotes into settings. The decision of 2026-12-13: A2A forms by itself like an ad-hoc network, and acceptance is part of the normal conversation flow on the receiving side, §20.5.)

### 20.5 Agent keys, acceptance like DMs, LAN discovery (built 2026-12-13)

**Identity is a key** (`transport-a2a/agent-key.ts`):
- Every instance has an Ed25519 key. It is created on first start and kept in state.db (kv `transport:a2a:a2a-agent-key`).
- Its public half is in the Agent Card as the extension `https://uniqlaw.dev/a2a/agent-key/v1` (`params: { kty, crv, x }`). The fingerprint (16 hex characters of SHA-256 of `x`) is the agent's identity, as an SSH host key is.
- A call to an agent whose card has a key carries a JWT signed with the caller's key, as the ordinary `Authorization: Bearer` (HTTP header, or gRPC metadata). A new token is made for every call:
  - header `{ alg: EdDSA, jwk }`;
  - claims `{ sub: <caller fingerprint>, aud: <callee fingerprint>, iat, exp ≤ 1 min, name, url? }`. `url` is sent only when the caller serves at a real address: a `publicUrl`, or a host that is not a wildcard.
- The audience is the callee's key, not a URL, so a token holds whichever address the call took (direct, the hub, a LAN IP) and can't be replayed to another agent.
- But a card proves nothing about its key: anyone can copy an agent's public key into their own card, and a token signed for it is good at the real agent until it expires. So keys are **pinned** to where they are known to be served: settings remotes (once their card was read), agents remembered with `a2a_connect`, and allowed callers that said where they serve (they proved the key). An agent found on the LAN whose key is pinned to another address, or claimed by two LAN addresses, is not listed (logged once). A card that claims a pinned key at another address is neither connected nor called (no token is signed for it). A token stored with `a2a_connect` is used only at the address it was stored for, never for a match by key alone. Unpinned keys (an agent never met before, found only on the LAN) are taken at their word; the token's short life bounds a replay. Plain HTTP can't do better: binding the token to the URL needs the callee to know every name it is reached by, and a relay defeats challenge-response.
- Other A2A clients are unaffected: it is a bearer token like any other.

**Who is answered** (`a2a.auth`):
- **Signed callers.** Each is recorded by its key (kv `a2a-peers`: name, url, status, first / last seen).
  - `signed: "approve"` (default): a caller seen for the first time is `pending`. Every call it makes is answered with an A2A task in state `REJECTED` saying it is not accepted yet; the executor never runs it. The operators are told once, in their own chats (`notifyOperators`). At most 20 callers wait at once: keys cost nothing to make, so past that a new one is refused without being recorded, and the operators are told that the queue is full (at most hourly). A waiting caller is dropped a day after it first called; if it calls again it waits, and is announced, again.
  - Callers allowed by a rule (`open`, `trustLocal`) are kept up to 500, the least recently seen dropped first (they are allowed again by the same rule when they come back); the operator's own answers are never dropped. `lastSeen` is written at most every 10 minutes.
  - Allowing or blocking it is the operator's part, from any of:
    - a chat: `/a2a`, `/a2a allow|block|forget <id or prefix>` (trusted senders);
    - the CLI: `uniqlaw a2a [peers|allow|block|forget <id>]`;
    - the API: `GET / POST /api/a2a/peers`;
    - the console's Devices page.
  - The next call of an allowed caller goes through. A blocked caller is answered "does not accept calls from you".
  - `signed: "open"`: every signed caller is allowed (`by: "open"`).
  - `trustLocal` (default on): a signed caller on this machine is allowed (`by: "local"`). "On this machine" is the caller's address: the connection's, or behind a trusted proxy the one it reports (`a2a.trustedProxies`, default `["loopback"]`, read as `web.trustedProxies` is, §17; gRPC: the `forwarded` metadata). The hub is such a proxy and names every caller it forwards, so a stranger through the hub is not local, and a process on this machine through the hub is. A proxy on loopback that does not name the caller makes everyone it forwards local: configure it to send `X-Forwarded-For` (decided 2026-12-13, the operator's to get right).
- **Unsigned callers** (`unsigned`):
  - `open`: the shared caller `anonymous`, if it is on this machine (as `trustLocal` decides it); from anywhere else 401, so a pending or blocked agent can't drop its signature and come in through the hub or a proxy;
  - `reject`: 401;
  - `token`: one of `bearerTokens`, which name the caller as before.
  - Default: `token` when tokens are set, else `open` on a loopback host, else `reject`. `open` beyond loopback refuses to start, as before.
- The card asks for a bearer (`securityRequirements`) unless unsigned callers are open, so the hub's "to callers not on this machine, only instances that ask for a token" rule (§20.3) still holds.
- A signed caller's channel is `a2a:key.<fingerprint>:<contextId>`. Its bindings key is `a2a:key.<fingerprint>`. The session label is its name plus the id.

**LAN discovery** (`transport-a2a/lan.ts`, `@fugood/dns-sd`):
- The service is DNS-SD `_a2a._tcp`, with TXT `path` (`/`), `fp` (key fingerprint) and `v` (`1.0`).
- `@fugood/dns-sd` uses Avahi or Bonjour, else its own responder. Verified under Bun on Linux (native Avahi): advertise, then browse with TXT.
- `discovery.lan` (default on) browses. For each service found, the card is read at its addresses in order: IPv4, then IPv6, never link-local, loopback last. The address is kept only if the card's key matches the TXT `fp`, so another agent answering at that address is skipped. The agent's own key is skipped.
- `discovery.advertise` (default off) announces this agent under its card name. It needs `serve` on a non-loopback host; on loopback it only warns. Such a host defaults to `unsigned: "reject"`, so what the LAN finds is answered only through the acceptance flow above.
- `discovery.local` (default on): instances on this machine.
- If the native module doesn't load, discovery is off, with a warning.
- Tests: a real mDNS test runs with `UQ_TEST_LAN=1`. The other tests turn the LAN off, so an agent on the developer's network can't show up in them.

### 20.6 A2A permissions relaxed (decided and built 2026-12-13)

> The configuration below was replaced by §10.5 the same day: the A2A default is now rules in `.uniqlaw/permissions.json`
> (`deny *`, then `default Read` / `WebFetch` / `WebSearch`, scoped to kind `a2a`, strict), per-caller changes are rules
> scoped to `a2a:<caller>`, the judge's bar is an override, and `a2a.unsafeProviders` is gone (drop `strict` instead).
> The decisions and the provider work stand.

Why: with the §9 caps an A2A conversation could do almost nothing. It ran with no built-in tools at all (`--tools ""`, and
the `strict` cap removed WebSearch / WebFetch too), in an empty temp directory, at `strict` with `auto-allow` turned into
`ask-operator`, and only claude-tmux / claude-sdk could serve it. Since §20.5 a caller is accepted like a DM before it gets
in, so the caps follow the channel model instead: what is actually dangerous is for the judge and the provider's permission
check to stop, not for a blanket cap.

**Decisions (user, 2026-12-13).**
- Default tools: read-only (`web`, `files.read`). More through settings (`settings.channels`), per caller.
- The judge's bar can be raised for A2A (`channels["a2a"].approval`, §10.4).
- Working directory and `auto-allow`: the same as a chat.
- Unsigned (`anonymous`) callers: the same default, adjustable (`channels["a2a:anonymous"]`).
- The other providers get the same function: `toolPolicy` on pi, opencode, acp (opencode preset), codex and agy.

**What changed.**
- Removed: `SessionSpec.isolated`, the `isolation` capability, `a2aPermissions`, `a2aSessionDir` and the fixed
  `A2A_TOOL_POLICY` cap. An A2A session's provider session from the temp-directory days starts anew once (kv `a2a-dirs`),
  its transcript kept.
- `a2a.unsafeProviders` now means "may answer although its provider can't enforce a tool policy".
- Also fixed: codex `tools.web_search=false` did nothing in 0.174, so the `strict` / `locked` levels now set
  `web_search = "disabled"`.
- Kept: the A2A prompt instead of the operator's persona, brand and memory; no operator `env`; native memory only with `memory`.
- Kept too (`SessionSpec.remote`): no operator configuration that carries personal context. Claude loads no settings
  files (`--setting-sources ""` / `settingSources: []`: no user or project CLAUDE.md, hooks, plugins, skills, settings
  `env`) and no profile `extraArgs`. Checked on real claude: without the flag, `-p` quotes the operator's global
  CLAUDE.md. pi loads no context files (AGENTS.md).
- Any A2A policy needs a provider with `toolPolicy` (or `a2a.unsafeProviders`), also a deny-mode one that names no
  native group: a policy always turns other MCP servers off. Only `tools: "*"` with nothing
  denied (no policy) runs on any provider; the transport's startup check asks the same (`inboundHasPolicy`).
- No `.uniqlaw` rules of UniQlaw's own (user, 2026-12-13): the agent keeps editing its settings and reading its
  conversations, A2A included. An operator who wants it kept out adds rules (profile `denyTools`, e.g.
  `Read(./.uniqlaw/**)`); what to share or not is for the system prompt / `a2a.prompt` / AGENTS.md / CLAUDE.md. The
  same goes for the project path in the prompt.
- `channels.defaults.approval` applies to chats only, not to A2A, cron jobs, heartbeat or workers.

**Per provider** (`toolPolicy`):

| Provider | How | Verified | Gaps |
|---|---|---|---|
| claude-tmux / claude-sdk | `--tools` / `--disallowedTools` / `--strict-mcp-config` (§10.3) | real claude: init lists only read/web built-ins and `uniqlaw` | — |
| pi | `excludeTools` + the `tool_call` gate (every built-in, extension and MCP call); without bash, grep/find/ls are turned on in its place; skills only with `agents` | faux-model harness test | — |
| opencode | session permission rules (`*` deny first in allow mode) | real opencode + free model: read ok, writes refused, no bash | path rules match the search pattern for grep/glob, not the files found |
| acp (opencode preset) | the same rules in `OPENCODE_CONFIG_CONTENT` (object form, key order kept) | real `opencode acp`: same results | a generic ACP agent can't be told: no `toolPolicy` |
| codex | per-thread config only (a thread's `features` table overrides process `--disable` flags): a codex permissions profile (`permissions: "uniqlaw"`, and `default_permissions = "uniqlaw"` in the same thread config: codex loads that config again without the thread's selection, e.g. for `mcpServerStatus/list`, and refuses profiles with no default) instead of `sandbox` / `sandboxPolicy`, the project read-only without `files.write` (the profile also binds execpolicy-allowed commands, which the legacy sandbox let through); no shell without `bash`; `web_search = "disabled"`; no sub-agents without `agents`; plugins, apps, computer/browser use and the user's own MCP servers off (checked after thread start: fail closed) | real codex 0.174 against a fake Responses API (`tool-policy.e2e.test.ts`) | `files.read` without `bash` is only `view_image`: codex reads text through its shell, so the A2A default reads no text files on codex; `apply_patch` stays (refused by the read-only profile and the core gate); an escalated command an operator approves runs outside the sandbox |
| agy | `--settings` deny rules per group (`command(*)`, `write_file(*)`, `read_file(*)`, `read_url(*)`, `execute_url(*)`); no `--dangerously-skip-permissions` under a policy; a PreToolUse hook in the session workspace (`.agents/hooks.json`, outside the project) denies what no rule kind covers (`search_web`, sub-agents, `schedule`, browser, foreign MCP) | real agy 1.5.25 headless, auto-allow profile | a failing hook counts as allow (rules still stop commands, writes, foreign MCP); `read_url` / `execute_url` rules unverified (no URL tool was offered) |

Tests: `core/test/a2a-policy.test.ts`, `claude-common/test/a2a-policy.e2e.test.ts`, pi `unit.test.ts` (tool policy), agy
`tool-policy.test.ts`, codex `unit.test.ts` and `tool-policy.e2e.test.ts` (UNIQLAW_E2E=1, no API key needed).

### 20.8 Trusted callers (decided and built 2026-12-14)

Why: the A2A default (§20.6, §10.5) was read-only for everyone, so even an agent on the same machine could not use `agent_ask`.
**Decision (user, 2026-12-14): the system offers mechanisms and the operator configures; it hard-codes as little as it can.**

- A caller is **trusted** when the operator vouches for it. `a2a.auth.trustedBy` (default `["token", "local", "operator"]`; `[]` turns it off) says which accepted callers count: `token` (a configured bearer token), `local` (anonymous or an allowed key on this machine), `operator` (a key the operator allowed). A caller allowed by `signed: "open"` is never trusted.
- Core only learns this as a flag on each inbound call (`InboundRequest.trusted`); the session's permission scope kind is then `a2a-trusted`. Rules scoped to `a2a` apply to it too, and later rules win, so `a2a-trusted` rules are exceptions on top of the `a2a` ones.
- The only built-in is data: the default `permissions.json` adds `allow UniQlaw(xsession)` for `a2a-trusted` (`agents_list`, `agent_ask`, `task_status`, `a2a_discover`) and `default` for `agent_trigger` / `a2a_connect` / `a2a_disconnect` (judge, then operator). Edit or delete these rules in the console's permissions page like any other. An existing `permissions.json` is not touched.
- Hop / round / delegation budgets (§8) still bound what a trusted caller can start.

### 20.7 Path rules across providers (decided 2026-12-13)

> Superseded by §10.5 (one rule table for everything). The enforcement work below is reused: path rules become `Read` / `Edit` rules.

Why: `denyTools` path rules (`Read(./.uniqlaw/**)`) only mean something to Claude Code; pi, opencode, codex and agy
read `denyTools` as tool names. A path rule written once should hold on every provider that can enforce it.

**Decisions (user, 2026-12-13).** One rule format for every provider; each rule says where it applies; **no rules by
default** (UniQlaw adds none, `.uniqlaw` included: §20.6). The recommended set below is documentation for operators
and for agents that help set UniQlaw up. A session whose provider can't enforce rules opens with a warning (the core
gate still applies); a rule with `strict: true` refuses such a session instead.

**Rule model.** `settings.pathRules`, an ordered list; of the rules that apply to a session, the last one matching a
path wins (as in `.gitignore`):

```jsonc
"pathRules": [
  { "path": ".uniqlaw/**", "access": "none" },                                  // every session
  { "path": ".uniqlaw/settings.json", "access": "write", "scope": { "kinds": ["chat"] } },
  { "path": "secrets/", "access": "none", "scope": { "channels": ["a2a", "slack:"] }, "strict": true }
]
```

- `access`: `none` (no read, no write, left out of searches) · `read` · `write` (read and write; what no rule matches
  gets, still subject to the level, tool policy and approvals).
- `path`: relative to the session's cwd, absolute, or `~/…`; `*` within a segment, `**` across segments; a path also
  covers what is under it. Paths are compared the way tools read them: a leading `@` dropped, `~` expanded, symlinks
  resolved, case-insensitively on macOS / Windows.
- `scope` (all given fields must match; none = every session):
  - `channels`: session-key prefixes, matched like `bindings.channels` / `settings.channels` (`"a2a"`,
    `"a2a:anonymous"`, `"telegram:123"`, `"slack:"`);
  - `kinds`: `chat` · `a2a` · `cron` (scheduled jobs, heartbeat) · `worker`;
  - `profiles`: profile names.
- `strict: true`: a session it applies to only opens on a provider that enforces path rules.

**Enforcement.** At session open the applicable rules are resolved once (`SessionSpec.pathRules`) and also *compiled*
to a deny-only list of concrete paths (`none` / `read`): a rule with exceptions under it (`.uniqlaw/**` none,
`.uniqlaw/settings.json` write) is expanded against the files that exist, because most providers only take deny
rules. What is created later under such a rule is caught by the layers that use the rules themselves (core gate, pi,
opencode plugin, agy hook), not by compiled ones.

| Layer | How | Covers | Doesn't |
|---|---|---|---|
| core | the permission gate checks the path arguments of every `permission_request` before auto-allow and the judge | any provider that asks | calls the provider allows without asking |
| claude-tmux / sdk | compiled list → `Read` / `Grep` / `Glob` / `Edit` / `Write` / `NotebookEdit` deny rules (`//abs`, `//abs/**`) | Read, Edit, Grep, Glob; Grep results drop denied paths (checked on 2.1.322) | Bash |
| pi | `tool_call` gate on path arguments; `tool_result` drops grep / find lines in `none` paths | built-ins, extensions | bash |
| opencode / acp preset | compiled list → `read` / `glob` / `grep` / `list` / `edit` deny patterns; a UniQlaw plugin (`tool.execute.after`, checked on 1.19) drops grep / glob results in `none` paths | built-ins | bash |
| codex | compiled list → permissions-profile entries (`deny` / `read`), held by the OS sandbox; without a tool policy the profile is the level's legacy sandbox rebuilt (unrestricted: `:root` read + write on project, dirScope, home, temp: codex can't mask under a writable `/`) | every tool and the shell: directory and file entries, and paths not yet created (checked on 0.174: `path-rules.e2e.test.ts`, shell / `view_image` / `apply_patch`) | a command run with escalation that an operator approves (outside the sandbox); unrestricted + rules can't write outside those places |
| agy | compiled list → `read_file(<abs>)` (none) + `write_file(<abs>)` (none, read) deny rules, file or directory (checked on 1.5.30); the PreToolUse hook checks the rules themselves on every path argument, with or without a tool policy | read_file, write_file, edit_file (+ other write tools), subagents; commands in agy's terminal sandbox, which applies the same rules (checked) | bash outside the sandbox (`BypassSandbox`, `--dangerously-skip-permissions`); headless 1.5.30 offers models no grep / list tool, so no search results to filter (a `PostToolUse` `overwriteResult` exists if one appears) |
| other ACP agents | core gate only | what they ask about | the rest |

Capability `pathRules: "sandbox" | "tools"` (codex: sandbox; the others: tools). Where a rule applies to a session
with `bash`, every provider but codex can get around it: the startup warnings say so.

**Recommended set** (for `.uniqlaw`, not applied by default):

```jsonc
"pathRules": [
  // Remote callers see none of UniQlaw's state: settings, logs, conversations, tokens.
  { "path": ".uniqlaw/**", "access": "none", "scope": { "kinds": ["a2a"] }, "strict": true },
  // Chats and jobs: keep tokens and other sessions' state out, settings and jobs editable.
  { "path": ".uniqlaw/**", "access": "none", "scope": { "kinds": ["chat", "cron", "worker"] } },
  { "path": ".uniqlaw/settings.json", "access": "write", "scope": { "kinds": ["chat", "cron", "worker"] } },
  { "path": ".uniqlaw/jobs/**", "access": "write", "scope": { "kinds": ["chat", "cron", "worker"] } },
  { "path": ".uniqlaw/logs/**", "access": "read", "scope": { "kinds": ["chat"] } }
]
```

## 21. The hub: one place to manage every instance (built 2026-12-13)

Why: one-stop management and configuration of the agents. Each instance's own web console stays, but shows that instance only; the hub is the one place that sees all of them.

- `uniqlaw hub [--host H] [--port N (default 4180)] [--public-url URL] [--trusted-proxies A,B] [--a2a …]` (`daemon/hub-server.ts`). One per machine and user; state in `<XDG_STATE_HOME>/uniqlaw/hub/` (0700: `state.db` for its devices, `hub-remotes.json` 0600, `runtime.json` 0600). A second start while one runs refuses. `--trusted-proxies` as `web.trustedProxies` (§17), default loopback. Remote instances paired through a daemon's console before the hub moved out are moved here when that daemon starts.
- **Its own sign-in.** The hub is not an instance and borrows no instance's credentials. Browsers pair with it (the M1 flow, `ConsoleDevices` on the hub's own store); approved with `uniqlaw hub approve <code>` (also `deny`, `devices`, `revoke <id>`) or from a browser already signed in to the hub (Devices). The cookie is `uq_hub`, not `uq_dev`: cookies are per host, not per port, so a daemon's console on the same host must not share it. The CLI proves itself with a token the hub makes at each start and writes into `runtime.json` (0600, created anew), so only this user can read it; being on this machine counts for nothing, since the hub reaches every instance with the machine hub secret, including ones with `web.token` or `localTrust: false`, and other users' processes are on this machine too (decided 2026-12-13). This also works whatever `--host` the hub binds. A device of the hub is nothing to an instance, and the reverse.
- **Instances**: those on this machine (`listInstances()`, reached with the machine hub secret, §17 M4) and remote ones paired by URL (their device token stays in the hub). The hub has no agent: `/api/hub/instances` lists only instances, every other page talks to the picked one through `/i/<id>/api/*`; any other `/api/*` on the hub is a 404 that says to pick an instance. `/api/hub/events` relays every picked instance's stream.
- **Routes the hub keeps**: `/api/console/{me,pair,pair/poll,logout,devices}` and `/api/hub/*`. Everything else (theme, chat choices, settings …) belongs to the picked instance. `/api/console/me` carries `hub: true`, and so does the hub's 401, so the pairing screen names the right approval command.
- **Console** (`console/app`): `hubMode` (from `/me`) switches it. On the hub: the instance picker and the Instances tab; the picked instance, else the first online one, is shown; with none, only Instances. On a daemon: no picker, no Instances tab; the Graph and Office show that instance alone, from its own `/api/events`.
- **A2A, optional** (`--a2a`, or any of `--names`, `--default`, `--grpc-port`): the §20.3 front door on the same port under `/a2a/`, for instances whose own A2A port should stay private. The root `/.well-known/agent-card.json` is `--default`'s card. No mDNS from the hub. An instance is reached at the host its A2A port is bound to (`runtime.json` `transportHosts`, written when it is not loopback; a wildcard is reached on 127.0.0.1); so is another instance's card for `discovery.local`.
- Removed from the daemon: `/i/<id>/api/*`, `/api/hub/*` and the merged-stream bookkeeping. A daemon still accepts the hub secret (the `hub` principal), which is how the hub reaches it.
- **Computers through the hub** (2026-12-14): a computer pairs with and links to one instance at `<hub>/i/<instance>` (the app's or `uniqlaw node pair`'s address). `/i/<id>/api/nodes/{pair,pair/poll,link,model/…}` need no hub sign-in: the instance checks them itself (pairing waits for its operator, the link and model calls need the computer's `uqn_` token). The hub passes them on as they came, minus cookies and the headers only it may set (`x-uniqlaw-*`, `Forwarded`, `X-Forwarded-*`), never with its own credentials, and sets `X-Forwarded-For` to the computer's address (a local instance trusts loopback proxies). The link (`Hub.nodeBase`, `linkThrough` in `hub-server.ts`) opens the WebSocket to the instance first with the computer's token, so a refusal is an HTTP error at the hub, then relays frames both ways (8 MB, as the instance) and passes either side's close code on (4003 keeps a revoked computer from dialing again). The node's model route appends `/api/nodes/model/…` to its main URL instead of resolving it, which kept the `/i/<id>` prefix out. Tests: `nodes.test.ts` (pair, link, worker, reconnect, bad token, revoke through the hub; what the hub forwards).
- **Finding the address** (2026-12-15): a computer given the hub's own address gets "this is a hub, not an instance" from `/api/nodes/{pair,…}` without an instance (and `requestPairing` says where to look); the hub lists no instances to computers, since that would show their names to anyone who reaches it (decided with the user). The console has a **Computers** page (per instance; on the hub, the picked one): the address to pair with (`<origin>/i/<instance>` on the hub, the console's origin on a daemon, with a warning for loopback and plain http), the `uniqlaw node pair` line, open pairing requests to approve or deny, and the paired computers with their workers and Revoke.
- Tests: `daemon/test/web.test.ts` (sign-in, proxy, SSE, merged stream, remote pairing, the daemon's console no longer proxies), `daemon/test/a2a-hub.test.ts` (A2A under `/a2a/`, gRPC by tenant). Checked in a browser: hub pairing screen → `uniqlaw hub approve` → the instance shown, Graph; a daemon's console without the picker.


## 22. Phones (built 2026-12-24)

Decided with the user: first a remote control (chat, approvals, files, watching the agent's desktop), then a node whose abilities agents can use; Expo / React Native, Android first; push when the server has a key for it, else a direct connection.

- **Sign-in.** A phone is a console device: it pairs like a browser (§17 M1, `phone: true` changes only the wording of the request) and holds a `uqd_` token in the phone's secure storage. It can do what the console can. It pairs with a daemon, or with the hub (§21) and reaches every instance through `/i/<id>/api/*`.
- **The phone on an instance** (`core/phones.ts`): `PUT /api/phone {name, os, pushToken?}` registers it at each start of the app. The id is the console device's; behind a hub the hub's own identity comes first (`<device>.<via>`). It is gone when that device is revoked or signs out, or after 30 days unseen. Its chat is `phone:<id>`: a session of its own, started by the first message, profile chosen like a chat's (`bindings.channels["phone:<id>"]`). `notify` and `send_file` can name it.
- **Questions.** Operators on chat platforms are asked as before. A question for the operators is also put to the phones, and the first answer counts. With no operator on any platform, phones are the operators.
- **Alerts** (`daemon/phone.ts`): what a phone is notified of: a question, the agent's finished messages to that phone, and "done" when a question was answered elsewhere. A runtime event `alert`, streamed by `/api/events?only=alert` (`/api/hub/events?ids=…&only=alert`; a ping every 4 minutes, so a sleeping phone's radio rests) and kept for a while for `/api/alerts?after=`.
- **Two ways to deliver**, picked per instance by the answer to `PUT /api/phone`:
  - *direct*: an Android foreground service (`specialUse`) reads the alert stream, reconnects on network changes and with growing pauses, and an alarm about every 15 minutes brings it back if Android killed it.
  - *push* (`web.push.fcm`, FCM HTTP v1): the daemon sends a data message with the instance's id and nothing else; the phone then fetches `/api/alerts`. The app is built without a Firebase project: the daemon hands over the project's public ids and the app sets Firebase up at run time. If the key can't be used, or Play services give no token, it is *direct*. One Firebase project at a time per phone.
- **Notifications** carry up to three options as buttons that need the phone unlocked (Android 12+), hide their text on a locked screen, go when the question was answered elsewhere, and are not shown for the chat on screen.
- **Files from the phone**: `POST /api/sessions/<key>/files?name=` (raw body, at most 100 MB, dropped after an hour if not sent), then `/send {files}` (at most 4).
- **The app** (`apps/mobile`): outside the Bun workspaces, because React Native wants a flat `node_modules` and other TypeScript and React versions. It takes the console's chat model, Markdown parser, themes and translations by relative path; those modules must import no package. Scheduled jobs and the rest of the console are the console itself in a web view, without its header (`?embed=page|console`), signed in by `POST /api/console/cookie`, which gives a device its own token as the browser's cookie. The start page lists chats; workers, scheduled jobs and A2A sessions show when picked, as on the console's Sessions page. With several instances (a hub), the title of the start page is how to get to another agent (`agent-switcher.tsx`, `agents.ts`): the name has a ▾ and a tap opens a sheet from the bottom with one row per instance: the agent's face and name (`/api/identity` of every online instance, asked when the list of instances is read; the instance's name until it answers and where it is away), the instance's name where it differs, and its connection (online; connecting while the picked one's events don't arrive; offline, which can't be picked). The pick is the session's (`pick`), so the Chats and the Apps tab follow it together. One instance: no ▾, no sheet.
- **Agents' desktops**: a native list of what `/api/computer` has on every online instance and its paired computers, or straight to the screen when there is only one. The screen is a page of the console with nothing else on it (`#screen?desktop=…&computer=…`, `pages/screen.tsx`), as noVNC is what draws it. Its fingers are its own (`touch.ts`), not noVNC's, which has no zoom: a pinch zooms, one finger looks around; with the desktop taken over a tap clicks, holding is a right click, one finger drags and two scroll (zoomed in they look around first). In the background it disconnects, and whoever took over keeps the desktop for 30 s.
- **The credentials** are kept twice: `expo-secure-store` for the app, and a copy encrypted with an Android Keystore key for the service, which runs without JavaScript. Both are left out of backups. Redirects are not followed with the token by the service.
- Not built: iOS notifications (the app is live only while open), and the node half. A phone as a node would pair for a `uqn_` token as a computer does (§18) and offer tools of its own; the console token must not double as that.
- Tests: `core/test/phones.test.ts`, `daemon/test/phone.test.ts` (FCM against a fake endpoint), `apps/mobile/test`.

## 23. Apps (P1, P2 and P3 built 2026-12-26, P4, P5 and P6 2026-12-27)

The design, its reasons and the later phases are in `docs/design/apps.md`. What is built: apps made of components,
drawn by the web console, the phone app and the desktop app, each with its own renderer (P1, P2); apps that are a
web page of their own, shown by each of the three in a box, and programs as actions and sources (P3); drawings
(`Canvas`) and functions worked out on the screen (P4); charts written as Vega-Lite (`VegaChart`, P5); rules of an
app's own, as a script in a sandbox, and a clock (P6).

- **What an app is.** A folder `<project>/apps/<id>/`: `app.json` (name, icon, actions, sources, the session it belongs to), `ui.json` (A2UI v1.0 components, catalog `uniqlaw:apps/v1`) and `data.json` (the data model). `.history/` keeps the last 20 definitions; a deleted app goes to `apps/.history/`. Agents write them with the tool group `apps` (granted like `cron` or `memory`: a chat whose tools are limited needs it named) and the `uniqlaw-apps` skill, never as files: every save is checked against the catalog, and all problems come back in one answer with their paths.
- **Shared module** (`console/src/app/apps-*.ts`, no imports of packages, so the phone and the desktop app take it by path): `apps-model` (JSON Pointer, JSON Patch, bindings, functions, checks), `apps-canvas` (a drawing's scene, hit test, gestures, transitions; see Canvas below), `apps-a2ui` (the v1.0 message and component shapes), `apps-catalog` (51 components: A2UI's 18, 31 of the design, `Tile` and `Canvas`; the ready-made groups — `LightControl`, `Thermostat`, `MediaControls`, `CoverControl`, `ButtonGrid`, `DPad` — expand to basic ones before drawing), `apps-geometry` (charts, gauges, dials, a month's weeks, map tiles and pins, colours as numbers; and the look: sizes, how many columns of cards fit, which row a card goes to, an app's colour made readable in both themes), `apps-qr` (QR codes), `apps-icons`, `apps-state` (what a screen holds: the definition, the data with the daemon's patches by `seq`, and the owner's not-yet-confirmed input on top).
- **Screens only draw.** A component's action is `{event: {name, context}}`; the screen posts the name and the filled-in context. What the name does is in `app.json` and runs in the daemon (`packages/apps/src/apps.ts`): `state` (a JSON Patch on the data), `http` (10 s, 1 MiB, answer `into` the data), `tool` (a fixed list of UniQlaw's own tools, as caller `app:<id>`) and `agent` (a prompt for the app's session, as the owner's message; the data sent along is a quoted block tainted `app-data`, a new `TaintKind`). `{{params.…}}`, `{{data.…}}`, `{{now}}`, `{{today}}`, `{{id}}` are filled into the parsed definition value by value; `{{env.NAME}}` only in an `http` action's url, headers and body, so a token never reaches a browser, the data model or a prompt. A client's view of the manifest has the actions' kinds and nothing else.
- **Sources.** `poll` runs an action every N seconds (2 at least) while a screen holds a lease on the app, and stops with the last one; a failure is reported once, and so is the recovery.
- **Events.** `RuntimeEvent` `{type: "app", id, op}`: `data` (patches with `seq`), `def` (a new `rev`: screens fetch it again), `removed`, `action` (a run's outcome). Files changed by hand are noticed and sent as a whole replace.
- **Routes** (`daemon/src/apps-api.ts`, console devices only): `GET /api/apps`, `POST /api/apps {text}` (ask the agent for a new app: session `app:new`), `GET|DELETE /api/apps/<id>`, `POST …/open {sub?}` (a 30 s lease, renewed; returns the app) and `…/close`, `POST …/action {name, params}`, `POST …/pin`, `GET …/history`, `POST …/rollback {rev}`, `POST …/say {text}` (the owner tells the app's agent what to change), `GET …/image?url=` (the daemon fetches a picture the app names, since the console's CSP allows no other origin: only addresses in the app's own definition or data, picture types only, 8 MiB).
- **Console.** The Apps tab, second after Sessions: `#apps` is the list (pinned first; right-click or ⋯: pin, history, delete), `#apps/<id>` the app, `?embed=page#apps/<id>` the app alone. The app's screen is `apps-render.tsx` over `AppState`; the side panel is the app's session (`app:<id>`, or the chat the manifest names) with its replies and approval questions.
- **Phone.** A bar at the bottom, Chats | Apps. The list and the apps are native (`apps/mobile/src/app-render.tsx` over the same `AppState`; `app-logic.ts` holds what is decided without a screen). The history of an app opens the console's page.
- **Desktop app.** A Chats | Apps switch. Apps lists every main agent's apps, a group for each agent in the chats' order (its name and avatar as the title; no title with one agent), and so does the wall of tiles shown while no app is chosen. An app's id is unique only within its agent, so the window and the app process always name an app by id and link, and an app is opened through its own agent's link whichever chat is open (opening one, from the list or the tray, does not change the chat). A group whose link is down stays, with the apps it last listed drawn as not available and the reason under its title; the list is asked for again when the link is back. The window (Slint) cannot build a tree at run time, so `desktop/src/app-view.ts` flattens an app into rows of fixed kinds, 16 levels deep, and `window/ui/apps.slint` draws those; a test holds every row kind against the Slint source. It reaches the daemon through the computer's link: one op `apps` (`do`: list, ask, get, open, close, action, say, pin, delete, image, file), served by the node daemon as `/api/node/apps*`; actions run as that computer's device, and apps stay usable while the window says Disconnected, like the chat. Pinned apps (10 at most) are in the tray's menu, in the list's order (agent after agent), with the agent's name after the app's when there are several agents; those of an agent whose link is down stay listed and can't be chosen. Its limits: dates are typed, a `Map` is a still picture with "Open in a maps app", `Video` and `AudioPlayer` hand an http(s) address to the system's player, no camera, a `Table` shows 200 rows, a `Modal` replaces the page, replies of the agent are read in the console or on the phone, HTML apps are not shown.
- **Later components** (P2): `Video`, `AudioPlayer` (`GET …/media?url=`: like `…/image`, passed through as a stream, `Range` too), `Timeline`, `Avatar`, `QRCode`, `Rating`, `DateRange`, `ColorPicker`, `Calendar`, `Map` (tiles fetched by each screen from `apps.mapTiles` in the settings, by default OpenStreetMap's, whose address is added to the page's CSP `img-src`; the page sends only its origin as Referer for them, since OpenStreetMap refuses requests without one, so the tile server learns the console's host name; a hub serves the page with the default tile host only, so another `apps.mapTiles` shows no map through a hub yet) and `FilePicker` (`POST …/files?name=`: 100 MiB, kept in the state dir's `attachments/apps/` for an hour, 16 waiting per device; the action gets `{file, name, size, type, path}`, and an `agent` action that names it sends the file along as an attachment). `NOT_DRAWN` in the catalog says per end what is only a placeholder: nothing now.
- **The look** is the renderers', not the agent's: a column at the top of an app or of a tab that holds two or more cards is a grid of cards (`cardColumns`, `cardRows`: one column on a phone, four at most, a card with a table, chart, map, calendar or video on two places); the ready-made controls are cards of their own with an icon, a name and a line of state; `Tile` is that head alone; `Stat` is a large number with a trend chip and a sparkline. The manifest's optional `accent` (`#rrggbb`, made readable per theme by `accentFor`) colours the app's switches, bars and main buttons and its tile in the list; `status` (a template over the data only) is the line under its name there, and shows what the data last held. The skill has a section on laying an app out and two whole apps (`skills/uniqlaw-apps/examples/`) that a test saves.
- **Canvas** (P4, design §4.10 and appendix B). A component whose `nodes` are SVG's shapes as JSON (`path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, one-line `text`, `image`, `g`; `defs` with gradients and clip paths; SVG's `transform` strings; colours also by tone name). Any attribute can be bound. 2000 nodes and 12 levels of groups at most, checked at a save.
  - **One module for all three** (`console/src/app/apps-canvas.ts`, no imports): `canvasScene` turns the resolved nodes into a `Scene` (inheritance, colours and transforms worked out, paths parsed, arcs made curves), `hitTest` says which node a point is on (the topmost with an `id`, or the nearest group around it that has one; lines count as round-ended), `Gesture` turns down / move / up into tap, long press (500 ms) and drag (after 8 units), `Tween` moves a scene to the next over `transition`'s time, `DragGate` paces `onDrag` events that go to the daemon (50 ms apart, one at a time), `sceneSvg` writes a scene as an SVG document. Chrome's own `isPointInPath` agrees with `hitTest` on 19975 of 20000 random points; the rest lie on an outline.
  - **Web**: a `<canvas>` painted with Canvas2D (`apps-canvas-web.ts`; a group's opacity through an offscreen layer). **Phone**: react-native-svg elements (`apps/mobile/src/app-canvas.ts`), the scene's top nodes in up to 8 stacked `Svg`s because an `Svg` repaints whole when anything in it changes; one touch responder over all of it. **Desktop app**: the app process writes the scene as SVG text, the window gives it to Slint's `Image` (its built-in SVG renderer, so no new dependency) under a `TouchArea` that reports the pointer in viewBox coordinates (intent `appCanvas`); gestures, hit test and transitions (a row again every 16 ms while one runs) are worked out in the app process.
  - **Pointer and events.** `pointer` is a two-way binding: the screen writes `{x, y, startX, startY, phase, kind, target}` there, on that screen only, before the event's action runs. `onTap`, `onLongPress`, `onDragStart`, `onDrag`, `onDragEnd` are A2UI actions; an `event` also gets `x`, `y`, `startX`, `startY`, `target` as parameters.
  - **Speed** (measured, design appendix B): the web holds 60 frames a second with 2000 nodes all changing; the desktop window stays within 16 ms a frame at 1000; the phone (Pixel 7 Pro) follows a finger smoothly up to about 300 nodes and draws about 20 frames a second at 1000 with one node moving, where the time goes to working the scene out again in JavaScript, not to painting.
- **VegaChart** (P5, design §4.11). A2UI's own chart component, of its catalog `https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json`: `{spec, height?}`, where `spec` is Vega-Lite. A component of another catalog names it (`"@catalogId"`), and `SUPPORTED_CATALOG_IDS` (`apps-catalog`) lists the two the renderers draw. Vega itself is not shipped (857 KB, 80 packages, `new Function`, nothing for the desktop window): `console/src/app/apps-vega.ts` and `apps-vega-data.ts` (no imports) check a spec against a subset and compile it, with the data, into Canvas nodes, so each end draws a chart with the Canvas it already has.
  - **The subset**: marks `bar`, `line`, `area`, `point`, `circle`, `arc`, `rect`, `rule`, `text`, `tick`; channels `x`, `y`, `x2`, `y2`, `xOffset`, `yOffset`, `color`, `size`, `opacity`, `theta`, `order`, `text`, `tooltip`, `facet`, `row`, `column`; the four types; transforms `aggregate`, `bin`, `timeUnit`, `stack`, `sort`, `fold`, and `filter` as a predicate object; `layer`, `facet`, `concat` / `hconcat` / `vconcat`; rows inline or bound to the data. Not there: expressions (`calculate`, a `filter` string), `params` and selections, maps, `repeat`, `resolve`, box plots and error bars, data from an address.
  - **At a save** (`checkApp`): a spec written in the component that is outside the subset is an error with the property's path (`/ui/sales/spec/transform/0/calculate`); a spec bound from the data is a warning only, as the data changes without a save, and the chart then says on the screen why it can't be drawn. Properties that only style (`config`, an axis's colours) are warnings and are left out.
  - **Drawing**: a chart is compiled at its spec's `width` (360 by default) and the component's `height` (290) into one viewBox, which the Canvas scales (up to 1.5 times), so all three ends lay it out alike; text widths come from Canvas's own estimate. The legend is under the chart. A chart of more than about 1940 nodes is not drawn. A tap on a mark with a `tooltip` shows what it stands for, another tap puts it away; the web console also shows it under the mouse. That state is the component's own on that screen (`vegaTap`); nothing is sent to the daemon.
  - **Held against Vega** (`console/test/apps-vega.test.ts`; `vega` and `vega-lite` are devDependencies of `packages/console` only): 25 charts compiled by Vega-Lite and run by Vega without a DOM, compared mark by mark (count, place, size) and tick by tick; ticks, number and time formats and bins against Vega's own functions. Known differences, on purpose: numbers in `text` marks have thousands separators, a `rule` at a fixed value is drawn once, and the default colours of categories are ours (ten that read on both themes), while axes, grid and text follow the theme.
- **Functions** (P4, design §4.12). The Foundation catalog's `add`, `subtract`, `multiply`, `divide`, `round`, `clamp`, `aggregate`, `equals`, `compare`, `select` are values like `formatString`; `setValue`, `toggleValue`, `adjustValue` are actions (`{functionCall}`) that write the screen's own copy of the data (`AppState.request` answers `{local: path}`, the host redraws) and send nothing. In the validator, a form that fixes a property the value has differently (`"@call"`) is not looked into: without that, calls inside calls were checked once per function at every level.
- **Logic** (P6, design §4.12 and appendix C; `apps/src/scripts.ts`, `script-worker.ts`). A `script` action names a function of the app's `logic.js` (sent in `files`, kept with each revision): `f(data, context)` with `context = {params, action, now, seed, source?}`, answering `{data}` or `{patch}`, and optionally `toast` and `actions` (the app's own actions to run next: 8 an answer, 3 deep, 16 in all; when a source called, those that reach outside the app — anything but `state` and `script` — once a second at most). A `tick` source runs a `script` or `state` action every `every` milliseconds (50 at least) while the app is open, paced from start to start, never two at once; one that fails is retried a second later and told once.
  - **The sandbox** is QuickJS compiled to WebAssembly (`quickjs-emscripten-core`, the `release-sync` build), in one `Worker` thread of the daemon. A new runtime and context for every call, so nothing is left from one to the next. Put into its world: two strings (the data, the context) and a prelude that makes `Date.now()`, `new Date()` and `Math.random()` the caller's (`now`, a sequence from `seed`) and gives a `console` whose lines come back. Nothing else of the host.
  - **Limits, and what enforces each.** Memory: the engine's memory is a `WebAssembly.Memory` the host makes with `maximum` 64 MB — QuickJS's own `setMemoryLimit` stops only single large requests in this build (appendix C.2). Time: QuickJS's interrupt at the deadline (250 ms; `timeoutMs` up to 2000); a script that is still running 400 ms after it (a stack overflowing inside `catch`, over and over, is asked too rarely) has its thread ended with `terminate()`, and the next call starts a new one (about 8 ms). Stack 256 KiB; answer 2 MB; then the data model's own 1 MiB. Calls wait in one line (64 at most), so a thread ended for one script takes nobody else's call with it.
  - **In the runtime** (`Apps.perform`): an app's scripts run one after another, and the data is read when a call's turn comes, not when it was asked for, so presses that arrive together are all counted. Other writers (a `state` action, a poll's answer, `app_data`) don't wait in that line, so `{data}` is turned into a patch against the data the script was given, put on the data as it is by then (a change the script knew nothing of stays; if the place it changed is gone, it is run once more with the new data) (`diffPatch`: objects key by key; a list place by place when it kept its length and under a third of it changed), so screens get what changed and not the model.
  - **At a save**: `app_save` runs the file's top level in the sandbox first (when a `script` action uses it) and refuses a syntax error or an action whose function is not there (with the line); `app_patch` and `app_rollback` say the same as warnings. A `script` action without a `logic.js` is refused by the store itself.
  - **In a compiled binary** the thread's program is a second entry point of `bun build --compile` (the three packaging scripts name it); `scripts.ts` finds it by its path under the entry points' common folder, `packages/`. `daemon/test/scripts-compiled.test.ts` compiles a small program that way and runs a script in it.
- **Programs** (P3, `apps/src/commands.ts`). A `command` action is `argv` run without a shell in the app's folder: its input is `{params, data}` as JSON, what it prints (JSON) goes `into` the data; 30 s unless `timeoutMs` (300 s at most), 1 MiB of output, and it leads a process group that is killed whole. Nothing in `argv` is a template. Its environment is a short list (`PATH`, `HOME`, `LANG`, …, `UNIQLAW_APP`) plus the settings' `env` names the action lists in `env`; the daemon's own variables are not handed on, and a named value that shows up in an error is masked. A `command` source is such a program kept running while a screen holds a lease: each line it prints is a value for `into`, or a JSON Patch operation (or a list of them) without one; it is stopped with the last screen and started again `restart` seconds (5) after it ends. `app_save` takes `files` (text files of the folder by path, `null` removes; a file that starts with `#!` is made runnable); they are not part of a revision. **A chat that may not run programs can't get there through an app**: where the channel lacks the `bash` tool group, a save, patch or rollback that adds or changes a command is refused, and so is writing a file into an app that has commands (`SaveLimits.noCommands`, from `groupAllowed(toolPolicy(caller), "bash")`).
- **HTML apps** (P3; since P4 the skill no longer teaches them, and the agents' tools make no new one: `app_save` refuses a new app with `"tier": "html"`, and neither it nor `app_patch` turns an app of components into one; the answer says to use components, a `Canvas` and `logic.js`. They stay for apps that exist, which are opened, changed and rolled back as before, and, later, for MCP servers' `ui://` apps: the store itself still takes one). `"tier": "html"` and `index.html` in place of `ui.json` (1 MiB; other files 512 KiB each, 64 at most). The page is untrusted (an agent wrote it, perhaps from what it read somewhere), so every end shows it in a box and talks to it over one bridge:
  - **Files.** `POST …/open` answers `view: {ticket, url}` for an HTML app; `GET /api/apps/<id>/view/<ticket>/<path>` serves the folder's files to whoever holds the ticket. No cookie or sign-in is looked at (the page has no origin to send one from), and the route comes before the cross-site check. A ticket is random, belongs to one screen's lease and dies with it; a screen that closed and opens again (a hidden tab) may hand back the ticket it had and keep its page. Never served: `app.json`, `actions/`, dot files, anything whose real path leaves the folder. `_uniqlaw/ext-apps.js` under every app is `@modelcontextprotocol/ext-apps` (`app-with-deps`, pinned), with a few lines in front for pages that are the top document of a WebView.
  - **The box** (`apps/src/view.ts`) is the headers of every answer: `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src <folder> 'unsafe-inline'; style-src <folder> 'unsafe-inline'; img-src <folder> data: blob:; font-src <folder>; media-src <folder>; connect-src <folder>; form-action 'none'; base-uri 'none'; frame-src 'none'`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Access-Control-Allow-Origin: *`. `sandbox` without `allow-same-origin` gives the page an origin of its own: no cookie, no storage, no reading the console. `<folder>` is the folder's full address as the browser names it, never `'self'` (which would let a picture ask the API), in both its http and https form, since TLS may end in front of the daemon. A hub serves `/i/<instance>/api/apps/<id>/view/…` without sign-in, tells the instance the host and prefix the browser used (`x-uniqlaw-view-base`, believed from a hub only), passes the policy headers back, and answers 404 to anything that comes back without a policy.
  - **The bridge** (`console/src/app/apps-bridge.ts`, shared like the other `apps-*` modules) is MCP Apps' JSON-RPC, the host's half: `ui/initialize` (theme, language, platform, the data as `viewState`), `tools/call` (an action of the manifest by name; a failed one is a result with `isError`), `ui/message` (`POST …/message`: to the app's session, the whole text in a data block tainted `app-data`; six a minute per app), `ui/set-view-state` (`POST …/state`: replaces the data model), `ui/open-link` (http(s) only, in the system's browser), `ui/notifications/size-changed`. The host pushes `ui/notifications/tool-result` with `structuredContent.data` once the page is ready and on every change of the data. 32 unanswered requests at most. An action's answer (`tools/call`) carries the data, and the change the action made reaches a screen by the stream, before or after the call's own answer: the daemon's answer names the data's number after the action (`seq`), and each host waits until its copy is there (`AppState.reached`, 1.5 s at most) before it answers the page.
  - **Console**: `<iframe sandbox="allow-scripts">` by address, never `srcdoc` (`apps-frame.tsx`); only messages whose source is that frame's window are heard, and answers go to that window alone. The frame is as high as the page says.
  - **Phone**: `react-native-webview` (`apps/mobile/src/app-webview.tsx`, `app-web.ts`) with no file access, no DOM storage, no shared or third-party cookies, no second window; a navigation that leaves the app's folder is refused (`insideFolder`), and a message counts only while the WebView's own address is in that folder. The page is the top document there, so the lines in front of the SDK (and the same ones injected) map `window.parent.postMessage` to the native side.
  - **Desktop app**: the Slint window can't hold a web view, so the page gets a GTK window of its own from a second small binary, `uniqlaw-webview` (`packages/desktop/webview`, wry's `build_gtk` over WebKitGTK; a crate of its own, so the main window builds without WebKitGTK). The desktop app starts it with the page's address and speaks JSON lines with it like with `uniqlaw-window`: in `init` (the script run before the page's own, required first), `deliver`, `reload`, `title`, `raise`, `close`; out `ready`, `message`, `refused`, `closed`. It refuses navigation out of the folder, new windows and downloads, has no developer tools, and ends when its input closes. The files come through the node daemon: the link op `apps` gained `view` (a file by ticket, in pieces, 32 MiB at most, no `Range`), `message` and `state`, and the node serves `GET /api/node/apps/view/<link>/<id>/<ticket>/<path>` on loopback with the same policy naming that folder. The main window shows the app's name, "shown in its own window" and a button to bring it forward or open it again; the window closes when another app is chosen, Apps is left or the desktop app ends, and closing it closes the app at the daemon. The list tags HTML apps (each is about 300 MB of WebKitGTK). Without the binary or WebKitGTK (the binary is missing or ends before `ready`) the app area says so and offers "Open in the browser", the console's `#apps/<id>`. `build.sh` builds the binary when the WebKitGTK development files are there (`UNIQLAW_WEBVIEW=1` insists, `=0` leaves it out); the `.deb` recommends `libwebkit2gtk-4.1-0`, the AppImage does not bundle it. `UNIQLAW_WEBVIEW_BIN` names another binary (empty: none).
- Refused at save: `mcp` actions, `ws` / `sse` sources (P4).
- Tests of the logic: `apps/test/scripts.test.ts` (the real engine: limits, errors, determinism, ticks, chains), `apps/test/skill.test.ts` (the Life example played), `daemon/test/scripts-compiled.test.ts`, `desktop/test/gui.test.ts` (steps 13o, 13p).
- Tests: `console/test/a2ui/`, `apps-model|catalog|state|render|geometry2.test`, `apps/test` (fake HTTP endpoints, a clock moved by hand; the skill's examples and showcases must save), `daemon/test/apps.test.ts`, `nodes.test.ts` and `apps-html.test.ts` (the view route, a real hub, and a headless Chrome that shows the console with a page that tries to read the cookie, call the API, load from elsewhere and leave: skipped where no Chrome is installed), `apps/test/html.test.ts` (real small programs), `apps/mobile/test`, `desktop/test` (`apps-controller`, `app-open`, `view`; `gui.test.ts` under `scripts/gui-test.sh`), `desktop/window/tests/apps.rs` (`cargo test` there needs `SLINT_EMIT_DEBUG_INFO=1`).
