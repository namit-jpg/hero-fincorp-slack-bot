// Small internal queries/mutations shared by every module: audit, key-value,
// Salesforce token cache, Slack event de-duplication.

import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";

export const audit = internalMutation({
  args: {
    actorSlackId: v.optional(v.string()),
    action: v.string(),
    target: v.optional(v.string()),
    ok: v.boolean(),
    detail: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("audit", { at: Date.now(), ...args });
  },
});

export const recentAudit = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => ctx.db.query("audit").withIndex("by_at").order("desc").take(limit ?? 50),
});

export const kvGet = internalQuery({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const row = await ctx.db
      .query("kv")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    return row ? { value: row.value, updatedAt: row.updatedAt } : null;
  },
});

export const kvSet = internalMutation({
  args: { key: v.string(), value: v.any() },
  handler: async (ctx, { key, value }) => {
    const row = await ctx.db
      .query("kv")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (row) await ctx.db.patch(row._id, { value, updatedAt: Date.now() });
    else await ctx.db.insert("kv", { key, value, updatedAt: Date.now() });
  },
});

export const getSfToken = internalQuery({
  args: { username: v.string() },
  handler: async (ctx, { username }) =>
    ctx.db
      .query("sfTokens")
      .withIndex("by_username", (q) => q.eq("username", username))
      .unique(),
});

export const saveSfToken = internalMutation({
  args: { username: v.string(), accessToken: v.string(), instanceUrl: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("sfTokens")
      .withIndex("by_username", (q) => q.eq("username", args.username))
      .unique();
    if (row) await ctx.db.patch(row._id, { ...args, issuedAt: Date.now() });
    else await ctx.db.insert("sfTokens", { ...args, issuedAt: Date.now() });
  },
});

export const clearSfToken = internalMutation({
  args: { username: v.string() },
  handler: async (ctx, { username }) => {
    const row = await ctx.db
      .query("sfTokens")
      .withIndex("by_username", (q) => q.eq("username", username))
      .unique();
    if (row) await ctx.db.delete(row._id);
  },
});

/** Returns true the first time an event ID is seen. */
export const claimSlackEvent = internalMutation({
  args: { eventId: v.string() },
  handler: async (ctx, { eventId }) => {
    const seen = await ctx.db
      .query("slackEvents")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .unique();
    if (seen) return false;
    await ctx.db.insert("slackEvents", { eventId, receivedAt: Date.now() });
    return true;
  },
});

/** Housekeeping: drop event IDs older than a day and audit rows older than 90 days. */
export const prune = internalMutation({
  args: {},
  handler: async (ctx) => {
    const dayAgo = Date.now() - 24 * 3600_000;
    const old = await ctx.db
      .query("slackEvents")
      .filter((q) => q.lt(q.field("receivedAt"), dayAgo))
      .take(500);
    for (const row of old) await ctx.db.delete(row._id);
    const auditCutoff = Date.now() - 90 * 24 * 3600_000;
    const oldAudit = await ctx.db
      .query("audit")
      .withIndex("by_at", (q) => q.lt("at", auditCutoff))
      .take(500);
    for (const row of oldAudit) await ctx.db.delete(row._id);
    return { events: old.length, audit: oldAudit.length };
  },
});

/** Simple lease lock so overlapping cron runs do not double-post. */
export const acquireLock = internalMutation({
  args: { key: v.string(), ttlMs: v.number() },
  handler: async (ctx, { key, ttlMs }) => {
    const name = `lock:${key}`;
    const row = await ctx.db
      .query("kv")
      .withIndex("by_key", (q) => q.eq("key", name))
      .unique();
    const now = Date.now();
    if (row && typeof row.value === "number" && row.value > now) return false;
    if (row) await ctx.db.patch(row._id, { value: now + ttlMs, updatedAt: now });
    else await ctx.db.insert("kv", { key: name, value: now + ttlMs, updatedAt: now });
    return true;
  },
});

export const releaseLock = internalMutation({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const row = await ctx.db
      .query("kv")
      .withIndex("by_key", (q) => q.eq("key", `lock:${key}`))
      .unique();
    if (row) await ctx.db.patch(row._id, { value: 0, updatedAt: Date.now() });
  },
});

/** Returns true the first time a key is marked (one-off notifications). */
export const markOnce = internalMutation({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const name = `once:${key}`;
    const row = await ctx.db
      .query("kv")
      .withIndex("by_key", (q) => q.eq("key", name))
      .unique();
    if (row) return false;
    await ctx.db.insert("kv", { key: name, value: true, updatedAt: Date.now() });
    return true;
  },
});

export const trackMessage = internalMutation({
  args: { channel: v.string(), ts: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.insert("postedMessages", { ...args, at: Date.now() });
  },
});
