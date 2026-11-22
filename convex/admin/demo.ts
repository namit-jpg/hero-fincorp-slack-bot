// Demo data: run `npm run demo:seed` shortly before a walkthrough.
//
//   * clears earlier demo state (and deletes the Slack cards it posted)
//   * links the presenter's Slack account to the Salesforce integration user,
//     so one person can play agent, manager and approver
//   * allocates today's field visits to the presenter
//   * in the Salesforce sandbox: creates/refreshes four credit deviation
//     Opportunities, attaches supporting documents, recalls any earlier
//     pending approval and submits three of them (the fourth is left for a
//     live "submit in Salesforce" moment during the call)
//   * runs the approvals check and sends the presenter their visit list

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation } from "../_generated/server";
import { today } from "../collections/actions";
import { errorMessage, slackClient, withSalesforce } from "../core/clients";
import { getConfig } from "../lib/config";
import { soqlString } from "../lib/salesforce";
import { addDays } from "../lib/time";

const VISITS = [
  { loanNumber: "HFCL/TW/2026/00891", customerName: "Ramesh Kumar", product: "Two-Wheeler Loan", bucket: "Bucket 2", dpd: 42, overdueAmount: 4500, emiAmount: 2250, address: "Kothrud, Pune" },
  { loanNumber: "HFCL/PL/2026/01301", customerName: "Ashwini More", product: "Personal Loan", bucket: "Bucket 2", dpd: 45, overdueAmount: 13500, emiAmount: 6750, address: "Karve Nagar, Pune" },
  { loanNumber: "HFCL/UC/2026/00611", customerName: "Ganesh Pawar", product: "Used Car Loan", bucket: "Bucket 2", dpd: 33, overdueAmount: 15800, emiAmount: 7900, address: "Warje, Pune" },
  { loanNumber: "HFCL/CD/2026/00220", customerName: "Snehal Joshi", product: "Consumer Durable Loan", bucket: "Bucket 2", dpd: 50, overdueAmount: 8400, emiAmount: 2800, address: "Bavdhan, Pune" },
  { loanNumber: "HFCL/BL/2026/00344", customerName: "Verma Traders", product: "Business Loan", bucket: "Bucket 3", dpd: 81, overdueAmount: 124000, emiAmount: 31000, address: "Hadapsar, Pune" },
];

export const DEVIATIONS = [
  {
    key: "HFCDEMO-1",
    applicant: "Kavya Enterprises",
    name: "Kavya Enterprises — Loan Against Property",
    amount: 6200000,
    deviation: "LTV 78% vs 75% cap · ITR 12% below policy minimum",
    detail: "LTV breach: 78% requested against a 75% cap for residential property.\nIncome shortfall: latest ITR 12% below the policy minimum.",
    justification:
      "Prime-location property with a strong resale comparable. Applicant has a clean five-year repayment record on an existing LAP. The ITR dip traces to a one-time GST filing correction.",
    documents: ["property_valuation.pdf", "itr_extract.pdf", "bank_statement.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-2",
    applicant: "Deepak Yadav",
    name: "Deepak Yadav — Personal Loan top-up",
    amount: 450000,
    deviation: "CIBIL 640 vs 700 preferred",
    detail: "CIBIL score 640 against the 700 preferred for a personal loan top-up.",
    justification: "Existing loyalty customer. 14 on-time two-wheeler EMIs, zero bounces. Requesting a top-up against the same income profile.",
    documents: ["cibil_summary.pdf", "repayment_history.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-3",
    applicant: "Verma Traders",
    name: "Verma Traders — Business Loan",
    amount: 1800000,
    deviation: "Turnover 15% below policy minimum",
    detail: "Turnover 15% below the policy minimum on the latest ITR.",
    justification: "Turnover dip traces to a one-time GST filing correction. Current-year provisional figures are back above the policy minimum, and the GST returns support it.",
    documents: ["itr_extract.pdf", "bank_statement.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-4",
    applicant: "Arjun Deshmukh",
    name: "Arjun Deshmukh — Two-Wheeler Loan",
    amount: 120000,
    deviation: "Income ₹8,500/month vs ₹10,000 minimum",
    detail: "Declared income ₹8,500/month against a ₹10,000 policy minimum.",
    justification: "Seasonal income. Six-month averaged bank statement shows consistent inflow above the threshold.",
    documents: ["bank_statement.pdf"],
    submit: false, // submit live in Salesforce during the call
  },
];

/** Deletes demo state; returns the Slack messages that should be removed. */
export const wipe = internalMutation({
  args: {},
  handler: async (ctx) => {
    const messages: { channel: string; ts: string }[] = [];
    for (const a of await ctx.db.query("approvals").collect()) {
      messages.push(...a.messages.map((m) => ({ channel: m.channel, ts: m.ts })));
      await ctx.db.delete(a._id);
    }
    for (const d of await ctx.db.query("agentDays").collect()) {
      if (d.cardChannel && d.cardTs) messages.push({ channel: d.cardChannel, ts: d.cardTs });
      await ctx.db.delete(d._id);
    }
    for (const e of await ctx.db.query("escalations").collect()) {
      messages.push({ channel: e.channel, ts: e.ts });
      await ctx.db.delete(e._id);
    }
    for (const m of await ctx.db.query("postedMessages").collect()) {
      messages.push({ channel: m.channel, ts: m.ts });
      await ctx.db.delete(m._id);
    }
    for (const table of ["visits", "reminders", "checkpoints", "slackEvents"] as const) {
      for (const row of await ctx.db.query(table).collect()) await ctx.db.delete(row._id);
    }
    for (const row of await ctx.db.query("kv").collect()) {
      if (row.key.startsWith("once:") || row.key.startsWith("lock:") || row.key.startsWith("approvals.")) await ctx.db.delete(row._id);
    }
    return messages;
  },
});

export const reset = internalAction({
  args: {},
  handler: async (ctx): Promise<{ deletedMessages: number }> => {
    const messages = await ctx.runMutation(internal.admin.demo.wipe, {});
    const slack = slackClient(); // not tracked: deleting
    let deleted = 0;
    const unique = [...new Map(messages.map((m) => [`${m.channel}:${m.ts}`, m])).values()];
    for (const m of unique) {
      try {
        await slack.call("chat.delete", { channel: m.channel, ts: m.ts });
        deleted++;
      } catch {
        // already gone
      }
    }
    return { deletedMessages: deleted };
  },
});

export const seed = internalAction({
  args: {
    presenterSlackId: v.string(),
    sfUsername: v.optional(v.string()),
    documents: v.optional(v.array(v.object({ fileName: v.string(), base64: v.string() }))),
    skipSalesforce: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const cfg = getConfig();
    const log: string[] = [];
    const { deletedMessages } = await ctx.runAction(internal.admin.demo.reset, {});
    log.push(`Reset demo state (${deletedMessages} old Slack cards removed)`);

    // Presenter = agent, manager and approver.
    const sfUsername = args.sfUsername ?? cfg.salesforce.integrationUsername;
    if (sfUsername && !args.skipSalesforce) {
      const link = await ctx.runAction(internal.core.identity.linkManually, { slackUserId: args.presenterSlackId, sfUsername, byAdmin: args.presenterSlackId });
      log.push(link.message);
    }

    const presenter = await ctx.runQuery(internal.core.identity.bySlack, { slackUserId: args.presenterSlackId });
    const day = today();
    await ctx.runMutation(internal.collections.model.upsertAllocation, {
      dayKey: day,
      source: "upload",
      rows: VISITS.map((visit) => ({ ...visit, agentSlackId: args.presenterSlackId, externalKey: visit.loanNumber })),
    });
    log.push(`Allocated ${VISITS.length} visits for ${day}`);

    if (!args.skipSalesforce) {
      const startedAt = Date.now();
      const docs = new Map((args.documents ?? []).map((d) => [d.fileName, d.base64]));
      await withSalesforce(ctx, async (sf) => {
        for (const spec of DEVIATIONS) {
          try {
            const accounts = await sf.query(`SELECT Id FROM Account WHERE Name = ${soqlString(spec.applicant)} LIMIT 1`);
            const accountId = accounts[0]?.Id ?? (await sf.create("Account", { Name: spec.applicant })).id;
            const fields = {
              Name: spec.name,
              AccountId: accountId,
              Amount: spec.amount,
              StageName: "Credit Review",
              CloseDate: addDays(day, 10),
              Type: "New Business",
              NextStep: spec.deviation.slice(0, 255),
              Description: spec.detail,
            };
            const existing = await sf.query(`SELECT Id FROM Opportunity WHERE External_ID__c = ${soqlString(spec.key)} LIMIT 1`);
            let oppId: string;
            if (existing[0]) {
              oppId = existing[0].Id;
              const pending = await sf.query(
                `SELECT Id FROM ProcessInstanceWorkitem WHERE ProcessInstance.TargetObjectId = ${soqlString(oppId)} AND ProcessInstance.Status = 'Pending'`,
              );
              // Recall through the API fails in this sandbox (UNKNOWN_EXCEPTION); rejecting as the approver clears it.
              for (const w of pending) await sf.request("POST", "/process/approvals/", { requests: [{ actionType: "Reject", contextId: w.Id, comments: "Demo reset" }] });
              // Stage is left to the approval process (a validation rule blocks moving back to Credit Review).
              const { StageName: _stage, ...updatable } = fields;
              await sf.request("PATCH", `/sobjects/Opportunity/${oppId}`, updatable);
            } else {
              oppId = (await sf.create("Opportunity", { ...fields, External_ID__c: spec.key })).id;
              for (const fileName of spec.documents) {
                const base64 = docs.get(fileName);
                if (base64) await sf.uploadFile({ title: fileName.replace(/\.pdf$/, "").replace(/_/g, " "), fileName, base64, linkTo: oppId });
              }
            }
            if (spec.submit) {
              const res = await sf.request<any[]>("POST", "/process/approvals/", {
                requests: [
                  {
                    actionType: "Submit",
                    contextId: oppId,
                    comments: spec.justification,
                    processDefinitionNameOrId: cfg.approvals.processNames[0],
                    skipEntryCriteria: true,
                    // The sandbox process uses "approver chosen manually": route to the presenter.
                    ...(presenter?.sfUserId ? { nextApproverIds: [presenter.sfUserId] } : {}),
                  },
                ],
              });
              log.push(`${spec.name}: submitted (${res[0]?.instanceStatus ?? "?"})`);
            } else log.push(`${spec.name}: ready to submit live — ${sf.recordUrl(oppId)}`);
          } catch (err) {
            log.push(`${spec.name}: ⚠️ ${errorMessage(err)}`);
          }
        }
      });
      // Only route what was just submitted, not older sandbox approvals.
      await ctx.runMutation(internal.core.store.kvSet, { key: "approvals.cursor", value: startedAt - 60_000 });
      // The one-minute cron may hold the poll lock; wait for it rather than skip.
      let poll: Record<string, unknown> = {};
      for (let i = 0; i < 10; i++) {
        poll = await ctx.runAction(internal.approvals.actions.poll, { reason: "demo seed" });
        if (poll.skipped !== "another poll is running") break;
        await new Promise((r) => setTimeout(r, 3000));
      }
      log.push(`Approvals check: ${JSON.stringify(poll)}`);
    }

    await ctx.runAction(internal.collections.actions.sendDayCard, {
      agentSlackId: args.presenterSlackId,
      dayKey: day,
      repost: true,
      intro: "Here is your visit list for today.",
    });
    await ctx.runAction(internal.slack.home.publish, { slackUserId: args.presenterSlackId });
    log.push("Sent the visit list and refreshed the Home tab");
    console.log(log.join("\n"));
    return log;
  },
});
