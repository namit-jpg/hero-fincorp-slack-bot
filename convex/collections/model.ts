// Collections data access: the day's allocation slice, outcome state machine,
// day cards, reminders and checkpoints.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { outcomeValidator } from "../schema";

export const allocationRowValidator = v.object({
  agentSlackId: v.string(),
  agentSfUserId: v.optional(v.string()),
  externalKey: v.string(),
  recordId: v.optional(v.string()),
  loanNumber: v.string(),
  customerName: v.string(),
  product: v.optional(v.string()),
  dpd: v.optional(v.number()),
  bucket: v.optional(v.string()),
  overdueAmount: v.optional(v.number()),
  emiAmount: v.optional(v.number()),
  address: v.optional(v.string()),
  phone: v.optional(v.string()),
});

/**
 * Upserts one chunk of the day's allocation. Logged visits are never touched.
 * Call `pruneAllocation` after the last chunk to drop pending visits that are
 * no longer allocated.
 */
export const upsertAllocation = internalMutation({
  args: {
    dayKey: v.string(),
    source: v.union(v.literal("salesforce"), v.literal("upload")),
    rows: v.array(allocationRowValidator),
  },
  handler: async (ctx, { dayKey, source, rows }) => {
    let inserted = 0;
    let updated = 0;
    let reassigned = 0;
    for (const row of rows) {
      const existing = await ctx.db
        .query("visits")
        .withIndex("by_day_key", (q) => q.eq("dayKey", dayKey).eq("externalKey", row.externalKey))
        .unique();
      if (!existing) {
        await ctx.db.insert("visits", { ...row, dayKey, source, status: "pending" });
        inserted++;
      } else if (existing.status === "pending" || existing.status === "failed") {
        if (existing.agentSlackId !== row.agentSlackId) reassigned++;
        await ctx.db.patch(existing._id, { ...row, source });
        updated++;
      }
    }
    return { inserted, updated, reassigned };
  },
});

export const pruneAllocation = internalMutation({
  args: {
    dayKey: v.string(),
    source: v.union(v.literal("salesforce"), v.literal("upload")),
    keepKeys: v.array(v.string()),
  },
  handler: async (ctx, { dayKey, source, keepKeys }) => {
    const keep = new Set(keepKeys);
    const rows = await ctx.db
      .query("visits")
      .withIndex("by_day", (q) => q.eq("dayKey", dayKey))
      .collect();
    let removed = 0;
    for (const row of rows) {
      if (row.source === source && row.status === "pending" && !keep.has(row.externalKey)) {
        await ctx.db.delete(row._id);
        removed++;
      }
    }
    return { removed };
  },
});

export const get = internalQuery({
  args: { visitId: v.id("visits") },
  handler: async (ctx, { visitId }) => ctx.db.get(visitId),
});

export const forAgentDay = internalQuery({
  args: { agentSlackId: v.string(), dayKey: v.string() },
  handler: async (ctx, { agentSlackId, dayKey }) => {
    const visits = await ctx.db
      .query("visits")
      .withIndex("by_agent_day", (q) => q.eq("agentSlackId", agentSlackId).eq("dayKey", dayKey))
      .collect();
    const day = await ctx.db
      .query("agentDays")
      .withIndex("by_agent_day", (q) => q.eq("agentSlackId", agentSlackId).eq("dayKey", dayKey))
      .unique();
    return { visits, day };
  },
});

export type AgentSummary = {
  agentSlackId: string;
  assigned: number;
  logged: number;
  pending: number;
  failed: number;
  collected: number;
  promised: number;
  refused: number;
  notAvailable: number;
  startedAt?: number;
  lastActivity?: number;
};

export function summarise(agentSlackId: string, visits: Doc<"visits">[], day?: Doc<"agentDays"> | null): AgentSummary {
  const s: AgentSummary = {
    agentSlackId,
    assigned: visits.length,
    logged: 0,
    pending: 0,
    failed: 0,
    collected: 0,
    promised: 0,
    refused: 0,
    notAvailable: 0,
    startedAt: day?.startedAt,
    lastActivity: day?.startedAt,
  };
  for (const visit of visits) {
    if (visit.status === "logged") {
      s.logged++;
      if (visit.loggedAt && (!s.lastActivity || visit.loggedAt > s.lastActivity)) s.lastActivity = visit.loggedAt;
      const amount = Number(visit.outcomeDetails?.amount ?? 0);
      if (visit.outcome === "PAID") s.collected += amount;
      if (visit.outcome === "PTP") s.promised += amount;
      if (visit.outcome === "REFUSED") s.refused++;
      if (visit.outcome === "NOT_AVAILABLE") s.notAvailable++;
    } else if (visit.status === "failed") {
      s.failed++;
      s.pending++;
    } else s.pending++;
  }
  return s;
}

/** Every agent with visits on a day, with their progress. */
export const daySummary = internalQuery({
  args: { dayKey: v.string() },
  handler: async (ctx, { dayKey }) => {
    const visits = await ctx.db
      .query("visits")
      .withIndex("by_day", (q) => q.eq("dayKey", dayKey))
      .collect();
    const byAgent = new Map<string, Doc<"visits">[]>();
    for (const visit of visits) {
      const list = byAgent.get(visit.agentSlackId) ?? [];
      list.push(visit);
      byAgent.set(visit.agentSlackId, list);
    }
    const out: AgentSummary[] = [];
    for (const [agent, list] of byAgent) {
      const day = await ctx.db
        .query("agentDays")
        .withIndex("by_agent_day", (q) => q.eq("agentSlackId", agent).eq("dayKey", dayKey))
        .unique();
      out.push(summarise(agent, list, day));
    }
    return out.sort((a, b) => b.pending - a.pending);
  },
});

async function ensureDay(ctx: any, agentSlackId: string, dayKey: string): Promise<Doc<"agentDays">> {
  const day = await ctx.db
    .query("agentDays")
    .withIndex("by_agent_day", (q: any) => q.eq("agentSlackId", agentSlackId).eq("dayKey", dayKey))
    .unique();
  if (day) return day;
  const id = await ctx.db.insert("agentDays", { agentSlackId, dayKey, nudges: [] });
  return (await ctx.db.get(id))!;
}

export const startDay = internalMutation({
  args: { agentSlackId: v.string(), dayKey: v.string() },
  handler: async (ctx, { agentSlackId, dayKey }) => {
    const day = await ensureDay(ctx, agentSlackId, dayKey);
    if (!day.startedAt) await ctx.db.patch(day._id, { startedAt: Date.now() });
    return !day.startedAt;
  },
});

/** Earlier "customer not available" visits on the same account (any earlier day). */
export const priorMisses = internalQuery({
  args: { externalKey: v.string(), beforeDay: v.string() },
  handler: async (ctx, { externalKey, beforeDay }) => {
    const rows = await ctx.db
      .query("visits")
      .withIndex("by_external", (q) => q.eq("externalKey", externalKey))
      .collect();
    return rows
      .filter((r) => r.dayKey < beforeDay && r.status === "logged" && r.outcome === "NOT_AVAILABLE")
      .sort((a, b) => (a.dayKey < b.dayKey ? 1 : -1));
  },
});

/** Today's logged visits across all associates, newest first (for the manager's Home tab). */
export const recentLogged = internalQuery({
  args: { dayKey: v.string(), limit: v.number() },
  handler: async (ctx, { dayKey, limit }) => {
    const rows = await ctx.db
      .query("visits")
      .withIndex("by_day", (q) => q.eq("dayKey", dayKey))
      .collect();
    return rows.filter((r) => r.status === "logged").sort((a, b) => (b.loggedAt ?? 0) - (a.loggedAt ?? 0)).slice(0, limit);
  },
});

/** Demo seed: an already-logged visit on an earlier day (history for the repeat-miss rule). */
export const insertHistoricVisit = internalMutation({
  args: { visit: v.any() },
  handler: async (ctx, { visit }) => {
    await ctx.db.insert("visits", visit);
  },
});

export const setCard = internalMutation({
  args: { agentSlackId: v.string(), dayKey: v.string(), channel: v.string(), ts: v.string() },
  handler: async (ctx, { agentSlackId, dayKey, channel, ts }) => {
    const day = await ensureDay(ctx, agentSlackId, dayKey);
    await ctx.db.patch(day._id, { cardChannel: channel, cardTs: ts });
  },
});

export const recordNudge = internalMutation({
  args: { agentSlackId: v.string(), dayKey: v.string(), nudge: v.string() },
  handler: async (ctx, { agentSlackId, dayKey, nudge }) => {
    const day = await ensureDay(ctx, agentSlackId, dayKey);
    if (day.nudges.includes(nudge)) return false;
    await ctx.db.patch(day._id, { nudges: [...day.nudges, nudge] });
    return true;
  },
});

/**
 * Claims a visit for saving. Returns an error message (shown on the modal) or
 * null. Ownership is checked server-side on every submission.
 */
export const beginSave = internalMutation({
  args: { visitId: v.id("visits"), slackUserId: v.string(), outcome: outcomeValidator, details: v.any() },
  handler: async (ctx, { visitId, slackUserId, outcome, details }) => {
    const visit = await ctx.db.get(visitId);
    if (!visit) return "This visit is no longer in today's allocation.";
    if (visit.agentSlackId !== slackUserId) {
      await ctx.db.insert("audit", {
        at: Date.now(),
        actorSlackId: slackUserId,
        action: "collections.outcome.denied",
        target: visit.loanNumber,
        ok: false,
        detail: { reason: "not the assigned agent", assignedTo: visit.agentSlackId },
      });
      return "This visit is assigned to someone else.";
    }
    if (visit.status === "logged") return "An outcome is already recorded for this visit.";
    if (visit.status === "saving") return "This outcome is already being saved.";
    await ctx.db.patch(visitId, { status: "saving", outcome, outcomeDetails: details, lastError: undefined });
    const day = await ensureDay(ctx, slackUserId, visit.dayKey);
    if (!day.startedAt) await ctx.db.patch(day._id, { startedAt: Date.now() });
    return null;
  },
});

export const finishSave = internalMutation({
  args: {
    visitId: v.id("visits"),
    ok: v.boolean(),
    sfResults: v.array(v.any()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { visitId, ok, sfResults, error }) => {
    await ctx.db.patch(visitId, ok ? { status: "logged", loggedAt: Date.now(), sfResults, lastError: undefined } : { status: "failed", sfResults, lastError: error });
  },
});

export const scheduleReminder = internalMutation({
  args: {
    kind: v.union(v.literal("ptp_eve"), v.literal("ptp_due"), v.literal("revisit")),
    visitId: v.id("visits"),
    slackUserId: v.string(),
    runAt: v.number(),
  },
  handler: async (ctx, args) => {
    if (args.runAt <= Date.now()) return null;
    const id = await ctx.db.insert("reminders", { ...args, status: "scheduled" });
    await ctx.scheduler.runAt(args.runAt, internal.collections.actions.sendReminder, { reminderId: id });
    return id;
  },
});

export const getReminder = internalQuery({
  args: { reminderId: v.id("reminders") },
  handler: async (ctx, { reminderId }) => {
    const reminder = await ctx.db.get(reminderId);
    if (!reminder) return null;
    return { reminder, visit: await ctx.db.get(reminder.visitId) };
  },
});

export const setReminderStatus = internalMutation({
  args: { reminderId: v.id("reminders"), status: v.union(v.literal("sent"), v.literal("failed"), v.literal("cancelled")) },
  handler: async (ctx, { reminderId, status }) => ctx.db.patch(reminderId, { status }),
});

export const saveEscalation = internalMutation({
  args: { visitId: v.id("visits"), channel: v.string(), ts: v.string(), caseId: v.optional(v.string()) },
  handler: async (ctx, args) => ctx.db.insert("escalations", { ...args, status: "open" }),
});

export const takeEscalation = internalMutation({
  args: { visitId: v.id("visits"), slackUserId: v.string() },
  handler: async (ctx, { visitId, slackUserId }) => {
    const esc = await ctx.db
      .query("escalations")
      .withIndex("by_visit", (q) => q.eq("visitId", visitId))
      .unique();
    if (!esc) return { ok: false as const, reason: "Escalation not found." };
    if (esc.ownerSlackId && esc.ownerSlackId !== slackUserId) return { ok: false as const, reason: `Already owned by <@${esc.ownerSlackId}>.` };
    await ctx.db.patch(esc._id, { ownerSlackId: slackUserId, status: "owned" });
    return { ok: true as const, escalation: { ...esc, ownerSlackId: slackUserId } };
  },
});

export const claimCheckpoint = internalMutation({
  args: { dayKey: v.string(), name: v.string() },
  handler: async (ctx, { dayKey, name }) => {
    const existing = await ctx.db
      .query("checkpoints")
      .withIndex("by_day_name", (q) => q.eq("dayKey", dayKey).eq("name", name))
      .unique();
    if (existing) return false;
    await ctx.db.insert("checkpoints", { dayKey, name, ranAt: Date.now() });
    return true;
  },
});

export const agentsForManager = internalQuery({
  args: { managerSlackId: v.string() },
  handler: async (ctx, { managerSlackId }) => {
    const all = await ctx.db.query("identities").take(2000);
    return all.filter((i) => i.managerSlackId === managerSlackId).map((i) => i.slackUserId);
  },
});

export type VisitId = Id<"visits">;
