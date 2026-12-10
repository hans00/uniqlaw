// The Slack app manifest UniQlaw needs, built from the adapter's config: one definition for `uniqlaw init`,
// `uniqlaw slack-manifest`, `uniqlaw doctor` and docs/INSTALL.md.

/** Bot scopes, and what each is for (doctor names the feature a missing one breaks). */
export const SLACK_BOT_SCOPES: Record<string, string> = {
  "chat:write": "replies",
  "reactions:write": "reactions",
  "app_mentions:read": "@mentions in channels",
  "im:history": "DMs",
  "im:read": "DMs",
  "im:write": "DMs",
  "channels:history": "public channels",
  "channels:read": "public channels",
  "groups:history": "private channels",
  "groups:read": "private channels",
  "files:read": "attachments the user sends",
  "files:write": "files and table.csv",
  "users:read": "user names",
};
/** Agent mode only. */
export const SLACK_AGENT_SCOPES: Record<string, string> = {
  "assistant:write": "agent mode (sessions, status, titles, suggested prompts, streaming, task cards)",
};
const EVENTS = ["message.im", "message.channels", "message.groups", "app_mention", "app_home_opened"];
const AGENT_EVENTS = ["app_context_changed", "agent_session_stopped", "agent_session_title_changed"];

/** What the user may name and describe; each is checked against Slack's limits (slackManifestError). */
export interface ManifestIdentity {
  /** The app's name (Slack: at most 35 characters). Default "UniQlaw". */
  name?: string;
  /** Short description (at most 140). */
  description?: string;
  /** Long description (174 to 4,000). */
  longDescription?: string;
  /** Background color, "#rrggbb". */
  color?: string;
  /** The bot's display name: lowercase letters, digits, ".", "_", "-" (at most 80). Default: from the name. */
  botName?: string;
  /** Agent mode: the description shown in the agent's view. Default "Your <name> agent". */
  agentDescription?: string;
}

export interface ManifestOptions extends ManifestIdentity {
  /** Agent mode (plugins.slack.agent.enabled). */
  agent: boolean;
}

/** Why Slack would refuse these values, or undefined. */
export function slackManifestError(o: ManifestIdentity): string | undefined {
  const len = (s: string | undefined) => [...(s ?? "")].length;
  if (o.name !== undefined && (!o.name.trim() || len(o.name) > 35)) return "the app name must be 1 to 35 characters";
  if (len(o.description) > 140) return "the description must be at most 140 characters";
  if (o.longDescription !== undefined && (len(o.longDescription) < 174 || len(o.longDescription) > 4000)) return "the long description must be 174 to 4,000 characters";
  if (o.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(o.color)) return "the color must look like #4a154b";
  if (o.botName !== undefined && !/^[a-z0-9._-]{1,80}$/.test(o.botName)) return "the bot name may use lowercase letters, digits, \".\", \"_\" and \"-\" (at most 80)";
  return undefined;
}

/** The identity fields of a manifest written before (to keep them when it is written again). */
export function manifestIdentity(m: unknown): ManifestIdentity {
  const x = m as { display_information?: Record<string, string>; features?: { bot_user?: { display_name?: string }; agent_view?: { agent_description?: string } } };
  const d = x?.display_information ?? {};
  const out: ManifestIdentity = {};
  if (typeof d.name === "string") out.name = d.name;
  if (typeof d.description === "string") out.description = d.description;
  if (typeof d.long_description === "string") out.longDescription = d.long_description;
  if (typeof d.background_color === "string") out.color = d.background_color;
  if (typeof x?.features?.bot_user?.display_name === "string") out.botName = x.features.bot_user.display_name;
  if (typeof x?.features?.agent_view?.agent_description === "string") out.agentDescription = x.features.agent_view.agent_description;
  return out;
}

export function slackManifest(o: ManifestOptions): Record<string, unknown> {
  const name = o.name?.trim() || "UniQlaw";
  const bot = o.botName || name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "uniqlaw";
  return {
    _metadata: { major_version: 1, minor_version: 1 },
    display_information: {
      name,
      ...(o.description ? { description: o.description } : {}),
      ...(o.longDescription ? { long_description: o.longDescription } : {}),
      ...(o.color ? { background_color: o.color } : {}),
    },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: bot, always_online: true },
      ...(o.agent ? { agent_view: { agent_description: o.agentDescription?.trim() || `Your ${name} agent` } } : {}),
    },
    oauth_config: { scopes: { bot: [...(o.agent ? Object.keys(SLACK_AGENT_SCOPES) : []), ...Object.keys(SLACK_BOT_SCOPES)] } },
    settings: {
      event_subscriptions: { bot_events: [...EVENTS, ...(o.agent ? AGENT_EVENTS : [])] },
      // Buttons, approvals, question forms and feedback all need interactivity.
      interactivity: { is_enabled: true },
      // Needed to install on an Enterprise org, which includes Developer Program sandboxes (else app_not_org_ready).
      org_deploy_enabled: true,
      socket_mode_enabled: true,
    },
  };
}

/** A link that opens Slack's "create an app from this manifest" with the manifest filled in. */
export function slackManifestUrl(manifest: Record<string, unknown>): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

/** Scopes the bot token lacks for this config, each with what it is needed for. `granted` is auth.test's
 *  x-oauth-scopes header. */
export function missingSlackScopes(granted: string, agent: boolean): { scope: string; for: string }[] {
  const have = new Set(granted.split(",").map((s) => s.trim()).filter(Boolean));
  const need = { ...SLACK_BOT_SCOPES, ...(agent ? SLACK_AGENT_SCOPES : {}) };
  return Object.entries(need).filter(([s]) => !have.has(s)).map(([scope, why]) => ({ scope, for: why }));
}
