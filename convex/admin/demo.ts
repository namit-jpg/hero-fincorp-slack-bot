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
import { visitLogBlocks } from "../collections/ui";

const VISITS = [
  { loanNumber: "HFCL/TW/2026/00891", customerName: "Ramesh Kumar", product: "Two-Wheeler Loan", bucket: "Bucket 2", dpd: 42, overdueAmount: 4500, emiAmount: 2250, address: "Kothrud, Pune" },
  { loanNumber: "HFCL/PL/2026/01301", customerName: "Ashwini More", product: "Personal Loan", bucket: "Bucket 2", dpd: 45, overdueAmount: 13500, emiAmount: 6750, address: "Karve Nagar, Pune" },
  { loanNumber: "HFCL/UC/2026/00611", customerName: "Ganesh Pawar", product: "Used Car Loan", bucket: "Bucket 2", dpd: 33, overdueAmount: 15800, emiAmount: 7900, address: "Warje, Pune" },
  { loanNumber: "HFCL/CD/2026/00220", customerName: "Snehal Joshi", product: "Consumer Durable Loan", bucket: "Bucket 2", dpd: 50, overdueAmount: 8400, emiAmount: 2800, address: "Bavdhan, Pune" },
  { loanNumber: "HFCL/BL/2026/00344", customerName: "Verma Traders", product: "Business Loan", bucket: "Bucket 3", dpd: 81, overdueAmount: 124000, emiAmount: 31000, address: "Hadapsar, Pune" },
  { loanNumber: "HFCL/TW/2026/01022", customerName: "Prashant Deshpande", product: "Two-Wheeler Loan", bucket: "Bucket 1", dpd: 18, overdueAmount: 2650, emiAmount: 2650, address: "Aundh, Pune" },
  { loanNumber: "HFCL/PL/2026/01477", customerName: "Manisha Kulkarni", product: "Personal Loan", bucket: "Bucket 2", dpd: 38, overdueAmount: 12400, emiAmount: 6200, address: "Shivajinagar, Pune" },
  { loanNumber: "HFCL/HL/2026/00098", customerName: "Sameer Wagh", product: "Home Loan", bucket: "Bucket 1", dpd: 24, overdueAmount: 21800, emiAmount: 21800, address: "Baner, Pune" },
];

/**
 * Visits other field collection associates logged earlier today, posted to the field
 * collections log at seed time so the channel shows a working day, not an
 * empty feed. These are Slack-side history only; they are not written to
 * Salesforce.
 */
const EARLIER_TODAY = [
  {
    agent: "Imran Qureshi · Extended workforce, Lucknow", at: "09:42",
    visit: { loanNumber: "HFCL/TW/2026/00731", customerName: "Rajesh Trivedi", product: "Two-Wheeler Loan", bucket: "Bucket 1", dpd: 21, overdueAmount: 3100, emiAmount: 3100, address: "Gomti Nagar, Lucknow" },
    outcome: "PAID", details: { amount: 3100, mode: "UPI", receiptNo: "HFCL/RCPT/2026/88190", remarks: "Paid the full instalment on the spot." },
  },
  {
    agent: "Imran Qureshi · Extended workforce, Lucknow", at: "10:18",
    visit: { loanNumber: "HFCL/PL/2026/01188", customerName: "Farhan Ahmed", product: "Personal Loan", bucket: "Bucket 2", dpd: 47, overdueAmount: 18600, emiAmount: 9300, address: "Aminabad, Lucknow" },
    outcome: "PTP", details: { amount: 9300, ptpDays: 3, mode: "NEFT", remarks: "Salary credit expected on Friday. Agreed to pay one instalment now, the second next month." },
  },
  {
    agent: "Sunita Patil · External partner, Pune", at: "10:55",
    visit: { loanNumber: "HFCL/CD/2026/00412", customerName: "Vaishali Patil", product: "Consumer Durable Loan", bucket: "Bucket 1", dpd: 16, overdueAmount: 2400, emiAmount: 2400, address: "Hadapsar, Pune" },
    outcome: "NOT_AVAILABLE", details: { revisitDays: 1, remarks: "House locked. Neighbour says the family is away until tomorrow." },
  },
  {
    agent: "Sunita Patil · External partner, Pune", at: "11:31",
    visit: { loanNumber: "HFCL/UC/2026/00588", customerName: "Kavita Srivastava", product: "Used Car Loan", bucket: "Bucket 2", dpd: 36, overdueAmount: 16400, emiAmount: 8200, address: "Viman Nagar, Pune" },
    outcome: "PAID", details: { amount: 8200, mode: "Cash", receiptNo: "HFCL/RCPT/2026/88203", remarks: "Part payment of one instalment. Will clear the balance with next month's EMI." },
  },
];

export const DEVIATIONS = [
  {
    key: "HFCDEMO-1",
    applicant: "Kavya Enterprises",
    name: "Kavya Enterprises — Loan Against Property",
    amount: 6200000,
    deviation: "Loan is 78% of property value (limit 75%) · Income 12% below policy minimum",
    detail: "Loan-to-value: 78% requested against a 75% limit for residential property.\nIncome: latest tax return is 12% below the policy minimum.",
    justification:
      "Prime-location property with a strong resale comparable. Applicant has a clean five-year repayment record on an existing loan against property. The income dip traces to a one-time GST filing correction.",
    documents: ["property_valuation.pdf", "itr_extract.pdf", "bank_statement_kavya.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-2",
    applicant: "Deepak Yadav",
    name: "Deepak Yadav — Personal Loan top-up",
    amount: 450000,
    deviation: "Credit score 640 (policy prefers 700+)",
    detail: "CIBIL credit score is 640 against the 700 preferred for a personal loan top-up. No missed payments in 24 months.",
    justification: "Existing loyal customer. 14 on-time two-wheeler EMIs, zero bounces. The score is low because of a thin credit file, not missed payments.",
    documents: ["cibil_summary.pdf", "repayment_history_deepak.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-3",
    applicant: "Verma Traders",
    name: "Verma Traders — Business Loan",
    amount: 1800000,
    deviation: "Annual turnover 15% below policy minimum",
    detail: "Turnover on the last filed return is 15% below the policy minimum for this loan size.",
    justification: "The turnover dip traces to a one-time GST filing correction. Current-year figures are back above the policy minimum, and the GST returns support it.",
    documents: ["gst_returns_verma.pdf", "bank_statement_verma.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-5",
    applicant: "Gomti Handicrafts",
    name: "Gomti Handicrafts — Working Capital Loan",
    amount: 950000,
    deviation: "Business is 2 years old (policy minimum 3 years)",
    detail: "Business vintage is 2 years 4 months against a 3-year minimum for unsecured working capital.",
    justification: "Confirmed export orders worth ₹29.6 lakh cover the loan three times over. GST returns filed on time for all 28 months since registration.",
    documents: ["gst_returns_gomti.pdf", "purchase_orders_gomti.pdf"],
    submit: true,
  },
  {
    key: "HFCDEMO-6",
    applicant: "Sneha Kulkarni",
    name: "Sneha Kulkarni — Used Car Loan",
    amount: 680000,
    deviation: "Loan is 92% of car value (limit 85% for used cars)",
    detail: "Loan-to-value: 92% requested against an 85% limit for used cars.",
    justification: "Salaried for six years at a listed IT company, ₹1.42 lakh monthly take-home and no other loans. The car is a one-owner 2023 model with full service history.",
    documents: ["car_valuation_sneha.pdf", "salary_slips_sneha.pdf"],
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
    const kb: number = await ctx.runAction(internal.support.actions.seedKb, {});
    log.push(`Production support: tickets cleared, knowledge base reset to ${kb} starter articles`);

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

    // History: Ganesh Pawar was not available yesterday, so logging "not available"
    // again today shows the repeat-miss escalation to the manager.
    const ganesh = VISITS.find((x) => x.customerName === "Ganesh Pawar")!;
    const yesterday = addDays(day, -1);
    await ctx.runMutation(internal.collections.model.insertHistoricVisit, {
      visit: {
        ...ganesh,
        dayKey: yesterday,
        agentSlackId: args.presenterSlackId,
        source: "upload",
        externalKey: ganesh.loanNumber,
        status: "logged",
        outcome: "NOT_AVAILABLE",
        outcomeDetails: { revisitDate: day, remarks: "Shop shutter down at 11:30. Neighbour says he is travelling until today." },
        loggedAt: Date.now() - 24 * 3600_000,
      },
    });
    log.push(`Added yesterday's missed visit for ${ganesh.customerName} (log "not available" again today to show the repeat-miss alert)`);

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
            }
            // Attach the supporting documents once (also back-fills records seeded before the PDFs existed).
            const attached = await sf.query(`SELECT ContentDocument.Title FROM ContentDocumentLink WHERE LinkedEntityId = ${soqlString(oppId)}`);
            const have = new Set(attached.map((r: any) => String(r.ContentDocument?.Title ?? "")));
            for (const fileName of spec.documents) {
              const title = fileName.replace(/\.pdf$/, "").replace(/_(kavya|verma|deepak|gomti|sneha)$/, "").replace(/_/g, " ");
              const base64 = docs.get(fileName);
              if (base64 && !have.has(title)) await sf.uploadFile({ title, fileName, base64, linkTo: oppId });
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

    // Earlier-today visits from other field collection associates, so the field collections log is not empty.
    if (cfg.slack.syncLogChannel) {
      const slack = slackClient(ctx);
      const [y, m, dd] = day.split("-").map(Number);
      let posted = 0;
      for (const h of EARLIER_TODAY) {
        const [hh, mm] = h.at.split(":").map(Number);
        const loggedAt = Date.UTC(y, m - 1, dd, hh, mm) - cfg.utcOffsetMinutes * 60_000;
        const details: Record<string, unknown> = { ...h.details };
        if ("ptpDays" in h.details) details.ptpDate = addDays(day, (h.details as any).ptpDays);
        if ("revisitDays" in h.details) details.revisitDate = addDays(day, (h.details as any).revisitDays);
        const visit = { ...h.visit, dayKey: day, agentSlackId: "", outcome: h.outcome, outcomeDetails: details, status: "logged" } as any;
        const blocks = visitLogBlocks({ visit, agentLabel: h.agent, ok: true, links: [], hadWarnings: false, simulated: false, offsetMinutes: cfg.utcOffsetMinutes, loggedAt });
        try {
          await slack.postMessage(cfg.slack.syncLogChannel, `Visit logged: ${h.visit.customerName} (${h.visit.loanNumber})`, blocks);
          posted++;
        } catch (err) {
          console.warn("history post failed", errorMessage(err));
        }
      }
      log.push(`Posted ${posted} earlier-today visit logs to the field collections log`);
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

/**
 * Allocates the demo visits to the presenter for each given day (e.g. today and
 * tomorrow) without resetting anything else, plus one missed visit for Ganesh
 * Pawar on the day before the first of them so the repeat-miss alert can be shown.
 *   npx convex run admin/demo:allocateDays '{"presenterSlackId":"U…","days":["2026-11-29","2026-11-30"]}'
 */
export const allocateDays = internalAction({
  args: { presenterSlackId: v.string(), days: v.array(v.string()) },
  handler: async (ctx, { presenterSlackId, days }) => {
    const log: string[] = [];
    const sorted = [...days].sort();
    for (const day of sorted) {
      await ctx.runMutation(internal.collections.model.upsertAllocation, {
        dayKey: day,
        source: "upload",
        rows: VISITS.map((visit) => ({ ...visit, agentSlackId: presenterSlackId, externalKey: visit.loanNumber })),
      });
      log.push(`Allocated ${VISITS.length} visits for ${day}`);
    }
    const ganesh = VISITS.find((x) => x.customerName === "Ganesh Pawar")!;
    const before = addDays(sorted[0], -1);
    const prior = await ctx.runQuery(internal.collections.model.priorMisses, { externalKey: ganesh.loanNumber, beforeDay: sorted[0] });
    if (!prior.length) {
      await ctx.runMutation(internal.collections.model.insertHistoricVisit, {
        visit: {
          ...ganesh,
          dayKey: before,
          agentSlackId: presenterSlackId,
          source: "upload",
          externalKey: ganesh.loanNumber,
          status: "logged",
          outcome: "NOT_AVAILABLE",
          outcomeDetails: { revisitDate: sorted[0], remarks: "Shop shutter down at 11:30. Neighbour says he is travelling for a few days." },
          loggedAt: Date.now() - 24 * 3600_000,
        },
      });
      log.push(`Added a missed visit for ${ganesh.customerName} on ${before}`);
    } else log.push(`${ganesh.customerName} already has an earlier missed visit`);
    if (sorted.includes(today())) {
      await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: presenterSlackId, dayKey: today(), repost: true, intro: "Here is your visit list for today." });
    }
    await ctx.runAction(internal.slack.home.publish, { slackUserId: presenterSlackId });
    console.log(log.join("\n"));
    return log;
  },
});
