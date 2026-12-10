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

export interface ManifestOptions {
  /** Agent mode (plugins.slack.agent.enabled). */
  agent: boolean;
  /** App and bot name (default "UniQlaw" / "uniqlaw"). */
  name?: string;
}

export function slackManifest(o: ManifestOptions): Record<string, unknown> {
  const name = o.name?.trim() || "UniQlaw";
  const bot = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "uniqlaw";
  return {
    _metadata: { major_version: 1, minor_version: 1 },
    display_information: { name },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: bot, always_online: true },
      ...(o.agent ? { agent_view: { agent_description: `Your ${name} agent` } } : {}),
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
