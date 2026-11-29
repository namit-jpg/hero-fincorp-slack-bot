// Field collections: allocation sync, outcome write-back to Salesforce,
// follow-ups (reminders, refusal escalation), day cards and nudges.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { errorMessage, sfReadsEnabled, slackClient, withSalesforce } from "../core/clients";
import { resolveSfUser, resolveSlackUser, slackIdForEmail } from "../core/identity";
import { getConfig, type Outcome } from "../lib/config";
import { mapAllocationCsv } from "../lib/csv";
import { renderRecipe, type RecipeContext } from "../lib/recipes";
import { SF_ID, bytesToBase64, readPath } from "../lib/salesforce";
import { esc } from "../lib/slackApi";
import { addDays, dayKey as toDayKey, formatDate, formatDateTime, inr, localParts, localTimeOnDay } from "../lib/time";
import { summarise } from "./model";
import { A, OUTCOME_LABEL, dayBlocks, dayCardText, escalationBlocks, progressView, savedView, teamBlocks, visitLogBlocks } from "./ui";

export function today(): string {
  return toDayKey(Date.now(), getConfig().utcOffsetMinutes);
}

async function audit(ctx: ActionCtx, action: string, ok: boolean, extra: { actorSlackId?: string; target?: string; detail?: any } = {}) {
  await ctx.runMutation(internal.core.store.audit, { action, ok, ...extra });
}

async function postSyncLog(ctx: ActionCtx, text: string, blocks?: any[]) {
  const channel = getConfig().slack.syncLogChannel;
  if (!channel) return;
  try {
    await slackClient(ctx).postMessage(channel, text, blocks);
  } catch (err) {
    console.warn("sync log post failed", errorMessage(err));
  }
}

// ---------------------------------------------------------------------------
// Day card (DM) and App Home refresh
// ---------------------------------------------------------------------------

export const sendDayCard = internalAction({
  args: { agentSlackId: v.string(), dayKey: v.string(), repost: v.optional(v.boolean()), intro: v.optional(v.string()) },
  handler: async (ctx, { agentSlackId, dayKey, repost, intro }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const { visits, day } = await ctx.runQuery(internal.collections.model.forAgentDay, { agentSlackId, dayKey });
    const summary = summarise(agentSlackId, visits, day);
    const blocks = dayBlocks({ cfg, dayKey, visits, summary, started: !!day?.startedAt });
    if (intro) blocks.unshift({ type: "section", text: { type: "mrkdwn", text: intro } });
    const text = dayCardText(summary, dayKey);
    if (!repost && day?.cardChannel && day.cardTs) {
      try {
        await slack.update(day.cardChannel, day.cardTs, text, blocks);
        return;
      } catch (err) {
        console.warn("day card update failed, reposting", errorMessage(err));
      }
    }
    if (visits.length === 0 && !intro) return;
    const res = await slack.postMessage(agentSlackId, text, blocks);
    await ctx.runMutation(internal.collections.model.setCard, { agentSlackId, dayKey, channel: res.channel, ts: res.ts });
  },
});

export const refreshAgent = internalAction({
  args: { agentSlackId: v.string(), dayKey: v.string() },
  handler: async (ctx, { agentSlackId, dayKey }) => {
    const { day } = await ctx.runQuery(internal.collections.model.forAgentDay, { agentSlackId, dayKey });
    if (day?.cardTs) await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId, dayKey });
    await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: agentSlackId });
  },
});

// ---------------------------------------------------------------------------
// Outcome write-back
// ---------------------------------------------------------------------------

function buildContext(visit: Doc<"visits">, agent: { sfUserId?: string; name?: string }, offset: number): RecipeContext {
  const d = visit.outcomeDetails ?? {};
  const outcome = visit.outcome as Outcome;
  const recordId = visit.recordId && SF_ID.test(visit.recordId) ? visit.recordId : undefined;
  const lines = [
    `Outcome: ${OUTCOME_LABEL[outcome]}`,
    `Loan: ${visit.loanNumber} — ${visit.customerName}`,
    d.amount ? `Amount: ${inr(d.amount)}` : "",
    d.mode ? `Payment mode: ${d.mode}` : "",
    d.receiptNo ? `Receipt number: ${d.receiptNo}` : "",
    d.ptpDate ? `Promised date: ${formatDate(d.ptpDate)}` : "",
    d.reason ? `Refusal reason: ${d.reason}` : "",
    d.revisitDate ? `Revisit on: ${formatDate(d.revisitDate)}` : "",
    d.remarks ? `Remarks: ${d.remarks}` : "",
    `Logged in Slack by ${agent.name ?? visit.agentSlackId} on ${formatDate(toDayKey(Date.now(), offset))}`,
  ].filter(Boolean);
  return {
    loanNumber: visit.loanNumber,
    customerName: visit.customerName,
    product: visit.product,
    dpd: visit.dpd,
    bucket: visit.bucket,
    overdueAmount: visit.overdueAmount,
    recordId,
    agentSfUserId: agent.sfUserId,
    agentName: agent.name,
    agentSlackId: visit.agentSlackId,
    outcome,
    outcomeLabel: OUTCOME_LABEL[outcome],
    amount: d.amount,
    amountDisplay: d.amount ? inr(d.amount) : "",
    paymentMode: d.mode,
    receiptNumber: d.receiptNo,
    ptpDate: d.ptpDate,
    ptpDateDisplay: formatDate(d.ptpDate),
    refusalReason: d.reason,
    revisitDate: d.revisitDate,
    revisitDateDisplay: formatDate(d.revisitDate),
    remarks: d.remarks,
    visitDate: visit.dayKey,
    visitDateDisplay: formatDate(visit.dayKey),
    loggedAtIso: new Date().toISOString(),
    summary: lines.join("\n"),
  };
}

type StepResult = { object: string; id?: string; url?: string; simulated?: boolean; body?: any; error?: string; file?: string };

export const saveOutcome = internalAction({
  args: { visitId: v.id("visits"), viewId: v.optional(v.string()) },
  handler: async (ctx, { visitId, viewId }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const visit: Doc<"visits"> | null = await ctx.runQuery(internal.collections.model.get, { visitId });
    if (!visit || visit.status !== "saving" || !visit.outcome) return;
    const outcome = visit.outcome;
    const form = visit.outcomeDetails ?? {};

    let identity: Doc<"identities"> | null = null;
    try {
      identity = await resolveSlackUser(ctx, visit.agentSlackId);
    } catch (err) {
      console.warn("identity resolution failed", errorMessage(err));
    }
    const agentSfUserId = visit.agentSfUserId ?? identity?.sfUserId;
    const context = buildContext(visit, { sfUserId: agentSfUserId, name: identity?.sfName ?? identity?.slackName }, cfg.utcOffsetMinutes);
    const steps = cfg.collections.recipes[outcome] ?? [];
    const actAs = cfg.collections.actAsAgent && identity?.sfUsername ? identity.sfUsername : undefined;

    const results: StepResult[] = [];
    const warnings: string[] = [];
    let fatal: string | undefined;

    for (const [i, step] of steps.entries()) {
      const body = renderRecipe(step, context);
      if (cfg.salesforce.mode === "off") {
        results.push({ object: step.object, simulated: true, body });
        continue;
      }
      if (cfg.salesforce.mode === "simulate") {
        results.push({ object: step.object, simulated: true, body });
        continue;
      }
      try {
        const created = await withSalesforce(
          ctx,
          async (sf) => {
            const res = await sf.create(step.object, body);
            return { id: res.id, url: sf.recordUrl(res.id) };
          },
          actAs,
        );
        results.push({ object: step.object, ...created });
      } catch (err) {
        const message = errorMessage(err);
        results.push({ object: step.object, error: message, body });
        if (i === 0) {
          fatal = message;
          break;
        }
        console.warn(`${step.object} not created`, message);
        warnings.push(`${step.object.replace(/__c$/, "").replace(/_/g, " ")} was not created`);
      }
    }

    // Attach the receipt/photo to the first record that asks for it.
    const fileIds: string[] = form.fileIds ?? [];
    if (!fatal && fileIds.length) {
      const target = results.find((r, idx) => steps[idx]?.attachFile && (r.id || r.simulated)) ?? results[0];
      const linkTo = target?.id ?? context.recordId;
      try {
        const info = await slack.fileInfo(fileIds[0]);
        const file = info.file;
        if (cfg.salesforce.mode === "live" && linkTo) {
          const bytes = await slack.download(file.url_private_download, cfg.collections.maxFileBytes);
          const uploaded = await withSalesforce(
            ctx,
            (sf) =>
              sf.uploadFile({
                title: `${OUTCOME_LABEL[outcome]} — ${visit.loanNumber}`,
                fileName: file.name ?? "proof",
                base64: bytesToBase64(new Uint8Array(bytes)),
                linkTo: linkTo as string,
              }),
            actAs,
          );
          if (target) target.file = uploaded.id;
        } else if (target) {
          target.file = `${file.name} (not uploaded — ${cfg.salesforce.mode === "live" ? "no Salesforce record to attach to" : `SF_MODE=${cfg.salesforce.mode}`})`;
        }
      } catch (err) {
        console.warn("photo attach failed", errorMessage(err));
        warnings.push("The photo could not be attached");
      }
    }

    const ok = !fatal;
    await ctx.runMutation(internal.collections.model.finishSave, { visitId, ok, sfResults: results, error: fatal });
    await audit(ctx, `collections.outcome.${outcome.toLowerCase()}`, ok, {
      actorSlackId: visit.agentSlackId,
      target: visit.loanNumber,
      detail: { results: results.map(({ body, ...r }) => r), warnings, error: fatal },
    });

    const saved = (await ctx.runQuery(internal.collections.model.get, { visitId }))!;
    const links = results
      .map((r) => (r.url ? `<${r.url}|${r.object}>` : r.simulated ? `${r.object} (simulated)` : ""))
      .filter(Boolean);

    if (viewId) {
      try {
        await slack.updateView(
          viewId,
          ok
            ? savedView(saved, links, warnings)
            : progressView("Not saved", `⚠️ Salesforce could not save this outcome just now.\n\nNothing was recorded. Use *Retry* on your visit list, or tell your manager if it keeps failing.`),
        );
      } catch (err) {
        // The agent may have closed the modal; the day card shows the result anyway.
        console.info("modal update skipped", errorMessage(err));
      }
    }

    if (fatal) console.warn("outcome not saved", visit.loanNumber, fatal);
    await postSyncLog(
      ctx,
      `${ok ? "Visit logged" : "Visit not saved"}: ${visit.customerName} (${visit.loanNumber})`,
      visitLogBlocks({
        visit: saved,
        agentName: identity?.sfName ?? identity?.slackName,
        ok,
        links,
        hadWarnings: warnings.length > 0,
        simulated: cfg.salesforce.mode !== "live",
        offsetMinutes: cfg.utcOffsetMinutes,
        loggedAt: Date.now(),
      }),
    );

    if (ok) await followUps(ctx, saved, results, identity);
    await ctx.runAction(internal.collections.actions.refreshAgent, { agentSlackId: visit.agentSlackId, dayKey: visit.dayKey });
  },
});

/** Posts to the managers' channel when one is set, otherwise DMs the associate's manager(s). */
async function notifyManagers(ctx: ActionCtx, text: string, blocks: any[], identity: Doc<"identities"> | null) {
  const cfg = getConfig();
  const slack = slackClient(ctx);
  const targets = cfg.slack.managerChannel ? [cfg.slack.managerChannel] : identity?.managerSlackId ? [identity.managerSlackId] : cfg.slack.managerIds;
  for (const t of targets) {
    try {
      await slack.postMessage(t, text, blocks);
    } catch (err) {
      console.warn("manager notice failed", errorMessage(err));
    }
  }
}

/** "Start my day" pressed: tell the manager when, and what the day holds. */
export const announceDayStart = internalAction({
  args: { agentSlackId: v.string(), dayKey: v.string() },
  handler: async (ctx, { agentSlackId, dayKey }) => {
    const cfg = getConfig();
    const { visits, day } = await ctx.runQuery(internal.collections.model.forAgentDay, { agentSlackId, dayKey });
    if (!day?.startedAt) return;
    let identity: Doc<"identities"> | null = null;
    try {
      identity = await resolveSlackUser(ctx, agentSlackId);
    } catch (err) {
      console.warn("identity lookup failed", errorMessage(err));
    }
    const overdue = visits.reduce((sum, x) => sum + (x.overdueAmount ?? 0), 0);
    const time = formatDateTime(day.startedAt, cfg.utcOffsetMinutes).split(", ")[1];
    const first = [...visits].sort((a, b) => (b.dpd ?? 0) - (a.dpd ?? 0))[0];
    await notifyManagers(ctx, `${identity?.slackName ?? "A field collection associate"} started their day at ${time}`, [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `🟢 *<@${agentSlackId}> started their day at ${time}* · ${formatDate(dayKey)}\n${visits.length} visit${visits.length === 1 ? "" : "s"} assigned · ${inr(overdue)} overdue in total${first ? ` · most overdue: *${esc(first.customerName)}* (${first.dpd ?? "?"} days)` : ""}`,
        },
      },
    ], identity);
  },
});

async function followUps(ctx: ActionCtx, visit: Doc<"visits">, results: StepResult[], identity: Doc<"identities"> | null) {
  const cfg = getConfig();
  const d = visit.outcomeDetails ?? {};
  const offset = cfg.utcOffsetMinutes;
  let fast = 0;
  const at = (day: string) =>
    cfg.collections.fastReminders ? Date.now() + 60_000 + 30_000 * fast++ : localTimeOnDay(day, cfg.collections.reminderTime, offset);

  if (visit.outcome === "PTP" && d.ptpDate) {
    await ctx.runMutation(internal.collections.model.scheduleReminder, { kind: "ptp_eve", visitId: visit._id, slackUserId: visit.agentSlackId, runAt: at(addDays(d.ptpDate, -1)) });
    await ctx.runMutation(internal.collections.model.scheduleReminder, { kind: "ptp_due", visitId: visit._id, slackUserId: visit.agentSlackId, runAt: at(d.ptpDate) });
  }
  if (visit.outcome === "NOT_AVAILABLE" && d.revisitDate) {
    await ctx.runMutation(internal.collections.model.scheduleReminder, { kind: "revisit", visitId: visit._id, slackUserId: visit.agentSlackId, runAt: at(d.revisitDate) });
  }
  if (visit.outcome === "NOT_AVAILABLE") {
    // Second miss on the same account: the manager hears about it without the associate reporting it.
    const prior: Doc<"visits">[] = await ctx.runQuery(internal.collections.model.priorMisses, { externalKey: visit.externalKey, beforeDay: visit.dayKey });
    if (prior.length) {
      const last = prior[0];
      const text = `🚪 *Customer not available again* · *${esc(visit.customerName)}* (\`${esc(visit.loanNumber)}\`)`;
      await notifyManagers(ctx, `Customer not available again: ${visit.customerName} (${visit.loanNumber})`, [
        { type: "section", text: { type: "mrkdwn", text: `${text}\nLogged by <@${visit.agentSlackId}>. This is miss number *${prior.length + 1}* on this account; the last one was on ${formatDate(last.dayKey)}.` } },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Product*\n${esc(visit.product ?? "—")}` },
            { type: "mrkdwn", text: `*Overdue*\n${inr(visit.overdueAmount)}${visit.dpd !== undefined ? ` · ${visit.dpd} days` : ""}` },
            { type: "mrkdwn", text: `*Visit location*\n${esc(visit.address ?? "—")}` },
            { type: "mrkdwn", text: `*Next revisit*\n${d.revisitDate ? formatDate(d.revisitDate) : "not set"}` },
          ],
        },
        ...(d.remarks || last.outcomeDetails?.remarks
          ? [{ type: "context", elements: [{ type: "mrkdwn", text: [d.remarks ? `Today: “${esc(String(d.remarks))}”` : "", last.outcomeDetails?.remarks ? `Last time: “${esc(String(last.outcomeDetails.remarks))}”` : ""].filter(Boolean).join("\n") }] }]
          : []),
      ], identity);
      await audit(ctx, "collections.repeat_miss", true, { actorSlackId: visit.agentSlackId, target: visit.loanNumber, detail: { misses: prior.length + 1 } });
    }
  }
  if (visit.outcome === "REFUSED") {
    const slack = slackClient(ctx);
    const caseResult = results.find((r) => r.object === "Case");
    const recordLink = visit.recordId && SF_ID.test(visit.recordId) ? results.find((r) => r.url)?.url : undefined;
    if (cfg.slack.escalationChannel) {
      try {
        const blocks = escalationBlocks({
          visit,
          agentSlackId: visit.agentSlackId,
          caseLink: caseResult?.url ? `<${caseResult.url}|Case>` : caseResult?.simulated ? "Case (simulated)" : undefined,
          recordLink: recordLink ? `<${recordLink}|Visit record>` : undefined,
          offsetMinutes: offset,
        });
        const res = await slack.postMessage(cfg.slack.escalationChannel, `Refusal: ${visit.loanNumber} (${visit.customerName})`, blocks);
        await ctx.runMutation(internal.collections.model.saveEscalation, { visitId: visit._id, channel: res.channel, ts: res.ts, caseId: caseResult?.id });
      } catch (err) {
        await audit(ctx, "collections.escalation.post", false, { target: visit.loanNumber, detail: errorMessage(err) });
      }
    }
    const managers = identity?.managerSlackId ? [identity.managerSlackId] : cfg.slack.managerIds;
    for (const manager of managers) {
      try {
        await slack.postMessage(
          manager,
          `⛔ ${visit.customerName} (${visit.loanNumber}) refused to pay — logged by <@${visit.agentSlackId}>.`,
          [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `⛔ *Refusal logged by <@${visit.agentSlackId}>*\n*${esc(visit.customerName)}* · \`${esc(visit.loanNumber)}\` · ${esc(d.reason ?? "")}\n>${esc(d.remarks ?? "")}${cfg.slack.escalationChannel ? `\nEscalated to <#${cfg.slack.escalationChannel}>.` : ""}`,
              },
            },
          ],
        );
      } catch (err) {
        console.warn("manager DM failed", errorMessage(err));
      }
    }
  }
}

export const takeEscalation = internalAction({
  args: { visitId: v.id("visits"), slackUserId: v.string(), channel: v.string(), ts: v.string() },
  handler: async (ctx, { visitId, slackUserId, channel, ts }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const res = await ctx.runMutation(internal.collections.model.takeEscalation, { visitId, slackUserId });
    if (!res.ok) {
      await slack.postEphemeral(channel, slackUserId, res.reason);
      return;
    }
    const visit = await ctx.runQuery(internal.collections.model.get, { visitId });
    if (!visit) return;
    const caseResult = (visit.sfResults ?? []).find((r: any) => r.object === "Case");
    await slack.update(
      channel,
      ts,
      `Refusal: ${visit.loanNumber} — owned by ${slackUserId}`,
      escalationBlocks({
        visit,
        agentSlackId: visit.agentSlackId,
        caseLink: caseResult?.url ? `<${caseResult.url}|Case>` : undefined,
        ownerSlackId: slackUserId,
        offsetMinutes: cfg.utcOffsetMinutes,
      }),
    );
    await audit(ctx, "collections.escalation.owned", true, { actorSlackId: slackUserId, target: visit.loanNumber });
  },
});

export const sendReminder = internalAction({
  args: { reminderId: v.id("reminders") },
  handler: async (ctx, { reminderId }) => {
    const data: { reminder: Doc<"reminders">; visit: Doc<"visits"> | null } | null = await ctx.runQuery(
      internal.collections.model.getReminder,
      { reminderId },
    );
    if (!data || data.reminder.status !== "scheduled" || !data.visit) return;
    const { reminder, visit } = data;
    const d = visit.outcomeDetails ?? {};
    const line = `*${esc(visit.customerName)}* · \`${esc(visit.loanNumber)}\``;
    const text =
      reminder.kind === "ptp_eve"
        ? `🤝 Tomorrow (${formatDate(d.ptpDate)}) ${line} promised to pay ${inr(d.amount)}. Plan the follow-up visit or call.`
        : reminder.kind === "ptp_due"
          ? `🤝 Today ${line} promised to pay ${inr(d.amount)}. Follow up and log the result when it is collected.`
          : `🚪 Revisit due today: ${line} was not available on ${formatDate(visit.dayKey)}.`;
    try {
      await slackClient(ctx).postMessage(reminder.slackUserId, text.replace(/\*/g, ""), [{ type: "section", text: { type: "mrkdwn", text } }]);
      await ctx.runMutation(internal.collections.model.setReminderStatus, { reminderId, status: "sent" });
    } catch (err) {
      await ctx.runMutation(internal.collections.model.setReminderStatus, { reminderId, status: "failed" });
      await audit(ctx, `collections.reminder.${reminder.kind}`, false, { target: visit.loanNumber, detail: errorMessage(err) });
    }
  },
});

// ---------------------------------------------------------------------------
// Allocation: from Salesforce (SOQL) or a CSV uploaded in Slack
// ---------------------------------------------------------------------------

export type AllocationResult = { dayKey: string; rows: number; agents: number; inserted: number; updated: number; removed: number; unresolved: string[]; errors: string[] };

async function storeAllocation(ctx: ActionCtx, dayKey: string, source: "salesforce" | "upload", rows: any[]) {
  let inserted = 0;
  let updated = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const res = await ctx.runMutation(internal.collections.model.upsertAllocation, { dayKey, source, rows: rows.slice(i, i + 200) });
    inserted += res.inserted;
    updated += res.updated;
  }
  const { removed } = await ctx.runMutation(internal.collections.model.pruneAllocation, {
    dayKey,
    source,
    keepKeys: rows.map((r) => r.externalKey),
  });
  return { inserted, updated, removed };
}

const num = (val: unknown) => {
  if (val === null || val === undefined || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
};
const strOrUndef = (val: unknown) => (val === null || val === undefined || val === "" ? undefined : String(val));

export const syncAllocation = internalAction({
  args: { dayKey: v.optional(v.string()), notify: v.boolean(), requestedBy: v.optional(v.string()) },
  handler: async (ctx, { dayKey, notify, requestedBy }): Promise<AllocationResult> => {
    const cfg = getConfig();
    const day = dayKey ?? today();
    const result: AllocationResult = { dayKey: day, rows: 0, agents: 0, inserted: 0, updated: 0, removed: 0, unresolved: [], errors: [] };
    if (cfg.collections.source !== "salesforce" || !cfg.collections.allocationSoql) {
      result.errors.push("Allocation source is CSV upload (HFC_ALLOCATION_SOURCE=upload) — nothing to sync from Salesforce.");
      return result;
    }
    if (!sfReadsEnabled()) {
      result.errors.push("Salesforce is not configured.");
      return result;
    }
    const f = { recordId: "Id", agentSfUserId: "OwnerId", ...cfg.collections.allocationFields };
    const soql = cfg.collections.allocationSoql.replaceAll("{today}", day);
    let records: any[];
    try {
      records = await withSalesforce(ctx, (sf) => sf.query(soql, 10000));
    } catch (err) {
      result.errors.push(errorMessage(err));
      await audit(ctx, "collections.allocation.sync", false, { actorSlackId: requestedBy, detail: errorMessage(err) });
      return result;
    }
    result.rows = records.length;
    const slackFor = new Map<string, string | null>();
    const rows: any[] = [];
    for (const rec of records) {
      const agentSf = strOrUndef(f.agentSfUserId ? readPath(rec, f.agentSfUserId) : undefined);
      const agentEmail = strOrUndef(f.agentEmail ? readPath(rec, f.agentEmail) : undefined);
      const key = agentSf ?? agentEmail ?? "";
      if (!slackFor.has(key)) {
        let id: string | null = null;
        try {
          id = agentSf ? await resolveSfUser(ctx, agentSf) : agentEmail ? await slackIdForEmail(ctx, agentEmail) : null;
        } catch (err) {
          console.warn("agent lookup failed", key, errorMessage(err));
          result.errors.push(`Could not find a Slack account for ${key}`);
        }
        slackFor.set(key, id);
        if (!id) result.unresolved.push(key || "(no agent on record)");
      }
      const agentSlackId = slackFor.get(key);
      if (!agentSlackId) continue;
      const recordId = strOrUndef(readPath(rec, f.recordId!));
      const loanNumber = strOrUndef(f.loanNumber ? readPath(rec, f.loanNumber) : undefined) ?? recordId ?? "—";
      rows.push({
        agentSlackId,
        agentSfUserId: agentSf,
        externalKey: recordId ?? loanNumber,
        recordId,
        loanNumber,
        customerName: strOrUndef(f.customerName ? readPath(rec, f.customerName) : undefined) ?? "Customer",
        product: strOrUndef(f.product ? readPath(rec, f.product) : undefined),
        dpd: num(f.dpd ? readPath(rec, f.dpd) : undefined),
        bucket: strOrUndef(f.bucket ? readPath(rec, f.bucket) : undefined),
        overdueAmount: num(f.overdueAmount ? readPath(rec, f.overdueAmount) : undefined),
        emiAmount: num(f.emiAmount ? readPath(rec, f.emiAmount) : undefined),
        address: strOrUndef(f.address ? readPath(rec, f.address) : undefined),
        phone: strOrUndef(f.phone ? readPath(rec, f.phone) : undefined),
      });
    }
    Object.assign(result, await storeAllocation(ctx, day, "salesforce", rows));
    const agents = [...new Set(rows.map((r) => r.agentSlackId))];
    result.agents = agents.length;
    await audit(ctx, "collections.allocation.sync", true, { actorSlackId: requestedBy, detail: { ...result } });
    if (notify) {
      for (const agent of agents) await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: agent, dayKey: day, repost: true, intro: "Good morning — here is your visit list for today." });
    }
    return result;
  },
});

export const importCsv = internalAction({
  args: { fileId: v.string(), dayKey: v.string(), notify: v.boolean(), requestedBy: v.string() },
  handler: async (ctx, { fileId, dayKey, notify, requestedBy }) => {
    const slack = slackClient(ctx);
    const result: AllocationResult = { dayKey, rows: 0, agents: 0, inserted: 0, updated: 0, removed: 0, unresolved: [], errors: [] };
    try {
      const info = await slack.fileInfo(fileId);
      const bytes = await slack.download(info.file.url_private_download, 5 * 1024 * 1024);
      const { rows: parsed, errors } = mapAllocationCsv(new TextDecoder().decode(bytes));
      result.errors.push(...errors);
      result.rows = parsed.length;
      const rows: any[] = [];
      const cache = new Map<string, string | null>();
      for (const r of parsed) {
        let agentSlackId = r.agentSlackId ?? null;
        if (!agentSlackId && r.agentEmail) {
          if (!cache.has(r.agentEmail)) cache.set(r.agentEmail, await slackIdForEmail(ctx, r.agentEmail));
          agentSlackId = cache.get(r.agentEmail) ?? null;
          if (!agentSlackId && !result.unresolved.includes(r.agentEmail)) result.unresolved.push(r.agentEmail);
        }
        if (!agentSlackId) continue;
        const { agentEmail: _e, agentSlackId: _s, ...rest } = r;
        rows.push({ ...rest, agentSlackId, externalKey: r.recordId ?? r.loanNumber });
      }
      Object.assign(result, await storeAllocation(ctx, dayKey, "upload", rows));
      const agents = [...new Set(rows.map((r) => r.agentSlackId))];
      result.agents = agents.length;
      if (notify && dayKey === today()) {
        for (const agent of agents) await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: agent, dayKey, repost: true, intro: "Your visit list for today has been updated." });
      }
      await audit(ctx, "collections.allocation.upload", true, { actorSlackId: requestedBy, detail: { ...result } });
    } catch (err) {
      result.errors.push(errorMessage(err));
      await audit(ctx, "collections.allocation.upload", false, { actorSlackId: requestedBy, detail: errorMessage(err) });
    }
    await slack.postMessage(requestedBy, `Allocation for ${formatDate(dayKey)}: ${result.inserted} new, ${result.updated} updated, ${result.removed} removed.`, allocationReport(result));
    await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: requestedBy });
  },
});

export function allocationReport(r: AllocationResult): any[] {
  const lines = [
    `*Allocation for ${formatDate(r.dayKey)}*`,
    `${r.rows} rows read · ${r.agents} associates · ${r.inserted} new · ${r.updated} updated · ${r.removed} removed`,
  ];
  if (r.unresolved.length) lines.push(`⚠️ No Slack user found for: ${r.unresolved.slice(0, 15).map(esc).join(", ")}${r.unresolved.length > 15 ? "…" : ""}`);
  for (const e of r.errors.slice(0, 10)) lines.push(`⚠️ ${esc(e)}`);
  return [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } }];
}

// ---------------------------------------------------------------------------
// Scheduled checkpoints: morning list, nudges, end-of-day escalation
// ---------------------------------------------------------------------------

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Runs every 5 minutes from crons.ts. Idempotent per day and checkpoint. */
export const tick = internalAction({
  args: {},
  handler: async (ctx) => {
    const cfg = getConfig();
    if (!cfg.collections.enabled || !cfg.slack.botToken || !cfg.collections.autoCheckpoints) return;
    const now = Date.now();
    const p = localParts(now, cfg.utcOffsetMinutes);
    if (!cfg.collections.workDays.includes(p.weekday)) return;
    const day = toDayKey(now, cfg.utcOffsetMinutes);
    const minutes = p.hour * 60 + p.minute;
    const inWindow = (hhmm: string, windowMin: number) => minutes >= toMinutes(hhmm) && minutes < toMinutes(hhmm) + windowMin;

    if (inWindow(cfg.collections.dayStart, 180) && (await ctx.runMutation(internal.collections.model.claimCheckpoint, { dayKey: day, name: "day_start" }))) {
      await ctx.runAction(internal.collections.actions.runCheckpoint, { name: "day_start", dayKey: day });
    }
    for (const t of cfg.collections.nudgeTimes) {
      if (inWindow(t, 90) && (await ctx.runMutation(internal.collections.model.claimCheckpoint, { dayKey: day, name: `nudge_${t}` }))) {
        await ctx.runAction(internal.collections.actions.runCheckpoint, { name: `nudge_${t}`, dayKey: day });
      }
    }
  },
});

/** Runs one checkpoint. Also callable by an admin (`/hfc nudge 18:00`). */
export const runCheckpoint = internalAction({
  args: { name: v.string(), dayKey: v.optional(v.string()) },
  handler: async (ctx, { name, dayKey }): Promise<{ agentsNudged: number; managersNotified: number }> => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const day = dayKey ?? today();
    const out = { agentsNudged: 0, managersNotified: 0 };

    if (name === "day_start") {
      if (cfg.collections.source === "salesforce") {
        const res = await ctx.runAction(internal.collections.actions.syncAllocation, { dayKey: day, notify: true });
        out.agentsNudged = res.agents;
        if (res.errors.length || res.unresolved.length) {
          for (const admin of cfg.slack.adminIds) await slack.postMessage(admin, "Morning allocation sync finished with warnings", allocationReport(res)).catch(() => {});
        }
      } else {
        const rows = await ctx.runQuery(internal.collections.model.daySummary, { dayKey: day });
        for (const r of rows) {
          await ctx.runAction(internal.collections.actions.sendDayCard, { agentSlackId: r.agentSlackId, dayKey: day, repost: true, intro: "Good morning — here is your visit list for today." });
          out.agentsNudged++;
        }
      }
      return out;
    }

    const time = name.replace(/^nudge_/, "");
    const index = cfg.collections.nudgeTimes.indexOf(time);
    const isFirst = index === 0;
    const isLast = index === cfg.collections.nudgeTimes.length - 1 || index === -1;
    const rows = await ctx.runQuery(internal.collections.model.daySummary, { dayKey: day });

    for (const r of rows) {
      if (r.pending === 0) continue;
      if (isFirst && (r.startedAt || r.logged > 0)) continue;
      const fresh = await ctx.runMutation(internal.collections.model.recordNudge, { agentSlackId: r.agentSlackId, dayKey: day, nudge: name });
      if (!fresh) continue;
      const text = isFirst
        ? `⏰ You have *${r.assigned}* visits today and have not started yet.`
        : isLast
          ? `🔔 Day closing: *${r.pending}* of your ${r.assigned} visits are not logged yet. Log them now — your manager sees the end-of-day position.`
          : `🔔 Progress check: *${r.logged}/${r.assigned}* visits logged, *${r.pending}* pending.`;
      try {
        await slack.postMessage(r.agentSlackId, text.replace(/\*/g, ""), [
          { type: "section", text: { type: "mrkdwn", text } },
          { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Show my visits" }, action_id: A.refreshCard, value: day, style: "primary" }] },
        ]);
        out.agentsNudged++;
      } catch (err) {
        await audit(ctx, "collections.nudge", false, { target: r.agentSlackId, detail: errorMessage(err) });
      }
    }

    if (isLast) {
      // End of day: each manager gets their team's position; unmapped agents
      // go to the default managers.
      const identities: Doc<"identities">[] = await ctx.runQuery(internal.core.identity.list, {});
      const managerOf = new Map(identities.map((i) => [i.slackUserId, i.managerSlackId]));
      const byManager = new Map<string, typeof rows>();
      for (const r of rows) {
        const managers = managerOf.get(r.agentSlackId) ? [managerOf.get(r.agentSlackId)!] : cfg.slack.managerIds;
        for (const m of managers) byManager.set(m, [...(byManager.get(m) ?? []), r]);
      }
      for (const [manager, team] of byManager) {
        const open = team.filter((t) => t.pending > 0).length;
        try {
          await slack.postMessage(manager, `End of day: ${open} of ${team.length} associates have visits not logged.`, [
            { type: "section", text: { type: "mrkdwn", text: `*End-of-day collections position* — ${open} of ${team.length} associates still have visits not logged.` } },
            ...teamBlocks(day, team, cfg.utcOffsetMinutes).slice(1),
          ]);
          out.managersNotified++;
        } catch (err) {
          await audit(ctx, "collections.manager_summary", false, { target: manager, detail: errorMessage(err) });
        }
      }
    }
    await audit(ctx, `collections.checkpoint.${name}`, true, { detail: out });
    return out;
  },
});
