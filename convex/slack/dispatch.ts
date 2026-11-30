// Work that does not have to happen inside Slack's 3-second window. The HTTP
// handlers acknowledge Slack, then schedule these.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import { pendingListBlocks } from "../approvals/ui";
import { allocationReport, today, type AllocationResult } from "../collections/actions";
import { A as COL } from "../collections/ui";
import { errorMessage, slackClient } from "../core/clients";
import { resolveSlackUser } from "../core/identity";
import { getConfig } from "../lib/config";
import { esc } from "../lib/slackApi";
import { formatReport, type Report } from "../admin/report";
import { A as APR } from "../approvals/ui";
import { ADMIN } from "./home";
import { agentEnabled } from "../agent/chat";

async function respond(responseUrl: string | undefined, body: { text: string; blocks?: any[] }) {
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, ...body }),
  }).catch((err) => console.warn("response_url failed", errorMessage(err)));
}

/** Plain-language result of a checkpoint run from Home or /hfc. */
export function checkpointSummary(name: string, res: { agentsNudged: number; managersNotified: number }): string {
  const label = name === "day_start" ? "Morning visit lists" : name === "nudge_18:00" ? "End-of-day reminder (18:00)" : `${name.replace("nudge_", "")} reminder`;
  if (!res.agentsNudged && !res.managersNotified) {
    return name === "day_start"
      ? `✅ *${label}:* nothing to send — no field visits are allocated for today yet.`
      : `✅ *${label}:* nobody needed a reminder — every associate has logged their visits, or no visits are allocated for today.`;
  }
  const a = `${res.agentsNudged} field collection associate${res.agentsNudged === 1 ? "" : "s"}`;
  const m = `${res.managersNotified} manager${res.managersNotified === 1 ? "" : "s"}`;
  return name === "day_start" ? `✅ *${label}:* sent to ${a}.` : `✅ *${label}:* reminded ${a}; told ${m}.`;
}

export function helpText(): string {
  const cfg = getConfig();
  const c = cfg.slack.slashCommand;
  return [
    `*${esc(cfg.appName)}*`,
    `\`${c} visits\` — send me today's visit list`,
    `\`${c} approvals\` — show what is waiting for my approval`,
    `\`${c} whoami\` — show which Salesforce user I am linked to`,
    "",
    "_Admins:_",
    `\`${c} status\` — health check (Slack, Salesforce, configuration)`,
    `\`${c} sync\` — pull today's allocation from Salesforce now`,
    `\`${c} poll\` — check Salesforce for new approvals now`,
    `\`${c} link @person salesforce.username\` — link a Slack user to a Salesforce user`,
    `\`${c} nudge HH:MM\` — run a nudge checkpoint now (or \`day_start\`)`,
  ].join("\n");
}

export const handleEvent = internalAction({
  args: { event: v.any() },
  handler: async (ctx, { event }) => {
    const cfg = getConfig();
    if (event.type === "app_home_opened" && event.tab === "home") {
      await ctx.runAction(internal.slack.home.publish, { slackUserId: event.user });
      return;
    }
    // Production support: a new top-level post in a support channel.
    if (
      event.type === "message" && cfg.support.channels[event.channel] && !event.bot_id && event.user &&
      (!event.subtype || event.subtype === "file_share") && (!event.thread_ts || event.thread_ts === event.ts)
    ) {
      await ctx.runAction(internal.support.actions.handleIssue, {
        channel: event.channel,
        ts: event.ts,
        user: event.user,
        text: event.text ?? "",
        fileIds: (event.files ?? []).map((f: any) => f.id).filter(Boolean),
      });
      return;
    }
    const isUserDm =
      event.type === "message" && event.channel_type === "im" && !event.bot_id && event.user && (!event.subtype || event.subtype === "file_share");
    if (isUserDm && agentEnabled()) {
      await ctx.runAction(internal.agent.chat.relay, {
        slackUserId: event.user,
        channel: event.channel,
        text: event.text ?? "",
        fileIds: (event.files ?? []).map((f: any) => f.id).filter(Boolean),
      });
      return;
    }
    if (event.type === "message" && event.channel_type === "im" && !event.bot_id && !event.subtype && event.user) {
      await slackClient(ctx)
        .postMessage(
          event.channel,
          "I don't read free-text messages — use the buttons on your visit list or approval cards.",
          [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `I don't read free-text messages, and nothing typed here is saved to Salesforce. Use the buttons on your visit list or approval cards, or the *Home* tab.\nType \`${cfg.slack.slashCommand} help\` for commands.`,
              },
            },
          ],
        )
        .catch(() => {});
    }
  },
});

export const handleCommand = internalAction({
  args: { userId: v.string(), text: v.string(), responseUrl: v.string() },
  handler: async (ctx, { userId, text, responseUrl }): Promise<void> => {
    const cfg = getConfig();
    const [sub = "help", ...rest] = text.trim().split(/\s+/);
    const isAdmin = cfg.slack.adminIds.includes(userId);
    const adminOnly = ["status", "sync", "poll", "link", "nudge"];
    if (adminOnly.includes(sub) && !isAdmin) {
      await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: `command.${sub}.denied`, ok: false });
      return respond(responseUrl, { text: "That command is for admins only." });
    }
    try {
      switch (sub) {
        case "visits": {
          await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: userId, dayKey: today(), repost: true });
          return respond(responseUrl, { text: "Sent your visit list to your DM with me." });
        }
        case "approvals": {
          const pending: Doc<"approvals">[] = await ctx.runQuery(internal.approvals.model.pendingFor, { slackUserId: userId });
          return respond(responseUrl, { text: `${pending.length} pending`, blocks: pendingListBlocks(pending, cfg.approvals.title, cfg.utcOffsetMinutes) });
        }
        case "whoami": {
          const id = await resolveSlackUser(ctx, userId, { force: true });
          const lines = [
            `Slack: <@${userId}>${id?.email ? ` (${esc(id.email)})` : ""}`,
            id?.sfUserId ? `Salesforce: *${esc(id.sfName ?? "")}* — ${esc(id.sfUsername ?? "")} (${id.linkedBy === "manual" ? "linked by an admin" : "matched automatically"})` : "Salesforce: ⚠️ not linked — ask an admin to link you.",
            id?.managerSlackId ? `Manager: <@${id.managerSlackId}>` : "Manager: not known",
          ];
          return respond(responseUrl, { text: lines.join("\n") });
        }
        case "status": {
          const report: Report = await ctx.runAction(internal.admin.setup.healthCheck, {});
          return respond(responseUrl, { text: "Health check", blocks: formatReport(report) });
        }
        case "sync": {
          const res: AllocationResult = await ctx.runAction(internal.collections.actions.syncAllocation, { notify: rest[0] === "notify", requestedBy: userId });
          return respond(responseUrl, { text: "Allocation sync", blocks: allocationReport(res) });
        }
        case "poll": {
          const res: Record<string, unknown> = await ctx.runAction(internal.approvals.actions.poll, { reason: `manual by ${userId}` });
          return respond(responseUrl, { text: `Approvals check: ${JSON.stringify(res)}` });
        }
        case "link": {
          const mention = /^<@([A-Z0-9]+)(\|[^>]*)?>$/.exec(rest[0] ?? "");
          if (!mention || !rest[1]) return respond(responseUrl, { text: `Usage: \`${cfg.slack.slashCommand} link @person salesforce.username\`` });
          const res: { ok: boolean; message: string } = await ctx.runAction(internal.core.identity.linkManually, { slackUserId: mention[1], sfUsername: rest[1], byAdmin: userId });
          if (res.ok) await ctx.scheduler.runAfter(0, internal.approvals.actions.poll, { reason: "identity linked" });
          return respond(responseUrl, { text: res.message });
        }
        case "nudge": {
          const name = rest[0] === "day_start" ? "day_start" : `nudge_${rest[0] ?? ""}`;
          const res: { agentsNudged: number; managersNotified: number } = await ctx.runAction(internal.collections.actions.runCheckpoint, { name, dayKey: today() });
          return respond(responseUrl, { text: checkpointSummary(name, res) });
        }
        default:
          return respond(responseUrl, { text: helpText() });
      }
    } catch (err) {
      await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: `command.${sub}`, ok: false, detail: errorMessage(err) });
      return respond(responseUrl, { text: "⚠️ That did not go through just now. Please try again in a minute." });
    }
  },
});

export const handleBlockAction = internalAction({
  args: { userId: v.string(), actionId: v.string(), value: v.optional(v.string()), channel: v.optional(v.string()), ts: v.optional(v.string()) },
  handler: async (ctx, { userId, actionId, value, channel, ts }): Promise<void> => {
    const cfg = getConfig();
    const isAdmin = cfg.slack.adminIds.includes(userId);
    const slack = slackClient(ctx);
    // Checkpoint buttons share a prefix (Slack needs a unique action_id per button in a block).
    switch (actionId.startsWith(`${ADMIN.checkpoint}:`) ? ADMIN.checkpoint : actionId) {
      case COL.startDay: {
        const first: boolean = await ctx.runMutation(internal.collections.model.startDay, { agentSlackId: userId, dayKey: value ?? today() });
        await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: "collections.day.started", ok: true });
        await ctx.runAction(internal.collections.actions.refreshAgent, { agentSlackId: userId, dayKey: value ?? today() });
        if (first) await ctx.runAction(internal.collections.actions.announceDayStart, { agentSlackId: userId, dayKey: value ?? today() });
        for (const m of cfg.slack.managerIds) if (m !== userId) await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: m });
        return;
      }
      case COL.refreshCard:
        await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: userId, dayKey: value ?? today(), repost: true });
        return;
      case COL.escalationOwn:
        if (channel && ts && value) await ctx.runAction(internal.collections.actions.takeEscalation, { visitId: value as Id<"visits">, slackUserId: userId, channel, ts });
        return;
      case COL.syncNow: {
        if (!isAdmin) return;
        const res: AllocationResult = await ctx.runAction(internal.collections.actions.syncAllocation, { notify: true, requestedBy: userId });
        await slack.postMessage(userId, "Allocation sync", allocationReport(res));
        await ctx.runAction(internal.slack.home.publish, { slackUserId: userId });
        return;
      }
      case APR.pollNow: {
        if (!isAdmin) return;
        await ctx.runAction(internal.approvals.actions.poll, { reason: `manual by ${userId}` });
        await ctx.runAction(internal.slack.home.publish, { slackUserId: userId });
        return;
      }
      case ADMIN.checkpoint: {
        if (!isAdmin || !value) return;
        const res: { agentsNudged: number; managersNotified: number } = await ctx.runAction(internal.collections.actions.runCheckpoint, { name: value, dayKey: today() });
        await slack.postMessage(userId, checkpointSummary(value, res).replace(/\*/g, ""), [{ type: "section", text: { type: "mrkdwn", text: checkpointSummary(value, res) } }]);
        return;
      }
      case ADMIN.resetDemo: {
        if (!isAdmin || !cfg.demoMode) return;
        await slack.postMessage(userId, "Resetting the demo…", [{ type: "section", text: { type: "mrkdwn", text: "⏳ *Resetting the demo for today…* This takes about a minute." } }]);
        try {
          const log: string[] = await ctx.runAction(internal.admin.demo.seed, { presenterSlackId: userId });
          const ok = log.filter((l) => !/⚠️/.test(l)).length;
          await slack.postMessage(userId, "Demo reset", [{ type: "section", text: { type: "mrkdwn", text: `✅ *Demo reset for today.* ${ok} steps done — today's visits are in your list and the credit requests are waiting for you.` } }]);
        } catch (err) {
          console.warn("demo reset failed", errorMessage(err));
          await slack.postMessage(userId, "Demo reset did not finish", [{ type: "section", text: { type: "mrkdwn", text: "⚠️ The reset did not finish. Try the button again in a minute." } }]);
        }
        return;
      }
      case ADMIN.health: {
        if (!isAdmin) return;
        const report: Report = await ctx.runAction(internal.admin.setup.healthCheck, {});
        await slack.postMessage(userId, "Health check", formatReport(report));
        return;
      }
      default:
        return;
    }
  },
});
