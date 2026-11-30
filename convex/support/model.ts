// Production support state: tickets raised from the support channels and the
// knowledge base of fixes. Salesforce keeps the Case; this keeps the routing.

import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";

const STOP = new Set(
  "the and for are but not you all any can had her was one our out has have this that with from they them then than when what which while into onto your just also been being does doing were will would could should there their about after before again under over very more most some such only same other each both here how why who its it's i'm getting got get gets showing shows show error issue problem please help team sir mam not able unable cannot can't".split(" "),
);

/** Lower-case word tokens worth matching on (error codes kept whole). */
export function tokens(text: string): string[] {
  const raw = (text || "").toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  const out = new Set<string>();
  for (const w of raw) {
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(w.length > 5 && w.endsWith("s") && !w.includes("_") ? w.slice(0, -1) : w);
  }
  return [...out];
}

/** How well an article matches an issue: 0..1, plus the terms that matched. */
export function score(issue: string, article: Pick<Doc<"kbArticles">, "title" | "symptoms" | "keywords">): { score: number; matched: string[] } {
  const q = tokens(issue);
  if (!q.length) return { score: 0, matched: [] };
  const a = new Set([...article.keywords, ...tokens(article.title), ...tokens(article.symptoms)]);
  const matched = q.filter((t) => a.has(t));
  const strong = matched.filter((t) => t.includes("_") || /\d/.test(t) || t.length >= 7).length;
  return { score: Math.min(1, (matched.length + strong) / Math.min(q.length, 6)), matched };
}

export const MATCH_THRESHOLD = 0.5;

export const nextNumber = internalMutation({
  args: {},
  handler: async (ctx) => {
    const row = await ctx.db.query("kv").withIndex("by_key", (q) => q.eq("key", "support.counter")).unique();
    const n = (typeof row?.value === "number" ? row.value : 1000) + 1;
    if (row) await ctx.db.patch(row._id, { value: n, updatedAt: Date.now() });
    else await ctx.db.insert("kv", { key: "support.counter", value: n, updatedAt: Date.now() });
    return n;
  },
});

export const byMessage = internalQuery({
  args: { channel: v.string(), ts: v.string() },
  handler: async (ctx, { channel, ts }) => ctx.db.query("supportTickets").withIndex("by_message", (q) => q.eq("channel", channel).eq("ts", ts)).unique(),
});

export const get = internalQuery({ args: { id: v.id("supportTickets") }, handler: async (ctx, { id }) => ctx.db.get(id) });

export const insertTicket = internalMutation({
  args: { ticket: v.any() },
  handler: async (ctx, { ticket }): Promise<Id<"supportTickets">> => ctx.db.insert("supportTickets", ticket),
});

export const patchTicket = internalMutation({
  args: { id: v.id("supportTickets"), patch: v.any() },
  handler: async (ctx, { id, patch }) => {
    await ctx.db.patch(id, patch);
  },
});

/** Claims a ticket for the support engineer; false if someone else already owns it or it is closed. */
export const claim = internalMutation({
  args: { id: v.id("supportTickets"), slackUserId: v.string() },
  handler: async (ctx, { id, slackUserId }) => {
    const t = await ctx.db.get(id);
    if (!t || t.status === "resolved") return false;
    if (t.ownerSlackId && t.ownerSlackId !== slackUserId) return false;
    await ctx.db.patch(id, { status: "owned", ownerSlackId: slackUserId });
    return true;
  },
});

export const articles = internalQuery({ args: {}, handler: async (ctx) => ctx.db.query("kbArticles").collect() });

export const getArticle = internalQuery({ args: { id: v.id("kbArticles") }, handler: async (ctx, { id }) => ctx.db.get(id) });

export const addArticle = internalMutation({
  args: { article: v.any() },
  handler: async (ctx, { article }): Promise<Id<"kbArticles">> => ctx.db.insert("kbArticles", { ...article, updatedAt: Date.now() }),
});

export const markUsed = internalMutation({
  args: { id: v.id("kbArticles") },
  handler: async (ctx, { id }) => {
    const a = await ctx.db.get(id);
    if (a) await ctx.db.patch(id, { timesUsed: a.timesUsed + 1, updatedAt: Date.now() });
  },
});

export const openTickets = internalQuery({
  args: {},
  handler: async (ctx) => {
    const out: Doc<"supportTickets">[] = [];
    for (const s of ["open", "owned"] as const) out.push(...(await ctx.db.query("supportTickets").withIndex("by_status", (q) => q.eq("status", s)).collect()));
    return out.sort((a, b) => a.createdAt - b.createdAt);
  },
});

/** Demo: wipe tickets and reload the starter knowledge base. */
export const resetKb = internalMutation({
  args: { articles: v.array(v.any()) },
  handler: async (ctx, { articles }) => {
    for (const t of await ctx.db.query("supportTickets").collect()) await ctx.db.delete(t._id);
    for (const a of await ctx.db.query("kbArticles").collect()) await ctx.db.delete(a._id);
    for (const a of articles) await ctx.db.insert("kbArticles", { ...a, updatedAt: Date.now() });
    const row = await ctx.db.query("kv").withIndex("by_key", (q) => q.eq("key", "support.counter")).unique();
    if (row) await ctx.db.delete(row._id);
    return articles.length;
  },
});
