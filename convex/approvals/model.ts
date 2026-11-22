// Approval routing state. The approval itself — steps, approvers, history —
// is Salesforce's standard Approval Process; this table only remembers which
// Slack messages belong to which Salesforce work item.

import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";

export const workitemValidator = v.object({
  workitemId: v.string(),
  processInstanceId: v.string(),
  processName: v.string(),
  targetId: v.string(),
  targetType: v.string(),
  targetName: v.string(),
  actorSfId: v.string(),
  actorName: v.string(),
  actorType: v.string(),
  submitterSfId: v.optional(v.string()),
  submitterName: v.optional(v.string()),
  sfCreatedAt: v.optional(v.number()),
});

/** Inserts unseen work items. Returns IDs of rows that still need routing. */
export const upsertWorkitems = internalMutation({
  args: { items: v.array(workitemValidator) },
  handler: async (ctx, { items }) => {
    const toRoute: Id<"approvals">[] = [];
    for (const item of items) {
      const existing = await ctx.db
        .query("approvals")
        .withIndex("by_workitem", (q) => q.eq("workitemId", item.workitemId))
        .unique();
      if (!existing) {
        const id = await ctx.db.insert("approvals", {
          ...item,
          status: "new",
          approverSlackIds: [],
          messages: [],
          updatedAt: Date.now(),
        });
        toRoute.push(id);
      } else if (existing.status === "new" || existing.status === "unrouted") {
        toRoute.push(existing._id);
      }
    }
    return toRoute;
  },
});

export const get = internalQuery({
  args: { approvalId: v.id("approvals") },
  handler: async (ctx, { approvalId }) => ctx.db.get(approvalId),
});

export const open = internalQuery({
  args: {},
  handler: async (ctx) => {
    const out = [];
    for (const status of ["new", "notified", "unrouted", "error"] as const) {
      out.push(
        ...(await ctx.db
          .query("approvals")
          .withIndex("by_status", (q) => q.eq("status", status))
          .take(500)),
      );
    }
    return out;
  },
});

export const pendingFor = internalQuery({
  args: { slackUserId: v.string() },
  handler: async (ctx, { slackUserId }) => {
    const out = [];
    for (const status of ["notified", "error"] as const) {
      const rows = await ctx.db
        .query("approvals")
        .withIndex("by_status", (q) => q.eq("status", status))
        .take(500);
      out.push(...rows.filter((r) => r.approverSlackIds.includes(slackUserId)));
    }
    return out.sort((a, b) => (a.sfCreatedAt ?? 0) - (b.sfCreatedAt ?? 0));
  },
});

export const setRouted = internalMutation({
  args: {
    approvalId: v.id("approvals"),
    approverSlackIds: v.array(v.string()),
    messages: v.array(v.object({ channel: v.string(), ts: v.string(), slackUserId: v.optional(v.string()) })),
    detail: v.any(),
  },
  handler: async (ctx, { approvalId, approverSlackIds, messages, detail }) => {
    await ctx.db.patch(approvalId, { status: "notified", approverSlackIds, messages, detail, lastError: undefined, updatedAt: Date.now() });
  },
});

/** Returns true when the row moved to unrouted (so the admin is told once). */
export const setUnrouted = internalMutation({
  args: { approvalId: v.id("approvals"), reason: v.string() },
  handler: async (ctx, { approvalId, reason }) => {
    const row = await ctx.db.get(approvalId);
    if (!row) return false;
    const first = row.status !== "unrouted";
    await ctx.db.patch(approvalId, { status: "unrouted", lastError: reason, updatedAt: Date.now() });
    return first;
  },
});

/**
 * Claims the item for a decision by this Slack user. Server-side check: only
 * the Slack users the item was routed to may decide it.
 */
export const beginDecision = internalMutation({
  args: { approvalId: v.id("approvals"), slackUserId: v.string() },
  handler: async (ctx, { approvalId, slackUserId }) => {
    const row = await ctx.db.get(approvalId);
    if (!row) return "This approval request no longer exists.";
    if (!row.approverSlackIds.includes(slackUserId)) {
      await ctx.db.insert("audit", {
        at: Date.now(),
        actorSlackId: slackUserId,
        action: "approvals.decision.denied",
        target: row.workitemId,
        ok: false,
        detail: { reason: "not an assigned approver" },
      });
      return "You are not the approver for this request.";
    }
    if (row.status === "deciding") return "A decision on this request is already being recorded.";
    if (row.status !== "notified" && row.status !== "error") return "This request has already been decided.";
    await ctx.db.patch(approvalId, { status: "deciding", updatedAt: Date.now() });
    return null;
  },
});

export const finishDecision = internalMutation({
  args: {
    approvalId: v.id("approvals"),
    status: v.union(v.literal("approved"), v.literal("rejected"), v.literal("closed_elsewhere"), v.literal("error"), v.literal("notified")),
    decision: v.optional(v.any()),
    lastError: v.optional(v.string()),
  },
  handler: async (ctx, { approvalId, status, decision, lastError }) => {
    await ctx.db.patch(approvalId, { status, ...(decision ? { decision } : {}), lastError, updatedAt: Date.now() });
  },
});

export const byInstance = internalQuery({
  args: { processInstanceId: v.string() },
  handler: async (ctx, { processInstanceId }) =>
    ctx.db
      .query("approvals")
      .withIndex("by_instance", (q) => q.eq("processInstanceId", processInstanceId))
      .collect(),
});

export const resetForReassign = internalMutation({
  args: { approvalId: v.id("approvals"), actorSfId: v.string(), actorName: v.string(), actorType: v.string() },
  handler: async (ctx, { approvalId, ...actor }) => {
    await ctx.db.patch(approvalId, { ...actor, status: "new", approverSlackIds: [], messages: [], lastError: undefined, updatedAt: Date.now() });
  },
});
