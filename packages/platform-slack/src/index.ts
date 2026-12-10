import { join } from "node:path";
import { z } from "zod";
import { definePlugin, resolveSecret, type SecretRef } from "@uniqlaw/core";
import { SlackAdapter } from "./adapter.ts";

const secretRef = z.union([z.object({ env: z.string() }), z.object({ file: z.string() }), z.object({ command: z.string() })]);
const token = z.union([z.string(), secretRef]);
const mode = z.enum(["channel", "thread-per-message"]);

/** Accepts the v2 `slack` block as copied over by docs/MIGRATE.md (incl. messageStream). */
export const slackConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** xapp-… app-level token (Socket Mode). */
  appToken: token,
  /** xoxb-… bot token (Web API). */
  botToken: token,
  /** Users whose messages are accepted. Empty = nobody (fail closed; v2 allowed everyone). */
  allowedUserIds: z.array(z.string()).default([]),
  allowedBotIds: z.array(z.string()).default([]),
  /** Messages from bots are held until they stop being edited for this long (bots often stream a reply by editing one
   *  message), then handled once with their final text. 0 = handle each bot message as soon as it is posted. */
  botSettleMs: z.number().int().nonnegative().default(2500),
  /** Who may answer approvals / receives operator DMs. Default = allowedUserIds. */
  operatorUserIds: z.array(z.string()).optional(),
  defaultMode: mode.default("channel"),
  channels: z.record(z.string(), z.object({ mode: mode.optional() }).passthrough()).prefault({}),
  webApiBase: z.string().url().default("https://slack.com/api"),
  /** Slack agent mode (docs §19.5): the app's Messages tab / split view, one session per DM thread, status, stop
   *  button. Needs features.agent_view in the app manifest and the assistant:write scope. */
  agent: z.object({
    enabled: z.boolean().default(false),
    /** Shown at the top of the Messages tab (max 4). Leave empty when the manifest sets agent_view.suggested_prompts. */
    suggestedPrompts: z.array(z.object({ title: z.string().min(1), message: z.string().min(1) })).max(4).default([]),
    /** "auto": name a new session after the first line of its first message (until the user renames it). */
    titles: z.enum(["auto", "off"]).default("auto"),
    /** "native": replies stream with chat.startStream; "edit": the message is edited as on other platforms. */
    streaming: z.enum(["native", "edit"]).default("native"),
    /** Tool calls as task cards: "timeline" (one per call), "plan" (grouped in one plan block); "status" (only the
     *  session's loading text, no message); "off" (the edited tool-status message). */
    tasks: z.enum(["timeline", "plan", "status", "off"]).default("timeline"),
    /** 👍 / 👎 buttons under the reply that ends each turn; a click goes into the chat's transcript. */
    feedback: z.boolean().default(false),
    /** Channel threads as agent sessions too (thread-per-message channels only): native streams with the asker as
     *  recipient, task cards, session status and the stop button (any accepted user may press it). Off by default:
     *  another bot in the channel (a peer UniQlaw) can't tell a paused native stream from a finished message. */
    channels: z.boolean().default(false),
  }).prefault({}),
}).passthrough();

export type SlackConfig = z.infer<typeof slackConfigSchema>;

const resolve = async (t: string | SecretRef) => (typeof t === "string" ? t : resolveSecret(t));

export default definePlugin({
  kind: "platform",
  name: "slack",
  configSchema: slackConfigSchema,
  async create(ctx, cfg) {
    const appToken = await resolve(cfg.appToken as string | SecretRef);
    const botToken = await resolve(cfg.botToken as string | SecretRef);
    if (!appToken || !botToken) throw new Error("slack: both appToken (xapp-…) and botToken (xoxb-…) are required");
    return new SlackAdapter({
      appToken, botToken,
      webApiBase: cfg.webApiBase.replace(/\/+$/, ""),
      allowedUserIds: cfg.allowedUserIds,
      allowedBotIds: cfg.allowedBotIds,
      botSettleMs: cfg.botSettleMs,
      operatorUserIds: cfg.operatorUserIds ?? cfg.allowedUserIds,
      defaultMode: cfg.defaultMode,
      channelModes: Object.fromEntries(Object.entries(cfg.channels).map(([k, v]) => [k, v.mode])),
      agent: cfg.agent,
      attachmentsDir: join(ctx.stateDir, "attachments"),
      log: ctx.log.child("slack"),
    });
  },
});

export { SlackAdapter } from "./adapter.ts";
export { markdownToMrkdwn, slackReactionName } from "./format.ts";
export { manifestIdentity, missingSlackScopes, slackManifest, slackManifestError, slackManifestUrl, SLACK_AGENT_SCOPES, SLACK_BOT_SCOPES, type ManifestIdentity, type ManifestOptions } from "./manifest.ts";
