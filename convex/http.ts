import { httpRouter } from "convex/server";
import { commands, events, health, interactivity, salesforceApprovalsWebhook } from "./slack/http";

// Request URLs for the Slack app manifest (see scripts/manifest.ts):
//   https://<deployment>.convex.site/slack/events
//   https://<deployment>.convex.site/slack/interactivity
//   https://<deployment>.convex.site/slack/commands
const http = httpRouter();

http.route({ path: "/slack/events", method: "POST", handler: events });
http.route({ path: "/slack/interactivity", method: "POST", handler: interactivity });
http.route({ path: "/slack/commands", method: "POST", handler: commands });
http.route({ path: "/salesforce/approvals", method: "POST", handler: salesforceApprovalsWebhook });
http.route({ path: "/health", method: "GET", handler: health });

export default http;
