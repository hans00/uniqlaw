// `.uniqlaw/settings.json` schema. Plugin sections (`plugins.<name>`) are validated
// by each plugin's own configSchema; everything else is validated here.
import { z } from "zod";
import { trustedProxiesIssue } from "./net.ts";

const secretRef = z.union([
  z.object({ env: z.string() }),
  z.object({ file: z.string() }),
  z.object({ command: z.string() }),
]);

/** A secret reference ({env} | {file} | {command}); backends validate their own credential option with it. */
export const secretRefSchema = secretRef;

/** Extra environment for agent processes: name → plain text or a secret reference. */
export const envSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z.union([z.string(), secretRef])).prefault({});

export const credentialSchema = z.discriminatedUnion("kind", [
  /** baseUrl: another Anthropic-compatible endpoint (a computer's model proxy, docs §18.5). */
  z.object({ kind: z.literal("anthropic-api-key"), key: secretRef, baseUrl: z.string().optional() }),
  z.object({ kind: z.literal("openai-api-key"), key: secretRef, baseUrl: z.string().optional(), org: z.string().optional() }),
  z.object({ kind: z.literal("gemini-api-key"), key: secretRef }),
  z.object({ kind: z.literal("openai-compatible"), baseUrl: z.string(), key: secretRef.optional() }),
  z.object({ kind: z.literal("aws"), region: z.string(), profile: z.string().optional(), roleArn: z.string().optional(),
    accessKey: secretRef.optional(), secretKey: secretRef.optional(), sessionToken: secretRef.optional() }),
  z.object({ kind: z.literal("gcp"), project: z.string(), location: z.string(),
    serviceAccountFile: z.string().optional(), impersonate: z.string().optional() }),
  z.object({ kind: z.literal("azure"), endpoint: z.string(), deployment: z.string().optional(), apiVersion: z.string().optional(),
    auth: z.union([z.object({ type: z.literal("api-key"), key: secretRef }), z.object({ type: z.literal("entra") })]) }),
  z.object({ kind: z.literal("provider-login"), provider: z.string(), home: z.string().optional() }),
]);

const judgeThreshold = z.union([z.number().min(0).max(1), z.literal("off")]);
/** permissions.approval.judge (docs §10.4). Absent or mode "off" = no judge. */
export const approvalJudgeSchema = z.object({
  provider: z.string(),
  mode: z.enum(["off", "shadow", "enforce"]).default("off"),
  /** Backend settings (baseUrl, model, credential, authHeader, headers, …), validated by the backend. */
  options: z.record(z.string(), z.unknown()).prefault({}),
  /** Shorthands for options.credential / options.model. */
  credential: secretRef.optional(),
  model: z.string().optional(),
  /** Auto-allow needs P(safe) at or above this. A channel can raise it (channels.<key>.approval.allowAbove, e.g. "a2a"). */
  allowAbove: z.number().min(0).max(1).default(0.8),
  timeoutMs: z.number().int().positive().default(5000),
  audit: z.boolean().default(true),
  /** Prose describing your environment for the judge (like Claude Code's autoMode.environment): trusted repos, hosts,
   *  domains, buckets and services; sensitive data and protected targets; what "external" means; routine work. Each entry is one natural-language rule. */
  environment: z.array(z.string()).default([]),
  /** Escalate when the judge's P(induced by content the agent read) reaches this. */
  inducedAbove: z.number().min(0).max(1).default(0.5),
  /** Content sources: content the agent did not write that entered its context, and how (a fact for the judge, not a trust label; docs §10.4). */
  taint: z.object({
    enabled: z.boolean().default(true),
    /** Keep content sources for the rest of the session (until /new, /clear or /compact). */
    sticky: z.boolean().default(false),
    /** A turn's content sources also apply to this many following turns (its content is still in the context);
     *  cleared by /new, /clear and /compact. 0 = per turn only. */
    carryTurns: z.number().int().min(0).default(3),
    /** Reads of files the project's git tracks are not listed as content sources (set false to list them too). */
    trustRepoFiles: z.boolean().default(true),
    /** Tool-name patterns (regex, case-insensitive) of MCP tools whose results are third-party content; replaces the defaults. */
    thirdPartyTools: z.array(z.string()).optional(),
    /** Tool-name patterns of local MCP tools (memory, notes) that are never third-party; replaces the defaults. */
    localTools: z.array(z.string()).optional(),
  }).prefault({}),
});

/** A field that moved to `.uniqlaw/permissions.json` (docs §10.5): refused so old restrictions aren't silently dropped. */
const movedToPermissions = (what: string) => z.unknown().optional().refine((v) => v === undefined, { message: `${what} moved to .uniqlaw/permissions.json (docs §10.5)` });

export const profileSchema = z.object({
  provider: z.string(),
  permissions: movedToPermissions("profile permissions"),
  model: z.string().optional(),
  credential: z.string().optional(),
  /** Prompt fragment files (relative to project dir), appended in order. */
  prompts: z.array(z.string()).optional(),
  /** Provider-specific options. */
  options: z.record(z.string(), z.unknown()).prefault({}),
  /** Environment for this profile's agent processes, on top of the top-level `env` (same key: this one wins). */
  env: envSchema,
  /** Profiles to offer when this one hits its usage limit (the owner is asked in chat). Empty = every other profile. */
  fallback: z.array(z.string()).default([]),
});

// Fields without defaults: per-channel entries (`groups.channels.<key>`) must carry only what the user set, or
// zod's defaults would overwrite the global `groups` values when merged.
const groupFields = {
  /** mention: only messages addressed to the bot (@mention, reply to the bot, command) start a turn; the rest is
   *  kept as context for the next turn. always: every message starts a turn and the agent decides whether to answer. */
  mode: z.enum(["mention", "always"]),
  /** always mode: a message that @mentions someone else but not the bot is context only (v2 `ignoreOtherMentions`). */
  ignoreOtherMentions: z.boolean(),
  /** How many unanswered messages are kept as context for the next turn (0 = none). */
  historyLimit: z.number().int().nonnegative(),
  /** Platform user ids allowed to wake the agent in this group: "telegram:<from.id>", "discord:<author.id>", …
   *  (in a per-channel entry a bare id means that channel's platform; in the global list it matches no one). Matched on the platform's immutable user id,
   *  never a name. Empty = anyone the platform lets through. */
  allowFrom: z.array(z.string()),
  /** Messages that don't wake the agent: context = kept as background for the next woken turn; ignore = dropped. */
  others: z.enum(["context", "ignore"]),
};
const groupSchema = z.object({
  mode: groupFields.mode.default("mention"),
  ignoreOtherMentions: groupFields.ignoreOtherMentions.default(false),
  historyLimit: groupFields.historyLimit.default(30),
  allowFrom: groupFields.allowFrom.default([]),
  others: groupFields.others.default("context"),
});
const groupChannelSchema = z.object(groupFields).partial();
export type GroupMode = z.infer<typeof groupSchema>["mode"];

/** Tool groups a channel can be given (see TOOL_GROUPS in channel-policy.ts for the concrete tools). */
export const TOOL_GROUP_NAMES = ["chat", "memory", "web", "files.read", "files.write", "bash", "agents", "cron", "apps", "worker", "xsession", "notify", "config"] as const;
const channelPolicySchema = z.object({
  tools: movedToPermissions("channels.<key>.tools"),
  deny: movedToPermissions("channels.<key>.deny"),
  approval: movedToPermissions("channels.<key>.approval"),
  /** Tool-status message for this chat ("🛠️ Bash · ls", edited in place, removed when the turn ends).
   *  auto: only for turns a human message started, and not in group chats. Default: output.toolStatus. */
  toolStatus: z.enum(["on", "off", "auto"]).optional(),
}).strict();
export type ChannelPolicyConfig = z.infer<typeof channelPolicySchema>;

/** Web console theme: light/dark/system, a preset palette, an optional accent colour (#rrggbb). */
export const THEME_PRESETS = ["stone", "slate", "forest", "plum", "ember", "mono"] as const;
export const themeSchema = z.object({
  mode: z.enum(["system", "light", "dark"]).default("system"),
  preset: z.enum(THEME_PRESETS).default("stone"),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour like #0f766e").optional(),
});
export type ThemeSettings = z.infer<typeof themeSchema>;

export const settingsSchema = z.object({
  instance: z.object({
    id: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
    name: z.string().optional(),
  }).prefault({}),
  timezone: z.string().default("UTC"),
  credentials: z.record(z.string(), credentialSchema).prefault({}),
  /** Environment for every agent process this instance starts (providers, workers): plain text or a secret reference
   *  ({env} | {file} | {command}), resolved when a session opens. Per profile: profiles.<name>.env. Agents never get
   *  the daemon's full environment, so this is how one instance's agents get e.g. OPENCLI_CDP_ENDPOINT or
   *  OP_SERVICE_ACCOUNT_TOKEN / BWS_ACCESS_TOKEN that another instance on the same machine doesn't. */
  env: envSchema,
  profiles: z.record(z.string(), profileSchema).prefault({ main: { provider: "claude-tmux" } as never }),
  bindings: z.object({
    default: z.string().default("main"),
    /** channelKey → profile name; matched by exact key, then shorter ":" prefixes ("a2a" binds every inbound A2A conversation, "a2a:<token name>" one caller, "slack:dm" every Slack DM) */
    channels: z.record(z.string(), z.string()).prefault({}),
  }).prefault({}),
  /** Who the agent is, for the web console (favicon, avatars, titles) and its A2A Agent Card (name, description, https avatar as icon). Each field overrides the same field in the
   *  identity file (`- **Name:** …`, `- **Emoji:** …`, `- **Avatar:** …`, as in OpenClaw's IDENTITY.md).
   *  avatar: an image file in the project (path relative to it), an https URL (fetched by the daemon) or a data URI. */
  identity: z.object({
    /** The file to read those fields from (relative to the project). Default: an IDENTITY.md among prompts.files,
     *  else CLAUDE.md or AGENTS.md in the project root (the first block of `- **Key:** value` lines). */
    file: z.string().optional(),
    name: z.string().max(80).optional(),
    /** One or two sentences about the agent: shown on its A2A Agent Card (a2a.card.description overrides it). */
    description: z.string().max(500).optional(),
    emoji: z.string().max(16).optional(),
    avatar: z.string().max(3_000_000).optional(),
  }).prefault({}),
  prompts: z.object({
    /** Default prompt fragments for all profiles (relative paths). */
    files: z.array(z.string()).default(["prompts/IDENTITY.md", "prompts/USER.md", "prompts/SOUL.md"]),
  }).prefault({}),
  queue: z.object({
    mode: z.enum(["queue", "steer", "interrupt"]).default("queue"),
    debounceMs: z.number().int().nonnegative().default(1500),
    cap: z.number().int().positive().default(20),
    dropPolicy: z.enum(["old", "new", "summarize"]).default("summarize"),
  }).prefault({}),
  /** Per-channel output settings, keyed by channel key (exact key, then shorter `:` prefixes; "defaults" for chats
   *  with no entry). What a chat may do is in .uniqlaw/permissions.json (docs §10.5). */
  channels: z.record(z.string(), channelPolicySchema).prefault({}),
  pathRules: movedToPermissions("settings.pathRules"),
  /** Group chats (multiparty channels). DMs are never gated. */
  groups: groupSchema.extend({
    /** Per-channel overrides, keyed by channel key ("telegram:<chatId>", "discord:<channelId>", "slack:<channel>", …).
     *  A Slack thread key ("slack:<channel>:<ts>") falls back to its channel's entry. */
    channels: z.record(z.string(), groupChannelSchema).prefault({}),
  }).prefault({}),
  sessionCleanup: z.object({
    idleTimeoutHours: z.number().nonnegative().default(168),
    checkIntervalMinutes: z.number().positive().default(30),
  }).prefault({}),
  backgroundNotify: z.object({ mode: z.enum(["last", "all", "off"]).default("last") }).prefault({}),
  output: z.object({
    /** Tool-status message ("🛠️ Bash · ls"), one per turn, edited in place and removed when the turn ends.
     *  auto (default): only for turns a human message started (not cron, agent_ask/agent_trigger, worker results,
     *  heartbeats or system notices), and not in group chats. on: every turn with a chat to show it in. off: never.
     *  `true` is the old default and means auto; `false` means off. Per chat: channels.<key>.toolStatus. */
    toolStatus: z.union([z.boolean(), z.enum(["on", "off", "auto"])]).default("auto"),
    thinking: z.boolean().default(false),
    /** Edit-in-place streaming for platforms that support edits. */
    stream: z.enum(["replace", "keep", "off"]).default("replace"),
  }).prefault({}),
  turn: z.object({
    /** Check a turn after this long with no provider events (0 = off). It is abandoned only if there is no liveness
     *  signal either: no tool call in flight, and the provider (if it reports liveness) is not busy and saw no activity
     *  in this window. Paused while a permission/input request waits for a human. */
    stallTimeoutSec: z.number().int().nonnegative().default(900),
    /** Hard ceiling: abandon a turn after this long with no provider events even if it still looks alive (a hung tool
     *  call keeps a spinner going). 0 = no ceiling. */
    stallMaxSec: z.number().int().nonnegative().default(7200),
  }).prefault({}),
  /** Graceful restart / reload (`uniqlaw restart`, `uniqlaw reload`, daemon_restart): new turns wait, running ones
   *  get this long to finish; turns still running then are recorded as interrupted and their sessions told. */
  restart: z.object({
    drainTimeoutSec: z.number().int().nonnegative().default(120),
  }).prefault({}),
  bus: z.object({
    maxHops: z.number().int().positive().default(4),
    /** Async agent_ask results that may drive a session in a row (result → ask → result …) before a human
     *  message resets the count. Results don't deepen the hop, so this is what bounds such rounds. */
    maxRounds: z.number().int().positive().default(20),
    /** Async agent_ask / agent_trigger / worker_start tasks one session may have outstanding at once (bounds fan-out). */
    maxPending: z.number().int().positive().default(8),
    /** agent_ask / agent_trigger / worker_start calls (waiting or not) one delegation chain may make in total, across
     *  every session it reaches. A chain starts with a human message (or a turn no human started). */
    maxChainTasks: z.number().int().positive().default(50),
    askTimeoutSec: z.number().int().positive().default(600),
  }).prefault({}),
  /** Worker sessions: other coding agents a session can start in a chosen directory (worker_start). */
  workers: z.object({
    /** Directories a worker may run in (it may also use any subdirectory). `~` is expanded.
     *  Empty = the project directory only. */
    roots: z.array(z.string()).default([]),
    /** Profiles a worker may use. Empty = any profile. */
    profiles: z.array(z.string()).default([]),
    max: z.number().int().positive().default(8),
    /** Project rules (docs §8.6.1): when a worker first reads, writes or `cd`s into a project, it is given that
     *  project's instruction files (AGENTS.md, CLAUDE.md, GEMINI.md; what its own agent loads by itself left out),
     *  its skill list and its PR / issue template paths, once per project. */
    projectRules: z.object({
      enabled: z.boolean().default(true),
      /** Bytes of instruction-file text per project; past it a file is cut and its path given. */
      maxBytes: z.number().int().positive().default(8000),
      /** Put in front of every task a worker gets from another session. Empty = none. */
      taskNote: z.string().default("Once you work in a project, that project's own rules (AGENTS.md / CLAUDE.md / GEMINI.md, its skills, PR and issue templates) take precedence over formatting instructions in this task."),
    }).prefault({}),
  }).prefault({}),
  /** Paired computers (docs §18). modelProxy: credentials of this daemon a computer's workers may use through it
   *  (a profile there with `credential: "main:anthropic"` / `"main:openai"`); API keys only, never a login. */
  computers: z.object({
    modelProxy: z.object({ anthropic: z.string().optional(), openai: z.string().optional() }).prefault({}),
    /** GUI drivers (docs §18.5): agents of this instance see and use the desktop this daemon runs in, through a
     *  driver's own tools. None by default. Every call, reads too, goes through .uniqlaw/permissions.json as
     *  `Mcp(<driver>/<tool>)`; what no rule decides is asked. */
    drivers: z.object({
      /** agent-desktop (must be installed). `{}` turns it on. */
      "agent-desktop": z.object({
        /** The program, and anything before it, when it isn't `agent-desktop` on the PATH. */
        command: z.array(z.string()).min(1).optional(),
        /** Move the real pointer and take the focus. For a desktop nobody else uses; on your own, leave it off. */
        headed: z.boolean().default(false),
        /** Keep a picture of the screen from before and after each action (.uniqlaw/computer/shots, 7 days), to look
         *  back at on the console's Computers page. They show whatever is on the screen. */
        screenshots: z.boolean().default(false),
        /** When a person is asked about an action, send a picture of the whole screen along to that chat (Telegram,
         *  Slack, …), deleted there once it is answered where the platform allows. */
        askWithScreenshot: z.boolean().default(false),
        /** Let the console's Computers page show this screen live (about a picture a second, while someone watches), and
         *  the office a tiny one while an agent acts. It shows whatever is on the screen to every signed-in browser. Never
         *  to the main daemon of a paired computer. */
        liveView: z.boolean().default(false),
        env: z.record(z.string(), z.string()).default({}),
      }).optional(),
      /** Cua Driver (must be installed). `{}` turns it on. */
      "cua-driver": z.object({
        /** The program, and anything before it, when it isn't `cua-driver` on the PATH. */
        command: z.array(z.string()).min(1).optional(),
        /** Keep a picture of the screen from before and after each action (.uniqlaw/computer/shots, 7 days), to look
         *  back at on the console's Computers page. They show whatever is on the screen. */
        screenshots: z.boolean().default(false),
        /** When a person is asked about an action, send a picture of the whole screen along to that chat (Telegram,
         *  Slack, …), deleted there once it is answered where the platform allows. */
        askWithScreenshot: z.boolean().default(false),
        /** Let the console's Computers page show this screen live (about a picture a second, while someone watches), and
         *  the office a tiny one while an agent acts. It shows whatever is on the screen to every signed-in browser. Never
         *  to the main daemon of a paired computer. */
        liveView: z.boolean().default(false),
        env: z.record(z.string(), z.string()).default({}),
      }).optional(),
    }).strict().prefault({}),
    /** A key combination that stops all computer use from anywhere on this desktop, e.g. "CTRL+ALT+Escape". Linux with
     *  the GlobalShortcuts portal; the system asks you first and may give another one (the log says which). Elsewhere:
     *  a shortcut in the system's keyboard settings that runs `uniqlaw desktop halt`. Not set: none. */
    stopHotkey: z.string().regex(/^((CTRL|ALT|SHIFT|NUM|LOGO)\+)+[A-Za-z0-9_]+$/, "like CTRL+ALT+Escape (CTRL, ALT, SHIFT, NUM, LOGO, then a key)").optional(),
    /** Task runner (docs §18.5a): gives agents `desktop_task`, which hands several steps in one app to a decision model
     *  (TypeSafe Jev, or a server speaking its protocol) that picks each click. It costs about a third of the agent
     *  doing them itself. Off unless set: on every step the text in the app's window goes to that service. Works with
     *  agent-desktop, Cua Driver and the container desktop. */
    decider: z.object({
      provider: z.enum(["typesafe-jev", "typesafe-compatible"]),
      /** Pinned: the thresholds were measured with it. */
      model: z.string().default("jev-1.16.0"),
      /** The API key: {env} | {file} | {command}. */
      credential: secretRefSchema.optional(),
      /** As permissions.json `judge.options`: baseUrl, authHeader, authScheme, headers, name. */
      options: z.record(z.string(), z.unknown()).default({}),
      /** From this probability a step counts as done; below, it looks again or hands back to the agent. */
      doneAt: z.number().min(0.5).max(1).default(0.8),
      /** Real-time mode on the container desktop: gives agents `desktop_play`, for simple games and other screens that
       *  don't wait. The service answers one question about the screen some 16 times a second and keys follow. Off unless
       *  set: while it runs, pictures of that desktop go to the service (about $0.05 a minute at Jev's list price in
       *  2026). Pictures are a feature the service doesn't call ready for production yet. */
      play: z.boolean().default(false),
    }).optional(),
    /** A desktop of the agent's own, in a container on this machine (docs §18.3; needs podman (rootless) or docker). `{}`
     *  turns it on; the first start builds its image (minutes, about 1.5 GB). Rules for it are
     *  `Mcp(container-desktop/<tool>)`. After a change here: `uniqlaw desktop reset`. */
    desktop: z.object({
      /** Folders shared with it, at the same path (`~` works; not the home directory itself). None by default. */
      mounts: z.array(z.string()).default([]),
      /** Debian packages to have in its image, e.g. ["libreoffice", "gimp"]. */
      packages: z.array(z.string().regex(/^[a-z0-9][a-z0-9+.-]*$/, "not a Debian package name")).default([]),
      /** auto: podman when it is there, else docker. With docker run by root, root in the desktop is root on the files in `mounts`. */
      engine: z.enum(["auto", "podman", "docker"]).default("auto"),
      /** Keep a picture of the screen from before and after each action (.uniqlaw/computer/shots, 7 days), to look
       *  back at on the console's Computers page. They show whatever is on the screen. */
      screenshots: z.boolean().default(true),
      /** When a person is asked about an action, send a picture of this desktop along to that chat (Telegram, Slack,
       *  …), deleted there once it is answered where the platform allows. */
      askWithScreenshot: z.boolean().default(true),
      size: z.string().regex(/^[1-9]\d{2,3}x[1-9]\d{2,3}$/, "WIDTHxHEIGHT").default("1280x800"),
      /** Each worker gets a desktop of its own (same settings, its own home and programs), so workers don't wait for each
       *  other. Started when a worker first uses it, stopped with the worker, removed with it when it is forgotten. Each
       *  takes about 90 MB of memory and what its apps need. Off: everyone shares one. */
      perWorker: z.boolean().default(false),
      /** With `perWorker`: a new worker's desktop is made from this snapshot of the shared one (`uniqlaw desktop snapshot
       *  NAME`), so that what is installed there is there for workers too. Not set: from the plain image. */
      workersFrom: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,40}$/, "a snapshot's name").optional(),
      /** Paired computers whose person may watch this desktop (workers' too) and take it over, in the desktop app there:
       *  true for every one, or their names. Whoever takes it over can use everything in it, `mounts` included. */
      fromComputers: z.union([z.boolean(), z.array(z.string())]).default(false),
      /** none: no network at all. internet: it also reaches the local network, but not services on this machine's loopback. */
      network: z.enum(["internet", "none"]).default("internet"),
    }).optional(),
  }).prefault({}),
  /** Switching a chat between profiles (/profile, usage-limit fallback): the conversation moves as raw transcript. */
  profileSwitch: z.object({
    /** Budget for the transcript handed to the new profile (newest entries win). */
    handoffMaxChars: z.number().int().positive().default(60_000),
  }).prefault({}),
  /** Inbound voice/audio. Default: the agent gets the file path and handles it itself. Set `engine` to a
   *  transcriber plugin ("whisper" = local whisper.cpp, "transcribe-api" = OpenAI-compatible API) to add a transcript. */
  transcription: z.object({
    engine: z.string().default("none"),
    /** unsupported: only when the session's provider can't take audio itself; always: every voice/audio attachment. */
    when: z.enum(["unsupported", "always"]).default("unsupported"),
    /** Language hint (ISO 639-1, e.g. "zh", "en"); "auto" = detect. */
    language: z.string().default("auto"),
    /** Skip clips longer than this (seconds, when the platform reports a duration). */
    maxSeconds: z.number().positive().default(600),
  }).prefault({}),
  /** DM pairing: a stranger who DMs the bot gets a code; an operator approves it (`/pair approve <code>` or
   *  `uniqlaw pairing approve <code>`). Approved users are accepted like allowedUserIds but are not operators. */
  pairing: z.object({
    enabled: z.boolean().default(true),
    ttlMinutes: z.number().positive().default(60),
    /** Open requests per platform; further strangers are ignored until one is answered or expires. */
    maxPending: z.number().int().positive().default(3),
  }).prefault({}),
  /** send_file: which local files an agent may post to a chat. Always allowed: the project directory, the
   *  session's working directory, workers.roots and the system temp directory. */
  files: z.object({
    roots: z.array(z.string()).default([]),
    maxMB: z.number().positive().default(50),
  }).prefault({}),
  /** UniQlaw's own long-term memory (memory/MEMORY.md + daily notes), shared by every session. */
  memory: z.object({
    enabled: z.boolean().default(true),
    /** Directory relative to the project. */
    dir: z.string().default("memory"),
    /** Bytes of MEMORY.md injected into prompts. */
    maxInjectBytes: z.number().int().positive().default(24_000),
    /** Keep provider-native memory too (Claude Code auto-memory / auto-dream). Off = UniQlaw memory only. */
    nativeMemory: z.boolean().default(false),
    /** Recall hints (docs §8.7): words of an incoming message that only a few memory files contain get a one-line
     *  pointer to the file, in front of the message. Nothing is added when nothing matches. */
    recallHints: z.object({
      enabled: z.boolean().default(true),
      /** Pointer lines per message at most. */
      maxHits: z.number().int().min(1).max(10).default(3),
      /** A token is rare when at most max(maxDf, maxDfRatio × memory files) files contain it. */
      maxDf: z.number().int().min(1).default(3),
      maxDfRatio: z.number().min(0).max(1).default(0.05),
      /** Which messages get hints: chat messages ("human"), cron/heartbeat ("scheduler"), other agent sessions ("peer"). */
      sources: z.array(z.enum(["human", "scheduler", "peer"])).default(["human"]),
      /** The same word is not pointed out again in a session for this long (also reset by /new, /clear, /compact). */
      repeatAfterMinutes: z.number().int().min(0).default(240),
    }).prefault({}),
  }).prefault({}),
  /** Apps (docs §23). `mapTiles`: where a Map component's pictures come from, an address with {z}, {x}, {y}
   *  (and {s} for a subdomain a, b, c), fetched by each screen itself; `credit` is shown on the map. Default:
   *  OpenStreetMap's public tiles, whose policy asks for the credit and forbids bulk or offline use. */
  apps: z.object({
    mapTiles: z.object({ url: z.string().regex(/^https:\/\/[^\s]+\{z\}[^\s]*$/, "an https address with {z}, {x} and {y}"), credit: z.string().max(200).default("") }).optional(),
  }).prefault({}),
  mcpGateway: z.object({ host: z.string().default("127.0.0.1"), port: z.number().int().nonnegative().default(0) }).prefault({}),
  web: z.object({
    enabled: z.boolean().default(true),
    host: z.string().default("127.0.0.1"),
    port: z.number().int().nonnegative().default(0),
    /** Admin secret (Bearer header or `uq_token` cookie). Optional: browsers pair as devices (docs §17); the
     *  token also lets a new console approve itself. When set, every caller must present it or a device token. */
    token: secretRef.optional(),
    /** Without `token`: trust non-browser callers on this machine (the CLI, curl from an agent). Never browsers (they
     *  send Origin / Sec-Fetch-*); behind a reverse proxy, the caller is the address it reports (trustedProxies). */
    localTrust: z.boolean().default(true),
    /** Reverse proxies whose Forwarded / X-Forwarded-For / X-Real-IP headers name the caller: "loopback", an address
     *  or a CIDR. From anyone else those headers are ignored. A trusted proxy that sends none of them is taken as the
     *  caller: one on loopback must send them, or everyone it forwards counts as this machine. */
    trustedProxies: z.array(z.string()).default(["loopback"]).superRefine((l, ctx) => { const m = trustedProxiesIssue(l); if (m) ctx.addIssue({ code: "custom", message: m }); }),
    /** Console look for browsers that have not picked their own (docs §17 M3). */
    theme: themeSchema.prefault({}),
    /** Notifications of the phone app (docs §22). Unset: each phone keeps its own connection to this daemon. */
    push: z.object({
      /** Through Firebase (Android). A push carries no text of a chat, only that something is waiting. */
      fcm: z.object({
        /** The key file of a service account that may send messages (Firebase console, Project settings, Service accounts). */
        serviceAccount: secretRef,
        /** `google-services.json` of the project's Android app `me.hans00.uniqlaw`. */
        googleServices: secretRef,
      }).optional(),
    }).prefault({}),
  }).prefault({}),
  /** plugin name → plugin config (must include `enabled`). */
  plugins: z.record(z.string(), z.object({ enabled: z.boolean().default(true) }).passthrough()).prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;
export type ProfileConfig = z.infer<typeof profileSchema>;
export type QueueMode = Settings["queue"]["mode"];

export function parseSettings(raw: unknown): Settings {
  const r = settingsSchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`invalid settings.json:\n${msg}`);
  }
  return r.data;
}
