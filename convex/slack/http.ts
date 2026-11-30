// Slack's three HTTP entry points. Each verifies the request signature,
// answers inside Slack's 3-second window, and schedules anything slower.
//
// Modals are opened inline (a trigger_id expires after 3 seconds); every
// write — Salesforce or otherwise — happens in a scheduled action.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { httpAction, type ActionCtx } from "../_generated/server";
import { A as APR, chatModal, decisionModal, replyModal } from "../approvals/ui";
import { A as COL, outcomeModal, progressView, readOutcomeForm, uploadModal, validateOutcomeForm } from "../collections/ui";
import { errorMessage, slackClient } from "../core/clients";
import { getConfig, type Config, type Outcome } from "../lib/config";
import { verifySlackRequest } from "../lib/slackVerify";
import { dayKey } from "../lib/time";
import { helpText } from "./dispatch";
import { HOME, VIEWS } from "./home";
import { S as SUP, resolveModal } from "../support/ui";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = () => new Response("", { status: 200 });

async function verified(req: Request, body: string) {
  const cfg = getConfig();
  return verifySlackRequest({
    signingSecret: cfg.slack.signingSecret,
    timestamp: req.headers.get("x-slack-request-timestamp"),
    signature: req.headers.get("x-slack-signature"),
    body,
  });
}

/** Only accept traffic from the configured workspace / Enterprise org / app. */
export function isAllowedSource(cfg: Config, payload: any): boolean {
  if (cfg.slack.appId && payload.api_app_id && payload.api_app_id !== cfg.slack.appId) return false;
  const allowed = cfg.slack.allowedTeamIds;
  if (!allowed.length) return true;
  const ids = [
    payload.team_id,
    payload.enterprise_id,
    payload.team?.id,
    payload.team?.enterprise_id,
    payload.enterprise?.id,
    payload.user?.team_id,
    ...(payload.authorizations ?? []).flatMap((a: any) => [a.team_id, a.enterprise_id]),
  ].filter(Boolean);
  return ids.some((id) => allowed.includes(id));
}

async function rejectAudit(ctx: ActionCtx, endpoint: string, reason: string) {
  await ctx.runMutation(internal.core.store.audit, { action: `slack.${endpoint}.rejected`, ok: false, detail: reason });
}

export const events = httpAction(async (ctx, req) => {
  const cfg = getConfig();
  const body = await req.text();
  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (payload.type === "url_verification") {
    // Slack checks the Request URL when the app is created from the manifest,
    // which can be before the signing secret is known. Echoing the challenge
    // reveals nothing, so it is answered either way; once the secret is set
    // it is verified like everything else.
    if (cfg.slack.signingSecret && !(await verified(req, body)).ok) return new Response("invalid signature", { status: 401 });
    return json({ challenge: payload.challenge });
  }
  const check = await verified(req, body);
  if (!check.ok) {
    await rejectAudit(ctx, "events", check.reason);
    return new Response("invalid signature", { status: 401 });
  }
  if (!isAllowedSource(cfg, payload)) {
    await rejectAudit(ctx, "events", `team not allowed: ${payload.team_id ?? payload.enterprise_id}`);
    return ok();
  }
  if (payload.type === "event_callback" && payload.event) {
    const fresh = await ctx.runMutation(internal.core.store.claimSlackEvent, { eventId: payload.event_id ?? `${payload.event.type}:${payload.event.event_ts}` });
    if (fresh) await ctx.scheduler.runAfter(0, internal.slack.dispatch.handleEvent, { event: payload.event });
  }
  return ok();
});

export const commands = httpAction(async (ctx, req) => {
  const cfg = getConfig();
  const body = await req.text();
  const check = await verified(req, body);
  if (!check.ok) {
    await rejectAudit(ctx, "commands", check.reason);
    return new Response("invalid signature", { status: 401 });
  }
  const form = new URLSearchParams(body);
  const payload = Object.fromEntries(form.entries());
  if (!isAllowedSource(cfg, payload)) return json({ response_type: "ephemeral", text: "This app is not enabled for this workspace." });
  const text = (form.get("text") ?? "").trim();
  if (text === "" || text === "help") return json({ response_type: "ephemeral", text: helpText() });
  await ctx.scheduler.runAfter(0, internal.slack.dispatch.handleCommand, {
    userId: form.get("user_id") ?? "",
    text,
    responseUrl: form.get("response_url") ?? "",
  });
  return json({ response_type: "ephemeral", text: "⏳ Working on it…" });
});

export const interactivity = httpAction(async (ctx, req) => {
  const cfg = getConfig();
  const body = await req.text();
  const check = await verified(req, body);
  if (!check.ok) {
    await rejectAudit(ctx, "interactivity", check.reason);
    return new Response("invalid signature", { status: 401 });
  }
  const raw = new URLSearchParams(body).get("payload");
  if (!raw) return new Response("bad request", { status: 400 });
  const payload = JSON.parse(raw);
  if (!isAllowedSource(cfg, payload)) {
    await rejectAudit(ctx, "interactivity", `team not allowed: ${payload.team?.id}`);
    return ok();
  }
  const userId: string = payload.user?.id;
  const today = dayKey(Date.now(), cfg.utcOffsetMinutes);

  try {
    if (payload.type === "block_actions") return await blockActions(ctx, cfg, payload, userId, today);
    if (payload.type === "view_submission") return await viewSubmission(ctx, cfg, payload, userId, today);
    if (payload.type === "block_suggestion") return json({ options: [] });
  } catch (err) {
    console.error("interactivity error", errorMessage(err));
    await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: "slack.interactivity.error", ok: false, detail: errorMessage(err) });
    if (payload.type === "view_submission") {
      return json({ response_action: "update", view: progressView("Something went wrong", "⚠️ That did not go through. Nothing was changed — please try again in a minute.") });
    }
  }
  return ok();
});

async function blockActions(ctx: ActionCtx, cfg: Config, payload: any, userId: string, today: string): Promise<Response> {
  const action = payload.actions?.[0];
  if (!action) return ok();
  const slack = slackClient(ctx);
  const triggerId: string = payload.trigger_id;
  const notice = (title: string, text: string) => slack.openView(triggerId, progressView(title, text));

  switch (action.action_id) {
    case COL.logOpen: {
      const visit = await ctx.runQuery(internal.collections.model.get, { visitId: action.value as Id<"visits"> });
      if (!visit) await notice("Not available", "This visit is no longer in the allocation.");
      else if (visit.agentSlackId !== userId) {
        await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: "collections.open.denied", target: visit.loanNumber, ok: false });
        await notice("Not your visit", "This visit is assigned to another associate.");
      } else if (visit.status === "logged") await notice("Already logged", "An outcome is already recorded for this visit.");
      else if (visit.status === "saving") await notice("Saving", "This outcome is still being saved to Salesforce.");
      else await slack.openView(triggerId, outcomeModal(cfg, visit, undefined, today));
      return ok();
    }
    case COL.outcomePick: {
      const view = payload.view;
      const { visitId } = JSON.parse(view.private_metadata || "{}");
      const visit = await ctx.runQuery(internal.collections.model.get, { visitId });
      if (visit) await slack.updateView(view.id, outcomeModal(cfg, visit, action.selected_option?.value as Outcome, today), view.hash).catch(() => {});
      return ok();
    }
    case COL.uploadOpen: {
      const team = await ctx.runQuery(internal.collections.model.agentsForManager, { managerSlackId: userId });
      if (!cfg.slack.adminIds.includes(userId) && !cfg.slack.managerIds.includes(userId) && team.length === 0) {
        await notice("Not allowed", "Only managers and admins can upload an allocation.");
      } else await slack.openView(triggerId, uploadModal(today));
      return ok();
    }
    case APR.approveOpen:
    case APR.rejectOpen: {
      const approval = await ctx.runQuery(internal.approvals.model.get, { approvalId: action.value as Id<"approvals"> });
      if (!approval) await notice("Not available", "This request no longer exists.");
      else if (!approval.approverSlackIds.includes(userId)) {
        await ctx.runMutation(internal.core.store.audit, { actorSlackId: userId, action: "approvals.open.denied", target: approval.workitemId, ok: false });
        await notice("Not your approval", "This request is assigned to someone else.");
      } else if (approval.status !== "notified" && approval.status !== "error") await notice("Already decided", "This request has already been decided.");
      else await slack.openView(triggerId, decisionModal({ approval, action: action.action_id === APR.approveOpen ? "Approve" : "Reject", title: cfg.approvals.title }));
      return ok();
    }
    case SUP.resolveOpen: {
      const t = await ctx.runQuery(internal.support.model.get, { id: action.value as Id<"supportTickets"> });
      if (!t || t.status === "resolved") await notice("Already resolved", "This ticket is already closed.");
      else await slack.openView(triggerId, resolveModal(t));
      return ok();
    }
    case SUP.solved:
    case SUP.escalate:
    case SUP.own: {
      const channel = payload.channel?.id ?? payload.container?.channel_id;
      const messageTs = payload.message?.ts ?? payload.container?.message_ts;
      const id = action.value as Id<"supportTickets">;
      if (action.action_id === SUP.own) await ctx.scheduler.runAfter(0, internal.support.actions.own, { id, slackUserId: userId, channel });
      else if (action.action_id === SUP.solved) await ctx.scheduler.runAfter(0, internal.support.actions.solvedByKb, { id, slackUserId: userId, channel, messageTs });
      else await ctx.scheduler.runAfter(0, internal.support.actions.escalate, { id, slackUserId: userId, channel, messageTs });
      return ok();
    }
    case HOME.view: {
      const picked: string | undefined = action.selected_option?.value;
      if (picked && picked in VIEWS && cfg.slack.adminIds.includes(userId)) {
        await ctx.runMutation(internal.core.store.kvSet, { key: `home.view:${userId}`, value: picked });
        await ctx.scheduler.runAfter(0, internal.slack.home.publish, { slackUserId: userId });
      }
      return ok();
    }
    case APR.chatOpen: {
      const approval = await ctx.runQuery(internal.approvals.model.get, { approvalId: action.value as Id<"approvals"> });
      if (!approval) await notice("Not available", "This request no longer exists.");
      else if (!approval.approverSlackIds.includes(userId)) await notice("Not your approval", "Only the approver of this request can message the associate.");
      else await slack.openView(triggerId, chatModal(approval));
      return ok();
    }
    case APR.replyOpen: {
      const { approvalId, approverSlackId } = JSON.parse(action.value || "{}");
      const approval = approvalId ? await ctx.runQuery(internal.approvals.model.get, { approvalId }) : null;
      if (!approval) await notice("Not available", "This request no longer exists.");
      else {
        const question = (payload.message?.blocks?.[0]?.text?.text ?? "").split("\n").filter((l: string) => l.startsWith(">")).map((l: string) => l.slice(1)).join("\n");
        const view = replyModal({ approvalId, approverSlackId, question, targetName: approval.targetName });
        view.private_metadata = JSON.stringify({ approvalId, approverSlackId, channel: payload.channel?.id ?? payload.container?.channel_id, ts: payload.message?.ts ?? payload.container?.message_ts });
        await slack.openView(triggerId, view);
      }
      return ok();
    }
    case APR.openInSf:
      return ok();
    default:
      await ctx.scheduler.runAfter(0, internal.slack.dispatch.handleBlockAction, {
        userId,
        actionId: action.action_id,
        value: action.value,
        channel: payload.channel?.id ?? payload.container?.channel_id,
        ts: payload.message?.ts ?? payload.container?.message_ts,
      });
      return ok();
  }
}

async function viewSubmission(ctx: ActionCtx, cfg: Config, payload: any, userId: string, today: string): Promise<Response> {
  const view = payload.view;
  const values = view.state?.values ?? {};
  const meta = JSON.parse(view.private_metadata || "{}");

  switch (view.callback_id) {
    case COL.logSubmit: {
      const form = readOutcomeForm(values);
      const errors = validateOutcomeForm(form, today);
      if (Object.keys(errors).length) return json({ response_action: "errors", errors });
      const problem = await ctx.runMutation(internal.collections.model.beginSave, {
        visitId: meta.visitId as Id<"visits">,
        slackUserId: userId,
        outcome: form.outcome!,
        details: form,
      });
      if (problem) return json({ response_action: "errors", errors: { outcome: problem } });
      await ctx.scheduler.runAfter(0, internal.collections.actions.saveOutcome, { visitId: meta.visitId, viewId: view.id });
      return json({ response_action: "update", view: progressView("Saving", "⏳ Saving to Salesforce…") });
    }
    case COL.uploadSubmit: {
      const date = values.date?.v?.selected_date;
      const fileId = values.file?.v?.files?.[0]?.id;
      if (!date) return json({ response_action: "errors", errors: { date: "Choose a date." } });
      if (!fileId) return json({ response_action: "errors", errors: { file: "Attach the CSV file." } });
      const notify = (values.notify?.v?.selected_options ?? []).some((o: any) => o.value === "yes");
      await ctx.scheduler.runAfter(0, internal.collections.actions.importCsv, { fileId, dayKey: date, notify, requestedBy: userId });
      return json({ response_action: "update", view: progressView("Uploading", "⏳ Reading the file. You will get a summary in your DM with me.") });
    }
    case APR.decideSubmit: {
      const comment: string = (values.comment?.v?.value ?? "").trim();
      if (meta.action === "Reject" && comment.length < 3) return json({ response_action: "errors", errors: { comment: "Give a reason for the rejection." } });
      const problem = await ctx.runMutation(internal.approvals.model.beginDecision, { approvalId: meta.approvalId, slackUserId: userId });
      if (problem) return json({ response_action: "errors", errors: { comment: problem } });
      await ctx.scheduler.runAfter(0, internal.approvals.actions.decide, {
        approvalId: meta.approvalId,
        slackUserId: userId,
        action: meta.action,
        comment,
        viewId: view.id,
      });
      return json({ response_action: "update", view: progressView("Recording", "⏳ Recording your decision in Salesforce…") });
    }
    case SUP.resolveSubmit: {
      const cause: string = (values.cause?.v?.value ?? "").trim();
      const fix: string = (values.fix?.v?.value ?? "").trim();
      if (cause.length < 3) return json({ response_action: "errors", errors: { cause: "Say briefly what caused it." } });
      if (fix.length < 5) return json({ response_action: "errors", errors: { fix: "Write the fix the partner should follow." } });
      const addToKb = (values.kb?.v?.selected_options ?? []).some((o: any) => o.value === "yes");
      await ctx.scheduler.runAfter(0, internal.support.actions.resolve, { id: meta.ticketId, slackUserId: userId, cause, fix, addToKb });
      return json({ response_action: "update", view: progressView("Resolved", `✅ The fix is on its way to the partner's thread${addToKb ? " and into the knowledge base" : ""}.`) });
    }
    case APR.chatSubmit: {
      const question: string = (values.q?.v?.value ?? "").trim();
      if (question.length < 3) return json({ response_action: "errors", errors: { q: "Type your question." } });
      await ctx.scheduler.runAfter(0, internal.approvals.actions.askAssociate, { approvalId: meta.approvalId, fromSlackId: userId, question });
      return json({ response_action: "update", view: progressView("Sent", "💬 Your question is on its way. The reply will appear in the thread under the request.") });
    }
    case APR.replySubmit: {
      const reply: string = (values.r?.v?.value ?? "").trim();
      if (reply.length < 1) return json({ response_action: "errors", errors: { r: "Type your reply." } });
      await ctx.scheduler.runAfter(0, internal.approvals.actions.replyToApprover, {
        approvalId: meta.approvalId,
        fromSlackId: userId,
        approverSlackId: meta.approverSlackId,
        reply,
        sourceChannel: meta.channel,
        sourceTs: meta.ts,
      });
      return json({ response_action: "update", view: progressView("Sent", "↩️ Your reply was sent to the approver.") });
    }
    default:
      return json({ response_action: "clear" });
  }
}

// Salesforce can call this (Flow HTTP callout or Outbound Message bridge)
// when an approval is submitted, so the approver hears about it in seconds
// instead of on the next one-minute check.
export const salesforceApprovalsWebhook = httpAction(async (ctx, req) => {
  const cfg = getConfig();
  const secret = cfg.salesforce.webhookSecret;
  if (!secret) return new Response("not found", { status: 404 });
  const given = req.headers.get("x-hfc-webhook-secret") ?? new URL(req.url).searchParams.get("secret") ?? "";
  let diff = given.length ^ secret.length;
  for (let i = 0; i < Math.min(given.length, secret.length); i++) diff |= given.charCodeAt(i) ^ secret.charCodeAt(i);
  if (diff !== 0) {
    await rejectAudit(ctx, "salesforce_webhook", "bad secret");
    return new Response("unauthorized", { status: 401 });
  }
  await ctx.scheduler.runAfter(0, internal.approvals.actions.poll, { reason: "salesforce webhook" });
  return json({ ok: true }, 202);
});

export const health = httpAction(async () => {
  const cfg = getConfig();
  return json({
    ok: true,
    app: cfg.appName,
    environment: cfg.environmentLabel,
    salesforce: cfg.salesforce.mode,
    slackConfigured: !!cfg.slack.botToken && !!cfg.slack.signingSecret,
    time: new Date().toISOString(),
  });
});
