// App Home: one tab per person, built from their role.
//   field agent -> today's visits
//   approver    -> pending approvals
//   manager     -> team progress
//   admin       -> status and tools

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { A as APR, pendingListBlocks } from "../approvals/ui";
import { summarise, type AgentSummary } from "../collections/model";
import { A as COL, dayBlocks, teamBlocks } from "../collections/ui";
import { errorMessage, slackClient } from "../core/clients";
import { getConfig } from "../lib/config";
import { esc } from "../lib/slackApi";
import { dayKey, formatDate, formatDateTime } from "../lib/time";

export const ADMIN = { health: "adm_health", whoami: "adm_whoami", checkpoint: "adm_checkpoint" } as const;

export const publish = internalAction({
  args: { slackUserId: v.string() },
  handler: async (ctx, { slackUserId }) => {
    const cfg = getConfig();
    if (!cfg.slack.botToken) return;
    const today = dayKey(Date.now(), cfg.utcOffsetMinutes);
    const blocks: any[] = [];
    const isAdmin = cfg.slack.adminIds.includes(slackUserId);

    if (cfg.collections.enabled) {
      const { visits, day } = await ctx.runQuery(internal.collections.model.forAgentDay, { agentSlackId: slackUserId, dayKey: today });
      if (visits.length) {
        blocks.push(...dayBlocks({ cfg, dayKey: today, visits, summary: summarise(slackUserId, visits, day), started: !!day?.startedAt, forHome: true }));
        blocks.push({ type: "divider" });
      }
    }

    if (cfg.approvals.enabled) {
      const pending = await ctx.runQuery(internal.approvals.model.pendingFor, { slackUserId });
      if (pending.length) {
        blocks.push(...pendingListBlocks(pending, cfg.approvals.title, cfg.utcOffsetMinutes));
        blocks.push({ type: "divider" });
      }
    }

    if (cfg.collections.enabled) {
      const isDefaultManager = cfg.slack.managerIds.includes(slackUserId);
      const team = await ctx.runQuery(internal.collections.model.agentsForManager, { managerSlackId: slackUserId });
      if (team.length || isDefaultManager || isAdmin) {
        const all: AgentSummary[] = await ctx.runQuery(internal.collections.model.daySummary, { dayKey: today });
        const rows = isDefaultManager || isAdmin ? all : all.filter((r) => team.includes(r.agentSlackId));
        if (rows.length || team.length || isDefaultManager) {
          blocks.push(...teamBlocks(today, rows, cfg.utcOffsetMinutes));
          blocks.push({
            type: "actions",
            elements: [
              ...(cfg.collections.source === "upload" && cfg.collections.fileUploads ? [{ type: "button", text: { type: "plain_text", text: "Upload allocation (CSV)" }, action_id: COL.uploadOpen }] : []),
              ...(cfg.collections.source === "salesforce" && isAdmin ? [{ type: "button", text: { type: "plain_text", text: "Sync today's allocation" }, action_id: COL.syncNow }] : []),
            ],
          });
          if (!blocks[blocks.length - 1].elements.length) blocks.pop();
          blocks.push({ type: "divider" });
        }
      }
    }

    if (isAdmin) {
      const lastPoll = await ctx.runQuery(internal.core.store.kvGet, { key: "approvals.lastPoll" });
      const lp = lastPoll?.value as any;
      blocks.push(
        { type: "header", text: { type: "plain_text", text: "Admin" } },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: [
              `Environment: *${esc(cfg.environmentLabel)}* · Salesforce mode: *${cfg.salesforce.mode}*`,
              `Collections: ${cfg.collections.enabled ? `on (allocation from ${cfg.collections.source})` : "off"} · Approvals: ${cfg.approvals.enabled ? `on (${cfg.approvals.processNames.join(", ") || "all processes"})` : "off"}`,
              lp ? `Last approvals check: ${formatDateTime(lp.at, cfg.utcOffsetMinutes)} — ${lp.error ? `⚠️ ${esc(String(lp.error).slice(0, 200))}` : `${lp.pending} pending, ${lp.routed} routed, ${lp.closed} closed`}` : "Approvals not checked yet.",
            ].join("\n"),
          },
        },
        {
          type: "actions",
          elements: [
            { type: "button", text: { type: "plain_text", text: "Run health check" }, action_id: ADMIN.health },
            ...(cfg.approvals.enabled ? [{ type: "button", text: { type: "plain_text", text: "Check approvals now" }, action_id: APR.pollNow }] : []),
          ],
        },
        ...(cfg.collections.enabled
          ? [
              {
                type: "actions",
                elements: [
                  { type: "button", text: { type: "plain_text", text: "Send morning visit lists" }, action_id: ADMIN.checkpoint, value: "day_start" },
                  ...cfg.collections.nudgeTimes.map((t, i, all) => ({
                    type: "button",
                    text: { type: "plain_text", text: i === all.length - 1 ? `Run end-of-day nudge (${t})` : `Run ${t} nudge` },
                    action_id: ADMIN.checkpoint,
                    value: `nudge_${t}`,
                  })),
                ],
              },
            ]
          : []),
      );
    }

    if (!blocks.length) {
      blocks.push(
        { type: "header", text: { type: "plain_text", text: cfg.appName } },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `Nothing needs you right now (${formatDate(today)}).\n\n• *Field agents* see the day's visits here and log outcomes straight into Salesforce.\n• *Approvers* get credit deviation requests here and as a DM, and decide them in one click.\n\nType \`${cfg.slack.slashCommand} help\` for commands.`,
          },
        },
      );
    }

    try {
      await slackClient(ctx).publishHome(slackUserId, { type: "home", blocks: blocks.slice(0, 100) });
    } catch (err) {
      console.warn("home publish failed", errorMessage(err));
    }
  },
});
