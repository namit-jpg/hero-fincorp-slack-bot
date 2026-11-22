// Prints the Slack app manifest for a Convex deployment.
//
//   npm run manifest -- --url https://<deployment>.convex.site [--org-deploy] [--channel-admin]
//                       [--name "Hero FinCorp Assist"] [--command /hfc] [--out manifest.json]
//
// The client pastes this into api.slack.com/apps -> Create New App -> From a
// manifest, inside their Enterprise org. Socket Mode is off: Slack calls the
// Convex HTTPS endpoints directly, so there is no server for anyone to run.

import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const url = opt("url")?.replace(/\/+$/, "");
if (!url || !/^https:\/\/[a-z0-9-]+\.convex\.site$/.test(url)) {
  console.error("Pass --url https://<deployment>.convex.site (the HTTP Actions URL from the Convex dashboard)");
  process.exit(1);
}
const name = opt("name", "Hero FinCorp Assist")!;
const command = opt("command", "/hfc")!;

export const BOT_SCOPES = [
  "chat:write", // DMs: visit lists, nudges, approval cards
  "im:write", // open the DM with the app
  "im:history", // message.im — reply when someone types in the DM
  "users:read", // names, profiles
  "users:read.email", // match Slack users to Salesforce users by email/UPN
  "files:read", // receipt/photo and allocation CSV uploaded in a modal
  "commands", // the slash command
  "channels:read", // health check: confirm the app is in the ops channels
  "groups:read",
  ...(flag("channel-admin") ? ["groups:write"] : []), // only if setup should create the private ops channels
];

const manifest = {
  display_information: {
    name,
    description: "Field collections and credit deviation approvals, connected to Salesforce.",
    long_description:
      "Field agents see the day's allocated visits and log outcomes (payment collected, promise to pay, refused, not available) straight into Salesforce, with automatic reminders and escalations. Credit deviation requests raised in Salesforce reach the right approver as a direct message with the record, justification and documents, and are approved or rejected in one click — recorded in Salesforce under the approver's name.",
    background_color: "#b5121b",
  },
  features: {
    app_home: { home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: name, always_online: true },
    slash_commands: [
      {
        command,
        url: `${url}/slack/commands`,
        description: "Visits, approvals and admin tools",
        usage_hint: "help | visits | approvals | whoami",
        should_escape: true,
      },
    ],
  },
  oauth_config: { scopes: { bot: BOT_SCOPES } },
  settings: {
    event_subscriptions: { request_url: `${url}/slack/events`, bot_events: ["app_home_opened", "message.im"] },
    interactivity: { is_enabled: true, request_url: `${url}/slack/interactivity` },
    org_deploy_enabled: flag("org-deploy"),
    socket_mode_enabled: false,
    token_rotation_enabled: false,
  },
};

const json = JSON.stringify(manifest, null, 2);
const out = opt("out");
if (out) {
  writeFileSync(out, json + "\n");
  console.error(`Wrote ${out}`);
} else console.log(json);
