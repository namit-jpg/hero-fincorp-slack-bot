// Who is who: Slack user <-> Salesforce user.
//
// Hero FinCorp field users sign in to Slack with UPN-style alias emails, which
// may not match the email on their Salesforce user. Resolution therefore tries,
// in the order set by SF_IDENTITY_MATCH: User.Email, User.Username (+ optional
// sandbox suffix) and User.FederationIdentifier. Anything that still does not
// match can be linked by an admin with `/hfc link @user sf.username`.

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { getConfig } from "../lib/config";
import { SF_ID, soqlString } from "../lib/salesforce";
import { SlackApiError } from "../lib/slackApi";
import { sfReadsEnabled, slackClient, withSalesforce } from "./clients";

const STALE_MS = 24 * 3600_000;

export const bySlack = internalQuery({
  args: { slackUserId: v.string() },
  handler: async (ctx, { slackUserId }) =>
    ctx.db
      .query("identities")
      .withIndex("by_slack", (q) => q.eq("slackUserId", slackUserId))
      .unique(),
});

export const bySfUser = internalQuery({
  args: { sfUserId: v.string() },
  handler: async (ctx, { sfUserId }) =>
    ctx.db
      .query("identities")
      .withIndex("by_sf_user", (q) => q.eq("sfUserId", sfUserId))
      .first(),
});

export const list = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("identities").take(2000),
});

export const upsert = internalMutation({
  args: {
    slackUserId: v.string(),
    slackName: v.optional(v.string()),
    email: v.optional(v.string()),
    sfUserId: v.optional(v.string()),
    sfUsername: v.optional(v.string()),
    sfName: v.optional(v.string()),
    sfManagerId: v.optional(v.string()),
    managerSlackId: v.optional(v.string()),
    linkedBy: v.union(v.literal("auto"), v.literal("manual")),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("identities")
      .withIndex("by_slack", (q) => q.eq("slackUserId", args.slackUserId))
      .unique();
    // A manual link is never overwritten by automatic resolution.
    if (existing?.linkedBy === "manual" && args.linkedBy === "auto") {
      await ctx.db.patch(existing._id, {
        slackName: args.slackName ?? existing.slackName,
        email: args.email ?? existing.email,
        managerSlackId: args.managerSlackId ?? existing.managerSlackId,
        resolvedAt: Date.now(),
      });
      return existing._id;
    }
    // Never erase a known value with "unknown" (patching undefined deletes a field).
    const row = Object.fromEntries(
      Object.entries({ ...args, resolvedAt: Date.now() }).filter(([, val]) => val !== undefined),
    ) as typeof args & { resolvedAt: number };
    if (existing) {
      await ctx.db.patch(existing._id, row);
      return existing._id;
    }
    return ctx.db.insert("identities", row);
  },
});

type SfUser = {
  Id: string;
  Username: string;
  Email?: string;
  Name: string;
  FederationIdentifier?: string;
  ManagerId?: string;
  IsActive: boolean;
};
const USER_FIELDS = "Id, Username, Email, Name, FederationIdentifier, ManagerId, IsActive";

async function findSfUserForEmail(ctx: ActionCtx, email: string): Promise<SfUser | null> {
  const cfg = getConfig().salesforce;
  const lower = email.toLowerCase();
  const clauses: string[] = [];
  for (const m of cfg.identityMatch) {
    if (m === "email") clauses.push(`Email = ${soqlString(lower)}`);
    if (m === "username") {
      clauses.push(`Username = ${soqlString(lower)}`);
      if (cfg.usernameSuffix) clauses.push(`Username = ${soqlString(lower + cfg.usernameSuffix)}`);
    }
    if (m === "federationId") clauses.push(`FederationIdentifier = ${soqlString(email)}`);
  }
  if (!clauses.length) return null;
  const rows = await withSalesforce(ctx, (sf) =>
    sf.query<SfUser>(`SELECT ${USER_FIELDS} FROM User WHERE IsActive = true AND (${clauses.join(" OR ")}) LIMIT 5`),
  );
  // Honour SF_IDENTITY_MATCH order when more than one user matches.
  for (const m of cfg.identityMatch) {
    const hit = rows.find((u) =>
      m === "email"
        ? u.Email?.toLowerCase() === lower
        : m === "username"
          ? u.Username.toLowerCase() === lower || u.Username.toLowerCase() === lower + cfg.usernameSuffix.toLowerCase()
          : u.FederationIdentifier?.toLowerCase() === lower,
    );
    if (hit) return hit;
  }
  return null;
}

async function slackIdForSfUser(ctx: ActionCtx, user: SfUser): Promise<string | null> {
  const slack = slackClient(ctx);
  const cfg = getConfig().salesforce;
  const candidates = new Set<string>();
  if (user.Email) candidates.add(user.Email.toLowerCase());
  if (user.FederationIdentifier?.includes("@")) candidates.add(user.FederationIdentifier.toLowerCase());
  let username = user.Username.toLowerCase();
  if (cfg.usernameSuffix && username.endsWith(cfg.usernameSuffix.toLowerCase())) {
    username = username.slice(0, -cfg.usernameSuffix.length);
  }
  candidates.add(username);
  for (const email of candidates) {
    try {
      const res = await slack.lookupByEmail(email);
      if (res.user?.id) return res.user.id as string;
    } catch (err) {
      if (err instanceof SlackApiError && err.code === "missing_scope") {
        console.warn("users:read.email not granted — Slack users must be linked manually (/hfc link)");
        return null;
      }
      if (!(err instanceof SlackApiError && err.code === "users_not_found")) throw err;
    }
  }
  return null;
}

/** Slack user -> identity row (resolving Salesforce user if possible). */
export async function resolveSlackUser(
  ctx: ActionCtx,
  slackUserId: string,
  opts: { force?: boolean } = {},
): Promise<Doc<"identities"> | null> {
  const existing = await ctx.runQuery(internal.core.identity.bySlack, { slackUserId });
  if (existing && !opts.force && (existing.linkedBy === "manual" || (existing.sfUserId && Date.now() - existing.resolvedAt < STALE_MS))) {
    return existing;
  }
  const slack = slackClient(ctx);
  const info = await slack.userInfo(slackUserId);
  const email: string | undefined = info.user?.profile?.email?.toLowerCase();
  const slackName: string | undefined = info.user?.profile?.real_name || info.user?.real_name || info.user?.name;
  let sfUser: SfUser | null = null;
  if (email && sfReadsEnabled()) sfUser = await findSfUserForEmail(ctx, email);
  let managerSlackId = existing?.managerSlackId;
  if (sfUser?.ManagerId) managerSlackId = (await resolveSfUser(ctx, sfUser.ManagerId, { skipManager: true })) ?? managerSlackId;
  await ctx.runMutation(internal.core.identity.upsert, {
    slackUserId,
    slackName,
    email,
    sfUserId: sfUser?.Id ?? existing?.sfUserId,
    sfUsername: sfUser?.Username ?? existing?.sfUsername,
    sfName: sfUser?.Name ?? existing?.sfName,
    sfManagerId: sfUser?.ManagerId ?? existing?.sfManagerId,
    managerSlackId,
    linkedBy: "auto",
  });
  return ctx.runQuery(internal.core.identity.bySlack, { slackUserId });
}

/** Salesforce user ID -> Slack user ID (or null if no Slack account matches). */
export async function resolveSfUser(
  ctx: ActionCtx,
  sfUserId: string,
  opts: { skipManager?: boolean } = {},
): Promise<string | null> {
  const known = await ctx.runQuery(internal.core.identity.bySfUser, { sfUserId });
  if (known && (known.linkedBy === "manual" || Date.now() - known.resolvedAt < STALE_MS)) return known.slackUserId;
  if (!SF_ID.test(sfUserId)) return null;
  const rows = await withSalesforce(ctx, (sf) =>
    sf.query<SfUser>(`SELECT ${USER_FIELDS} FROM User WHERE Id = ${soqlString(sfUserId)} LIMIT 1`),
  );
  const user = rows[0];
  if (!user) return known?.slackUserId ?? null;
  const slackUserId = await slackIdForSfUser(ctx, user);
  if (!slackUserId) return known?.slackUserId ?? null;
  let managerSlackId: string | undefined;
  if (!opts.skipManager && user.ManagerId) managerSlackId = (await resolveSfUser(ctx, user.ManagerId, { skipManager: true })) ?? undefined;
  await ctx.runMutation(internal.core.identity.upsert, {
    slackUserId,
    email: user.Email?.toLowerCase(),
    sfUserId: user.Id,
    sfUsername: user.Username,
    sfName: user.Name,
    sfManagerId: user.ManagerId,
    managerSlackId,
    linkedBy: "auto",
  });
  return slackUserId;
}

/** Members of a Salesforce queue/public group (users only, one level). */
export async function resolveQueueMembers(ctx: ActionCtx, groupId: string, max = 10): Promise<string[]> {
  const rows = await withSalesforce(ctx, (sf) =>
    sf.query<{ UserOrGroupId: string }>(
      `SELECT UserOrGroupId FROM GroupMember WHERE GroupId = ${soqlString(groupId)} LIMIT 200`,
    ),
  );
  const out: string[] = [];
  for (const r of rows) {
    if (!r.UserOrGroupId.startsWith("005")) continue;
    const id = await resolveSfUser(ctx, r.UserOrGroupId);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/** Admin: link a Slack user to a Salesforce username explicitly. */
export const linkManually = internalAction({
  args: { slackUserId: v.string(), sfUsername: v.string(), byAdmin: v.string() },
  handler: async (ctx, { slackUserId, sfUsername, byAdmin }): Promise<{ ok: boolean; message: string }> => {
    const rows = await withSalesforce(ctx, (sf) =>
      sf.query<SfUser>(`SELECT ${USER_FIELDS} FROM User WHERE Username = ${soqlString(sfUsername)} LIMIT 1`),
    );
    const user = rows[0];
    if (!user) return { ok: false, message: `No Salesforce user with username ${sfUsername}.` };
    let managerSlackId: string | undefined;
    if (user.ManagerId) managerSlackId = (await resolveSfUser(ctx, user.ManagerId, { skipManager: true })) ?? undefined;
    await ctx.runMutation(internal.core.identity.upsert, {
      slackUserId,
      email: user.Email?.toLowerCase(),
      sfUserId: user.Id,
      sfUsername: user.Username,
      sfName: user.Name,
      sfManagerId: user.ManagerId,
      managerSlackId,
      linkedBy: "manual",
    });
    await ctx.runMutation(internal.core.store.audit, {
      actorSlackId: byAdmin,
      action: "identity.link",
      target: slackUserId,
      ok: true,
      detail: { sfUsername: user.Username, sfUserId: user.Id },
    });
    return { ok: true, message: `Linked <@${slackUserId}> to ${user.Name} (${user.Username}).` };
  },
});

/** Slack user ID from an email (allocation upload). Cached through identities. */
export async function slackIdForEmail(ctx: ActionCtx, email: string): Promise<string | null> {
  const lower = email.toLowerCase();
  const cached = await ctx.runQuery(internal.core.identity.byEmail, { email: lower });
  if (cached) return cached.slackUserId;
  try {
    const res = await slackClient(ctx).lookupByEmail(lower);
    const id = res.user?.id as string | undefined;
    if (id) {
      await ctx.runMutation(internal.core.identity.upsert, {
        slackUserId: id,
        email: lower,
        slackName: res.user?.profile?.real_name,
        linkedBy: "auto",
      });
    }
    return id ?? null;
  } catch (err) {
    if (err instanceof SlackApiError && (err.code === "users_not_found" || err.code === "missing_scope")) return null;
    throw err;
  }
}

export const byEmail = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }) =>
    ctx.db
      .query("identities")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first(),
});
