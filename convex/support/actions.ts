// Production support in Slack.
//
//   partner posts an issue (text + screenshot) in a support channel
//     -> the bot looks it up in the knowledge base of past fixes
//        -> known: the fix goes back in the thread ("That fixed it" / "Still need help")
//        -> unknown, or still stuck: a ticket + Salesforce Case, and a card in the
//           support team's channel (Take ownership / Resolve)
//     -> the engineer's fix goes back to the partner and into the knowledge base,
//        so the next person with the same problem is answered by the bot.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../_generated/server";
import { errorMessage, slackClient, withSalesforce } from "../core/clients";
import { getConfig } from "../lib/config";
import { bytesToBase64 } from "../lib/salesforce";
import { MATCH_THRESHOLD, score, tokens } from "./model";
import { kbSolvedNote, raisedBlocks, resolvedForPartner, suggestionBlocks, teamCardBlocks, ticketRef } from "./ui";

async function audit(ctx: ActionCtx, action: string, ok: boolean, extra: { actorSlackId?: string; target?: string; detail?: any } = {}) {
  await ctx.runMutation(internal.core.store.audit, { action, ok, ...extra });
}

async function permalink(ctx: ActionCtx, channel: string, ts: string): Promise<string | undefined> {
  try {
    const r: any = await slackClient(ctx).call("chat.getPermalink", { channel, message_ts: ts });
    return r.permalink;
  } catch {
    return undefined;
  }
}

/** A new top-level message in a support channel. */
export const handleIssue = internalAction({
  args: { channel: v.string(), ts: v.string(), user: v.string(), text: v.string(), fileIds: v.array(v.string()) },
  handler: async (ctx, { channel, ts, user, text, fileIds }) => {
    const cfg = getConfig();
    const lob = cfg.support.channels[channel];
    if (!lob) return;
    if (!text.trim() && !fileIds.length) return;
    if (await ctx.runQuery(internal.support.model.byMessage, { channel, ts })) return; // Slack retry
    const number: number = await ctx.runMutation(internal.support.model.nextNumber, {});
    const id: Id<"supportTickets"> = await ctx.runMutation(internal.support.model.insertTicket, {
      ticket: { number, channel, ts, reporterSlackId: user, lob, text: text.trim() || "(screenshot only)", fileIds, status: "suggested", createdAt: Date.now() },
    });

    const all: Doc<"kbArticles">[] = await ctx.runQuery(internal.support.model.articles, {});
    const ranked = all
      .map((a) => ({ a, ...score(text, a), sameLob: !a.lob || a.lob === lob }))
      .map((r) => ({ ...r, score: r.score + (r.sameLob ? 0.05 : 0) }))
      .sort((x, y) => y.score - x.score);
    const best = ranked[0];
    const t = (await ctx.runQuery(internal.support.model.get, { id }))!;
    if (best && best.score >= MATCH_THRESHOLD && best.matched.length >= 2) {
      await ctx.runMutation(internal.support.model.patchTicket, { id, patch: { kbId: best.a._id } });
      await slackClient(ctx).postMessage(channel, `Known issue: ${best.a.title}`, suggestionBlocks(t, best.a), { thread_ts: ts });
      await audit(ctx, "support.suggested", true, { actorSlackId: user, target: ticketRef(number), detail: { kb: best.a.title, score: best.score, matched: best.matched } });
      return;
    }
    await ctx.runAction(internal.support.actions.raise, { id, why: "no_match" });
  },
});

/** Ticket + Salesforce Case + card in the support team's channel. */
export const raise = internalAction({
  args: { id: v.id("supportTickets"), why: v.union(v.literal("no_match"), v.literal("asked")) },
  handler: async (ctx, { id, why }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    let t = (await ctx.runQuery(internal.support.model.get, { id }))!;
    if (t.status === "open" || t.status === "owned" || t.status === "resolved") return;
    let caseId: string | undefined;
    let caseUrl: string | undefined;
    if (cfg.salesforce.mode === "live") {
      try {
        const reporter = await slack.call("users.info", { user: t.reporterSlackId }).catch(() => null) as any;
        const who = reporter?.user?.real_name ?? t.reporterSlackId;
        const res = await withSalesforce(ctx, async (sf) => {
          const c = await sf.create("Case", {
            Subject: `[Production support] ${ticketRef(t.number)} · ${t.lob} · ${t.text.replace(/\s+/g, " ").slice(0, 120)}`,
            Origin: "Slack",
            Priority: "Medium",
            Description: `${t.text}\n\nReported in Slack by ${who} (${t.lob}).${why === "asked" ? "\nThe knowledge-base suggestion did not solve it." : ""}`,
          });
          return { id: c.id, url: sf.recordUrl(c.id) };
        });
        caseId = res.id;
        caseUrl = res.url;
        // Screenshots go on the Case too (best effort).
        for (const fileId of t.fileIds.slice(0, 3)) {
          try {
            const info: any = await slack.fileInfo(fileId);
            const bytes = await slack.download(info.file.url_private_download, cfg.collections.maxFileBytes);
            await withSalesforce(ctx, (sf) =>
              sf.uploadFile({ title: `${ticketRef(t.number)} screenshot`, fileName: info.file.name ?? "screenshot.png", base64: bytesToBase64(new Uint8Array(bytes)), linkTo: caseId! }),
            );
          } catch (err) {
            console.warn("screenshot not attached to case", errorMessage(err));
          }
        }
      } catch (err) {
        console.warn("support case not created", errorMessage(err));
      }
    }
    await ctx.runMutation(internal.support.model.patchTicket, { id, patch: { status: "open", caseId, caseUrl } });
    t = (await ctx.runQuery(internal.support.model.get, { id }))!;
    await slack.postMessage(t.channel, `Raised as ${ticketRef(t.number)}`, raisedBlocks(t, why), { thread_ts: t.ts });
    if (cfg.support.teamChannel) {
      const link = await permalink(ctx, t.channel, t.ts);
      const res = await slack.postMessage(cfg.support.teamChannel, `${ticketRef(t.number)} · ${t.lob}: ${t.text.slice(0, 80)}`, teamCardBlocks(t, { permalink: link, offsetMinutes: cfg.utcOffsetMinutes }));
      await ctx.runMutation(internal.support.model.patchTicket, { id, patch: { teamChannel: res.channel, teamTs: res.ts } });
    }
    await audit(ctx, "support.raised", true, { actorSlackId: t.reporterSlackId, target: ticketRef(t.number), detail: { why, caseId } });
  },
});

export const solvedByKb = internalAction({
  args: { id: v.id("supportTickets"), slackUserId: v.string(), channel: v.string(), messageTs: v.string() },
  handler: async (ctx, { id, slackUserId, channel, messageTs }) => {
    const cfg = getConfig();
    const slack = slackClient(ctx);
    const t = await ctx.runQuery(internal.support.model.get, { id });
    if (!t || t.status !== "suggested" || !t.kbId) return;
    if (slackUserId !== t.reporterSlackId) {
      await slack.postEphemeral(channel, slackUserId, "Only the person who reported the issue can mark it as fixed.");
      return;
    }
    const a = (await ctx.runQuery(internal.support.model.getArticle, { id: t.kbId }))!;
    await ctx.runMutation(internal.support.model.markUsed, { id: t.kbId });
    await ctx.runMutation(internal.support.model.patchTicket, { id, patch: { status: "resolved", resolvedBy: "knowledge_base", resolvedAt: Date.now() } });
    const fresh = (await ctx.runQuery(internal.support.model.get, { id }))!;
    const blocks = suggestionBlocks(fresh, { ...a, timesUsed: a.timesUsed + 1 }).filter((b) => b.type !== "actions");
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `✅ *Solved* — confirmed by <@${slackUserId}>. No ticket needed.` } });
    await slack.update(channel, messageTs, `Solved: ${a.title}`, blocks).catch(() => {});
    if (cfg.support.teamChannel) await slack.postMessage(cfg.support.teamChannel, `${ticketRef(t.number)} solved by the knowledge base`, kbSolvedNote(fresh, a, cfg.utcOffsetMinutes)).catch(() => {});
    await audit(ctx, "support.solved_by_kb", true, { actorSlackId: slackUserId, target: ticketRef(t.number), detail: { kb: a.title } });
  },
});

export const escalate = internalAction({
  args: { id: v.id("supportTickets"), slackUserId: v.string(), channel: v.string(), messageTs: v.string() },
  handler: async (ctx, { id, slackUserId, channel, messageTs }) => {
    const slack = slackClient(ctx);
    const t = await ctx.runQuery(internal.support.model.get, { id });
    if (!t || t.status !== "suggested") return;
    if (slackUserId !== t.reporterSlackId) {
      await slack.postEphemeral(channel, slackUserId, "Only the person who reported the issue can ask for the support team.");
      return;
    }
    const a = t.kbId ? await ctx.runQuery(internal.support.model.getArticle, { id: t.kbId }) : null;
    if (a) {
      const blocks = suggestionBlocks(t, a).filter((b) => b.type !== "actions");
      blocks.push({ type: "section", text: { type: "mrkdwn", text: "🙋 That didn't solve it — passing it to the production support team." } });
      await slack.update(channel, messageTs, "Passed to the support team", blocks).catch(() => {});
    }
    await ctx.runAction(internal.support.actions.raise, { id, why: "asked" });
  },
});

async function refreshTeamCard(ctx: ActionCtx, t: Doc<"supportTickets">, state?: string) {
  if (!t.teamChannel || !t.teamTs) return;
  const cfg = getConfig();
  const link = await permalink(ctx, t.channel, t.ts);
  await slackClient(ctx).update(t.teamChannel, t.teamTs, `${ticketRef(t.number)} · ${t.lob}`, teamCardBlocks(t, { permalink: link, offsetMinutes: cfg.utcOffsetMinutes, state })).catch(() => {});
}

export const own = internalAction({
  args: { id: v.id("supportTickets"), slackUserId: v.string(), channel: v.string() },
  handler: async (ctx, { id, slackUserId, channel }) => {
    const slack = slackClient(ctx);
    const ok: boolean = await ctx.runMutation(internal.support.model.claim, { id, slackUserId });
    const t = (await ctx.runQuery(internal.support.model.get, { id }))!;
    if (!ok) {
      await slack.postEphemeral(channel, slackUserId, t?.ownerSlackId ? `<@${t.ownerSlackId}> already owns ${ticketRef(t.number)}.` : "This ticket is already closed.");
      return;
    }
    await refreshTeamCard(ctx, t, `👷 Owned by <@${slackUserId}>`);
    await slack.postMessage(t.channel, `${ticketRef(t.number)} picked up`, [{ type: "context", elements: [{ type: "mrkdwn", text: `👷 <@${slackUserId}> from production support is looking at ${ticketRef(t.number)}.` }] }], { thread_ts: t.ts });
    if (t.caseId && getConfig().salesforce.mode === "live") {
      await withSalesforce(ctx, (sf) => sf.request("PATCH", `/sobjects/Case/${t.caseId}`, { Status: "Working" })).catch((err) => console.warn("case status", errorMessage(err)));
    }
    await audit(ctx, "support.owned", true, { actorSlackId: slackUserId, target: ticketRef(t.number) });
  },
});

export const resolve = internalAction({
  args: { id: v.id("supportTickets"), slackUserId: v.string(), cause: v.string(), fix: v.string(), addToKb: v.boolean() },
  handler: async (ctx, { id, slackUserId, cause, fix, addToKb }) => {
    const slack = slackClient(ctx);
    const t = await ctx.runQuery(internal.support.model.get, { id });
    if (!t || t.status === "resolved") return;
    await ctx.runMutation(internal.support.model.patchTicket, {
      id,
      patch: { status: "resolved", resolvedBy: "team", rootCause: cause, resolution: fix, ownerSlackId: t.ownerSlackId ?? slackUserId, resolvedAt: Date.now() },
    });
    if (addToKb) {
      const title = cause.length <= 90 ? cause : `${cause.slice(0, 87)}…`;
      await ctx.runMutation(internal.support.model.addArticle, {
        article: { title, symptoms: t.text, fix, lob: t.lob, keywords: [...new Set([...tokens(t.text), ...tokens(cause)])], timesUsed: 1, source: "ticket", ticketNumber: t.number },
      });
    }
    const fresh = (await ctx.runQuery(internal.support.model.get, { id }))!;
    await slack.postMessage(t.channel, `${ticketRef(t.number)} resolved`, resolvedForPartner(fresh, slackUserId, fix, addToKb), { thread_ts: t.ts, reply_broadcast: false });
    await refreshTeamCard(ctx, fresh, `✅ Resolved by <@${slackUserId}>\n*Cause:* ${cause}${addToKb ? "\n📚 Added to the knowledge base" : ""}`);
    if (t.caseId && getConfig().salesforce.mode === "live") {
      await withSalesforce(ctx, (sf) =>
        sf.request("PATCH", `/sobjects/Case/${t.caseId}`, { Status: "Closed", Description: `${t.text}\n\nCause: ${cause}\nFix: ${fix}` }),
      ).catch((err) => console.warn("case close", errorMessage(err)));
    }
    await audit(ctx, "support.resolved", true, { actorSlackId: slackUserId, target: ticketRef(t.number), detail: { addToKb } });
  },
});

// Starter knowledge base for the demo (typical LOS / partner-portal issues).
export const STARTER_KB = [
  {
    title: "Document upload fails — file too large",
    symptoms: "Upload failed while attaching a document. Error 413 or 'file too large'.",
    fix: "Each file can be up to 5 MB (PDF, JPG or PNG).\n1. Compress the PDF or take the photo at medium quality.\n2. If it is a multi-page bank statement, split it into two files.\n3. Upload again from the same screen — the application does not need to be re-created.",
    keywords: ["upload", "file", "size", "413", "large", "document", "attach", "attaching", "statement"],
  },
  {
    title: "eKYC OTP not received on the customer's mobile",
    symptoms: "Aadhaar eKYC OTP not received, OTP timeout.",
    fix: "1. Confirm the mobile number is the one linked to the customer's Aadhaar.\n2. Wait 60 seconds, then use Resend OTP (maximum 3 times).\n3. If UIDAI is down, switch to offline KYC: upload the Aadhaar XML or a masked Aadhaar copy.",
    keywords: ["otp", "ekyc", "aadhaar", "uidai", "resend", "timeout", "kyc", "mobile"],
  },
  {
    title: "Credit bureau (CIBIL) check times out",
    symptoms: "Bureau pull failed, CIBIL timeout, ERR_BUREAU_504.",
    fix: "1. Wait 5 minutes and use Applicant → Bureau → Re-pull on the same application.\n2. Do not create a new application — a second hard pull can lower the customer's score.\n3. If it fails three times, reply here and the team will run it manually.",
    keywords: ["cibil", "bureau", "timeout", "err_bureau_504", "score", "pull", "credit"],
  },
  {
    title: "Sanction letter PDF is blank or not generating",
    symptoms: "Sanction letter not generated, blank PDF, document generation failed.",
    fix: "1. Check that rate of interest, tenure and EMI are filled in and the credit decision is Approved.\n2. Click Regenerate sanction letter.\n3. If it is still blank, clear the browser cache and try once more.",
    keywords: ["sanction", "letter", "pdf", "generation", "generate", "blank", "template"],
  },
  {
    title: "Partner portal login locked after a password reset",
    symptoms: "Cannot log in to the partner portal, account locked, password reset link not working.",
    fix: "1. The account locks after 5 wrong attempts and unlocks by itself after 30 minutes.\n2. A reset link is valid for 24 hours — request a new one if it has expired.\n3. For an urgent unlock, your branch admin can unlock you in Setup → Users.",
    keywords: ["login", "locked", "password", "reset", "portal", "unlock", "account", "partner"],
  },
  {
    title: "Disbursal stuck at 'Pending NACH'",
    symptoms: "Disbursal pending, NACH mandate pending or rejected.",
    fix: "1. Mandate registration takes up to 2 working days — check Opportunity → NACH tab for the status.\n2. If it shows Rejected, re-initiate the mandate with the correct account number and IFSC.\n3. eNACH via net banking is faster than a physical mandate.",
    keywords: ["disbursal", "nach", "mandate", "pending", "stuck", "ifsc", "enach", "disbursement"],
  },
  {
    title: "INSUFFICIENT_ACCESS when opening an application",
    symptoms: "Error INSUFFICIENT_ACCESS or 'you do not have access' on an opportunity.",
    fix: "Partner users only see their own branch's applications.\n1. Check the application's branch.\n2. Ask the branch manager to reassign it to you, or to share it with your branch.",
    keywords: ["insufficient_access", "access", "permission", "opportunity", "record", "branch", "application"],
  },
];

export const seedKb = internalAction({
  args: {},
  handler: async (ctx): Promise<number> =>
    ctx.runMutation(internal.support.model.resetKb, { articles: STARTER_KB.map((a) => ({ ...a, timesUsed: 3 + (a.title.length % 9), source: "seed" })) }),
});
