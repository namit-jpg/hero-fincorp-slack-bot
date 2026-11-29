// App Home: one page per person, built from their role, showing the day's work.
//   field collection associate -> today's visits, start-of-day status, progress
//   approver                   -> credit requests waiting, with chat/approve/reject
//   manager                    -> team progress, start times, latest visit results
//   admin                      -> status and tools
// Everything shown here is read from the routing state; Salesforce stays the record.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import { agentEnabled } from "../agent/chat";
import { A as APR, chatButton, type ApprovalDetail } from "../approvals/ui";
import { summarise, type AgentSummary } from "../collections/model";
import { A as COL, OUTCOME_EMOJI, OUTCOME_LABEL, dayBlocks, teamBlocks } from "../collections/ui";
import { errorMessage, slackClient } from "../core/clients";
import { getConfig } from "../lib/config";
import { esc } from "../lib/slackApi";
import { dayKey, formatDate, formatDateTime, inr, localParts } from "../lib/time";

export const ADMIN = { health: "adm_health", whoami: "adm_whoami", checkpoint: "adm_checkpoint", resetDemo: "adm_reset_demo" } as const;
export const HOME = { view: "home_view" } as const;

/** "View as" personas for presenters/admins, so one person can show each role cleanly. */
export const VIEWS = {
  all: { label: "Everything (presenter view)", sections: ["visits", "approvals", "team", "kyc", "admin"] },
  associate: { label: "Field collection associate", sections: ["visits"] },
  manager: { label: "Collections manager", sections: ["team"] },
  approver: { label: "Credit approver", sections: ["approvals"] },
  kyc: { label: "Showroom credit executive (KYC)", sections: ["kyc"] },
} as const;
export type View = keyof typeof VIEWS;
type Section = "visits" | "approvals" | "team" | "kyc" | "admin";

const txt = (text: string) => ({ type: "plain_text" as const, text, emoji: true });
const md = (text: string) => ({ type: "mrkdwn" as const, text });
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function progressBar(done: number, total: number, width = 10): string {
  if (!total) return "";
  const filled = Math.round((done / total) * width);
  return `${"🟩".repeat(filled)}${"⬜".repeat(width - filled)}`;
}

const timeOf = (ms: number, offset: number) => formatDateTime(ms, offset).split(", ")[1];

function sectionHeader(title: string, note?: string): any[] {
  return [{ type: "header", text: txt(title) }, ...(note ? [{ type: "context", elements: [md(note)] }] : [])];
}

function approvalRows(items: Doc<"approvals">[], offset: number): any[] {
  const blocks: any[] = [];
  for (const a of items.slice(0, 10)) {
    const detail = (a.detail ?? {}) as ApprovalDetail;
    const get = (label: string) => detail.fields?.find((f) => f.label === label)?.value;
    const amount = get("Loan amount");
    const deviation = get("Deviation");
    const name = detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : esc(a.targetName);
    blocks.push({
      type: "section",
      text: md(
        `*${name}*${detail.stepLabel ? ` · ${esc(detail.stepLabel)}` : ""}\n${amount ? `💰 ${esc(amount)}   ` : ""}${deviation ? `⚠️ ${esc(deviation)}` : ""}\nFrom *${esc(a.submitterName ?? "—")}*${a.sfCreatedAt ? ` · waiting since ${formatDateTime(a.sfCreatedAt, offset)}` : ""}${detail.documents?.length ? ` · 📎 ${detail.documents.length} document${detail.documents.length === 1 ? "" : "s"}` : ""}${a.status === "error" ? "\n⚠️ The last decision did not go through — try again." : ""}`,
      ),
    });
    const chat = chatButton(a);
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: txt("Approve"), action_id: APR.approveOpen, value: a._id },
        { type: "button", style: "danger", text: txt("Reject"), action_id: APR.rejectOpen, value: a._id },
        ...(chat ? [chat] : []),
        ...(detail.recordUrl ? [{ type: "button", text: txt("Open in Salesforce"), action_id: APR.openInSf, url: detail.recordUrl }] : []),
      ],
    });
  }
  if (items.length > 10) blocks.push({ type: "context", elements: [md(`…and ${items.length - 10} more in your DM with me.`)] });
  return blocks;
}

function activityLine(v: Doc<"visits">, offset: number): string {
  const d = v.outcomeDetails ?? {};
  const outcome = v.outcome ? `${OUTCOME_EMOJI[v.outcome]} ${OUTCOME_LABEL[v.outcome]}` : "Logged";
  const extra =
    v.outcome === "PAID" ? ` · ${inr(d.amount)}` : v.outcome === "PTP" ? ` · ${inr(d.amount)} by ${formatDate(d.ptpDate)}` : v.outcome === "REFUSED" && d.reason ? ` · ${esc(d.reason)}` : "";
  return `${v.loggedAt ? `\`${timeOf(v.loggedAt, offset)}\` ` : ""}${outcome}${extra} — *${esc(v.customerName)}* · by <@${v.agentSlackId}>`;
}

export const publish = internalAction({
  args: { slackUserId: v.string() },
  handler: async (ctx, { slackUserId }) => {
    const cfg = getConfig();
    if (!cfg.slack.botToken) return;
    const offset = cfg.utcOffsetMinutes;
    const today = dayKey(Date.now(), offset);
    const hour = localParts(Date.now(), offset).hour;
    const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
    const weekday = WEEKDAYS[new Date(`${today}T00:00:00Z`).getUTCDay()];
    const isAdmin = cfg.slack.adminIds.includes(slackUserId);
    const isDefaultManager = cfg.slack.managerIds.includes(slackUserId);
    const viewRow = isAdmin ? await ctx.runQuery(internal.core.store.kvGet, { key: `home.view:${slackUserId}` }) : null;
    const view: View = isAdmin && typeof viewRow?.value === "string" && viewRow.value in VIEWS ? (viewRow.value as View) : "all";
    const show = (s: Section) => (VIEWS[view].sections as readonly string[]).includes(s);

    // ---- Data for this person ----
    let visits: Doc<"visits">[] = [];
    let day: Doc<"agentDays"> | null = null;
    let mine: AgentSummary | null = null;
    if (cfg.collections.enabled) {
      const res = await ctx.runQuery(internal.collections.model.forAgentDay, { agentSlackId: slackUserId, dayKey: today });
      visits = res.visits;
      day = res.day;
      if (visits.length) mine = summarise(slackUserId, visits, day);
    }
    const pending: Doc<"approvals">[] = cfg.approvals.enabled ? await ctx.runQuery(internal.approvals.model.pendingFor, { slackUserId }) : [];
    let teamRows: AgentSummary[] = [];
    let isManager = false;
    if (cfg.collections.enabled) {
      const team: string[] = await ctx.runQuery(internal.collections.model.agentsForManager, { managerSlackId: slackUserId });
      isManager = team.length > 0 || isDefaultManager || isAdmin;
      if (isManager) {
        const all: AgentSummary[] = await ctx.runQuery(internal.collections.model.daySummary, { dayKey: today });
        teamRows = isDefaultManager || isAdmin ? all : all.filter((r) => team.includes(r.agentSlackId));
      }
    }

    // ---- Greeting and the day at a glance ----
    const blocks: any[] = [
      { type: "header", text: txt(`${cfg.appName}`) },
      { type: "section", text: md(`👋 *${greeting}, <@${slackUserId}>.* Here is your ${weekday}, ${formatDate(today)}.`) },
    ];
    if (isAdmin) {
      const opt = (k: View) => ({ text: txt(VIEWS[k].label), value: k });
      blocks.push({
        type: "section",
        text: md("*Viewing as*"),
        accessory: { type: "static_select", action_id: HOME.view, options: (Object.keys(VIEWS) as View[]).map(opt), initial_option: opt(view) },
      });
    }
    const glance: string[] = [];
    if (mine && show("visits")) glance.push(`*Your visits*\n${mine.logged} of ${mine.assigned} logged`);
    if (mine && show("visits") && (mine.collected || mine.promised)) glance.push(`*Collected · promised*\n${inr(mine.collected)} · ${inr(mine.promised)}`);
    if (cfg.approvals.enabled && show("approvals") && (pending.length || isManager)) glance.push(`*Credit requests waiting*\n${pending.length}`);
    if (isManager && show("team") && teamRows.length) {
      const started = teamRows.filter((r) => r.startedAt).length;
      glance.push(`*Team started*\n${started} of ${teamRows.length}`);
      glance.push(`*Team collected today*\n${inr(teamRows.reduce((s, r) => s + r.collected, 0))}`);
    }
    if (glance.length) blocks.push({ type: "section", fields: glance.slice(0, 10).map(md) });
    blocks.push({ type: "divider" });

    // ---- Field collection: your visits ----
    if (!mine && view === "associate") {
      blocks.push(...sectionHeader("🗺️  Your visits today"), { type: "section", text: md("No visits are allocated to you today.") }, { type: "divider" });
    }
    if (mine && show("visits")) {
      const started = day?.startedAt
        ? `✅ Day started at *${timeOf(day.startedAt, offset)}* — your manager can see it.`
        : "Press *Start my day* when you set out. Your manager is told the time.";
      blocks.push(...sectionHeader("🗺️  Your visits today", started));
      blocks.push({ type: "section", text: md(`${progressBar(mine.logged, mine.assigned)}  *${mine.logged}/${mine.assigned}* logged${mine.pending ? ` · ${mine.pending} to go` : " · all done 🎉"}`) });
      // dayBlocks repeats its own header and progress line; keep the rows and the Start button.
      blocks.push(...dayBlocks({ cfg, dayKey: today, visits, summary: mine, started: !!day?.startedAt, forHome: true }).slice(2));
      blocks.push({ type: "divider" });
    }

    // ---- Credit deviation approvals ----
    if (!pending.length && view === "approver") {
      blocks.push(...sectionHeader("📝  Credit requests waiting for you"), { type: "section", text: md("Nothing is waiting for your decision right now.") }, { type: "divider" });
    }
    if (pending.length && show("approvals")) {
      blocks.push(...sectionHeader(`📝  Credit requests waiting for you (${pending.length})`, "Read the reason and documents, chat with the associate if you need to, then decide. Every decision is saved in Salesforce under your name."));
      blocks.push(...approvalRows(pending, offset));
      blocks.push({ type: "divider" });
    }

    // ---- Manager: team and latest results ----
    if (isManager && show("team")) {
      const team = teamBlocks(today, teamRows, offset);
      team[0] = { type: "header", text: txt("👥  Your team today") };
      blocks.push(...team);
      const recent: Doc<"visits">[] = await ctx.runQuery(internal.collections.model.recentLogged, { dayKey: today, limit: 6 });
      if (recent.length) {
        blocks.push({ type: "section", text: md(`*Latest visit results*\n${recent.map((r) => activityLine(r, offset)).join("\n")}`) });
      }
      const tools = [
        ...(cfg.collections.source === "upload" && cfg.collections.fileUploads ? [{ type: "button", text: txt("Upload allocation (CSV)"), action_id: COL.uploadOpen }] : []),
        ...(cfg.collections.source === "salesforce" && isAdmin ? [{ type: "button", text: txt("Sync today's allocation"), action_id: COL.syncNow }] : []),
      ];
      if (tools.length) blocks.push({ type: "actions", elements: tools });
      blocks.push({ type: "divider" });
    }

    // ---- KYC with Agentforce ----
    if (agentEnabled() && show("kyc")) {
      blocks.push(...sectionHeader("🤖  KYC with Agentforce"));
      blocks.push({
        type: "section",
        text: md(`Collect a customer's KYC in one conversation. Open the *Messages* tab here and send the customer's *PAN*, then their *Aadhaar* and *vehicle RC*. ${esc(cfg.agent.label)} checks each document, reads the RC, and saves everything on the opportunity in Salesforce.`),
      });
      blocks.push({ type: "divider" });
    }

    // ---- Admin ----
    if (isAdmin && show("admin")) {
      const lastPoll = await ctx.runQuery(internal.core.store.kvGet, { key: "approvals.lastPoll" });
      const lp = lastPoll?.value as any;
      blocks.push(
        { type: "header", text: txt("⚙️  Admin") },
        {
          type: "context",
          elements: [
            md(
              [
                `Environment *${esc(cfg.environmentLabel)}* · Salesforce *${cfg.salesforce.mode}*`,
                `Collections ${cfg.collections.enabled ? `on (allocation from ${cfg.collections.source})` : "off"} · Approvals ${cfg.approvals.enabled ? "on" : "off"}`,
                lp ? `Last approvals check ${formatDateTime(lp.at, offset)} — ${lp.error ? "did not complete; it retries every minute" : `${lp.pending ? `${lp.pending} new request${lp.pending === 1 ? "" : "s"}` : "no new requests"} · ${lp.routed} sent · ${lp.closed} closed elsewhere`}` : "Approvals not checked yet.",
              ].join("\n"),
            ),
          ],
        },
        {
          type: "actions",
          elements: [
            { type: "button", text: txt("Run health check"), action_id: ADMIN.health },
            ...(cfg.demoMode
              ? [
                  {
                    type: "button",
                    style: "danger",
                    text: txt("Reset demo for today"),
                    action_id: ADMIN.resetDemo,
                    confirm: {
                      title: txt("Reset the demo?"),
                      text: md("This removes the messages the demo posted, gives you today's 8 visits again and resubmits the 5 credit requests in Salesforce. It takes about a minute."),
                      confirm: txt("Reset"),
                      deny: txt("Cancel"),
                    },
                  },
                ]
              : []),
            ...(cfg.approvals.enabled ? [{ type: "button", text: txt("Check approvals now"), action_id: APR.pollNow }] : []),
          ],
        },
        ...(cfg.collections.enabled
          ? [
              {
                type: "actions",
                elements: [
                  { type: "button", text: txt("Send morning visit lists"), action_id: `${ADMIN.checkpoint}:day_start`, value: "day_start" },
                  ...cfg.collections.nudgeTimes.map((t, i, all) => ({
                    type: "button",
                    text: txt(i === all.length - 1 ? `Run end-of-day nudge (${t})` : `Run ${t} nudge`),
                    action_id: `${ADMIN.checkpoint}:${t}`,
                    value: `nudge_${t}`,
                  })),
                ],
              },
            ]
          : []),
      );
    }

    if (!mine && !pending.length && !isManager && !isAdmin) {
      blocks.push({
        type: "section",
        text: md(
          `Nothing needs you right now.\n\n• *Field collection associates* see the day's visits here and log each outcome straight into Salesforce.\n• *Approvers* get credit deviation requests here and as a DM, and decide them in one click.\n\nType \`${cfg.slack.slashCommand} help\` for commands.`,
        ),
      });
    }
    blocks.push({ type: "context", elements: [md(`Salesforce is the system of record · times in IST · updated ${timeOf(Date.now(), offset)}`)] });

    try {
      await slackClient(ctx).publishHome(slackUserId, { type: "home", blocks: blocks.slice(0, 100) });
    } catch (err) {
      console.warn("home publish failed", errorMessage(err));
    }
  },
});
