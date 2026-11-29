// Credit deviation approvals on top of Salesforce's standard Approval Process.
//
//   Salesforce creates a ProcessInstanceWorkitem (any step, any level)
//     -> poll (every minute, or immediately via the webhook) picks it up
//     -> the approver (User, or every member of a Queue) gets a DM with the
//        record's key fields, the submitter's justification, prior decisions
//        and the attached documents
//     -> Approve / Reject (comment required) is sent to /process/approvals,
//        as the approver when SF_ACT_AS_APPROVER=true
//     -> the next level's work item is picked up by the next poll; the
//        submitter is told when the request is finally approved or rejected
//     -> anything decided directly in Salesforce updates the Slack card too.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { errorMessage, sfReadsEnabled, slackClient, withSalesforce } from "../core/clients";
import { resolveQueueMembers, resolveSfUser, resolveSlackUser } from "../core/identity";
import { getConfig } from "../lib/config";
import { SalesforceAuthError, SalesforceClient, readPath, soqlString } from "../lib/salesforce";
import { esc } from "../lib/slackApi";
import { formatDate, formatDateTime, inr, parseSfDateTime } from "../lib/time";
import { approvalBlocks, approvalLogBlocks, questionBlocks, type ApprovalDetail } from "./ui";

async function audit(ctx: ActionCtx, action: string, ok: boolean, extra: { actorSlackId?: string; target?: string; detail?: any } = {}) {
  await ctx.runMutation(internal.core.store.audit, { action, ok, ...extra });
}

const WORKITEM_SOQL_FIELDS = [
  "Id",
  "CreatedDate",
  "ActorId",
  "Actor.Name",
  "Actor.Type",
  "ProcessInstanceId",
  "ProcessInstance.TargetObjectId",
  "ProcessInstance.TargetObject.Name",
  "ProcessInstance.TargetObject.Type",
  "ProcessInstance.ProcessDefinition.DeveloperName",
  "ProcessInstance.ProcessDefinition.Name",
  "ProcessInstance.SubmittedById",
  "ProcessInstance.SubmittedBy.Name",
].join(", ");

/** SOQL datetime literal (no quotes, no milliseconds). */
export function soqlDateTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Pending work items, oldest first. With `sinceMs`, only items created at or
 * after it — the poll keeps a cursor so a backlog of old, already-routed
 * items can never crowd new ones out of the LIMIT window.
 */
export function workitemQuery(processNames: string[], limit: number, sinceMs?: number): string {
  const filter = processNames.length
    ? ` AND ProcessInstance.ProcessDefinition.DeveloperName IN (${processNames.map(soqlString).join(", ")})`
    : "";
  const since = sinceMs !== undefined ? ` AND CreatedDate >= ${soqlDateTime(sinceMs)}` : "";
  return `SELECT ${WORKITEM_SOQL_FIELDS} FROM ProcessInstanceWorkitem WHERE ProcessInstance.Status = 'Pending'${filter}${since} ORDER BY CreatedDate ASC LIMIT ${limit}`;
}

export function mapWorkitem(r: any) {
  return {
    workitemId: r.Id as string,
    processInstanceId: r.ProcessInstanceId as string,
    processName: (readPath(r, "ProcessInstance.ProcessDefinition.Name") ?? readPath(r, "ProcessInstance.ProcessDefinition.DeveloperName") ?? "Approval") as string,
    targetId: readPath(r, "ProcessInstance.TargetObjectId") as string,
    targetType: (readPath(r, "ProcessInstance.TargetObject.Type") ?? "Record") as string,
    targetName: (readPath(r, "ProcessInstance.TargetObject.Name") ?? readPath(r, "ProcessInstance.TargetObjectId")) as string,
    actorSfId: r.ActorId as string,
    actorName: (readPath(r, "Actor.Name") ?? r.ActorId) as string,
    actorType: (readPath(r, "Actor.Type") ?? "User") as string,
    submitterSfId: (readPath(r, "ProcessInstance.SubmittedById") ?? undefined) as string | undefined,
    submitterName: (readPath(r, "ProcessInstance.SubmittedBy.Name") ?? undefined) as string | undefined,
    sfCreatedAt: parseSfDateTime(r.CreatedDate),
  };
}

// ---------------------------------------------------------------------------
// Detail: fields, justification, history, documents
// ---------------------------------------------------------------------------

async function fieldLabels(ctx: ActionCtx, sf: SalesforceClient, objectType: string) {
  const key = `describe:${objectType}`;
  const cached = await ctx.runQuery(internal.core.store.kvGet, { key });
  if (cached && Date.now() - cached.updatedAt < 24 * 3600_000) return cached.value as Record<string, { label: string; type: string; rel?: string }>;
  const d = await sf.describe(objectType);
  const map: Record<string, { label: string; type: string; rel?: string }> = {};
  for (const f of d.fields) {
    map[f.name] = { label: f.label, type: f.type };
    if (f.relationshipName) map[`rel:${f.relationshipName}`] = { label: String(f.label).replace(/ ID$/, ""), type: "reference" };
  }
  await ctx.runMutation(internal.core.store.kvSet, { key, value: map });
  return map;
}

export function formatFieldValue(value: unknown, type?: string): string {
  if (value === null || value === undefined || value === "") return "";
  if (type === "currency") return inr(Number(value));
  if (type === "date" || type === "datetime") return formatDate(String(value));
  if (type === "boolean") return value ? "Yes" : "No";
  if (type === "percent") return `${value}%`;
  if (typeof value === "number") return value.toLocaleString("en-IN");
  return String(value);
}

export async function fetchDetail(
  ctx: ActionCtx,
  a: Pick<Doc<"approvals">, "targetId" | "targetType" | "processInstanceId">,
): Promise<ApprovalDetail> {
  const cfg = getConfig();
  const detail: ApprovalDetail = { fields: [], history: [], documents: [] };
  await withSalesforce(ctx, async (sf) => {
    detail.recordUrl = sf.recordUrl(a.targetId);
    // Entries are "Field" or "Field|Label" (label override, e.g. "NextStep|Deviation").
    const specs = (cfg.approvals.displayFields[a.targetType] ?? cfg.approvals.displayFields["*"] ?? [])
      .map((entry) => {
        const [field, ...label] = entry.split("|");
        return { field: field.trim(), label: label.join("|").trim() || undefined };
      })
      .filter((x) => /^[A-Za-z0-9_.]+$/.test(x.field));
    const wanted = specs.map((x) => x.field);
    if (wanted.length && /^[A-Za-z0-9_]+$/.test(a.targetType)) {
      try {
        const labels = await fieldLabels(ctx, sf, a.targetType);
        const rows = await sf.query(`SELECT Id, ${wanted.join(", ")} FROM ${a.targetType} WHERE Id = ${soqlString(a.targetId)} LIMIT 1`);
        const rec = rows[0] ?? {};
        for (const f of wanted) {
          const [head, ...rest] = f.split(".");
          const meta = rest.length ? labels[`rel:${head}`] : labels[f];
          const label =
            specs.find((x) => x.field === f)?.label ??
            (rest.length ? `${meta?.label ?? head}${rest.join(".") === "Name" ? "" : ` ${rest.join(".")}`}` : (meta?.label ?? f));
          detail.fields.push({ label, value: formatFieldValue(readPath(rec, f), rest.length ? undefined : meta?.type) });
        }
      } catch (err) {
        console.warn("approval detail fields not readable", errorMessage(err));
        detail.fields.push({ label: "Details", value: "Open the record in Salesforce" });
      }
    }
    const steps = await sf.query(
      `SELECT StepStatus, Comments, Actor.Name, CreatedDate FROM ProcessInstanceStep WHERE ProcessInstanceId = ${soqlString(a.processInstanceId)} ORDER BY CreatedDate ASC LIMIT 50`,
    );
    for (const s of steps) {
      detail.history.push({ status: s.StepStatus, actor: readPath(s, "Actor.Name") as string, comments: s.Comments ?? undefined, at: s.CreatedDate });
    }
    detail.justification = steps.find((s: any) => s.StepStatus === "Started")?.Comments ?? undefined;
    const approvedSoFar = steps.filter((s: any) => s.StepStatus === "Approved").length;
    detail.stepLabel = `Level ${approvedSoFar + 1}`;
    try {
      const docs = await sf.query(
        `SELECT ContentDocumentId, ContentDocument.Title, ContentDocument.FileExtension, ContentDocument.ContentSize FROM ContentDocumentLink WHERE LinkedEntityId = ${soqlString(a.targetId)} ORDER BY SystemModstamp DESC LIMIT 10`,
      );
      for (const d of docs) {
        const title = readPath(d, "ContentDocument.Title") as string;
        const ext = readPath(d, "ContentDocument.FileExtension") as string | undefined;
        detail.documents.push({
          title: ext ? `${title}.${ext}` : title,
          url: `${sf.instanceUrl}/lightning/r/ContentDocument/${d.ContentDocumentId}/view`,
          size: readPath(d, "ContentDocument.ContentSize") as number | undefined,
        });
      }
    } catch (err) {
      console.info("documents not readable", errorMessage(err));
    }
  });
  return detail;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

async function notifyAdmins(ctx: ActionCtx, text: string) {
  const cfg = getConfig();
  const slack = slackClient(ctx);
  const targets = cfg.slack.approvalsLogChannel ? [cfg.slack.approvalsLogChannel] : cfg.slack.adminIds;
  for (const t of targets) await slack.postMessage(t, text.replace(/\*/g, ""), [{ type: "section", text: { type: "mrkdwn", text } }]).catch(() => {});
}

export const route = internalAction({
  args: { approvalId: v.id("approvals") },
  handler: async (ctx, { approvalId }) => {
    const cfg = getConfig();
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a || (a.status !== "new" && a.status !== "unrouted")) return;
    try {
      let approvers: string[] = [];
      if (a.actorType === "Queue") approvers = await resolveQueueMembers(ctx, a.actorSfId);
      else {
        const id = await resolveSfUser(ctx, a.actorSfId);
        if (id) approvers = [id];
      }
      if (!approvers.length) {
        const first = await ctx.runMutation(internal.approvals.model.setUnrouted, {
          approvalId,
          reason: `No Slack account matches approver ${a.actorName}`,
        });
        if (first) {
          await notifyAdmins(ctx, 
            `⚠️ *${esc(a.targetName)}* (${esc(a.processName)}) is waiting on *${esc(a.actorName)}*, but no Slack account matches that Salesforce ${a.actorType === "Queue" ? "queue's members" : "user"}. Link them with \`${cfg.slack.slashCommand} link @person salesforce.username\` — it will be routed on the next check.`,
          );
          await audit(ctx, "approvals.unrouted", false, { target: a.workitemId, detail: { actor: a.actorName } });
        }
        return;
      }
      const detail = await fetchDetail(ctx, a);
      const slack = slackClient(ctx);
      const messages: { channel: string; ts: string; slackUserId?: string }[] = [];
      const blocks = approvalBlocks({ title: cfg.approvals.title, approval: a, detail, offsetMinutes: cfg.utcOffsetMinutes });
      for (const approver of approvers) {
        const res = await slack.postMessage(approver, `${cfg.approvals.title}: ${a.targetName} needs your decision`, blocks);
        messages.push({ channel: res.channel, ts: res.ts, slackUserId: approver });
      }
      await ctx.runMutation(internal.approvals.model.setRouted, { approvalId, approverSlackIds: approvers, messages, detail });
      if (cfg.slack.approvalsLogChannel) {
        await slack
          .postMessage(
            cfg.slack.approvalsLogChannel,
            `New request for review: ${a.targetName}`,
            approvalLogBlocks({ kind: "routed", approval: a, detail, offsetMinutes: cfg.utcOffsetMinutes, approverSlackIds: approvers }),
          )
          .catch(() => {});
      }
      await audit(ctx, "approvals.routed", true, { target: a.workitemId, detail: { approvers, target: a.targetName } });
      for (const approver of approvers) await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: approver });
    } catch (err) {
      await ctx.runMutation(internal.approvals.model.setUnrouted, { approvalId, reason: errorMessage(err) });
      await audit(ctx, "approvals.route", false, { target: a.workitemId, detail: errorMessage(err) });
    }
  },
});

// ---------------------------------------------------------------------------
// Poll + reconcile
// ---------------------------------------------------------------------------

export const poll = internalAction({
  args: { reason: v.optional(v.string()) },
  handler: async (ctx, { reason }): Promise<{ skipped?: string; pending?: number; routed?: number; closed?: number; error?: string }> => {
    const cfg = getConfig();
    if (!cfg.approvals.enabled) return { skipped: "approvals disabled" };
    if (!sfReadsEnabled()) return { skipped: "Salesforce not configured" };
    if (!cfg.slack.botToken) return { skipped: "Slack not configured" };
    if (!(await ctx.runMutation(internal.core.store.acquireLock, { key: "approvals.poll", ttlMs: 5 * 60_000 }))) return { skipped: "another poll is running" };
    try {
      // Cursor: CreatedDate of the newest work item already seen. On first
      // run, look back HFC_APPROVALS_BACKFILL_DAYS so an install does not
      // flood approvers with months-old requests.
      const cursorRow = await ctx.runQuery(internal.core.store.kvGet, { key: "approvals.cursor" });
      const since: number = typeof cursorRow?.value === "number" ? cursorRow.value : Date.now() - cfg.approvals.backfillDays * 86_400_000;
      const limit = cfg.approvals.maxPerPoll;
      const rows = await withSalesforce(ctx, (sf) => sf.query(workitemQuery(cfg.approvals.processNames, limit, since), limit));
      const items = rows.map(mapWorkitem);
      const toRoute: Id<"approvals">[] = await ctx.runMutation(internal.approvals.model.upsertWorkitems, { items });
      const newest = Math.max(since, ...items.map((i) => i.sfCreatedAt ?? 0));
      await ctx.runMutation(internal.core.store.kvSet, { key: "approvals.cursor", value: newest });

      // Retry anything that could not be routed (e.g. approver not yet linked), at most every 10 minutes.
      const openRows: Doc<"approvals">[] = await ctx.runQuery(internal.approvals.model.open, {});
      for (const r of openRows) {
        const stale = Date.now() - r.updatedAt;
        if (!toRoute.includes(r._id) && ((r.status === "unrouted" && stale > 10 * 60_000) || (r.status === "new" && stale > 2 * 60_000))) toRoute.push(r._id);
      }
      for (const id of toRoute) await ctx.runAction(internal.approvals.actions.route, { approvalId: id });

      // Anything we routed that is no longer a pending work item was decided,
      // recalled or reassigned in Salesforce: bring the Slack card in step.
      const open: Doc<"approvals">[] = await ctx.runQuery(internal.approvals.model.open, {});
      const tracked = open.filter((o) => o.status !== "new");
      let closed = 0;
      for (let i = 0; i < tracked.length; i += 100) {
        const chunk = tracked.slice(i, i + 100);
        const still = await withSalesforce(ctx, (sf) =>
          sf.query(
            `SELECT Id, ActorId, Actor.Name, Actor.Type FROM ProcessInstanceWorkitem WHERE Id IN (${chunk.map((c) => soqlString(c.workitemId)).join(", ")})`,
          ),
        );
        const alive = new Map<string, any>(still.map((s: any) => [s.Id, s]));
        for (const row of chunk) {
          const current = alive.get(row.workitemId);
          if (!current) {
            await ctx.runAction(internal.approvals.actions.closeElsewhere, { approvalId: row._id });
            closed++;
          } else if (current.ActorId !== row.actorSfId) {
            await ctx.runAction(internal.approvals.actions.reassigned, {
              approvalId: row._id,
              actorSfId: current.ActorId,
              actorName: (readPath(current, "Actor.Name") ?? current.ActorId) as string,
              actorType: (readPath(current, "Actor.Type") ?? "User") as string,
            });
          }
        }
      }
      await ctx.runMutation(internal.core.store.kvSet, { key: "approvals.lastPoll", value: { at: Date.now(), pending: items.length, routed: toRoute.length, closed, reason } });
      return { pending: items.length, routed: toRoute.length, closed };
    } catch (err) {
      const message = errorMessage(err);
      await ctx.runMutation(internal.core.store.kvSet, { key: "approvals.lastPoll", value: { at: Date.now(), error: message, reason } });
      // Alert admins at most once an hour about a failing poll.
      const hourKey = `approvals.pollError:${new Date().toISOString().slice(0, 13)}`;
      if (await ctx.runMutation(internal.core.store.markOnce, { key: hourKey })) {
        // Logged for the admin console only; never posted into Slack channels.
        console.warn("approvals poll failed", message);
      }
      return { error: message };
    } finally {
      await ctx.runMutation(internal.core.store.releaseLock, { key: "approvals.poll" });
    }
  },
});

async function updateCards(ctx: ActionCtx, a: Doc<"approvals">, state?: { kind: "decided" | "closed" | "error" | "deciding"; text: string }) {
  const cfg = getConfig();
  const slack = slackClient(ctx);
  const detail = (a.detail ?? { fields: [], history: [], documents: [] }) as ApprovalDetail;
  const blocks = approvalBlocks({ title: cfg.approvals.title, approval: a, detail, offsetMinutes: cfg.utcOffsetMinutes, state });
  for (const m of a.messages) {
    await slack.update(m.channel, m.ts, `${cfg.approvals.title}: ${a.targetName}`, blocks).catch((err) => console.warn("card update failed", errorMessage(err)));
  }
  for (const id of a.approverSlackIds) await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: id });
}

async function notifySubmitter(ctx: ActionCtx, a: Doc<"approvals">, finalStatus: string, by: string, comment?: string) {
  if (!a.submitterSfId) return;
  if (!(await ctx.runMutation(internal.core.store.markOnce, { key: `submitter:${a.processInstanceId}` }))) return;
  const cfg = getConfig();
  try {
    const slackId = await resolveSfUser(ctx, a.submitterSfId);
    if (!slackId) return;
    const detail = (a.detail ?? {}) as ApprovalDetail;
    const icon = finalStatus === "Approved" ? "✅" : "❌";
    const name = detail.recordUrl ? `<${detail.recordUrl}|${esc(a.targetName)}>` : `*${esc(a.targetName)}*`;
    const text = `${icon} Your ${cfg.approvals.title.toLowerCase()} for ${name} was *${finalStatus.toLowerCase()}* by ${esc(by)}.${comment ? `\n>${esc(comment)}` : ""}`;
    await slackClient(ctx).postMessage(slackId, `${cfg.approvals.title} ${finalStatus.toLowerCase()}: ${a.targetName}`, [{ type: "section", text: { type: "mrkdwn", text } }]);
  } catch (err) {
    await audit(ctx, "approvals.notify_submitter", false, { target: a.workitemId, detail: errorMessage(err) });
  }
}

export const closeElsewhere = internalAction({
  args: { approvalId: v.id("approvals") },
  handler: async (ctx, { approvalId }) => {
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a) return;
    let text = "This request is no longer waiting on you in Salesforce.";
    let instanceStatus: string | undefined;
    let last: any;
    try {
      const rows = await withSalesforce(ctx, (sf) =>
        sf.query(
          `SELECT Status, (SELECT StepStatus, Comments, Actor.Name, CreatedDate FROM Steps ORDER BY CreatedDate DESC LIMIT 1) FROM ProcessInstance WHERE Id = ${soqlString(a.processInstanceId)}`,
        ),
      );
      instanceStatus = rows[0]?.Status;
      last = rows[0]?.Steps?.records?.[0];
    } catch (err) {
      console.warn("instance lookup failed", errorMessage(err));
    }
    const actor = last ? (readPath(last, "Actor.Name") as string) : undefined;
    const when = last?.CreatedDate ? ` on ${formatDate(last.CreatedDate)}` : "";
    const comment = last?.Comments ? ` — “${esc(last.Comments)}”` : "";
    if (instanceStatus === "Removed") text = `↩️ *Recalled* in Salesforce${actor ? ` by ${esc(actor)}` : ""}${when}.`;
    else if (last?.StepStatus === "Approved" || last?.StepStatus === "Rejected") {
      text = `${last.StepStatus === "Approved" ? "✅" : "❌"} *${last.StepStatus}* in Salesforce by ${esc(actor ?? "someone")}${when}${comment}`;
      if (instanceStatus === "Pending") text += "\n➡️ Moved to the next approver.";
    } else if (instanceStatus === "Pending") text = "🔁 Reassigned in Salesforce — it is now with someone else.";
    await ctx.runMutation(internal.approvals.model.finishDecision, {
      approvalId,
      status: "closed_elsewhere",
      decision: { via: "salesforce", instanceStatus, stepStatus: last?.StepStatus, actor, comments: last?.Comments },
    });
    const fresh = (await ctx.runQuery(internal.approvals.model.get, { approvalId }))!;
    await updateCards(ctx, fresh, { kind: "closed", text });
    if (instanceStatus === "Approved" || instanceStatus === "Rejected") await notifySubmitter(ctx, fresh, instanceStatus, actor ?? "the approver", last?.Comments);
    await audit(ctx, "approvals.closed_elsewhere", true, { target: a.workitemId, detail: { instanceStatus, stepStatus: last?.StepStatus, actor } });
  },
});

/** The work item was reassigned in Salesforce: retire the old cards, route to the new approver. */
export const reassigned = internalAction({
  args: { approvalId: v.id("approvals"), actorSfId: v.string(), actorName: v.string(), actorType: v.string() },
  handler: async (ctx, { approvalId, actorSfId, actorName, actorType }) => {
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a) return;
    await updateCards(ctx, a, { kind: "closed", text: `🔁 *Reassigned* in Salesforce to ${esc(actorName)}. No action needed from you.` });
    await ctx.runMutation(internal.approvals.model.resetForReassign, { approvalId, actorSfId, actorName, actorType });
    await audit(ctx, "approvals.reassigned", true, { target: a.workitemId, detail: { from: a.actorName, to: actorName } });
    await ctx.runAction(internal.approvals.actions.route, { approvalId });
  },
});

// ---------------------------------------------------------------------------
// Decision from Slack
// ---------------------------------------------------------------------------

export const decide = internalAction({
  args: {
    approvalId: v.id("approvals"),
    slackUserId: v.string(),
    action: v.union(v.literal("Approve"), v.literal("Reject")),
    comment: v.string(),
    viewId: v.optional(v.string()),
  },
  handler: async (ctx, { approvalId, slackUserId, action, comment, viewId }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a) return;

    const showModal = async (title: string, text: string) => {
      if (!viewId) return;
      await slack
        .updateView(viewId, { type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
        .catch(() => {});
    };
    const fail = async (message: string, raw?: string) => {
      await ctx.runMutation(internal.approvals.model.finishDecision, { approvalId, status: "error", lastError: message });
      await showModal("Not recorded", `⚠️ ${esc(message)}\n\nNothing was changed in Salesforce. You can try again from the message.`);
      await audit(ctx, `approvals.${action.toLowerCase()}`, false, { actorSlackId: slackUserId, target: a.workitemId, detail: raw ?? message });
    };

    let identity: Doc<"identities"> | null = null;
    try {
      identity = await resolveSlackUser(ctx, slackUserId);
    } catch (err) {
      console.warn("identity lookup failed", errorMessage(err));
    }
    const who = identity?.sfName ?? identity?.slackName ?? slackUserId;
    const at = formatDateTime(Date.now(), cfg.utcOffsetMinutes);
    const verb = action === "Approve" ? "Approved" : "Rejected";

    let result: { success: boolean; instanceStatus?: string; newWorkitemIds?: string[]; errors?: any[] } = { success: true };
    let actedAs = "simulated";
    if (cfg.salesforce.mode === "off") return fail("Salesforce is switched off for this workspace.");
    if (cfg.salesforce.mode === "live") {
      let username: string | undefined;
      let comments = comment;
      if (cfg.approvals.actAsApprover) {
        username = identity?.sfUsername;
        if (!username && !cfg.approvals.fallbackToIntegrationUser) {
          return fail("Your Slack account is not linked to a Salesforce user, so the decision cannot be recorded under your name. Ask an admin to link you.");
        }
      }
      const tag = `[Decided in Slack by ${who}]`;
      const send = (user: string | undefined, text: string) => withSalesforce(ctx, (sf) => sf.approvalAction(a.workitemId, action, text), user);
      try {
        let res: any[];
        try {
          res = await send(username, username ? comments : `${tag} ${comments}`.trim());
          actedAs = username ?? "integration user";
        } catch (err) {
          if (err instanceof SalesforceAuthError && username && cfg.approvals.fallbackToIntegrationUser) {
            comments = `${tag} ${comments}`.trim();
            res = await send(undefined, comments);
            actedAs = "integration user (fallback)";
          } else if (err instanceof SalesforceAuthError) {
            return fail(`Salesforce did not allow this app to act as you (${err.code}). An admin must pre-authorise the connected app for your profile or permission set.`);
          } else throw err;
        }
        result = res[0] ?? { success: false };
        if (!result.success) {
          const msg = (result.errors ?? []).map((e: any) => e.message).join("; ") || "Salesforce rejected the decision";
          throw new Error(msg);
        }
      } catch (err) {
        const message = errorMessage(err);
        if (/INVALID_CROSS_REFERENCE_KEY|invalid.*workitem|already been processed|NOT_FOUND/i.test(message)) {
          await ctx.runAction(internal.approvals.actions.closeElsewhere, { approvalId });
          await showModal("Already decided", "This request was already decided or reassigned in Salesforce. The message has been updated.");
          return;
        }
        return fail("Salesforce could not record the decision just now.", message);
      }
    }

    const decision = {
      action,
      bySlackId: slackUserId,
      byName: who,
      comment,
      at: Date.now(),
      actedAs,
      instanceStatus: result.instanceStatus,
      newWorkitemIds: result.newWorkitemIds ?? [],
      simulated: cfg.salesforce.mode !== "live",
    };
    await ctx.runMutation(internal.approvals.model.finishDecision, { approvalId, status: action === "Approve" ? "approved" : "rejected", decision });
    const fresh = (await ctx.runQuery(internal.approvals.model.get, { approvalId }))!;
    const moved = result.instanceStatus === "Pending";
    const stateText = `${action === "Approve" ? "✅" : "❌"} *${verb}* by <@${slackUserId}> on ${at}${comment ? ` — “${esc(comment)}”` : ""}${moved ? "\n➡️ Moved to the next approver in Salesforce." : ""}${decision.simulated ? "\n🟡 Simulated — not sent to Salesforce (SF_MODE=simulate)." : ""}`;
    await updateCards(ctx, fresh, { kind: "decided", text: stateText });
    await showModal(verb, `${stateText}\n\nRecorded in Salesforce${actedAs.startsWith("integration") ? " by the integration user on your behalf" : " under your name"}.`);
    if (cfg.slack.approvalsLogChannel) {
      await slack
        .postMessage(
          cfg.slack.approvalsLogChannel,
          `${verb}: ${a.targetName}`,
          approvalLogBlocks({
            kind: "decided",
            approval: fresh,
            detail: (fresh.detail ?? a.detail ?? { fields: [], history: [], documents: [] }) as ApprovalDetail,
            offsetMinutes: cfg.utcOffsetMinutes,
            decision: { action, bySlackId: slackUserId, comment, movedOn: moved, finalStatus: result.instanceStatus, simulated: decision.simulated },
          }),
        )
        .catch(() => {});
    }
    await audit(ctx, `approvals.${action.toLowerCase()}`, true, { actorSlackId: slackUserId, target: a.workitemId, detail: { actedAs, instanceStatus: result.instanceStatus } });
    if (result.instanceStatus === "Approved" || result.instanceStatus === "Rejected") {
      await notifySubmitter(ctx, fresh, result.instanceStatus, who, comment);
    } else if (moved) {
      await ctx.scheduler.runAfter(3000, internal.approvals.actions.poll, { reason: "next level" });
    }
  },
});

// ---------------------------------------------------------------------------
// Chat with the submitting associate (before deciding)
// ---------------------------------------------------------------------------

/** Saves a line of the approver/associate conversation on the record in Salesforce (best effort). */
async function recordConversation(ctx: ActionCtx, a: Doc<"approvals">, body: string) {
  if (getConfig().salesforce.mode !== "live") return;
  try {
    await withSalesforce(ctx, (sf) => sf.create("FeedItem", { ParentId: a.targetId, Body: body.slice(0, 9900) }));
  } catch (err) {
    console.warn("could not save the conversation to Salesforce", errorMessage(err));
  }
}

async function associateFor(ctx: ActionCtx, a: Doc<"approvals">): Promise<string | null> {
  const cfg = getConfig();
  if (cfg.slack.associateOverride) return cfg.slack.associateOverride;
  if (!a.submitterSfId) return null;
  try {
    return await resolveSfUser(ctx, a.submitterSfId);
  } catch (err) {
    console.warn("associate lookup failed", errorMessage(err));
    return null;
  }
}

export const askAssociate = internalAction({
  args: { approvalId: v.id("approvals"), fromSlackId: v.string(), question: v.string() },
  handler: async (ctx, { approvalId, fromSlackId, question }) => {
    const slack = slackClient(ctx);
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a) return;
    const card = a.messages.find((m) => m.slackUserId === fromSlackId) ?? a.messages[0];
    const associate = await associateFor(ctx, a);
    if (!associate) {
      await slack.postMessage(card?.channel ?? fromSlackId, `Could not reach ${a.submitterName ?? "the associate"} in Slack`, [
        { type: "section", text: { type: "mrkdwn", text: `⚠️ *${esc(a.submitterName ?? "The submitting associate")}* is not linked to a Slack account yet, so the question was not sent.` } },
      ], card ? { thread_ts: card.ts } : {});
      return;
    }
    const detail = (a.detail ?? { fields: [], history: [], documents: [] }) as ApprovalDetail;
    await slack.postMessage(associate, `Question from the approver about ${a.targetName}`, questionBlocks({ approval: a, detail, fromSlackId, question, approverSlackId: fromSlackId }));
    if (card) {
      await slack.postMessage(card.channel, `You asked ${a.submitterName ?? "the associate"}`, [
        { type: "context", elements: [{ type: "mrkdwn", text: `💬 *You asked <@${associate}>:*` }] },
        { type: "section", text: { type: "mrkdwn", text: `>${esc(question).replace(/\n/g, "\n>")}` } },
      ], { thread_ts: card.ts });
    }
    const asker = (await resolveSlackUser(ctx, fromSlackId).catch(() => null)) as Doc<"identities"> | null;
    await recordConversation(ctx, a, `Question from ${asker?.sfName ?? asker?.slackName ?? "the approver"} (via Slack), before deciding:\n${question}`);
    await audit(ctx, "approvals.chat.ask", true, { actorSlackId: fromSlackId, target: a.workitemId, detail: { to: associate } });
  },
});

export const replyToApprover = internalAction({
  args: { approvalId: v.id("approvals"), fromSlackId: v.string(), approverSlackId: v.string(), reply: v.string(), sourceChannel: v.optional(v.string()), sourceTs: v.optional(v.string()) },
  handler: async (ctx, { approvalId, fromSlackId, approverSlackId, reply, sourceChannel, sourceTs }) => {
    const slack = slackClient(ctx);
    const a = await ctx.runQuery(internal.approvals.model.get, { approvalId });
    if (!a) return;
    // Only the associate the question was sent to may answer it, and only to an assigned approver.
    if ((await associateFor(ctx, a)) !== fromSlackId || !a.approverSlackIds.includes(approverSlackId)) {
      await audit(ctx, "approvals.chat.reply.denied", false, { actorSlackId: fromSlackId, target: a.workitemId });
      return;
    }
    const card = a.messages.find((m) => m.slackUserId === approverSlackId) ?? a.messages[0];
    const blocks = [
      { type: "context", elements: [{ type: "mrkdwn", text: `↩️ *<@${fromSlackId}> replied:*` }] },
      { type: "section", text: { type: "mrkdwn", text: `>${esc(reply).replace(/\n/g, "\n>")}` } },
    ];
    if (card) await slack.postMessage(card.channel, `Reply about ${a.targetName}`, blocks, { thread_ts: card.ts, reply_broadcast: true });
    else await slack.postMessage(approverSlackId, `Reply about ${a.targetName}`, blocks);
    if (sourceChannel && sourceTs) {
      await slack.postMessage(sourceChannel, "Reply sent", [{ type: "context", elements: [{ type: "mrkdwn", text: `✅ *You replied:* ${esc(reply).slice(0, 300)}` }] }], { thread_ts: sourceTs }).catch(() => {});
    }
    const who = (await resolveSlackUser(ctx, fromSlackId).catch(() => null)) as Doc<"identities"> | null;
    await recordConversation(ctx, a, `Reply from ${who?.sfName ?? who?.slackName ?? "the associate"} (via Slack):\n${reply}`);
    await audit(ctx, "approvals.chat.reply", true, { actorSlackId: fromSlackId, target: a.workitemId });
  },
});
